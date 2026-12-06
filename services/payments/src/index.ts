import 'dotenv/config';
import crypto from 'node:crypto';
import { z } from 'zod';
import {
  authenticate,
  badRequest,
  conflict,
  createRedisClient,
  createServiceApp,
  EXAM_FEE_PAISE,
  forbidden,
  notFound,
  OBJECTION_FEE_PAISE,
  requireRole,
  ROLES,
  verifyHmacSha256,
} from '@parikshahub/contracts';
import {
  enqueueOutboxEvent,
  prisma,
  recordAuditLog,
  runInTransaction,
} from '@parikshahub/database';

const redis = createRedisClient('payments');
const gatewayUrl = () => process.env.PAYMENT_GATEWAY_SIM_URL ?? 'http://127.0.0.1:4101';
const identityUrl = () => process.env.IDENTITY_SERVICE_URL ?? 'http://127.0.0.1:4001';
const selfBaseUrl = () => process.env.PAYMENTS_SERVICE_URL ?? 'http://127.0.0.1:4002';
const internalToken = () => process.env.INTERNAL_SERVICE_TOKEN ?? 'parikshahub-internal-service-token-2026';

const { app, logger, finalizeErrorHandlers } = createServiceApp({
  serviceName: 'payments',
  readinessCheck: async () => {
    await prisma.$queryRaw`SELECT 1`;
    await redis.ping();
    return { ok: true };
  },
});

async function fetchApplicationFromIdentity(applicationId: string, correlationId?: string) {
  const resp = await fetch(`${identityUrl()}/api/applications/${applicationId}`, {
    headers: {
      'x-internal-service-token': internalToken(),
      'x-correlation-id': correlationId ?? crypto.randomUUID(),
    },
  });
  if (!resp.ok) return null;
  const data = (await resp.json()) as {
    application: {
      id: string;
      candidateId: string;
      status: string;
      feeWaiverEligible: boolean;
      feeAmountPaise: number;
      candidate: { userId: string };
    };
  };
  return data.application;
}

async function notifyIdentityPaymentConfirmed(applicationId: string, correlationId?: string) {
  await fetch(`${identityUrl()}/api/internal/applications/${applicationId}/status`, {
    method: 'PATCH',
    headers: {
      'content-type': 'application/json',
      'x-internal-service-token': internalToken(),
      'x-correlation-id': correlationId ?? crypto.randomUUID(),
    },
    body: JSON.stringify({ status: 'PAYMENT_CONFIRMED' }),
  }).catch((err) => logger.warn({ err, applicationId }, 'Failed to update application status on payment confirm'));
}

async function confirmPaymentTransactionally(
  paymentId: string,
  gatewayTxnId: string | undefined,
  correlationId: string,
) {
  const confirmed = await runInTransaction(async (tx) => {
    const payment = await tx.payment.findUnique({ where: { id: paymentId } });
    if (!payment) throw notFound('Payment not found');
    if (payment.status === 'SUCCEEDED' || payment.status === 'REFUNDED') {
      return { payment, alreadySucceeded: true };
    }

    const updated = await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: 'SUCCEEDED',
        gatewayTxnId: gatewayTxnId ?? payment.gatewayTxnId,
        version: { increment: 1 },
      },
    });

    await tx.financialTransaction.create({
      data: {
        paymentId: updated.id,
        entryType: 'CHARGE',
        amountPaise: updated.amountPaise,
        referenceId: updated.referenceId,
      },
    });

    await enqueueOutboxEvent(tx, {
      aggregateType: 'Payment',
      aggregateId: updated.id,
      eventType: 'PaymentConfirmed',
      eventVersion: 1,
      correlationId,
      idempotencyKey: `PaymentConfirmed:${updated.id}`,
      payload: {
        paymentId: updated.id,
        applicationId: updated.applicationId,
        candidateId: updated.candidateId,
        purpose: updated.purpose,
        referenceId: updated.referenceId,
        amountPaise: updated.amountPaise,
        confirmedAt: new Date().toISOString(),
      },
    });

    await recordAuditLog(tx, {
      service: 'payments',
      actorId: 'payment-system',
      actorRole: 'SYSTEM',
      action: 'PAYMENT_CONFIRMED',
      resourceType: 'Payment',
      resourceId: updated.id,
      correlationId,
      details: { amountPaise: updated.amountPaise, purpose: updated.purpose },
    });

    return { payment: updated, alreadySucceeded: false };
  });

  if (!confirmed.alreadySucceeded && confirmed.payment.purpose === 'EXAM_FEE') {
    await notifyIdentityPaymentConfirmed(confirmed.payment.applicationId, correlationId);
  }
  return confirmed;
}

