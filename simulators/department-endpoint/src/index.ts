import 'dotenv/config';
import { z } from 'zod';
import { canonicalJsonStringify, createServiceApp, verifyHmacSha256 } from '@parikshahub/contracts';

interface ReceivedWebhook {
  departmentCode: string;
  eventId: string;
  eventType: string;
  signatureValid: boolean;
  payload: unknown;
  receivedAt: string;
}

const outageDepartments = new Set<string>();
const received: ReceivedWebhook[] = [];

const { app, logger, finalizeErrorHandlers } = createServiceApp({
  serviceName: 'department-endpoint-sim',
  enableRateLimit: false,
});

app.post('/admin/outage', (req, res) => {
  const schema = z.object({
    departmentCode: z.string(),
    down: z.boolean(),
  });
  const parsed = schema.parse(req.body);
  if (parsed.down) outageDepartments.add(parsed.departmentCode);
  else outageDepartments.delete(parsed.departmentCode);
  res.json({ outageDepartments: Array.from(outageDepartments) });
});

app.get('/received', (req, res) => {
  const dept = typeof req.query.departmentCode === 'string' ? req.query.departmentCode : undefined;
  const items = dept ? received.filter((r) => r.departmentCode === dept) : received;
  res.json({ count: items.length, items });
});

app.post('/webhooks/:departmentCode', (req, res) => {
  const { departmentCode } = req.params;
  if (outageDepartments.has(departmentCode) || outageDepartments.has('ALL')) {
    res.status(503).json({ code: 'DEPARTMENT_UNAVAILABLE', message: 'Simulated department endpoint outage' });
    return;
  }

  const secret = process.env.WEBHOOK_HMAC_SECRET ?? 'parikshahub-local-dept-webhook-hmac-secret-2026';
  const signature = req.header('x-pariksha-signature') ?? '';
  const eventId = req.header('x-pariksha-event-id') ?? 'unknown';
  const eventType = req.header('x-pariksha-event-type') ?? 'unknown';
  const rawBody = canonicalJsonStringify(req.body);
  const signatureValid = verifyHmacSha256(secret, rawBody, signature);

  if (!signatureValid) {
    res.status(401).json({ code: 'INVALID_SIGNATURE', message: 'HMAC signature verification failed' });
    return;
  }

  received.push({
    departmentCode,
    eventId,
    eventType,
    signatureValid,
    payload: req.body,
    receivedAt: new Date().toISOString(),
  });

  res.status(200).json({ acknowledged: true, eventId, departmentCode });
});

finalizeErrorHandlers();

const port = Number(process.env.DEPARTMENT_ENDPOINT_SIM_PORT ?? 4104);
app.listen(port, '127.0.0.1', () => {
  logger.info({ port }, 'Department webhook endpoint simulator listening');
});
