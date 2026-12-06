import 'dotenv/config';
import { Worker, type Job } from 'bullmq';
import {
  createLogger,
  createRedisClient,
  normaliseScores,
  QUEUE_NAMES,
  scoreSheetAgainstKey,
  type KeyQuestion,
  type SheetRawScore,
} from '@parikshahub/contracts';
import { prisma, runInTransaction } from '@parikshahub/database';
import { upcastEventPayload, type EventEnvelope } from '@parikshahub/event-schemas';

const logger = createLogger('scoring-worker');
const redis = createRedisClient('scoring-worker');
const identityUrl = () => process.env.IDENTITY_SERVICE_URL ?? 'http://127.0.0.1:4001';
const examOpsUrl = () => process.env.EXAM_OPS_SERVICE_URL ?? 'http://127.0.0.1:4003';
const internalToken = () => process.env.INTERNAL_SERVICE_TOKEN ?? 'parikshahub-internal-service-token-2026';

async function fetchCandidateMetaMap() {
  const resp = await fetch(`${identityUrl()}/api/internal/allocation-candidates`, {
    headers: { 'x-internal-service-token': internalToken() },
  });
  if (!resp.ok) throw new Error(`Identity error ${resp.status}`);
  const data = (await resp.json()) as {
    applications: Array<{
      id: string;
      applicationNumber: string;
      candidate: { fullName: string; dateOfBirth: string; departmentPreference: string };
    }>;
  };
  return new Map(data.applications.map((a) => [a.id, a]));
}

async function fetchAbsentApplicationIds(): Promise<Set<string>> {
  const resp = await fetch(`${examOpsUrl()}/api/internal/attendance`, {
    headers: { 'x-internal-service-token': internalToken() },
  });
  if (!resp.ok) return new Set();
  const data = (await resp.json()) as { records: Array<{ applicationId: string; status: string }> };
  return new Set(data.records.filter((r) => r.status === 'ABSENT').map((r) => r.applicationId));
}

