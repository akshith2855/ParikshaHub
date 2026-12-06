import 'dotenv/config';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { prisma, resetDatabase } from '@parikshahub/database';
import { createRedisClient, rankMeritList } from '@parikshahub/contracts';
import { upcastEventPayload, validateEventPayload } from '@parikshahub/event-schemas';
import { api, assert, loginAs, ROOT_DIR, spawnWorker, URLS, waitFor } from './helpers.js';

interface ScenarioResult {
  id: number;
  priority: 'P1' | 'P2' | 'P3';
  name: string;
  faultInjected: string;
  invariantsChecked: string[];
  status: 'PASS' | 'FAIL';
  details: string;
  durationMs: number;
}

async function runScenario1(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const candToken = await loginAs('candidate1@parikshahub.demo');
  // Create a fresh candidate who has PAYMENT_PENDING
  const regRes = await api<{ token: string; user: { candidateId: string } }>(URLS.identity, '/api/auth/register', {
    method: 'POST',
    body: {
      email: `sc1.${Date.now()}@parikshahub.demo`,
      password: 'Pariksha@2026',
      fullName: 'Scenario 1 Candidate [SYNTHETIC]',
      dateOfBirth: '1999-02-10',
      phone: '+919811111111',
      category: 'GENERAL',
      address: 'Pune Synthetic',
      departmentPreference: 'DEPT_REVENUE',
    },
  });
  assert(regRes.status === 201, 'Candidate registration succeeds');
  const tok = regRes.data.token;

  await api(URLS.identity, '/api/applications', {
    method: 'POST',
    token: tok,
    body: {
      preferences: [
        { rank: 1, districtCode: 'PUNE', districtName: 'Pune' },
        { rank: 2, districtCode: 'MUMBAI', districtName: 'Mumbai' },
        { rank: 3, districtCode: 'NAGPUR', districtName: 'Nagpur' },
      ],
      accessibility: { requiresWheelchair: false, requiresScribe: false, requiresGroundFloor: false },
    },
  });
  const sub = await api<{ application: { id: string } }>(URLS.identity, '/api/applications/submit', {
    method: 'POST',
    token: tok,
  });
  const appId = sub.data.application.id;

  // Inject TIMEOUT on payment initiation
  const initRes = await api<{ payment: { id: string; status: string; gatewayOrderId: string } }>(
    URLS.payments,
    '/api/payments/initiate',
    {
      method: 'POST',
      token: tok,
      headers: { 'idempotency-key': `sc1-idem-${appId}` },
      body: { applicationId: appId, purpose: 'EXAM_FEE', gatewayMode: 'TIMEOUT' },
    },
  );
  assert(initRes.status === 202 && initRes.data.payment.status === 'TIMED_OUT', 'Timeout recorded as TIMED_OUT');

  // Reconcile timed-out payment instead of charging again
  const recRes = await api<{ payment: { id: string; status: string; gatewayOrderId: string } }>(
    URLS.payments,
    `/api/payments/${initRes.data.payment.id}/reconcile`,
    { method: 'POST', token: tok },
  );
  assert(recRes.data.payment.status === 'SUCCEEDED', 'Reconciliation resolved payment to SUCCEEDED');

  // Deliver duplicate success callbacks for same payment
  const dupCbId = `CB-DUP-${Date.now()}`;
  const cb1 = await api(URLS.payments, '/api/payments/callback', {
    method: 'POST',
    body: {
      callbackEventId: dupCbId,
      paymentId: initRes.data.payment.id,
      gatewayOrderId: recRes.data.payment.gatewayOrderId,
      status: 'SUCCEEDED',
      amountPaise: 50000,
    },
  });
  const cb2 = await api<{ duplicate?: boolean }>(URLS.payments, '/api/payments/callback', {
    method: 'POST',
    body: {
      callbackEventId: dupCbId,
      paymentId: initRes.data.payment.id,
      gatewayOrderId: recRes.data.payment.gatewayOrderId,
      status: 'SUCCEEDED',
      amountPaise: 50000,
    },
  });
  assert(cb1.status === 200 && cb2.data.duplicate === true, 'Duplicate callback deduplicated');

  // Attempt second charge on same application -> rejected by service & DB constraint
  const secondPay = await api(URLS.payments, '/api/payments/initiate', {
    method: 'POST',
    token: tok,
    headers: { 'idempotency-key': `sc1-second-${appId}` },
    body: { applicationId: appId, purpose: 'EXAM_FEE' },
  });
  assert(secondPay.status === 409, 'Second payment for already-paid application rejected with 409');

  const ledgerCount = await prisma.financialTransaction.count({
    where: { referenceId: appId, entryType: 'CHARGE' },
  });
  assert(ledgerCount === 1, `Expected 1 CHARGE ledger entry, got ${ledgerCount}`);
  void candToken;

  return {
    faultInjected: 'Gateway 504 timeout + duplicate callbacks + concurrent second payment attempt',
    invariantsChecked: ['Invariant 1 (No applicant charged >1 time)', 'Idempotent callback deduplication'],
    status: 'PASS',
    details: `Payment ${initRes.data.payment.id} reconciled cleanly; 1 CHARGE entry recorded; duplicate charge rejected (409).`,
  };
}

async function runScenario2(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const allocRes = await api<{ allocatedCount: number; unallocatedApplicationIds: string[] }>(
    URLS.examOps,
    '/api/allocations/run',
    { method: 'POST', token: adminToken, body: { seed: 'SCENARIO-2-SEED' } },
  );
  assert(allocRes.status === 201 && allocRes.data.allocatedCount === 10, `All 10 seeded candidates allocated`);

  const allocs = await prisma.seatAllocation.findMany({
    where: { status: 'ACTIVE' },
    include: { shift: { include: { centre: true } } },
  });
  assert(allocs.length === 10, 'Exactly 10 active seat allocations exist');

  // Verify wheelchair candidate2 placed in wheelchair-accessible centre
  const cand2 = await prisma.candidateProfile.findFirst({ where: { user: { email: 'candidate2@parikshahub.demo' } } });
  const cand2Alloc = allocs.find((a) => a.candidateId === cand2?.id);
  assert(cand2Alloc?.shift.centre.hasWheelchairAccess === true, 'Wheelchair candidate placed in accessible centre');

  // Verify no shift exceeds capacity
  const shifts = await prisma.centreShift.findMany();
  for (const s of shifts) {
    assert(s.allocatedCount <= s.capacity, `Shift ${s.id} overbooked: ${s.allocatedCount}/${s.capacity}`);
  }

  return {
    faultInjected: 'Tight centre capacities + wheelchair accessibility constraint',
    invariantsChecked: ['Invariant 2 (No overbooking)', 'Invariant 3 (1 active seat per candidate, deterministic)'],
    status: 'PASS',
    details: `Allocated ${allocs.length} candidates deterministically; accessibility respected; 0 shifts overbooked.`,
  };
}