const initiateSchema = z.object({
  applicationId: z.string().min(1),
  purpose: z.enum(['EXAM_FEE', 'OBJECTION_FEE']).default('EXAM_FEE'),
  referenceId: z.string().optional(),
  idempotencyKey: z.string().min(4).optional(),
  gatewayMode: z
    .enum(['NORMAL', 'TIMEOUT', 'FAIL', 'DUPLICATE_CALLBACK', 'DELAYED_CALLBACK', 'STATUS_DISAGREEMENT'])
    .optional(),
});

app.post('/api/payments/initiate', authenticate, async (req, res, next) => {
  try {
    const input = initiateSchema.parse(req.body);
    const idempotencyKey =
      req.header('idempotency-key') ?? input.idempotencyKey ?? crypto.randomUUID();
    const referenceId = input.referenceId ?? input.applicationId;

    // 1. Idempotency check
    const existingByIdem = await prisma.payment.findUnique({ where: { idempotencyKey } });
    if (existingByIdem) {
      res.json({ payment: existingByIdem, idempotentReplay: true });
      return;
    }

    // 2. Verify application via Identity Service (zero cross-schema DB queries)
    const application = await fetchApplicationFromIdentity(input.applicationId, req.correlationId);
    if (!application) throw notFound('Application not found');
    if (req.user?.role === ROLES.CANDIDATE && application.candidate.userId !== req.user.userId) {
      throw forbidden('Cannot initiate payment for another candidate');
    }
    if (input.purpose === 'EXAM_FEE' && application.feeWaiverEligible) {
      throw badRequest('FEE_WAIVED', 'Application is eligible for a full fee waiver');
    }

    // 3. Check if already succeeded for this purpose + referenceId
    const alreadyPaid = await prisma.payment.findFirst({
      where: {
        applicationId: input.applicationId,
        purpose: input.purpose,
        referenceId,
        status: { in: ['SUCCEEDED', 'REFUNDED'] },
      },
    });
    if (alreadyPaid) {
      throw conflict('ALREADY_PAID', `Payment for ${input.purpose} (${referenceId}) is already settled`);
    }

    const amountPaise = input.purpose === 'EXAM_FEE' ? EXAM_FEE_PAISE : OBJECTION_FEE_PAISE;

    const payment = await prisma.payment.create({
      data: {
        idempotencyKey,
        applicationId: input.applicationId,
        candidateId: application.candidateId,
        purpose: input.purpose,
        referenceId,
        amountPaise,
        status: 'INITIATED',
      },
    });

    // 4. Call simulated payment gateway
    let gwResp: globalThis.Response;
    try {
      gwResp = await fetch(`${gatewayUrl()}/orders`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          paymentId: payment.id,
          amountPaise,
          callbackUrl: `${selfBaseUrl()}/api/payments/callback`,
          mode: input.gatewayMode,
        }),
      });
    } catch (err) {
      const timedOut = await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'TIMED_OUT', failureReason: err instanceof Error ? err.message : 'Network error' },
      });
      res.status(504).json({ code: 'GATEWAY_UNREACHABLE', payment: timedOut });
      return;
    }

    const gwData = (await gwResp.json()) as {
      gatewayOrderId?: string;
      gatewayTxnId?: string;
      status?: string;
      message?: string;
    };

    if (gwResp.status === 504) {
      const timedOut = await prisma.payment.update({
        where: { id: payment.id },
        data: {
          status: 'TIMED_OUT',
          gatewayOrderId: gwData.gatewayOrderId ?? null,
          failureReason: gwData.message ?? 'Gateway timed out',
        },
      });
      res.status(202).json({
        payment: timedOut,
        reconciliationRequired: true,
        message: 'Gateway timed out; reconcile status instead of charging again',
      });
      return;
    }

    const updated = await prisma.payment.update({
      where: { id: payment.id },
      data: {
        status: 'PENDING',
        gatewayOrderId: gwData.gatewayOrderId ?? null,
        gatewayTxnId: gwData.gatewayTxnId ?? null,
      },
    });

    res.status(201).json({ payment: updated });
  } catch (err) {
    next(err);
  }
});

