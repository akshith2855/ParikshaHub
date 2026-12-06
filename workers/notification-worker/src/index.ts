import 'dotenv/config';
import { Queue, Worker, type Job } from 'bullmq';
import {
  canonicalJsonStringify,
  createLogger,
  createRedisClient,
  QUEUE_NAMES,
  signHmacSha256,
} from '@parikshahub/contracts';
import { prisma, processIdempotently, runInTransaction } from '@parikshahub/database';
import { upcastEventPayload, type EventEnvelope } from '@parikshahub/event-schemas';

const logger = createLogger('notification-worker');
const redis = createRedisClient('notification-worker');

const smsQueue = new Queue(QUEUE_NAMES.NOTIFICATIONS_SMS, { connection: redis });
const whatsappQueue = new Queue(QUEUE_NAMES.NOTIFICATIONS_WHATSAPP, { connection: redis });
const webhookQueue = new Queue(QUEUE_NAMES.DEPARTMENT_WEBHOOKS, { connection: redis });

const identityUrl = () => process.env.IDENTITY_SERVICE_URL ?? 'http://127.0.0.1:4001';
const notificationsUrl = () => process.env.NOTIFICATIONS_SERVICE_URL ?? 'http://127.0.0.1:4005';
const smsWhatsappUrl = () => process.env.SMS_WHATSAPP_SIM_URL ?? 'http://127.0.0.1:4103';
const internalToken = () => process.env.INTERNAL_SERVICE_TOKEN ?? 'parikshahub-internal-service-token-2026';

async function fetchCandidatePhoneMap() {
  const resp = await fetch(`${identityUrl()}/api/internal/allocation-candidates`, {
    headers: { 'x-internal-service-token': internalToken() },
  });
  if (!resp.ok) return new Map<string, { candidateId: string; phone: string; fullName: string; applicationNumber: string }>();
  const data = (await resp.json()) as {
    applications: Array<{
      id: string;
      applicationNumber: string;
      candidateId: string;
      candidate: { phone: string; fullName: string };
    }>;
  };
  return new Map(
    data.applications.map((a) => [
      a.id,
      {
        candidateId: a.candidateId,
        phone: a.candidate.phone,
        fullName: a.candidate.fullName,
        applicationNumber: a.applicationNumber,
      },
    ]),
  );
}

// 1. Domain events consumer -> creates logical notifications & department webhook deliveries
const domainWorker = new Worker<EventEnvelope>(
  QUEUE_NAMES.DOMAIN_EVENTS,
  async (job: Job<EventEnvelope>) => {
    const env = job.data;
    const payload = upcastEventPayload(env.eventType, env.eventVersion, env.payload);

    if (env.eventType === 'ResultPublished' || env.eventType === 'ResultRevised') {
      const data = payload as {
        publicationId: string;
        revisionNumber: number;
        isRevision: boolean;
        reason?: string;
        affectedApplicationIds?: string[];
        affectedDepartments?: string[];
      };

      const candidateMap = await fetchCandidatePhoneMap();
      const appIds = data.affectedApplicationIds ?? [];

      const createdNotifIds: string[] = [];
      const createdWebhookDeliveryIds: string[] = [];

      await runInTransaction(async (tx) => {
        const dedup = await processIdempotently(tx, 'notification-worker', env.eventId, async () => {
          for (const appId of appIds) {
            const info = candidateMap.get(appId);
            if (!info) continue;
            const logicalKey = `RESULT_REV_${data.revisionNumber}_APP_${appId}`;
            const existing = await tx.notification.findUnique({ where: { logicalKey } });
            if (existing) continue;

            const notif = await tx.notification.create({
              data: {
                logicalKey,
                candidateId: info.candidateId,
                applicationId: appId,
                eventType: env.eventType,
                payload: {
                  phone: info.phone,
                  applicationNumber: info.applicationNumber,
                  message: `ParikshaHub: Result Revision v${data.revisionNumber} published for ${info.applicationNumber}.`,
                },
                status: 'PENDING',
              },
            });
            createdNotifIds.push(notif.id);
          }

          const depts = data.affectedDepartments ?? [];
          const webhooks = await tx.departmentWebhook.findMany({
            where: { departmentCode: { in: depts }, isActive: true },
          });

          for (const wh of webhooks) {
            const idemKey = `WH:${wh.departmentCode}:${env.eventType}:REV_${data.revisionNumber}`;
            const exists = await tx.webhookDelivery.findUnique({ where: { idempotencyKey: idemKey } });
            if (exists) continue;

            const whPayload = {
              eventId: env.eventId,
              eventType: env.eventType,
              eventVersion: env.eventVersion,
              departmentCode: wh.departmentCode,
              publicationId: data.publicationId,
              revisionNumber: data.revisionNumber,
              reason: data.reason ?? null,
              occurredAt: env.occurredAt,
            };
            const signature = signHmacSha256(wh.hmacSecret, canonicalJsonStringify(whPayload));

            const delivery = await tx.webhookDelivery.create({
              data: {
                webhookId: wh.id,
                eventId: env.eventId,
                eventType: env.eventType,
                eventVersion: env.eventVersion,
                idempotencyKey: idemKey,
                payload: whPayload,
                signature,
                status: 'PENDING',
              },
            });
            createdWebhookDeliveryIds.push(delivery.id);
          }
        });

        if (dedup.duplicate) {
          logger.info({ eventId: env.eventId }, 'Duplicate domain event skipped by inbox');
        }
      });

      for (const notifId of createdNotifIds) {
        await smsQueue.add(
          'send-sms',
          { notificationId: notifId },
          { jobId: `sms-${notifId}`, attempts: 4, backoff: { type: 'exponential', delay: 200 } },
        );
      }

      for (const deliveryId of createdWebhookDeliveryIds) {
        await webhookQueue.add(
          'deliver-webhook',
          { deliveryId },
          { jobId: `wh-${deliveryId}`, attempts: 4, backoff: { type: 'exponential', delay: 300 } },
        );
      }
    }
  },
  { connection: redis, concurrency: 4 },
);

