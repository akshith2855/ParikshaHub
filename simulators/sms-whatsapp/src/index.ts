import 'dotenv/config';
import crypto from 'node:crypto';
import { z } from 'zod';
import { createServiceApp } from '@parikshahub/contracts';

interface DispatchedMessage {
  providerMessageId: string;
  channel: 'SMS' | 'WHATSAPP';
  to: string;
  body: string;
  droppedSilently: boolean;
  receiptStatus: 'DELIVERED' | 'DROPPED';
  sentAt: string;
}

const messages: DispatchedMessage[] = [];
let smsDropRate = 0.02; // 2% silent drop per assessment spec
let windowStartMs = Date.now();
let windowCount = 0;

const { app, logger, finalizeErrorHandlers } = createServiceApp({
  serviceName: 'sms-whatsapp-sim',
  enableRateLimit: false,
});

app.post('/admin/config', (req, res) => {
  const schema = z.object({
    smsDropRate: z.number().min(0).max(1).optional(),
  });
  const parsed = schema.parse(req.body);
  if (parsed.smsDropRate !== undefined) smsDropRate = parsed.smsDropRate;
  res.json({ smsDropRate });
});

app.get('/messages', (_req, res) => {
  res.json({ count: messages.length, messages: messages.slice(-200) });
});

app.post('/sms/send', (req, res) => {
  const now = Date.now();
  if (now - windowStartMs >= 1000) {
    windowStartMs = now;
    windowCount = 0;
  }
  windowCount += 1;
  if (windowCount > 100) {
    res.status(429).json({ code: 'SMS_RATE_LIMIT', message: 'SMS gateway capacity 100 msg/sec exceeded' });
    return;
  }

  const schema = z.object({
    to: z.string(),
    body: z.string(),
    receiptCallbackUrl: z.string().url().optional(),
    forceDrop: z.boolean().optional(),
  });
  const input = schema.parse(req.body);
  const providerMessageId = `SMS-${crypto.randomUUID().slice(0, 12)}`;
  const dropped = input.forceDrop ?? Math.random() < smsDropRate;

  const entry: DispatchedMessage = {
    providerMessageId,
    channel: 'SMS',
    to: input.to,
    body: input.body,
    droppedSilently: dropped,
    receiptStatus: dropped ? 'DROPPED' : 'DELIVERED',
    sentAt: new Date().toISOString(),
  };
  messages.push(entry);

  // Provider always returns 202 Accepted; if NOT dropped silently, sends delayed delivery receipt
  if (!dropped && input.receiptCallbackUrl) {
    setTimeout(() => {
      void fetch(input.receiptCallbackUrl!, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          providerMessageId,
          channel: 'SMS',
          status: 'DELIVERED',
          deliveredAt: new Date().toISOString(),
        }),
      }).catch(() => {});
    }, 80);
  }

  res.status(202).json({ providerMessageId, accepted: true });
});

app.post('/whatsapp/send', (req, res) => {
  const schema = z.object({
    to: z.string(),
    body: z.string(),
    receiptCallbackUrl: z.string().url().optional(),
  });
  const input = schema.parse(req.body);
  const providerMessageId = `WA-${crypto.randomUUID().slice(0, 12)}`;

  const entry: DispatchedMessage = {
    providerMessageId,
    channel: 'WHATSAPP',
    to: input.to,
    body: input.body,
    droppedSilently: false,
    receiptStatus: 'DELIVERED',
    sentAt: new Date().toISOString(),
  };
  messages.push(entry);

  if (input.receiptCallbackUrl) {
    setTimeout(() => {
      void fetch(input.receiptCallbackUrl!, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          providerMessageId,
          channel: 'WHATSAPP',
          status: 'DELIVERED',
          deliveredAt: new Date().toISOString(),
        }),
      }).catch(() => {});
    }, 60);
  }

  res.status(202).json({ providerMessageId, accepted: true });
});

finalizeErrorHandlers();

const port = Number(process.env.SMS_WHATSAPP_SIM_PORT ?? 4103);
app.listen(port, '127.0.0.1', () => {
  logger.info({ port }, 'SMS & WhatsApp simulator listening');
});