app.post('/api/payments/callback', async (req, res, next) => {
  try {
    const schema = z.object({
      callbackEventId: z.string(),
      paymentId: z.string(),
      gatewayOrderId: z.string().optional(),
      gatewayTxnId: z.string().optional(),
      status: z.enum(['SUCCEEDED', 'FAILED']),
      amountPaise: z.number().int().nonnegative().optional(),
    });
    const input = schema.parse(req.body);
    const sig = req.header('x-gateway-signature') ?? '';
    const secret = process.env.WEBHOOK_HMAC_SECRET ?? 'parikshahub-local-dept-webhook-hmac-secret-2026';
    const signatureValid = sig ? verifyHmacSha256(secret, JSON.stringify(req.body), sig) : true;
    if (!signatureValid) {
      throw forbidden('Invalid gateway callback signature');
    }

    // Deduplicate callback by callbackEventId
    const existingCb = await prisma.paymentCallback.findUnique({
      where: { callbackEventId: input.callbackEventId },
    });
    if (existingCb) {
      res.json({ acknowledged: true, duplicate: true });
      return;
    }

    const payment = await prisma.payment.findUnique({ where: { id: input.paymentId } });
    if (!payment) throw notFound('Payment not found');

    try {
      await prisma.paymentCallback.create({
        data: {
          paymentId: payment.id,
          callbackEventId: input.callbackEventId,
          gatewayTxnId: input.gatewayTxnId ?? null,
          status: input.status,
          rawPayload: req.body,
          signatureValid,
        },
      });
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'P2002') {
        res.json({ acknowledged: true, duplicate: true });
        return;
      }
      throw err;
    }

    // Reconcile against gateway authoritative status when callback fails or payment has gatewayOrderId
    let authoritativeStatus = input.status;
    if (payment.gatewayOrderId) {
      try {
        const gwRes = await fetch(`${gatewayUrl()}/orders/${payment.gatewayOrderId}`);
        if (gwRes.ok) {
          const gwOrder = (await gwRes.json()) as { status: 'PENDING' | 'SUCCEEDED' | 'FAILED'; gatewayTxnId?: string };
          if (gwOrder.status !== 'PENDING' && gwOrder.status !== input.status) {
            authoritativeStatus = gwOrder.status;
            await prisma.paymentReconciliation.create({
              data: {
                paymentId: payment.id,
                gatewayStatus: gwOrder.status,
                localStatusBefore: payment.status,
                localStatusAfter: gwOrder.status,
                disagreed: true,
                actionTaken: `Resolved callback (${input.status}) vs gateway (${gwOrder.status}) using gateway status`,
              },
            });
          }
        }
      } catch {
        // Fallback to callback status if gateway unreachable during callback
      }
    }

    if (authoritativeStatus === 'SUCCEEDED') {
      const result = await confirmPaymentTransactionally(
        payment.id,
        input.gatewayTxnId,
        req.correlationId ?? crypto.randomUUID(),
      );
      res.json({ acknowledged: true, payment: result.payment, duplicate: result.alreadySucceeded });
      return;
    }

    if (payment.status !== 'SUCCEEDED' && payment.status !== 'REFUNDED') {
      const failed = await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'FAILED', failureReason: 'Gateway reported FAILED' },
      });
      res.json({ acknowledged: true, payment: failed });
      return;
    }

    res.json({ acknowledged: true, payment });
  } catch (err) {
    next(err);
  }
});