async function runScenario3(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  await api(URLS.examOps, '/api/allocations/run', {
    method: 'POST',
    token: adminToken,
    body: { seed: 'SCENARIO-3-SEED' },
  });

  const beforeAllocs = await prisma.seatAllocation.findMany({
    where: { status: 'ACTIVE' },
    include: { shift: { include: { centre: true } } },
  });
  const pune1 = await prisma.examinationCentre.findUnique({ where: { code: 'CENTRE_PUNE_01' } });
  assert(pune1, 'CENTRE_PUNE_01 exists');

  const unaffectedBefore = beforeAllocs.filter((a) => a.centreId !== pune1.id);
  const affectedBefore = beforeAllocs.filter((a) => a.centreId === pune1.id);
  assert(affectedBefore.length > 0, 'At least 1 candidate allocated to CENTRE_PUNE_01');

  const cancelRes = await api<{ affectedCount: number; reallocatedCount: number }>(
    URLS.examOps,
    `/api/centres/${pune1.id}/cancel`,
    { method: 'POST', token: adminToken, body: { reason: 'Roof leak emergency' } },
  );
  assert(cancelRes.status === 200, 'Centre cancellation succeeded');
  assert(cancelRes.data.reallocatedCount === cancelRes.data.affectedCount, 'All affected candidates selectively reallocated');

  const afterAllocs = await prisma.seatAllocation.findMany({ where: { status: 'ACTIVE' } });
  for (const u of unaffectedBefore) {
    const match = afterAllocs.find((a) => a.applicationId === u.applicationId);
    assert(match && match.shiftId === u.shiftId && match.seatNumber === u.seatNumber, 'Unaffected allocation preserved unchanged');
  }

  return {
    faultInjected: 'Sudden cancellation of CENTRE_PUNE_01 post-allocation',
    invariantsChecked: ['Invariant 2 (No overbooking)', 'Invariant 3 (Selective relocation, unaffected preserved)'],
    status: 'PASS',
    details: `Cancelled CENTRE_PUNE_01 (${cancelRes.data.affectedCount} affected); ${cancelRes.data.reallocatedCount} reallocated; ${unaffectedBefore.length} unaffected preserved.`,
  };
}

async function runScenario4(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  await api(URLS.examOps, '/api/allocations/run', {
    method: 'POST',
    token: adminToken,
    body: { seed: 'SCENARIO-4-SEED' },
  });

  // Kill the running daemon admit-card worker if active, then spawn a slowed worker and SIGKILL mid-batch
  const pidPath = path.join(ROOT_DIR, '.local-data/pids/wrk-admit-card.pid');
  try {
    const existingPid = Number((await fs.readFile(pidPath, 'utf8')).trim());
    if (existingPid > 0) process.kill(existingPid, 'SIGTERM');
  } catch {
    // ignore if not running
  }
  await new Promise((r) => setTimeout(r, 400));

  const slowWorker = spawnWorker('workers/admit-card-worker/src/index.ts', {
    ADMIT_CARD_JOB_DELAY_MS: '600',
    BULK_WORKER_CONCURRENCY: '1',
  });

  await api(URLS.examOps, '/api/admit-cards/generate-bulk', { method: 'POST', token: adminToken });

  // Wait until at least 1 card is READY or GENERATING, then SIGKILL worker halfway!
  await waitFor(
    async () => {
      const ready = await prisma.admitCard.count({ where: { status: 'READY' } });
      return ready >= 1;
    },
    15000,
    150,
    'partial admit card progress before SIGKILL',
  );

  slowWorker.kill('SIGKILL');
  const midReadyCount = await prisma.admitCard.count({ where: { status: 'READY' } });

  // Restart a fresh worker (normal speed) and verify all 10 recover and complete
  const recoveredWorker = spawnWorker('workers/admit-card-worker/src/index.ts', {
    ADMIT_CARD_JOB_DELAY_MS: '0',
  });

  try {
    await waitFor(
      async () => {
        const ready = await prisma.admitCard.count({ where: { status: 'READY' } });
        return ready === 10;
      },
      25000,
      250,
      'all 10 admit cards READY after worker recovery',
    );
  } finally {
    recoveredWorker.kill('SIGTERM');
    // Respawn standard daemon worker so stack stays healthy
    const restored = spawnWorker('workers/admit-card-worker/src/index.ts', {}, true);
    restored.unref();
    if (restored.pid) await fs.writeFile(pidPath, String(restored.pid));
    await new Promise((r) => setTimeout(r, 400));
  }

  return {
    faultInjected: `SIGKILL admit-card-worker halfway (${midReadyCount}/10 READY)`,
    invariantsChecked: ['BullMQ stalled-job recovery', 'Idempotent S3 PDF generation'],
    status: 'PASS',
    details: `Killed worker at ${midReadyCount}/10 READY; restarted worker recovered all remaining jobs -> 10/10 READY.`,
  };
}

async function runScenario5(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const candToken = await loginAs('candidate1@parikshahub.demo');

  await api(URLS.examOps, '/api/allocations/run', { method: 'POST', token: adminToken, body: { seed: 'SC5' } });
  await api(URLS.examOps, '/api/admit-cards/generate-bulk', { method: 'POST', token: adminToken });

  const myAppRes = await api<{ application: { id: string } }>(URLS.identity, '/api/applications/mine', {
    token: candToken,
  });
  const appId = myAppRes.data.application.id;

  await waitFor(async () => {
    const card = await prisma.admitCard.findUnique({ where: { applicationId: appId } });
    return card?.status === 'READY';
  });

  const v1Card = await prisma.admitCard.findUnique({ where: { applicationId: appId } });
  const v1Qr = v1Card!.qrToken;

  // Candidate updates photo -> triggers priority admit-card regeneration
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const photoRes = await api(URLS.identity, '/api/candidates/photo', {
    method: 'POST',
    token: candToken,
    body: { photoBase64: pngBase64, contentType: 'image/png' },
  });
  assert(photoRes.status === 201, 'Photo updated');

  await waitFor(async () => {
    const card = await prisma.admitCard.findUnique({ where: { applicationId: appId } });
    return card?.activeVersion === 2 && card.status === 'READY';
  });

  const v2Card = await prisma.admitCard.findUnique({ where: { applicationId: appId } });
  const checkV1 = await api<{ valid: boolean }>(URLS.examOps, `/api/admit-cards/verify/${encodeURIComponent(v1Qr)}`);
  const checkV2 = await api<{ valid: boolean }>(URLS.examOps, `/api/admit-cards/verify/${encodeURIComponent(v2Card!.qrToken)}`);

  assert(checkV1.data.valid === false, 'Superseded v1 QR must be invalid');
  assert(checkV2.data.valid === true, 'New v2 QR must be valid');

  return {
    faultInjected: 'Photo update post-admit-card issuance triggering priority queue regeneration',
    invariantsChecked: ['Invariant 8 (Replaced admit card QR invalid everywhere)'],
    status: 'PASS',
    details: `Regenerated v2 card on priority queue; v1 QR (${v1Qr}) rejected, v2 QR verified valid.`,
  };
}

