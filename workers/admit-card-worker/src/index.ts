import 'dotenv/config';
import { Worker, type Job } from 'bullmq';
import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';
import {
  createLogger,
  createRedisClient,
  createS3Client,
  QUEUE_NAMES,
  sha256Hex,
  uploadObject,
} from '@parikshahub/contracts';
import { prisma, processIdempotently, runInTransaction } from '@parikshahub/database';
import { upcastEventPayload, type EventEnvelope } from '@parikshahub/event-schemas';

const logger = createLogger('admit-card-worker');
const redis = createRedisClient('admit-card-worker');
const s3 = createS3Client();

const identityUrl = () => process.env.IDENTITY_SERVICE_URL ?? 'http://127.0.0.1:4001';
const internalToken = () => process.env.INTERNAL_SERVICE_TOKEN ?? 'parikshahub-internal-service-token-2026';

async function renderAdmitCardPdf(data: {
  applicationNumber: string;
  candidateName: string;
  centreCode: string;
  centreName: string;
  shiftCode: string;
  seatNumber: number;
  examDate: string;
  startTime: string;
  endTime: string;
  version: number;
  qrToken: string;
  photoBuffer: Buffer | null;
}): Promise<Buffer> {
  const verifyBase = process.env.PUBLIC_VERIFY_BASE_URL ?? 'http://127.0.0.1:5173';
  const qrPayload = `${verifyBase}/verify?token=${encodeURIComponent(data.qrToken)}`;
  const qrDataUrl = await QRCode.toDataURL(qrPayload, { width: 160, margin: 1 });
  const qrBuf = Buffer.from(qrDataUrl.split(',')[1], 'base64');

  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48 });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    doc.fontSize(20).text('PARIKSHAHUB — EXAMINATION ADMIT CARD', { align: 'center' });
    doc.moveDown(0.5);
    doc.fontSize(10).text('Algohire Technologies · Recruitment Examination Lifecycle Platform [SYNTHETIC]', {
      align: 'center',
    });
    doc.moveDown(1.2);

    doc.fontSize(12);
    doc.text(`Application Number : ${data.applicationNumber}`);
    doc.text(`Candidate Name     : ${data.candidateName}`);
    doc.text(`Admit Card Version : v${data.version}`);
    doc.text(`Centre             : ${data.centreCode} — ${data.centreName}`);
    doc.text(`Shift              : ${data.shiftCode} (${data.examDate} ${data.startTime}–${data.endTime})`);
    doc.text(`Seat Number        : ${data.seatNumber}`);
    doc.text(`QR Verification ID : ${data.qrToken}`);
    doc.moveDown(1);

    doc.image(qrBuf, { fit: [130, 130] });
    if (data.photoBuffer && data.photoBuffer.length > 8) {
      try {
        doc.image(data.photoBuffer, 400, 150, { fit: [110, 130] });
      } catch {
        // Synthetic placeholder photo might not be a PNG/JPEG; PDF still embeds QR cleanly
      }
    }

    doc.moveDown(2);
    doc.fontSize(9).text('Note: Any superseded version of this admit card is automatically invalid upon QR verification.');
    doc.end();
  });
}

