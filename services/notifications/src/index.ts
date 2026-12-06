import 'dotenv/config';
import crypto from 'node:crypto';
import { Queue } from 'bullmq';
import { z } from 'zod';
import {
  authenticate,
  canonicalJsonStringify,
  createRedisClient,
  createServiceApp,
  forbidden,
  notFound,
  QUEUE_NAMES,
  requireRole,
  ROLES,
  signHmacSha256,
} from '@parikshahub/contracts';
import { prisma, runInTransaction } from '@parikshahub/database';

const redis = createRedisClient('notifications');
const webhookQueue = new Queue(QUEUE_NAMES.DEPARTMENT_WEBHOOKS, { connection: redis });
const smsQueue = new Queue(QUEUE_NAMES.NOTIFICATIONS_SMS, { connection: redis });
const whatsappQueue = new Queue(QUEUE_NAMES.NOTIFICATIONS_WHATSAPP, { connection: redis });

const identityUrl = () => process.env.IDENTITY_SERVICE_URL ?? 'http://127.0.0.1:4001';

const { app, logger, finalizeErrorHandlers } = createServiceApp({
  serviceName: 'notifications',
  readinessCheck: async () => {
    await prisma.$queryRaw`SELECT 1`;
    await redis.ping();
    return { ok: true };
  },
});

// Delivery receipt callback from SMS / WhatsApp simulator
app.post('/api/notifications/receipts', async (req, res, next) => {
  try {
    const input = z
      .object({
        providerMessageId: z.string(),
        channel: z.enum(['SMS', 'WHATSAPP']),
        status: z.enum(['DELIVERED', 'FAILED']),
        deliveredAt: z.string().optional(),
      })
      .parse(req.body);

    const existing = await prisma.deliveryReceipt.findUnique({
      where: { providerMessageId: input.providerMessageId },
    });
    if (existing) {
      res.json({ acknowledged: true, duplicate: true });
      return;
    }

    await runInTransaction(async (tx) => {
      await tx.deliveryReceipt.create({
        data: {
          providerMessageId: input.providerMessageId,
          channel: input.channel,
          status: input.status,
          rawPayload: req.body,
        },
      });

      const attempt = await tx.notificationAttempt.findUnique({
        where: { providerMessageId: input.providerMessageId },
      });
      if (attempt) {
        await tx.notificationAttempt.update({
          where: { id: attempt.id },
          data: { status: input.status },
        });
        if (input.status === 'DELIVERED') {
          await tx.notification.update({
            where: { id: attempt.notificationId },
            data: { status: 'DELIVERED' },
          });
        }
      }
    });

    res.json({ acknowledged: true });
  } catch (err) {
    next(err);
  }
});

// Reconcile pending/dropped SMS notifications and failover to WhatsApp
app.post(
  '/api/notifications/reconcile-sms',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN),
  async (_req, res, next) => {
    try {
      const pendingSmsNotifications = await prisma.notification.findMany({
        where: {
          status: { in: ['PENDING', 'SENT'] },
        },
        include: { attempts: true },
      });

      let failoverQueued = 0;
      for (const notif of pendingSmsNotifications) {
        const hasDelivered = notif.attempts.some((a) => a.status === 'DELIVERED');
        if (hasDelivered) continue;

        const hasWhatsappAttempt = notif.attempts.some((a) => a.channel === 'WHATSAPP');
        if (!hasWhatsappAttempt) {
          await whatsappQueue.add(
            'send-whatsapp',
            { notificationId: notif.id },
            { jobId: `wa-${notif.id}`, attempts: 3, backoff: { type: 'exponential', delay: 200 } },
          );
          failoverQueued += 1;
        }
      }

      res.json({ checked: pendingSmsNotifications.length, failoverQueued });
    } catch (err) {
      next(err);
    }
  },
);

// Retry/reconcile failed or dead-lettered department webhooks after outage recovery
app.post(
  '/api/webhooks/reconcile',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN, ROLES.DEPARTMENT_USER),
  async (req, res, next) => {
    try {
      const departmentCode =
        req.user?.role === ROLES.DEPARTMENT_USER
          ? req.user.departmentCode
          : typeof req.body?.departmentCode === 'string'
            ? req.body.departmentCode
            : undefined;

      const deliveries = await prisma.webhookDelivery.findMany({
        where: {
          status: { in: ['PENDING', 'RETRYING', 'DEAD_LETTERED'] },
          ...(departmentCode ? { webhook: { departmentCode } } : {}),
        },
        include: { webhook: true },
      });

      for (const d of deliveries) {
        await prisma.webhookDelivery.update({
          where: { id: d.id },
          data: { status: 'RETRYING' },
        });
        await webhookQueue.add(
          'deliver-webhook',
          { deliveryId: d.id },
          {
            jobId: `wh-reconcile-${d.id}-${Date.now()}`,
            attempts: 5,
            backoff: { type: 'exponential', delay: 250 },
          },
        );
      }

      res.json({ requeuedCount: deliveries.length });
    } catch (err) {
      next(err);
    }
  },
);