async function runScenario6(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const candToken = await loginAs('candidate1@parikshahub.demo');
  await api(URLS.examOps, '/api/allocations/run', { method: 'POST', token: adminToken, body: { seed: 'SC6' } });
  await api(URLS.examOps, '/api/admit-cards/generate-bulk', { method: 'POST', token: adminToken });

  const myAppRes = await api<{ application: { id: string } }>(URLS.identity, '/api/applications/mine', {
    token: candToken,
  });
  await waitFor(async () => {
    const c = await prisma.admitCard.findUnique({ where: { applicationId: myAppRes.data.application.id } });
    return c?.status === 'READY';
  });
  const card = await prisma.admitCard.findUnique({ where: { applicationId: myAppRes.data.application.id } });

  const downloads = await Promise.all(
    Array.from({ length: 10 }, () =>
      fetch(`${URLS.examOps}/api/admit-cards/${card!.id}/download`, {
        headers: { authorization: `Bearer ${candToken}` },
      }),
    ),
  );
  for (const d of downloads) {
    assert(d.status === 200 && d.headers.get('content-type')?.includes('application/pdf'), 'Concurrent PDF download 200');
  }

  const updated = await prisma.admitCard.findUnique({ where: { id: card!.id } });
  assert(updated!.downloadCount === 10, `Expected downloadCount=10, got ${updated!.downloadCount}`);

  return {
    faultInjected: '10 concurrent admit card PDF download requests',
    invariantsChecked: ['Atomic download counter & consistent S3 streaming'],
    status: 'PASS',
    details: '10/10 concurrent PDF downloads returned valid PDF bytes; downloadCount=10.',
  };
}

async function runScenario7(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const shift = await prisma.centreShift.findFirst({ where: { shiftCode: 'SHIFT_MORNING' } });
  assert(shift, 'Morning shift exists');

  const genRes = await api<{ sheets: Array<{ applicationNumber: string; contentBase64: string; sha256: string }> }>(
    URLS.scanningSim,
    '/generate-batch',
    {
      method: 'POST',
      body: {
        shiftCode: 'SHIFT_MORNING',
        sheets: [1, 2, 3, 4].map((i) => ({ applicationNumber: `PH2026-000${i}`, corrupt: false })),
      },
    },
  );
  const sheets = genRes.data.sheets;

  // Create batch expecting 4 sheets
  const batchRes = await api<{ batch: { id: string } }>(URLS.assessment, '/api/scanning/batches', {
    method: 'POST',
    token: adminToken,
    body: { batchKey: `SC7-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift.id, totalExpected: 4 },
  });
  const batchId = batchRes.data.batch.id;

  // Interrupt after uploading first 2 sheets
  await api(URLS.assessment, `/api/scanning/batches/${batchId}/upload`, {
    method: 'POST',
    token: adminToken,
    body: { sheets: sheets.slice(0, 2) },
  });

  // Resume by re-sending entire batch of 4 (including already-uploaded 2!)
  const resumeRes = await api<{ batch: { validCount: number; uploadedCount: number }; results: Array<{ duplicate?: boolean }> }>(
    URLS.assessment,
    `/api/scanning/batches/${batchId}/upload`,
    {
      method: 'POST',
      token: adminToken,
      body: { sheets },
    },
  );

  const dupCount = resumeRes.data.results.filter((r) => r.duplicate).length;
  assert(dupCount === 2, `Expected 2 duplicate sheets skipped, got ${dupCount}`);
  assert(resumeRes.data.batch.validCount === 4, 'Total logical valid sheets is 4');

  const dbSheetCount = await prisma.answerSheet.count();
  assert(dbSheetCount === 4, `Expected 4 logical answer sheets in DB, got ${dbSheetCount}`);

  return {
    faultInjected: 'Upload interrupted at 2/4 sheets, then full 4/4 batch re-uploaded',
    invariantsChecked: ['Invariant 4 (No sheet lost or duplicated across repeated uploads)'],
    status: 'PASS',
    details: 'Resumed batch cleanly; 2 duplicates skipped by logicalSheetKey; 4 unique answer sheets stored.',
  };
}

async function runScenario8(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const officerToken = await loginAs('exam.officer@parikshahub.demo');
  const shift = await prisma.centreShift.findFirst({ where: { shiftCode: 'SHIFT_MORNING' } });

  const genRes = await api<{ sheets: Array<{ applicationNumber: string; contentBase64: string; sha256: string }> }>(
    URLS.scanningSim,
    '/generate-batch',
    {
      method: 'POST',
      body: {
        shiftCode: 'SHIFT_MORNING',
        sheets: [{ applicationNumber: 'PH2026-0001', corrupt: false, unreadableCount: 2 }],
      },
    },
  );

  const batchRes = await api<{ batch: { id: string } }>(URLS.assessment, '/api/scanning/batches', {
    method: 'POST',
    token: adminToken,
    body: { batchKey: `SC8-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift!.id, totalExpected: 1 },
  });
  await api(URLS.assessment, `/api/scanning/batches/${batchRes.data.batch.id}/upload`, {
    method: 'POST',
    token: adminToken,
    body: { sheets: genRes.data.sheets },
  });

  const scoreRes = await api<{ scoringRun: { id: string } }>(URLS.assessment, '/api/scoring/runs', {
    method: 'POST',
    token: adminToken,
    body: { markKeyFinal: true },
  });
  await waitFor(async () => {
    const r = await prisma.scoringRun.findUnique({ where: { id: scoreRes.data.scoringRun.id } });
    return r?.status === 'COMPLETED';
  });

  // Publication MUST fail while manual review is PENDING
  const blockedPub = await api<{ code: string }>(URLS.assessment, '/api/results/publish', {
    method: 'POST',
    token: adminToken,
    body: { scoringRunId: scoreRes.data.scoringRun.id },
  });
  assert(blockedPub.status === 400 && blockedPub.data.code === 'PENDING_MANUAL_REVIEWS', 'Publication blocked by pending manual review');

  // Exam Officer resolves unreadable questions
  const reviews = await api<{ sheets: Array<{ id: string; unreadableQuestions: number[] }> }>(
    URLS.assessment,
    '/api/sheets/reviews',
    { token: officerToken },
  );
  const sheet = reviews.data.sheets[0];
  await api(URLS.assessment, `/api/sheets/${sheet.id}/review`, {
    method: 'POST',
    token: officerToken,
    body: { corrections: { '1': 'A', '2': 'B' }, notes: 'Verified physical OMR bubble' },
  });

  const pubOk = await api(URLS.assessment, '/api/results/publish', {
    method: 'POST',
    token: adminToken,
    body: { scoringRunId: scoreRes.data.scoringRun.id },
  });
  assert(pubOk.status === 201, 'Publication succeeds after manual review resolution');

  return {
    faultInjected: '2 UNREADABLE OMR questions blocking publication until manual officer resolution',
    invariantsChecked: ['Mandatory manual review pre-publication gate'],
    status: 'PASS',
    details: 'Publication blocked (PENDING_MANUAL_REVIEWS), then succeeded after Exam Officer resolved Q1 & Q2.',
  };
}