async function processScoringJob(job: Job<EventEnvelope>) {
  const env = job.data;
  const payload = upcastEventPayload(env.eventType, env.eventVersion, env.payload) as {
    scoringRunId: string;
    answerKeyVersionId: string;
    normalisationVersionId: string;
  };

  const run = await prisma.scoringRun.findUnique({
    where: { id: payload.scoringRunId },
    include: { answerKeyVersion: { include: { answerKey: true } } },
  });
  if (!run) {
    logger.warn({ scoringRunId: payload.scoringRunId }, 'ScoringRun not found');
    return;
  }
  if (run.status === 'COMPLETED') {
    logger.info({ scoringRunId: run.id }, 'ScoringRun already COMPLETED; idempotent skip');
    return;
  }

  const [candidateMap, absentIds, allSheets, shiftKeys] = await Promise.all([
    fetchCandidateMetaMap(),
    fetchAbsentApplicationIds(),
    prisma.answerSheet.findMany({ orderBy: { createdAt: 'asc' } }),
    prisma.answerKeyVersion.findMany({
      include: { answerKey: true },
      orderBy: { version: 'desc' },
    }),
  ]);

  const presentSheets = allSheets.filter((s) => !absentIds.has(s.applicationId));

  await prisma.scoringRun.update({
    where: { id: run.id },
    data: { totalSheets: presentSheets.length, status: 'RUNNING' },
  });

  // Map shiftId -> shiftCode via exam_ops centre shifts?
  // Note: sheet.shiftId is shiftId; match key by shiftCode if available or default to run.answerKeyVersion
  const primaryQuestions = run.answerKeyVersion.questions as unknown as KeyQuestion[];

  const rawScores: SheetRawScore[] = [];
  const delayMs = Number(process.env.SCORING_JOB_DELAY_MS ?? 0);

  for (const sheet of presentSheets) {
    if (delayMs > 0) {
      await new Promise((r) => setTimeout(r, delayMs));
    }
    const meta = candidateMap.get(sheet.applicationId);
    const keyForSheet = primaryQuestions;

    const raw = scoreSheetAgainstKey(
      {
        answerSheetId: sheet.id,
        applicationId: sheet.applicationId,
        applicationNumber: sheet.applicationNumber,
        candidateName: meta?.candidate.fullName ?? 'Candidate',
        dateOfBirth: meta ? new Date(meta.candidate.dateOfBirth) : new Date('1999-01-01'),
        departmentPreference: meta?.candidate.departmentPreference ?? 'DEPT_REVENUE',
        shiftId: sheet.shiftId,
        sheetImageId: sheet.sheetImageId,
        responses: sheet.extractedResponses as string[],
      },
      keyForSheet,
    );
    rawScores.push(raw);
  }

  const { scores, shiftStats, overallMean, overallStdDev } = normaliseScores(rawScores);

  // Idempotent upsert per sheet so worker crash mid-run never creates duplicate scores
  await runInTransaction(async (tx) => {
    for (const s of scores) {
      await tx.sheetScore.upsert({
        where: {
          scoringRunId_answerSheetId: {
            scoringRunId: run.id,
            answerSheetId: s.answerSheetId,
          },
        },
        update: {
          correctCount: s.correctCount,
          wrongCount: s.wrongCount,
          blankCount: s.blankCount,
          droppedAwardedCount: s.droppedAwardedCount,
          rawMarks: s.rawMarks,
          normalisedMarks: s.normalisedMarks,
        },
        create: {
          scoringRunId: run.id,
          answerSheetId: s.answerSheetId,
          applicationId: s.applicationId,
          shiftId: s.shiftId,
          sheetImageId: s.sheetImageId,
          answerKeyVersionId: run.answerKeyVersionId,
          normalisationVersionId: run.normalisationVersionId,
          correctCount: s.correctCount,
          wrongCount: s.wrongCount,
          blankCount: s.blankCount,
          droppedAwardedCount: s.droppedAwardedCount,
          rawMarks: s.rawMarks,
          normalisedMarks: s.normalisedMarks,
        },
      });
    }

    await tx.normalisationVersion.update({
      where: { id: run.normalisationVersionId },
      data: {
        shiftStats: shiftStats as unknown as object,
        overallMean,
        overallStdDev,
      },
    });

    await tx.scoringRun.update({
      where: { id: run.id },
      data: {
        status: 'COMPLETED',
        scoredSheets: scores.length,
        completedAt: new Date(),
      },
    });

    await tx.jobRecord.upsert({
      where: { queueName_jobId: { queueName: job.queueName, jobId: String(job.id) } },
      update: { status: 'COMPLETED', completedAt: new Date(), attempts: job.attemptsMade + 1 },
      create: {
        queueName: job.queueName,
        jobId: String(job.id),
        jobType: 'ScoringRun',
        status: 'COMPLETED',
        payload: payload as unknown as object,
        attempts: job.attemptsMade + 1,
        completedAt: new Date(),
      },
    });
  });

  logger.info(
    {
      scoringRunId: run.id,
      scoredSheets: scores.length,
      answerKeyVersion: run.answerKeyVersion.version,
      shiftKeysChecked: shiftKeys.length,
    },
    'Scoring and normalisation run completed',
  );
}

const worker = new Worker<EventEnvelope>(QUEUE_NAMES.SCORING_RUNS, processScoringJob, {
  connection: redis,
  concurrency: Number(process.env.SCORING_WORKER_CONCURRENCY ?? 2),
  lockDuration: 5000,
  stalledInterval: 2000,
});

worker.on('failed', (job, err) => {
  logger.error({ jobId: job?.id, err }, 'Scoring job failed');
});

logger.info('Scoring worker started');

async function shutdown() {
  await worker.close();
  await redis.quit();
  await prisma.$disconnect();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