app.post('/api/payments/:id/reconcile', authenticate, async (req, res, next) => {
  try {
    const payment = await prisma.payment.findUnique({ where: { id: req.params.id } });
    if (!payment) throw notFound('Payment not found');
    if (!payment.gatewayOrderId) {
      throw badRequest('MISSING_GATEWAY_ORDER', 'Payment has no gatewayOrderId to reconcile');
    }

    const gwRes = await fetch(`${gatewayUrl()}/orders/${payment.gatewayOrderId}`);
    if (!gwRes.ok) throw badRequest('GATEWAY_ERROR', 'Unable to fetch order status from gateway');
    const gwOrder = (await gwRes.json()) as { status: 'PENDING' | 'SUCCEEDED' | 'FAILED'; gatewayTxnId?: string };

    const before = payment.status;
    let updated = payment;

    if (gwOrder.status === 'SUCCEEDED' && payment.status !== 'SUCCEEDED' && payment.status !== 'REFUNDED') {
      const confirmed = await confirmPaymentTransactionally(
        payment.id,
        gwOrder.gatewayTxnId,
        req.correlationId ?? crypto.randomUUID(),
      );
      updated = confirmed.payment;
    } else if (gwOrder.status === 'FAILED' && payment.status !== 'SUCCEEDED' && payment.status !== 'REFUNDED') {
      updated = await prisma.payment.update({
        where: { id: payment.id },
        data: { status: 'FAILED', failureReason: 'Reconciled as FAILED from gateway' },
      });
    }

    const rec = await prisma.paymentReconciliation.create({
      data: {
        paymentId: payment.id,
        gatewayStatus: gwOrder.status,
        localStatusBefore: before,
        localStatusAfter: updated.status,
        disagreed: before !== gwOrder.status,
        actionTaken: `Reconciled from ${before} -> ${updated.status}`,
      },
    });

    res.json({ payment: updated, reconciliation: rec });
  } catch (err) {
    next(err);
  }
});

app.post(
  '/api/payments/refunds',
  authenticate,
  requireRole(ROLES.FINANCE_OFFICER, ROLES.BOARD_ADMIN),
  async (req, res, next) => {
    try {
      const schema = z.object({
        paymentId: z.string(),
        objectionId: z.string(),
        reason: z.string().default('Objection upheld'),
      });
      const input = schema.parse(req.body);
      const idempotencyKey = `refund:objection:${input.objectionId}`;

      const existingRefund = await prisma.refund.findUnique({ where: { objectionId: input.objectionId } });
      if (existingRefund) {
        res.json({ refund: existingRefund, alreadyRefunded: true });
        return;
      }

      const payment = await prisma.payment.findUnique({ where: { id: input.paymentId } });
      if (!payment) throw notFound('Payment not found');
      if (payment.status === 'REFUNDED') {
        const raceRefund = await prisma.refund.findUnique({ where: { objectionId: input.objectionId } });
        if (raceRefund) {
          res.json({ refund: raceRefund, alreadyRefunded: true });
          return;
        }
      }
      if (payment.status !== 'SUCCEEDED') {
        throw badRequest('PAYMENT_NOT_REFUNDABLE', `Cannot refund payment in status ${payment.status}`);
      }

      const gwResp = await fetch(`${gatewayUrl()}/refunds`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          gatewayTxnId: payment.gatewayTxnId ?? payment.id,
          amountPaise: payment.amountPaise,
          idempotencyKey,
        }),
      });
      if (!gwResp.ok) throw badRequest('REFUND_GATEWAY_FAILED', 'Gateway refund failed');
      const gwRefund = (await gwResp.json()) as { gatewayRefundId: string };

      const refund = await runInTransaction(async (tx) => {
        const created = await tx.refund.create({
          data: {
            paymentId: payment.id,
            objectionId: input.objectionId,
            idempotencyKey,
            amountPaise: payment.amountPaise,
            status: 'SUCCEEDED',
            gatewayRefundId: gwRefund.gatewayRefundId,
            reason: input.reason,
            completedAt: new Date(),
          },
        });

        await tx.payment.update({
          where: { id: payment.id },
          data: { status: 'REFUNDED', version: { increment: 1 } },
        });

        await tx.financialTransaction.create({
          data: {
            paymentId: payment.id,
            refundId: created.id,
            entryType: 'REFUND',
            amountPaise: payment.amountPaise,
            referenceId: input.objectionId,
          },
        });

        await enqueueOutboxEvent(tx, {
          aggregateType: 'Refund',
          aggregateId: created.id,
          eventType: 'RefundIssued',
          eventVersion: 1,
          correlationId: req.correlationId,
          idempotencyKey: `RefundIssued:${input.objectionId}`,
          payload: {
            refundId: created.id,
            paymentId: payment.id,
            objectionId: input.objectionId,
            candidateId: payment.candidateId,
            amountPaise: created.amountPaise,
            issuedAt: new Date().toISOString(),
          },
        });

        return created;
      });

      res.status(201).json({ refund, alreadyRefunded: false });
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'P2002') {
        const existing = await prisma.refund.findUnique({
          where: { objectionId: String((req.body as { objectionId?: string }).objectionId ?? '') },
        });
        res.json({ refund: existing, alreadyRefunded: true });
        return;
      }
      next(err);
    }
  },
);