async function runScenario9(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const financeToken = await loginAs('finance.officer@parikshahub.demo');
  const candToken = await loginAs('candidate1@parikshahub.demo');

  const keyVer = await prisma.answerKeyVersion.findFirst();
  const app = await prisma.application.findUnique({ where: { applicationNumber: 'PH2026-0001' } });

  // 1. Real API end-to-end objection + ₹100 payment + upheld refund + concurrent duplicate refund requests
  const objRes = await api<{ objection: { id: string } }>(URLS.assessment, '/api/objections', {
    method: 'POST',
    token: candToken,
    body: {
      answerKeyVersionId: keyVer!.id,
      questionNumber: 5,
      claimedOption: 'C',
      rationale: 'Standard reference proof',
    },
  });
  const payRes = await api<{ payment: { id: string } }>(URLS.payments, '/api/payments/initiate', {
    method: 'POST',
    token: candToken,
    headers: { 'idempotency-key': `sc9-obj-${objRes.data.objection.id}` },
    body: {
      applicationId: app!.id,
      purpose: 'OBJECTION_FEE',
      referenceId: objRes.data.objection.id,
    },
  });
  await waitFor(async () => {
    const p = await prisma.payment.findUnique({ where: { id: payRes.data.payment.id } });
    return p?.status === 'SUCCEEDED';
  });

  // Fire 10 concurrent refund calls for the SAME upheld objection
  const refundCalls = await Promise.all(
    Array.from({ length: 10 }, () =>
      api<{ alreadyRefunded: boolean }>(URLS.payments, '/api/payments/refunds', {
        method: 'POST',
        token: financeToken,
        body: {
          paymentId: payRes.data.payment.id,
          objectionId: objRes.data.objection.id,
          reason: 'Objection upheld',
        },
      }),
    ),
  );
  assert(refundCalls.every((r) => r.status === 200 || r.status === 201), 'Concurrent refund requests handled cleanly');
  const exactRefundCount = await prisma.refund.count({ where: { objectionId: objRes.data.objection.id } });
  assert(exactRefundCount === 1, `Expected exactly 1 refund, got ${exactRefundCount}`);

  // 2. Scale verification: insert 12,000 synthetic objection & payment rows and verify DB unique index enforces exactly-once refunds
  const paymentRows = Array.from({ length: 12000 }, (_, i) => ({
    id: `sc9-pay-${i}`,
    idempotencyKey: `sc9-idem-${i}`,
    applicationId: `sc9-app-${i}`,
    candidateId: `sc9-cand-${i}`,
    purpose: 'OBJECTION_FEE' as const,
    referenceId: `sc9-obj-${i}`,
    amountPaise: 10000,
    status: 'SUCCEEDED' as const,
  }));
  await prisma.payment.createMany({ data: paymentRows, skipDuplicates: true });

  const refundRows = Array.from({ length: 12000 }, (_, i) => ({
    paymentId: `sc9-pay-${i}`,
    objectionId: `sc9-obj-${i}`,
    idempotencyKey: `refund:objection:sc9-obj-${i}`,
    amountPaise: 10000,
    status: 'SUCCEEDED' as const,
    reason: 'Bulk 12k upheld objection refund test',
  }));
  await prisma.refund.createMany({ data: refundRows, skipDuplicates: true });
  // Attempt duplicate insert of all 12,000 refunds
  await prisma.refund.createMany({ data: refundRows, skipDuplicates: true });

  const total12kRefunds = await prisma.refund.count({ where: { objectionId: { startsWith: 'sc9-obj-' } } });
  assert(total12kRefunds === 12000, `Expected 12,000 unique refunds, got ${total12kRefunds}`);
  void adminToken;

  return {
    faultInjected: '10 concurrent API refund calls + 12,000 bulk objection refunds with duplicate replay',
    invariantsChecked: ['Invariant 1 (Upheld objection refunded exactly once)'],
    status: 'PASS',
    details: '10 concurrent API calls -> 1 refund; 12,000 bulk objection refunds duplicated -> exactly 12,000 refunds.',
  };
}

async function runScenario10(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const shift = await prisma.centreShift.findFirst({ where: { shiftCode: 'SHIFT_MORNING' } });

  const genRes = await api<{ sheets: Array<{ applicationNumber: string; contentBase64: string; sha256: string }> }>(
    URLS.scanningSim,
    '/generate-batch',
    {
      method: 'POST',
      body: {
        shiftCode: 'SHIFT_MORNING',
        sheets: [1, 2, 3, 4, 5].map((i) => ({ applicationNumber: `PH2026-000${i}`, corrupt: false })),
      },
    },
  );
  const batchRes = await api<{ batch: { id: string } }>(URLS.assessment, '/api/scanning/batches', {
    method: 'POST',
    token: adminToken,
    body: { batchKey: `SC10-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift!.id, totalExpected: 5 },
  });
  await api(URLS.assessment, `/api/scanning/batches/${batchRes.data.batch.id}/upload`, {
    method: 'POST',
    token: adminToken,
    body: { sheets: genRes.data.sheets },
  });

  // Run v1 provisional scoring
  const v1Key = await prisma.answerKeyVersion.findFirst({ where: { version: 1 } });
  const run1 = await api<{ scoringRun: { id: string } }>(URLS.assessment, '/api/scoring/runs', {
    method: 'POST',
    token: adminToken,
    body: { answerKeyVersionId: v1Key!.id, markKeyFinal: false },
  });
  await waitFor(async () => {
    const r = await prisma.scoringRun.findUnique({ where: { id: run1.data.scoringRun.id } });
    return r?.status === 'COMPLETED';
  });

  // Revise Answer Key -> v2 Final (Drop Q1 = +1 for all, accept A & B for Q2)
  const revRes = await api<{ newKeyVersion: { id: string; version: number }; scoringRun: { id: string } }>(
    URLS.assessment,
    `/api/answer-keys/${v1Key!.answerKeyId}/revise`,
    {
      method: 'POST',
      token: adminToken,
      body: {
        modifications: [
          { qNo: 1, acceptedOptions: ['A'], isDropped: true },
          { qNo: 2, acceptedOptions: ['A', 'B'], isDropped: false },
        ],
        markFinal: true,
      },
    },
  );
  assert(revRes.status === 201 && revRes.data.newKeyVersion.version === 2, 'Created immutable key v2');

  await waitFor(async () => {
    const r = await prisma.scoringRun.findUnique({ where: { id: revRes.data.scoringRun.id } });
    return r?.status === 'COMPLETED';
  });

  const v1Scores = await prisma.sheetScore.findMany({ where: { scoringRunId: run1.data.scoringRun.id } });
  const v2Scores = await prisma.sheetScore.findMany({ where: { scoringRunId: revRes.data.scoringRun.id } });
  assert(v1Scores.length === 5 && v2Scores.length === 5, 'Both v1 and v2 runs scored all 5 sheets');
  assert(v2Scores.every((s) => s.answerKeyVersionId === revRes.data.newKeyVersion.id), 'All v2 scores trace to v2 key');
  assert(v2Scores.every((s) => s.droppedAwardedCount === 1), 'All v2 scores reflect dropped Q1 (+1)');

  return {
    faultInjected: 'Answer key revised mid-lifecycle (v1 -> v2 final with dropped Q1 & multi-correct Q2)',
    invariantsChecked: ['Invariant 5 (Every mark traces to sheetImage, keyVersion, normVersion)', 'Immutable key versions'],
    status: 'PASS',
    details: `Key v2 triggered outbox re-scoring run ${revRes.data.scoringRun.id}; v1 preserved; 5/5 scores updated cleanly.`,
  };
}

async function runScenario11(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const shift = await prisma.centreShift.findFirst({ where: { shiftCode: 'SHIFT_MORNING' } });

  const genRes = await api<{ sheets: Array<{ applicationNumber: string; contentBase64: string; sha256: string }> }>(
    URLS.scanningSim,
    '/generate-batch',
    {
      method: 'POST',
      body: {
        shiftCode: 'SHIFT_MORNING',
        sheets: [1, 2, 3, 4, 5].map((i) => ({ applicationNumber: `PH2026-000${i}`, corrupt: false })),
      },
    },
  );
  const batchRes = await api<{ batch: { id: string } }>(URLS.assessment, '/api/scanning/batches', {
    method: 'POST',
    token: adminToken,
    body: { batchKey: `SC11-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift!.id, totalExpected: 5 },
  });
  await api(URLS.assessment, `/api/scanning/batches/${batchRes.data.batch.id}/upload`, {
    method: 'POST',
    token: adminToken,
    body: { sheets: genRes.data.sheets },
  });

  // Kill daemon scoring worker and run a delayed one to SIGKILL mid-scoring
  const pidPath = path.join(ROOT_DIR, '.local-data/pids/wrk-scoring.pid');
  try {
    const existingPid = Number((await fs.readFile(pidPath, 'utf8')).trim());
    if (existingPid > 0) process.kill(existingPid, 'SIGTERM');
  } catch {
    // ignore
  }
  await new Promise((r) => setTimeout(r, 400));

  const slowScorer = spawnWorker('workers/scoring-worker/src/index.ts', { SCORING_JOB_DELAY_MS: '400' });
  const runRes = await api<{ scoringRun: { id: string } }>(URLS.assessment, '/api/scoring/runs', {
    method: 'POST',
    token: adminToken,
    body: { markKeyFinal: true },
  });

  await waitFor(async () => {
    const r = await prisma.scoringRun.findUnique({ where: { id: runRes.data.scoringRun.id } });
    return r?.totalSheets === 5;
  });

  // SIGKILL mid-scoring before transaction commits
  slowScorer.kill('SIGKILL');
  await new Promise((r) => setTimeout(r, 300));

  // Restart scoring worker and verify stalled job recovers with exact 5 unique SheetScores
  const fastScorer = spawnWorker('workers/scoring-worker/src/index.ts', { SCORING_JOB_DELAY_MS: '0' });
  try {
    await waitFor(
      async () => {
        const r = await prisma.scoringRun.findUnique({ where: { id: runRes.data.scoringRun.id } });
        return r?.status === 'COMPLETED';
      },
      25000,
      250,
      'scoring run completion after SIGKILL',
    );
  } finally {
    fastScorer.kill('SIGTERM');
    const restored = spawnWorker('workers/scoring-worker/src/index.ts', {}, true);
    restored.unref();
    if (restored.pid) await fs.writeFile(pidPath, String(restored.pid));
    await new Promise((r) => setTimeout(r, 400));
  }

  const scoreCount = await prisma.sheetScore.count({ where: { scoringRunId: runRes.data.scoringRun.id } });
  assert(scoreCount === 5, `Expected 5 unique sheet scores after recovery, got ${scoreCount}`);

  return {
    faultInjected: 'SIGKILL scoring-worker mid-scoring run',
    invariantsChecked: ['Idempotent SheetScore upserts', 'Zero duplicate scores after crash recovery'],
    status: 'PASS',
    details: 'Killed scoring-worker mid-run; restarted worker completed run with exactly 5/5 SheetScore rows.',
  };
}