// Manual verify signature helper for department users
app.post(
  '/api/webhooks/verify-signature',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN, ROLES.DEPARTMENT_USER),
  (req, res) => {
    const schema = z.object({
      payload: z.record(z.unknown()),
      signature: z.string(),
    });
    const input = schema.parse(req.body);
    const secret = process.env.WEBHOOK_HMAC_SECRET ?? 'parikshahub-local-dept-webhook-hmac-secret-2026';
    const expected = signHmacSha256(secret, canonicalJsonStringify(input.payload));
    res.json({ valid: expected === input.signature, expected });
  },
);

app.get('/api/notifications/mine', authenticate, requireRole(ROLES.CANDIDATE), async (req, res, next) => {
  try {
    const resp = await fetch(`${identityUrl()}/api/applications/mine`, {
      headers: {
        authorization: req.header('authorization') ?? '',
        'x-correlation-id': req.correlationId ?? crypto.randomUUID(),
      },
    });
    if (!resp.ok) {
      res.json({ notifications: [] });
      return;
    }
    const { profile } = (await resp.json()) as { profile: { id: string } };
    const notifications = await prisma.notification.findMany({
      where: { candidateId: profile.id },
      include: { attempts: true },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ notifications });
  } catch (err) {
    next(err);
  }
});

app.get(
  '/api/notifications',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN),
  async (_req, res, next) => {
    try {
      const [notifications, deliveries, deadLetters] = await Promise.all([
        prisma.notification.findMany({
          include: { attempts: true },
          orderBy: { createdAt: 'desc' },
          take: 200,
        }),
        prisma.webhookDelivery.findMany({
          include: { webhook: true },
          orderBy: { createdAt: 'desc' },
          take: 200,
        }),
        prisma.deadLetterRecord.findMany({ orderBy: { createdAt: 'desc' }, take: 100 }),
      ]);
      res.json({ notifications, webhookDeliveries: deliveries, deadLetters });
    } catch (err) {
      next(err);
    }
  },
);

app.get(
  '/api/webhooks/deliveries',
  authenticate,
  requireRole(ROLES.BOARD_ADMIN, ROLES.DEPARTMENT_USER),
  async (req, res, next) => {
    try {
      const deptCode =
        req.user?.role === ROLES.DEPARTMENT_USER
          ? req.user.departmentCode
          : typeof req.query.departmentCode === 'string'
            ? req.query.departmentCode
            : undefined;

      if (req.user?.role === ROLES.DEPARTMENT_USER && !deptCode) {
        throw forbidden('Department code missing on token');
      }

      const deliveries = await prisma.webhookDelivery.findMany({
        where: deptCode ? { webhook: { departmentCode: deptCode } } : undefined,
        include: { webhook: { select: { departmentCode: true, endpointUrl: true } } },
        orderBy: { createdAt: 'desc' },
        take: 200,
      });
      res.json({ deliveries });
    } catch (err) {
      next(err);
    }
  },
);

app.get('/api/queues/stats', authenticate, requireRole(ROLES.BOARD_ADMIN), async (_req, res, next) => {
  try {
    const admitBulk = new Queue(QUEUE_NAMES.ADMIT_CARD_BULK, { connection: redis });
    const admitPriority = new Queue(QUEUE_NAMES.ADMIT_CARD_PRIORITY, { connection: redis });
    const scoring = new Queue(QUEUE_NAMES.SCORING_RUNS, { connection: redis });
    const domainEvents = new Queue(QUEUE_NAMES.DOMAIN_EVENTS, { connection: redis });

    const [bulkCounts, prioCounts, scoringCounts, smsCounts, waCounts, whCounts, domainCounts] =
      await Promise.all([
        admitBulk.getJobCounts(),
        admitPriority.getJobCounts(),
        scoring.getJobCounts(),
        smsQueue.getJobCounts(),
        whatsappQueue.getJobCounts(),
        webhookQueue.getJobCounts(),
        domainEvents.getJobCounts(),
      ]);

    await Promise.all([admitBulk.close(), admitPriority.close(), scoring.close(), domainEvents.close()]);

    const pendingOutbox = await prisma.outboxEvent.count({ where: { status: 'PENDING' } });
    const dlqCount = await prisma.deadLetterRecord.count({ where: { resolved: false } });

    res.json({
      pendingOutbox,
      unresolvedDeadLetters: dlqCount,
      queues: {
        [QUEUE_NAMES.ADMIT_CARD_BULK]: bulkCounts,
        [QUEUE_NAMES.ADMIT_CARD_PRIORITY]: prioCounts,
        [QUEUE_NAMES.SCORING_RUNS]: scoringCounts,
        [QUEUE_NAMES.NOTIFICATIONS_SMS]: smsCounts,
        [QUEUE_NAMES.NOTIFICATIONS_WHATSAPP]: waCounts,
        [QUEUE_NAMES.DEPARTMENT_WEBHOOKS]: whCounts,
        [QUEUE_NAMES.DOMAIN_EVENTS]: domainCounts,
      },
    });
  } catch (err) {
    next(err);
  }
});

app.get('/api/notifications/:id', authenticate, async (req, res, next) => {
  try {
    const notif = await prisma.notification.findUnique({
      where: { id: req.params.id },
      include: { attempts: true },
    });
    if (!notif) throw notFound('Notification not found');
    res.json({ notification: notif });
  } catch (err) {
    next(err);
  }
});

finalizeErrorHandlers();

const port = Number(process.env.NOTIFICATIONS_PORT ?? 4005);
app.listen(port, '127.0.0.1', () => {
  logger.info({ port }, 'notifications service listening');
});