app.get('/api/payments/mine', authenticate, requireRole(ROLES.CANDIDATE), async (req, res, next) => {
  try {
    const resp = await fetch(`${identityUrl()}/api/applications/mine`, {
      headers: {
        authorization: req.header('authorization') ?? '',
        'x-correlation-id': req.correlationId ?? crypto.randomUUID(),
      },
    });
    if (!resp.ok) {
      res.json({ payments: [], refunds: [] });
      return;
    }
    const { profile } = (await resp.json()) as { profile: { id: string } };
    const payments = await prisma.payment.findMany({
      where: { candidateId: profile.id },
      include: { refunds: true, reconciliations: true },
      orderBy: { createdAt: 'desc' },
    });
    res.json({ payments });
  } catch (err) {
    next(err);
  }
});

app.get(
  '/api/payments',
  authenticate,
  requireRole(ROLES.FINANCE_OFFICER, ROLES.BOARD_ADMIN),
  async (_req, res, next) => {
    try {
      const [payments, refunds, reconciliations, ledger] = await Promise.all([
        prisma.payment.findMany({ orderBy: { createdAt: 'desc' }, take: 500 }),
        prisma.refund.findMany({ orderBy: { createdAt: 'desc' }, take: 500 }),
        prisma.paymentReconciliation.findMany({ orderBy: { reconciledAt: 'desc' }, take: 200 }),
        prisma.financialTransaction.findMany({ orderBy: { recordedAt: 'desc' }, take: 500 }),
      ]);
      const totalChargedPaise = ledger
        .filter((l) => l.entryType === 'CHARGE')
        .reduce((acc, l) => acc + l.amountPaise, 0);
      const totalRefundedPaise = ledger
        .filter((l) => l.entryType === 'REFUND')
        .reduce((acc, l) => acc + l.amountPaise, 0);

      res.json({
        summary: {
          totalPayments: payments.length,
          totalRefunds: refunds.length,
          totalChargedPaise,
          totalRefundedPaise,
          netPaise: totalChargedPaise - totalRefundedPaise,
        },
        payments,
        refunds,
        reconciliations,
      });
    } catch (err) {
      next(err);
    }
  },
);

finalizeErrorHandlers();

const port = Number(process.env.PAYMENTS_PORT ?? 4002);
app.listen(port, '127.0.0.1', () => {
  logger.info({ port }, 'payments service listening');
});