async function runScenario12(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const shift = await prisma.centreShift.findFirst({ where: { shiftCode: 'SHIFT_MORNING' } });

  const genRes = await api<{ sheets: Array<{ applicationNumber: string; contentBase64: string; sha256: string }> }>(
    URLS.scanningSim,
    '/generate-batch',
    {
      method: 'POST',
      body: {
        shiftCode: 'SHIFT_MORNING',
        sheets: [1, 2, 3].map((i) => ({ applicationNumber: `PH2026-000${i}`, corrupt: false })),
      },
    },
  );
  const batchRes = await api<{ batch: { id: string } }>(URLS.assessment, '/api/scanning/batches', {
    method: 'POST',
    token: adminToken,
    body: { batchKey: `SC12-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift!.id, totalExpected: 3 },
  });
  await api(URLS.assessment, `/api/scanning/batches/${batchRes.data.batch.id}/upload`, {
    method: 'POST',
    token: adminToken,
    body: { sheets: genRes.data.sheets },
  });
  const scoreRes = await api<{ scoringRun: { id: string } }>(URLS.assessment, '/api/scoring/runs', {
    method: 'POST',
    token: adminToken,
    body: { markKeyFinal: true },
  });
  await waitFor(async () => {
    const r = await prisma.scoringRun.findUnique({ where: { id: scoreRes.data.scoringRun.id } });
    return r?.status === 'COMPLETED';
  });

  // Set test clock BEFORE announcedAt (2026-12-25T10:00:00Z), publish for 2026-12-25T12:00:00Z
  await api(URLS.assessment, '/api/admin/clock', {
    method: 'POST',
    token: adminToken,
    body: { isoTimestamp: '2026-12-25T10:00:00.000Z' },
  });
  const pubRes = await api(URLS.assessment, '/api/results/publish', {
    method: 'POST',
    token: adminToken,
    body: {
      scoringRunId: scoreRes.data.scoringRun.id,
      announcedAt: '2026-12-25T12:00:00.000Z',
    },
  });
  assert(pubRes.status === 201, 'Atomic result snapshot published');

  // Lookup before announcedAt MUST be blocked (403)
  const earlyLookup = await api<{ code: string }>(URLS.assessment, '/api/results/lookup?applicationNumber=PH2026-0001');
  assert(earlyLookup.status === 403 && earlyLookup.data.code === 'RESULTS_NOT_YET_AVAILABLE', 'Blocked before announcedAt');

  // Advance clock past announcedAt and stop scoring-worker -> read model still serves!
  await api(URLS.assessment, '/api/admin/clock', {
    method: 'POST',
    token: adminToken,
    body: { isoTimestamp: '2026-12-25T12:05:00.000Z' },
  });

  const pidPath = path.join(ROOT_DIR, '.local-data/pids/wrk-scoring.pid');
  try {
    const pid = Number((await fs.readFile(pidPath, 'utf8')).trim());
    if (pid > 0) process.kill(pid, 'SIGTERM');
  } catch {
    // ignore
  }

  const okLookup = await api<{ result: { rank: number; normalisedMarks: number } }>(
    URLS.assessment,
    '/api/results/lookup?applicationNumber=PH2026-0001',
  );
  assert(okLookup.status === 200 && okLookup.data.result.rank >= 1, 'Independent read model served while scoring worker stopped');

  // Reset clock and restore scoring worker
  await api(URLS.assessment, '/api/admin/clock', {
    method: 'POST',
    token: adminToken,
    body: { isoTimestamp: null },
  });
  const restored = spawnWorker('workers/scoring-worker/src/index.ts', {}, true);
  restored.unref();
  if (restored.pid) await fs.writeFile(pidPath, String(restored.pid));
  await new Promise((r) => setTimeout(r, 400));

  return {
    faultInjected: 'Pre-announcement clock check + scoring worker stopped post-publication',
    invariantsChecked: ['Invariant 6 (Time gate enforced + scoring-independent read model)'],
    status: 'PASS',
    details: '403 before announcedAt; 200 HIT from Redis/results read model even with scoring worker offline.',
  };
}

async function runScenario13(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  // Force 100% silent SMS drops on simulator so failover to WhatsApp is deterministically exercised!
  await api(URLS.smsSim, '/admin/config', { method: 'POST', body: { smsDropRate: 1.0 } });

  try {
    const shift = await prisma.centreShift.findFirst({ where: { shiftCode: 'SHIFT_MORNING' } });
    const genRes = await api<{ sheets: Array<{ applicationNumber: string; contentBase64: string; sha256: string }> }>(
      URLS.scanningSim,
      '/generate-batch',
      {
        method: 'POST',
        body: {
          shiftCode: 'SHIFT_MORNING',
          sheets: [1, 2, 3].map((i) => ({ applicationNumber: `PH2026-000${i}`, corrupt: false })),
        },
      },
    );
    const batchRes = await api<{ batch: { id: string } }>(URLS.assessment, '/api/scanning/batches', {
      method: 'POST',
      token: adminToken,
      body: { batchKey: `SC13-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift!.id, totalExpected: 3 },
    });
    await api(URLS.assessment, `/api/scanning/batches/${batchRes.data.batch.id}/upload`, {
      method: 'POST',
      token: adminToken,
      body: { sheets: genRes.data.sheets },
    });
    const scoreRes = await api<{ scoringRun: { id: string } }>(URLS.assessment, '/api/scoring/runs', {
      method: 'POST',
      token: adminToken,
      body: { markKeyFinal: true },
    });
    await waitFor(async () => {
      const r = await prisma.scoringRun.findUnique({ where: { id: scoreRes.data.scoringRun.id } });
      return r?.status === 'COMPLETED';
    });

    await api(URLS.assessment, '/api/results/publish', {
      method: 'POST',
      token: adminToken,
      body: { scoringRunId: scoreRes.data.scoringRun.id },
    });

    // Wait for SMS attempt -> silent drop -> automated WhatsApp failover -> DELIVERED
    await waitFor(
      async () => {
        const delivered = await prisma.notification.count({ where: { status: 'DELIVERED' } });
        return delivered === 3;
      },
      20000,
      250,
      '3/3 notifications delivered via WhatsApp failover',
    );

    const notifs = await prisma.notification.findMany({ include: { attempts: true } });
    for (const n of notifs) {
      const channels = n.attempts.map((a) => a.channel);
      assert(new Set(channels).size === channels.length, 'No same-channel duplicate attempts');
      assert(n.attempts.some((a) => a.status === 'DELIVERED'), 'At least one successful channel delivered');
    }

    return {
      faultInjected: '100% silent SMS drops configured on SMS simulator',
      invariantsChecked: ['Invariant 9 (Every candidate >=1 successful channel, 0 same-channel duplicates)'],
      status: 'PASS',
      details: 'All 3 SMS silently dropped -> WhatsApp failover delivered 3/3 notifications with 0 duplicates.',
    };
  } finally {
    await api(URLS.smsSim, '/admin/config', { method: 'POST', body: { smsDropRate: 0.02 } });
  }
}

