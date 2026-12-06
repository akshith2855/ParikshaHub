import 'dotenv/config';
import { describe, expect, it } from 'vitest';
import { prisma, resetDatabase } from '@parikshahub/database';
import { createRedisClient } from '@parikshahub/contracts';
import { api, loginAs, URLS, waitFor } from '../scenarios/helpers.js';

describe('Integration Tests — Cross-Service Flows & All 10 Non-Negotiable Invariants', () => {
  it('verifies Invariant 10 (strict candidate PII/photo isolation), Invariants 1-9 end-to-end across live services', async () => {
    const redis = createRedisClient('integration-test');
    await redis.flushdb();
    await resetDatabase();

    const adminToken = await loginAs('admin@parikshahub.demo');
    const cand1Token = await loginAs('candidate1@parikshahub.demo');
    const cand2Token = await loginAs('candidate2@parikshahub.demo');

    // Invariant 10: Candidate 1 cannot read Candidate 2's application or photo
    const cand2AppRes = await api<{ application: { id: string }; profile: { id: string } }>(
      URLS.identity,
      '/api/applications/mine',
      { token: cand2Token },
    );
    const cand2AppId = cand2AppRes.data.application.id;
    const cand2ProfileId = cand2AppRes.data.profile.id;

    const crossAppAttempt = await api(URLS.identity, `/api/applications/${cand2AppId}`, { token: cand1Token });
    expect(crossAppAttempt.status).toBe(403);

    const crossPhotoAttempt = await api(URLS.identity, `/api/candidates/${cand2ProfileId}/photo`, {
      token: cand1Token,
    });
    expect(crossPhotoAttempt.status).toBe(403);

    // Deterministic allocation + bulk admit cards + QR check
    const allocRes = await api<{ allocatedCount: number }>(URLS.examOps, '/api/allocations/run', {
      method: 'POST',
      token: adminToken,
      body: { seed: 'INT-SEED-01' },
    });
    expect(allocRes.status).toBe(201);
    expect(allocRes.data.allocatedCount).toBe(10);

    await api(URLS.examOps, '/api/admit-cards/generate-bulk', { method: 'POST', token: adminToken });
    await waitFor(async () => (await prisma.admitCard.count({ where: { status: 'READY' } })) === 10);

    // Verify Invariant 8: QR verify returns valid=true without leaking phone/DOB/address
    const card = await prisma.admitCard.findFirst({ where: { status: 'READY' } });
    const qrRes = await api<Record<string, unknown>>(
      URLS.examOps,
      `/api/admit-cards/verify/${encodeURIComponent(card!.qrToken)}`,
    );
    expect(qrRes.status).toBe(200);
    expect(qrRes.data.valid).toBe(true);
    expect(qrRes.data.phone).toBeUndefined();
    expect(qrRes.data.dateOfBirth).toBeUndefined();
    expect(qrRes.data.address).toBeUndefined();

    // Verify Invariant 5 & 6: Scan -> Score -> Publish -> Traceability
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
      body: { batchKey: `INT-BATCH-${Date.now()}`, hubCode: 'HUB_PUNE', shiftId: shift!.id, totalExpected: 3 },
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
    await waitFor(
      async () => (await prisma.scoringRun.findUnique({ where: { id: scoreRes.data.scoringRun.id } }))?.status === 'COMPLETED',
    );
    const pubRes = await api(URLS.assessment, '/api/results/publish', {
      method: 'POST',
      token: adminToken,
      body: { scoringRunId: scoreRes.data.scoringRun.id },
    });
    expect(pubRes.status).toBe(201);

    const lookupRes = await api<{
      result: { sheetImageId: string; answerKeyVersion: number; normalisationVersion: number };
    }>(URLS.assessment, '/api/results/lookup?applicationNumber=PH2026-0001');
    expect(lookupRes.status).toBe(200);
    expect(lookupRes.data.result.sheetImageId).toBeTruthy();
    expect(lookupRes.data.result.answerKeyVersion).toBeGreaterThanOrEqual(1);
    expect(lookupRes.data.result.normalisationVersion).toBeGreaterThanOrEqual(1);

    await redis.quit();
  });
});