// 2. SMS sender with per-channel deduplication & automated failover check
const smsWorker = new Worker<{ notificationId: string }>(
  QUEUE_NAMES.NOTIFICATIONS_SMS,
  async (job) => {
    const { notificationId } = job.data;
    const notif = await prisma.notification.findUnique({
      where: { id: notificationId },
      include: { attempts: true },
    });
    if (!notif) return;

    const dedupKey = `${notif.id}:SMS`;
    const alreadyAttempted = notif.attempts.find((a) => a.dedupKey === dedupKey);
    if (alreadyAttempted) {
      logger.info({ dedupKey }, 'Same-channel SMS duplicate prevented');
      return;
    }

    const p = notif.payload as { phone?: string; message?: string };
    const resp = await fetch(`${smsWhatsappUrl()}/sms/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        to: p.phone ?? '+919800000000',
        body: p.message ?? 'ParikshaHub notification',
        receiptCallbackUrl: `${notificationsUrl()}/api/notifications/receipts`,
      }),
    });

    if (resp.status === 429) {
      throw new Error('SMS gateway rate-limited (100 msg/s)');
    }
    if (!resp.ok) {
      throw new Error(`SMS gateway error ${resp.status}`);
    }

    const data = (await resp.json()) as { providerMessageId: string };

    try {
      await prisma.notificationAttempt.create({
        data: {
          notificationId: notif.id,
          channel: 'SMS',
          dedupKey,
          attemptNumber: 1,
          providerMessageId: data.providerMessageId,
          status: 'DISPATCHED',
        },
      });
      await prisma.notification.update({
        where: { id: notif.id },
        data: { status: 'SENT' },
      });
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'P2002') {
        return; // Same-channel duplicate guarded by DB unique dedupKey
      }
      throw err;
    }

    // Schedule delayed WhatsApp failover check if SMS receipt hasn't arrived (catches 2% silent drops!)
    await whatsappQueue.add(
      'check-failover',
      { notificationId: notif.id, failoverCheckOnly: true },
      {
        jobId: `wa-failover-check-${notif.id}`,
        delay: Number(process.env.SMS_RECEIPT_WAIT_MS ?? 450),
        attempts: 3,
        backoff: { type: 'exponential', delay: 200 },
      },
    );
  },
  { connection: redis, concurrency: 5 },
);

// 3. WhatsApp failover sender with per-channel deduplication
const whatsappWorker = new Worker<{ notificationId: string; failoverCheckOnly?: boolean }>(
  QUEUE_NAMES.NOTIFICATIONS_WHATSAPP,
  async (job) => {
    const { notificationId } = job.data;
    const notif = await prisma.notification.findUnique({
      where: { id: notificationId },
      include: { attempts: true },
    });
    if (!notif) return;

    // If SMS (or previous attempt) already delivered, no failover needed!
    if (notif.status === 'DELIVERED' || notif.attempts.some((a) => a.status === 'DELIVERED')) {
      return;
    }

    const dedupKey = `${notif.id}:WHATSAPP`;
    if (notif.attempts.some((a) => a.dedupKey === dedupKey)) {
      logger.info({ dedupKey }, 'Same-channel WhatsApp duplicate prevented');
      return;
    }

    const p = notif.payload as { phone?: string; message?: string };
    const resp = await fetch(`${smsWhatsappUrl()}/whatsapp/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        to: p.phone ?? '+919800000000',
        body: p.message ?? 'ParikshaHub notification',
        receiptCallbackUrl: `${notificationsUrl()}/api/notifications/receipts`,
      }),
    });
    if (!resp.ok) throw new Error(`WhatsApp gateway error ${resp.status}`);
    const data = (await resp.json()) as { providerMessageId: string };

    try {
      await prisma.notificationAttempt.create({
        data: {
          notificationId: notif.id,
          channel: 'WHATSAPP',
          dedupKey,
          attemptNumber: 1,
          providerMessageId: data.providerMessageId,
          status: 'DISPATCHED',
        },
      });
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'P2002') return;
      throw err;
    }
  },
  { connection: redis, concurrency: 5 },
);