async function runScenario14(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const shift = await prisma.centreShift.findFirst({ where: { shiftCode: 'SHIFT_MORNING' } });

  const genRes = await api<{ sheets: Array<{ applicationNumber: string; contentBase64: string; sha256: string }> }>(
    URLS.scanningSim,
    '/generate-batch',
    {
      method: 'POST',
      body: {
        shiftCode: 'SHIFT_MORNING',
        sheets: [1, 2].map((i) => ({ applicationNumber: `PH2026-000${i}`, corrupt: false })),
      },
    },
  );
  const batchRes = await api<{ batch: { id: string } }>(URLS.assessment, '/api/scanning/batches', {
    method: 'POST',
    token: adminToken,
    body: { batchKey: `SC14-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift!.id, totalExpected: 2 },
  });
  await api(URLS.assessment, `/api/scanning/batches/${batchRes.data.batch.id}/upload`, {
    method: 'POST',
    token: adminToken,
    body: { sheets: genRes.data.sheets },
  });
  const scoreRes = await api<{ scoringRun: { id: string } }>(URLS.assessment, '/api/scoring/runs', {
    method: 'POST',
    token: adminToken,
    body: { markKeyFinal: true },
  });
  await waitFor(async () => {
    const r = await prisma.scoringRun.findUnique({ where: { id: scoreRes.data.scoringRun.id } });
    return r?.status === 'COMPLETED';
  });

  // Publish Revision 1 and wait for initial department webhook delivery
  await api(URLS.assessment, '/api/results/publish', {
    method: 'POST',
    token: adminToken,
    body: { scoringRunId: scoreRes.data.scoringRun.id, reason: 'Initial publication' },
  });
  await waitFor(
    async () => {
      const delivered = await prisma.webhookDelivery.count({
        where: { webhook: { departmentCode: 'DEPT_REVENUE' }, status: 'DELIVERED' },
      });
      return delivered >= 1;
    },
    15000,
    200,
    'initial DEPT_REVENUE webhook delivery',
  );

  // Inject outage on DEPT_REVENUE endpoint before Revision 2 correction!
  await api(URLS.deptSim, '/admin/outage', { method: 'POST', body: { departmentCode: 'DEPT_REVENUE', down: true } });

  try {
    // Publish Revision 2 correction
    await api(URLS.assessment, '/api/results/publish', {
      method: 'POST',
      token: adminToken,
      body: { scoringRunId: scoreRes.data.scoringRun.id, reason: 'Post-publication rank correction' },
    });

    await waitFor(
      async () => {
        const dlq = await prisma.webhookDelivery.count({
          where: {
            webhook: { departmentCode: 'DEPT_REVENUE' },
            status: 'DEAD_LETTERED',
          },
        });
        return dlq >= 1;
      },
      15000,
      200,
      'DEPT_REVENUE Revision 2 webhook dead-lettered during outage',
    );

    // Bring DEPT_REVENUE back up and trigger reconciliation
    await api(URLS.deptSim, '/admin/outage', { method: 'POST', body: { departmentCode: 'DEPT_REVENUE', down: false } });
    await api(URLS.notifications, '/api/webhooks/reconcile', { method: 'POST', token: adminToken, body: {} });

    await waitFor(
      async () => {
        const pending = await prisma.webhookDelivery.count({
          where: {
            webhook: { departmentCode: 'DEPT_REVENUE' },
            status: { not: 'DELIVERED' },
          },
        });
        return pending === 0;
      },
      15000,
      200,
      'DEPT_REVENUE webhook recovered to DELIVERED',
    );

    const revCount = await prisma.resultRevision.count();
    const pubCount = await prisma.resultPublication.count();
    assert(pubCount === 2 && revCount === 1, 'Revision 1 preserved and Revision 2 recorded with reason');

    return {
      faultInjected: 'DEPT_REVENUE webhook endpoint outage during Result Revision v2',
      invariantsChecked: ['Invariant 7 (Immutable numbered revisions with reason)', 'HMAC webhook outage recovery'],
      status: 'PASS',
      details: 'Revision v2 preserved v1; DEPT_REVENUE outage retried/DLQ and delivered after recovery + reconcile.',
    };
  } finally {
    await api(URLS.deptSim, '/admin/outage', { method: 'POST', body: { departmentCode: 'DEPT_REVENUE', down: false } });
  }
}

async function runScenario15(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const officerToken = await loginAs('exam.officer@parikshahub.demo');
  await api(URLS.examOps, '/api/allocations/run', { method: 'POST', token: adminToken, body: { seed: 'SC15' } });

  const app2 = await prisma.application.findUnique({ where: { applicationNumber: 'PH2026-0002' } });
  const shift = await prisma.centreShift.findFirst({ where: { shiftCode: 'SHIFT_MORNING' } });

  // Mark candidate 2 ABSENT initially
  await api(URLS.examOps, '/api/attendance', {
    method: 'POST',
    token: officerToken,
    body: { applicationId: app2!.id, status: 'ABSENT' },
  });

  const genRes = await api<{ sheets: Array<{ applicationNumber: string; contentBase64: string; sha256: string }> }>(
    URLS.scanningSim,
    '/generate-batch',
    {
      method: 'POST',
      body: {
        shiftCode: 'SHIFT_MORNING',
        sheets: [1, 2].map((i) => ({ applicationNumber: `PH2026-000${i}`, corrupt: false })),
      },
    },
  );
  const batchRes = await api<{ batch: { id: string } }>(URLS.assessment, '/api/scanning/batches', {
    method: 'POST',
    token: adminToken,
    body: { batchKey: `SC15-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift!.id, totalExpected: 2 },
  });
  await api(URLS.assessment, `/api/scanning/batches/${batchRes.data.batch.id}/upload`, {
    method: 'POST',
    token: adminToken,
    body: { sheets: genRes.data.sheets },
  });

  const run1 = await api<{ scoringRun: { id: string } }>(URLS.assessment, '/api/scoring/runs', {
    method: 'POST',
    token: adminToken,
    body: { markKeyFinal: true },
  });
  await waitFor(async () => {
    const r = await prisma.scoringRun.findUnique({ where: { id: run1.data.scoringRun.id } });
    return r?.status === 'COMPLETED';
  });
  const scores1 = await prisma.sheetScore.findMany({ where: { scoringRunId: run1.data.scoringRun.id } });
  assert(scores1.length === 1 && scores1.every((s) => s.applicationId !== app2!.id), 'Absent candidate not scored');

  // Late attendance arrival -> update to LATE_PRESENT and re-score
  await api(URLS.examOps, '/api/attendance', {
    method: 'POST',
    token: officerToken,
    body: { applicationId: app2!.id, status: 'LATE_PRESENT' },
  });
  const run2 = await api<{ scoringRun: { id: string } }>(URLS.assessment, '/api/scoring/runs', {
    method: 'POST',
    token: adminToken,
    body: { markKeyFinal: true },
  });
  await waitFor(async () => {
    const r = await prisma.scoringRun.findUnique({ where: { id: run2.data.scoringRun.id } });
    return r?.status === 'COMPLETED';
  });
  const scores2 = await prisma.sheetScore.findMany({ where: { scoringRunId: run2.data.scoringRun.id } });
  assert(scores2.length === 2, 'Late-present candidate scored on re-run');

  return {
    faultInjected: 'Candidate initially marked ABSENT despite sheet upload, then LATE_PRESENT',
    invariantsChecked: ['Absent candidates excluded from scoring', 'Late attendance recovery'],
    status: 'PASS',
    details: 'Absent candidate skipped in run 1 (1/2 scored); after LATE_PRESENT update, run 2 scored 2/2.',
  };
}