async function processAdmitCardJob(job: Job<EventEnvelope>) {
  const env = job.data;
  const payload = upcastEventPayload(env.eventType, env.eventVersion, env.payload) as {
    admitCardId: string;
    applicationId: string;
    candidateId: string;
    allocationId: string;
    version: number;
    priority: 'BULK' | 'PRIORITY';
  };

  const delayMs = Number(process.env.ADMIT_CARD_JOB_DELAY_MS ?? 0);
  if (delayMs > 0) {
    await new Promise((r) => setTimeout(r, delayMs));
  }

  const card = await prisma.admitCard.findUnique({
    where: { id: payload.admitCardId },
    include: { versions: true },
  });
  if (!card) {
    logger.warn({ admitCardId: payload.admitCardId }, 'AdmitCard missing; skipping');
    return;
  }

  // If a newer version was already requested, skip obsolete version safely
  if (card.activeVersion > payload.version) {
    logger.info({ admitCardId: card.id, jobVersion: payload.version, activeVersion: card.activeVersion }, 'Skipping superseded admit card version');
    return;
  }

  const versionRow = card.versions.find((v) => v.version === payload.version);
  if (!versionRow) return;

  await prisma.admitCard.update({
    where: { id: card.id },
    data: { status: 'GENERATING' },
  });

  const alloc = await prisma.seatAllocation.findUnique({
    where: { id: payload.allocationId },
    include: { shift: { include: { centre: true } } },
  });
  if (!alloc) throw new Error(`SeatAllocation ${payload.allocationId} not found`);

  const appResp = await fetch(`${identityUrl()}/api/applications/${payload.applicationId}`, {
    headers: { 'x-internal-service-token': internalToken() },
  });
  if (!appResp.ok) throw new Error(`Failed to fetch application ${payload.applicationId}`);
  const appData = (await appResp.json()) as {
    application: {
      applicationNumber: string;
      candidate: { fullName: string };
    };
  };

  let photoBuf: Buffer | null = null;
  try {
    const photoResp = await fetch(`${identityUrl()}/api/candidates/${payload.candidateId}/photo`, {
      headers: { 'x-internal-service-token': internalToken() },
    });
    if (photoResp.ok) {
      photoBuf = Buffer.from(await photoResp.arrayBuffer());
    }
  } catch {
    photoBuf = null;
  }

  const pdfBuf = await renderAdmitCardPdf({
    applicationNumber: appData.application.applicationNumber,
    candidateName: appData.application.candidate.fullName,
    centreCode: alloc.shift.centre.code,
    centreName: alloc.shift.centre.name,
    shiftCode: alloc.shift.shiftCode,
    seatNumber: alloc.seatNumber,
    examDate: alloc.shift.examDate.toISOString().slice(0, 10),
    startTime: alloc.shift.startTime,
    endTime: alloc.shift.endTime,
    version: payload.version,
    qrToken: versionRow.qrToken,
    photoBuffer: photoBuf,
  });

  const s3Key = `admit-cards/${payload.applicationId}/v${payload.version}.pdf`;
  const pdfSha = sha256Hex(pdfBuf);
  await uploadObject(s3, s3Key, pdfBuf, 'application/pdf');

  await runInTransaction(async (tx) => {
    const dedup = await processIdempotently(tx, 'admit-card-worker', env.eventId, async () => {
      await tx.admitCardVersion.update({
        where: { id: versionRow.id },
        data: { s3Key, sha256: pdfSha, generatedAt: new Date() },
      });
      await tx.admitCard.update({
        where: { id: card.id },
        data: { status: 'READY' },
      });
      await tx.jobRecord.upsert({
        where: { queueName_jobId: { queueName: job.queueName, jobId: String(job.id) } },
        update: { status: 'COMPLETED', completedAt: new Date(), attempts: job.attemptsMade + 1 },
        create: {
          queueName: job.queueName,
          jobId: String(job.id),
          jobType: 'AdmitCardGeneration',
          status: 'COMPLETED',
          payload: payload as unknown as object,
          attempts: job.attemptsMade + 1,
          completedAt: new Date(),
        },
      });
    });

    if (dedup.duplicate) {
      logger.info({ eventId: env.eventId }, 'Duplicate admit card job safely ignored');
    }
  });

  await fetch(`${identityUrl()}/api/internal/applications/${payload.applicationId}/status`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      'x-internal-service-token': internalToken(),
    },
    body: JSON.stringify({ status: 'ADMIT_CARD_READY' }),
  }).catch(() => {});

  logger.info(
    { admitCardId: card.id, version: payload.version, queue: job.queueName },
    'Generated and stored admit card PDF',
  );
}

const workerOpts = {
  connection: redis,
  lockDuration: 5000,
  stalledInterval: 2000,
};

const priorityWorker = new Worker<EventEnvelope>(
  QUEUE_NAMES.ADMIT_CARD_PRIORITY,
  processAdmitCardJob,
  { ...workerOpts, concurrency: Number(process.env.PRIORITY_WORKER_CONCURRENCY ?? 4) },
);

const bulkWorker = new Worker<EventEnvelope>(
  QUEUE_NAMES.ADMIT_CARD_BULK,
  processAdmitCardJob,
  { ...workerOpts, concurrency: Number(process.env.BULK_WORKER_CONCURRENCY ?? 2) },
);

for (const w of [priorityWorker, bulkWorker]) {
  w.on('failed', (job, err) => {
    logger.error({ jobId: job?.id, queue: w.name, err }, 'Admit card job failed');
  });
}

logger.info('Admit card worker started (priority + bulk queues)');

async function shutdown() {
  await Promise.all([priorityWorker.close(), bulkWorker.close()]);
  await redis.quit();
  await prisma.$disconnect();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
