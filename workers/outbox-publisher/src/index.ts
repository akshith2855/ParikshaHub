import 'dotenv/config';
import { Queue } from 'bullmq';
import { createLogger, createRedisClient, QUEUE_NAMES } from '@parikshahub/contracts';
import { prisma } from '@parikshahub/database';

const logger = createLogger('outbox-publisher');
const redis = createRedisClient('outbox-publisher');

const queues = {
  admitBulk: new Queue(QUEUE_NAMES.ADMIT_CARD_BULK, { connection: redis }),
  admitPriority: new Queue(QUEUE_NAMES.ADMIT_CARD_PRIORITY, { connection: redis }),
  scoringRuns: new Queue(QUEUE_NAMES.SCORING_RUNS, { connection: redis }),
  domainEvents: new Queue(QUEUE_NAMES.DOMAIN_EVENTS, { connection: redis }),
};

const POLL_INTERVAL_MS = Number(process.env.OUTBOX_POLL_INTERVAL_MS ?? 250);
const MAX_ATTEMPTS = 8;
let stopping = false;

async function dispatchBatch(): Promise<number> {
  const now = new Date();
  const events = await prisma.$transaction(async (tx) => {
    const rows = await tx.$queryRaw<
      Array<{
        id: string;
        eventId: string;
        eventType: string;
        eventVersion: number;
        correlationId: string;
        idempotencyKey: string;
        payload: Record<string, unknown>;
        attempts: number;
      }>
    >`
      SELECT id, "eventId", "eventType", "eventVersion", "correlationId", "idempotencyKey", payload, attempts
      FROM infra.outbox_events
      WHERE status = 'PENDING' AND "nextAttemptAt" <= ${now}
      ORDER BY "createdAt" ASC
      LIMIT 50
      FOR UPDATE SKIP LOCKED
    `;
    return rows;
  });

  for (const ev of events) {
    try {
      const envelope = {
        eventId: ev.eventId,
        eventType: ev.eventType,
        eventVersion: ev.eventVersion,
        correlationId: ev.correlationId,
        idempotencyKey: ev.idempotencyKey,
        occurredAt: new Date().toISOString(),
        payload: ev.payload,
      };

      if (ev.eventType === 'AdmitCardRequested') {
        const priority = ev.payload.priority === 'PRIORITY' ? 'PRIORITY' : 'BULK';
        const targetQueue = priority === 'PRIORITY' ? queues.admitPriority : queues.admitBulk;
        await targetQueue.add('generate-admit-card', envelope, {
          jobId: ev.eventId,
          attempts: 5,
          backoff: { type: 'exponential', delay: 300 },
          removeOnComplete: 500,
        });
      } else if (ev.eventType === 'ScoringRequested') {
        await queues.scoringRuns.add('execute-scoring-run', envelope, {
          jobId: ev.eventId,
          attempts: 5,
          backoff: { type: 'exponential', delay: 300 },
          removeOnComplete: 200,
        });
      }

      // Always publish to domain-events bus for notification & integration consumers
      await queues.domainEvents.add(ev.eventType, envelope, {
        jobId: `domain-${ev.eventId}`,
        attempts: 5,
        backoff: { type: 'exponential', delay: 300 },
        removeOnComplete: 500,
      });

      await prisma.outboxEvent.update({
        where: { id: ev.id },
        data: { status: 'DISPATCHED', dispatchedAt: new Date(), attempts: { increment: 1 } },
      });
    } catch (err) {
      const nextAttempts = ev.attempts + 1;
      const errMsg = err instanceof Error ? err.message : String(err);
      logger.error({ err, eventId: ev.eventId, eventType: ev.eventType }, 'Outbox dispatch failed');

      if (nextAttempts >= MAX_ATTEMPTS) {
        await prisma.$transaction([
          prisma.outboxEvent.update({
            where: { id: ev.id },
            data: { status: 'FAILED', attempts: nextAttempts, lastError: errMsg },
          }),
          prisma.deadLetterRecord.create({
            data: {
              sourceType: 'OUTBOX',
              sourceId: ev.eventId,
              eventType: ev.eventType,
              payload: ev.payload as object,
              error: errMsg,
              attempts: nextAttempts,
            },
          }),
        ]);
      } else {
        await prisma.outboxEvent.update({
          where: { id: ev.id },
          data: {
            attempts: nextAttempts,
            lastError: errMsg,
            nextAttemptAt: new Date(Date.now() + Math.min(30000, 500 * 2 ** nextAttempts)),
          },
        });
      }
    }
  }

  return events.length;
}

async function loop() {
  logger.info('Outbox publisher started');
  while (!stopping) {
    try {
      const processed = await dispatchBatch();
      if (processed === 0) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
      }
    } catch (err) {
      logger.error({ err }, 'Outbox poll loop error');
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

process.on('SIGINT', async () => {
  stopping = true;
  await Promise.all(Object.values(queues).map((q) => q.close()));
  await redis.quit();
  await prisma.$disconnect();
  process.exit(0);
});

process.on('SIGTERM', async () => {
  stopping = true;
  await Promise.all(Object.values(queues).map((q) => q.close()));
  await redis.quit();
  await prisma.$disconnect();
  process.exit(0);
});

void loop();
