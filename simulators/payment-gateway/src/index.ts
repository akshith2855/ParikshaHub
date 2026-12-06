import 'dotenv/config';
import crypto from 'node:crypto';
import express from 'express';
import { z } from 'zod';
import { createServiceApp, signHmacSha256 } from '@parikshahub/contracts';

type GatewayMode = 'NORMAL' | 'TIMEOUT' | 'FAIL' | 'DUPLICATE_CALLBACK' | 'DELAYED_CALLBACK' | 'STATUS_DISAGREEMENT';

interface GatewayOrder {
  gatewayOrderId: string;
  gatewayTxnId: string;
  paymentId: string;
  amountPaise: number;
  callbackUrl: string;
  status: 'PENDING' | 'SUCCEEDED' | 'FAILED';
  mode: GatewayMode;
  createdAt: string;
}

const orders = new Map<string, GatewayOrder>();
const refunds = new Map<string, { gatewayRefundId: string; gatewayTxnId: string; amountPaise: number; status: string }>();
let defaultMode: GatewayMode = 'NORMAL';

const { app, logger, finalizeErrorHandlers } = createServiceApp({
  serviceName: 'payment-gateway-sim',
  enableRateLimit: false,
});

app.post('/admin/mode', (req, res) => {
  const schema = z.object({
    mode: z.enum(['NORMAL', 'TIMEOUT', 'FAIL', 'DUPLICATE_CALLBACK', 'DELAYED_CALLBACK', 'STATUS_DISAGREEMENT']),
  });
  const parsed = schema.parse(req.body);
  defaultMode = parsed.mode;
  logger.info({ mode: defaultMode }, 'Updated payment gateway simulator mode');
  res.json({ mode: defaultMode });
});

app.post('/orders', async (req, res) => {
  const schema = z.object({
    paymentId: z.string(),
    amountPaise: z.number().int().positive(),
    callbackUrl: z.string().url(),
    mode: z
      .enum(['NORMAL', 'TIMEOUT', 'FAIL', 'DUPLICATE_CALLBACK', 'DELAYED_CALLBACK', 'STATUS_DISAGREEMENT'])
      .optional(),
  });
  const input = schema.parse(req.body);
  const mode = input.mode ?? defaultMode;
  const gatewayOrderId = `GWO-${crypto.randomUUID().slice(0, 12)}`;
  const gatewayTxnId = `GWT-${crypto.randomUUID().slice(0, 12)}`;

  const finalStatus: GatewayOrder['status'] = mode === 'FAIL' ? 'FAILED' : 'SUCCEEDED';
  const order: GatewayOrder = {
    gatewayOrderId,
    gatewayTxnId,
    paymentId: input.paymentId,
    amountPaise: input.amountPaise,
    callbackUrl: input.callbackUrl,
    status: mode === 'TIMEOUT' ? 'SUCCEEDED' : finalStatus, // Gateway actually succeeded even when response times out!
    mode,
    createdAt: new Date().toISOString(),
  };
  orders.set(gatewayOrderId, order);

  const sendCallback = async (callbackStatus: 'SUCCEEDED' | 'FAILED', callbackEventId?: string) => {
    const payload = {
      callbackEventId: callbackEventId ?? `CB-${crypto.randomUUID()}`,
      paymentId: order.paymentId,
      gatewayOrderId: order.gatewayOrderId,
      gatewayTxnId: order.gatewayTxnId,
      status: callbackStatus,
      amountPaise: order.amountPaise,
      occurredAt: new Date().toISOString(),
    };
    const secret = process.env.WEBHOOK_HMAC_SECRET ?? 'parikshahub-local-dept-webhook-hmac-secret-2026';
    const signature = signHmacSha256(secret, JSON.stringify(payload));
    try {
      await fetch(order.callbackUrl, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-gateway-signature': signature,
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      logger.warn({ err, gatewayOrderId }, 'Failed to deliver gateway callback');
    }
  };

  if (mode === 'TIMEOUT') {
    // Simulate gateway timeout to caller while gateway processed order internally
    res.status(504).json({ code: 'GATEWAY_TIMEOUT', message: 'Simulated upstream timeout', gatewayOrderId });
    return;
  }

  if (mode === 'DUPLICATE_CALLBACK') {
    setTimeout(() => {
      void sendCallback('SUCCEEDED');
      setTimeout(() => void sendCallback('SUCCEEDED'), 150);
    }, 50);
  } else if (mode === 'DELAYED_CALLBACK') {
    setTimeout(() => void sendCallback('SUCCEEDED'), 800);
  } else if (mode === 'STATUS_DISAGREEMENT') {
    // Callback claims FAILED, while gateway status query reports SUCCEEDED!
    setTimeout(() => void sendCallback('FAILED'), 50);
  } else {
    setTimeout(() => void sendCallback(finalStatus), 50);
  }

  res.status(201).json({
    gatewayOrderId,
    gatewayTxnId,
    status: 'PENDING',
    mode,
  });
});

app.get('/orders/:gatewayOrderId', (req, res) => {
  const order = orders.get(req.params.gatewayOrderId);
  if (!order) {
    res.status(404).json({ code: 'ORDER_NOT_FOUND', message: 'Gateway order not found' });
    return;
  }
  res.json({
    gatewayOrderId: order.gatewayOrderId,
    gatewayTxnId: order.gatewayTxnId,
    paymentId: order.paymentId,
    amountPaise: order.amountPaise,
    status: order.status,
    mode: order.mode,
  });
});

app.post('/refunds', (req, res) => {
  const schema = z.object({
    gatewayTxnId: z.string(),
    amountPaise: z.number().int().positive(),
    idempotencyKey: z.string(),
  });
  const input = schema.parse(req.body);
  const existing = refunds.get(input.idempotencyKey);
  if (existing) {
    res.json(existing);
    return;
  }
  const created = {
    gatewayRefundId: `GWR-${crypto.randomUUID().slice(0, 12)}`,
    gatewayTxnId: input.gatewayTxnId,
    amountPaise: input.amountPaise,
    status: 'SUCCEEDED',
  };
  refunds.set(input.idempotencyKey, created);
  res.status(201).json(created);
});

finalizeErrorHandlers();

const port = Number(process.env.PAYMENT_GATEWAY_SIM_PORT ?? 4101);
app.listen(port, '127.0.0.1', () => {
  logger.info({ port }, 'Payment gateway simulator listening');
});