// 4. Department webhook delivery worker with HMAC signing, retries & DLQ
const webhookWorker = new Worker<{ deliveryId: string }>(
  QUEUE_NAMES.DEPARTMENT_WEBHOOKS,
  async (job) => {
    const delivery = await prisma.webhookDelivery.findUnique({
      where: { id: job.data.deliveryId },
      include: { webhook: true },
    });
    if (!delivery || delivery.status === 'DELIVERED') return;

    const resp = await fetch(delivery.webhook.endpointUrl, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-pariksha-signature': delivery.signature,
        'x-pariksha-event-id': delivery.eventId,
        'x-pariksha-event-type': delivery.eventType,
      },
      body: JSON.stringify(delivery.payload),
    });

    if (!resp.ok) {
      const errText = await resp.text();
      await prisma.webhookDelivery.update({
        where: { id: delivery.id },
        data: {
          attemptCount: { increment: 1 },
          lastHttpStatus: resp.status,
          status: 'RETRYING',
          lastError: errText.slice(0, 300),
          nextRetryAt: new Date(Date.now() + 1000),
        },
      });
      throw new Error(`Department webhook returned HTTP ${resp.status}`);
    }

    await prisma.webhookDelivery.update({
      where: { id: delivery.id },
      data: {
        attemptCount: { increment: 1 },
        lastHttpStatus: resp.status,
        status: 'DELIVERED',
        deliveredAt: new Date(),
        lastError: null,
      },
    });
  },
  { connection: redis, concurrency: 4 },
);

webhookWorker.on('failed', async (job, err) => {
  if (!job) return;
  const maxAttempts = job.opts.attempts ?? 1;
  if (job.attemptsMade >= maxAttempts) {
    const delivery = await prisma.webhookDelivery.findUnique({ where: { id: job.data.deliveryId } });
    if (delivery) {
      await prisma.$transaction([
        prisma.webhookDelivery.update({
          where: { id: delivery.id },
          data: { status: 'DEAD_LETTERED', lastError: err.message },
        }),
        prisma.deadLetterRecord.create({
          data: {
            sourceType: 'WEBHOOK',
            sourceId: delivery.id,
            eventType: delivery.eventType,
            payload: delivery.payload as object,
            error: err.message,
            attempts: delivery.attemptCount,
          },
        }),
      ]);
    }
  }
});

logger.info('Notification worker started (domain-events, sms, whatsapp, department-webhooks)');

async function shutdown() {
  await Promise.all([
    domainWorker.close(),
    smsWorker.close(),
    whatsappWorker.close(),
    webhookWorker.close(),
    smsQueue.close(),
    whatsappQueue.close(),
    webhookQueue.close(),
  ]);
  await redis.quit();
  await prisma.$disconnect();
  process.exit(0);
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