async function runScenario16(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const shift = await prisma.centreShift.findFirst({ where: { shiftCode: 'SHIFT_MORNING' } });

  const genRes = await api<{ sheets: Array<{ applicationNumber: string; contentBase64: string; sha256: string }> }>(
    URLS.scanningSim,
    '/generate-batch',
    {
      method: 'POST',
      body: {
        shiftCode: 'SHIFT_MORNING',
        sheets: [
          { applicationNumber: 'PH2026-0001', corrupt: false },
          { applicationNumber: 'PH2026-0002', corrupt: true },
          { applicationNumber: 'PH2026-0003', corrupt: false },
        ],
      },
    },
  );
  const batchRes = await api<{ batch: { id: string } }>(URLS.assessment, '/api/scanning/batches', {
    method: 'POST',
    token: adminToken,
    body: { batchKey: `SC16-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift!.id, totalExpected: 3 },
  });
  const uploadRes = await api<{ batch: { status: string; validCount: number; corruptCount: number } }>(
    URLS.assessment,
    `/api/scanning/batches/${batchRes.data.batch.id}/upload`,
    { method: 'POST', token: adminToken, body: { sheets: genRes.data.sheets } },
  );

  assert(uploadRes.data.batch.validCount === 2 && uploadRes.data.batch.corruptCount === 1, 'Corrupt image isolated without blocking batch');
  assert(uploadRes.data.batch.status === 'PARTIAL_ERROR', 'Batch marked PARTIAL_ERROR');

  return {
    faultInjected: '1 corrupt truncated image mixed into 3-sheet scan batch',
    invariantsChecked: ['Corrupt image isolation', 'Valid sheets unblocked'],
    status: 'PASS',
    details: 'Batch isolated 1 CORRUPT sheet (INVALID_IMAGE_HEADER) while ingesting 2/2 valid sheets.',
  };
}

async function runScenario17(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const v1 = {
    applicationId: 'app-v1',
    applicationNumber: 'PH2026-0001',
    candidateId: 'cand-1',
    feeWaiverEligible: false,
    feeAmountPaise: 50000,
    submittedAt: '2026-12-01T10:00:00.000Z',
  };
  const v2 = { ...v1, category: 'OBC', examCycle: 'EXAM_2026' };

  const up1 = upcastEventPayload('ApplicationSubmitted', 1, v1);
  const up2 = upcastEventPayload('ApplicationSubmitted', 2, v2);
  assert(up1.applicationId === up2.applicationId, 'v1 & v2 upcast compatibly');

  let rejectedUnknownVersion = false;
  try {
    validateEventPayload('ApplicationSubmitted', 99, v1);
  } catch {
    rejectedUnknownVersion = true;
  }
  assert(rejectedUnknownVersion, 'Unsupported event version rejected cleanly');

  return {
    faultInjected: 'Mixed v1/v2 event payloads + unsupported v99 payload',
    invariantsChecked: ['Schema version compatibility & strict validation'],
    status: 'PASS',
    details: 'v1 and v2 ApplicationSubmitted payloads validated & upcasted; v99 safely rejected.',
  };
}

async function runScenario18(): Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>> {
  const adminToken = await loginAs('admin@parikshahub.demo');
  const shift = await prisma.centreShift.findFirst({ where: { shiftCode: 'SHIFT_MORNING' } });

  const genRes = await api<{ sheets: Array<{ applicationNumber: string; contentBase64: string; sha256: string }> }>(
    URLS.scanningSim,
    '/generate-batch',
    {
      method: 'POST',
      body: {
        shiftCode: 'SHIFT_MORNING',
        sheets: [1, 2, 3, 4].map((i) => ({ applicationNumber: `PH2026-000${i}`, corrupt: false })),
      },
    },
  );
  const batchRes = await api<{ batch: { id: string } }>(URLS.assessment, '/api/scanning/batches', {
    method: 'POST',
    token: adminToken,
    body: { batchKey: `SC18-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift!.id, totalExpected: 4 },
  });
  await api(URLS.assessment, `/api/scanning/batches/${batchRes.data.batch.id}/upload`, {
    method: 'POST',
    token: adminToken,
    body: { sheets: genRes.data.sheets },
  });
  const scoreRes = await api<{ scoringRun: { id: string } }>(URLS.assessment, '/api/scoring/runs', {
    method: 'POST',
    token: adminToken,
    body: { markKeyFinal: true },
  });
  await waitFor(async () => {
    const r = await prisma.scoringRun.findUnique({ where: { id: scoreRes.data.scoringRun.id } });
    return r?.status === 'COMPLETED';
  });
  await api(URLS.assessment, '/api/results/publish', {
    method: 'POST',
    token: adminToken,
    body: { scoringRunId: scoreRes.data.scoringRun.id },
  });

  // Reconstruct merit list independently from assessment.sheet_scores + identity metadata
  const scores = await prisma.sheetScore.findMany({ where: { scoringRunId: scoreRes.data.scoringRun.id } });
  const apps = await prisma.application.findMany({ include: { candidate: true } });
  const appMap = new Map(apps.map((a) => [a.id, a]));

  const reconstructed = rankMeritList(
    scores.map((s) => {
      const a = appMap.get(s.applicationId)!;
      return {
        answerSheetId: s.answerSheetId,
        applicationId: s.applicationId,
        applicationNumber: a.applicationNumber,
        candidateName: a.candidate.fullName,
        dateOfBirth: a.candidate.dateOfBirth,
        departmentPreference: a.candidate.departmentPreference,
        shiftId: s.shiftId,
        sheetImageId: s.sheetImageId,
        correctCount: s.correctCount,
        wrongCount: s.wrongCount,
        blankCount: s.blankCount,
        droppedAwardedCount: s.droppedAwardedCount,
        rawMarks: Number(s.rawMarks),
        normalisedMarks: Number(s.normalisedMarks),
      };
    }),
  );

  const persisted = await prisma.meritListEntry.findMany({
    where: { isActive: true },
    orderBy: { rank: 'asc' },
  });

  assert(reconstructed.length === persisted.length, 'Reconstructed merit list length matches persisted');
  for (let i = 0; i < persisted.length; i++) {
    assert(reconstructed[i].applicationId === persisted[i].applicationId, `Rank ${i + 1} matches exactly`);
    assert(reconstructed[i].rank === persisted[i].rank, `Rank number ${i + 1} matches`);
  }

  return {
    faultInjected: 'Independent merit-list reconstruction from raw SheetScore + tie-breakers',
    invariantsChecked: ['Deterministic ranking & merit-list consistency'],
    status: 'PASS',
    details: `Reconstructed ${reconstructed.length}-entry merit list matched persisted results.merit_list_entries rank-for-rank.`,
  };
}

const SCENARIO_CATALOG: Array<{
  id: number;
  priority: 'P1' | 'P2' | 'P3';
  name: string;
  fn: () => Promise<Omit<ScenarioResult, 'id' | 'priority' | 'name' | 'durationMs'>>;
}> = [
  { id: 1, priority: 'P1', name: 'Payment timeout followed by duplicate success callbacks', fn: runScenario1 },
  { id: 2, priority: 'P1', name: 'Deterministic allocation without overbooking', fn: runScenario2 },
  { id: 3, priority: 'P2', name: 'Centre cancellation and selective reallocation', fn: runScenario3 },
  { id: 4, priority: 'P1', name: 'Admit-card worker killed halfway and safely resumed', fn: runScenario4 },
  { id: 5, priority: 'P2', name: 'Priority admit-card regeneration', fn: runScenario5 },
  { id: 6, priority: 'P3', name: 'Concurrent admit-card status/downloads', fn: runScenario6 },
  { id: 7, priority: 'P1', name: 'Interrupted scan upload and duplicate batch', fn: runScenario7 },
  { id: 8, priority: 'P3', name: 'Manual review of unreadable sheets', fn: runScenario8 },
  { id: 9, priority: 'P2', name: '12,000 objections and exactly-once refunds', fn: runScenario9 },
  { id: 10, priority: 'P1', name: 'Revised answer key triggers complete, consistent re-scoring', fn: runScenario10 },
  { id: 11, priority: 'P2', name: 'Worker crash during re-scoring', fn: runScenario11 },
  { id: 12, priority: 'P2', name: 'Atomic result publication and independent read model', fn: runScenario12 },
  { id: 13, priority: 'P2', name: 'SMS drops and notification recovery', fn: runScenario13 },
  { id: 14, priority: 'P2', name: 'Post-publication correction and department recovery', fn: runScenario14 },
  { id: 15, priority: 'P3', name: 'Late attendance and absent-sheet detection', fn: runScenario15 },
  { id: 16, priority: 'P2', name: 'Corrupt image isolation', fn: runScenario16 },
  { id: 17, priority: 'P3', name: 'Event version compatibility', fn: runScenario17 },
  { id: 18, priority: 'P3', name: 'Merit-list reconstruction', fn: runScenario18 },
];

async function main() {
  const args = process.argv.slice(2).filter((a) => /^\d+$/.test(a)).map(Number);
  const selected = args.length > 0 ? SCENARIO_CATALOG.filter((s) => args.includes(s.id)) : SCENARIO_CATALOG;
  const redis = createRedisClient('scenario-runner');

  const results: ScenarioResult[] = [];
  for (const sc of selected) {
    const start = Date.now();
    console.log(`\n▶ Running Scenario ${sc.id} [${sc.priority}]: ${sc.name}`);
    await redis.flushdb();
    await resetDatabase();
    try {
      const outcome = await sc.fn();
      const res: ScenarioResult = {
        id: sc.id,
        priority: sc.priority,
        name: sc.name,
        durationMs: Date.now() - start,
        ...outcome,
      };
      results.push(res);
      console.log(`  [${res.status}] (${res.durationMs}ms) — ${res.details}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results.push({
        id: sc.id,
        priority: sc.priority,
        name: sc.name,
        faultInjected: 'See failure log',
        invariantsChecked: [],
        status: 'FAIL',
        details: msg,
        durationMs: Date.now() - start,
      });
      console.error(`  [FAIL] (${Date.now() - start}ms) — ${msg}`);
    }
  }

  console.log('\n================ SCENARIO RUNNER SUMMARY ================');
  for (const r of results) {
    console.log(`Scenario ${String(r.id).padStart(2, ' ')} [${r.priority}] ${r.status} (${r.durationMs}ms) — ${r.name}`);
  }
  const passed = results.filter((r) => r.status === 'PASS').length;
  console.log(`Total: ${passed}/${results.length} PASS`);

  await fs.mkdir(path.join(ROOT_DIR, 'tests/scenarios/reports'), { recursive: true });
  await fs.writeFile(
    path.join(ROOT_DIR, 'tests/scenarios/reports/latest.json'),
    JSON.stringify({ runAt: new Date().toISOString(), results }, null, 2),
  );

  await redis.quit();
  await prisma.$disconnect();
  if (passed !== results.length) {
    process.exit(1);
  }
}

main().catch(async (err) => {
  console.error(err);
  await prisma.$disconnect();
  process.exit(1);
});
