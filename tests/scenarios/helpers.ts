import 'dotenv/config';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const ROOT_DIR = path.resolve(__dirname, '../..');

export const URLS = {
  identity: process.env.IDENTITY_SERVICE_URL ?? 'http://127.0.0.1:4001',
  payments: process.env.PAYMENTS_SERVICE_URL ?? 'http://127.0.0.1:4002',
  examOps: process.env.EXAM_OPS_SERVICE_URL ?? 'http://127.0.0.1:4003',
  assessment: process.env.ASSESSMENT_SERVICE_URL ?? 'http://127.0.0.1:4004',
  notifications: process.env.NOTIFICATIONS_SERVICE_URL ?? 'http://127.0.0.1:4005',
  gatewaySim: process.env.PAYMENT_GATEWAY_SIM_URL ?? 'http://127.0.0.1:4101',
  scanningSim: process.env.SCANNING_HUB_SIM_URL ?? 'http://127.0.0.1:4102',
  smsSim: process.env.SMS_WHATSAPP_SIM_URL ?? 'http://127.0.0.1:4103',
  deptSim: process.env.DEPARTMENT_ENDPOINT_SIM_URL ?? 'http://127.0.0.1:4104',
};

export async function api<T = unknown>(
  baseUrl: string,
  route: string,
  opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    ...(opts.headers ?? {}),
  };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;

  const resp = await fetch(`${baseUrl}${route}`, {
    method: opts.method ?? 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  const text = await resp.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    // non-json
  }
  return { status: resp.status, data: data as T };
}

export async function loginAs(email: string, password = 'Pariksha@2026'): Promise<string> {
  const res = await api<{ token: string }>(URLS.identity, '/api/auth/login', {
    method: 'POST',
    body: { email, password },
  });
  if (res.status !== 200 || !res.data.token) {
    throw new Error(`Login failed for ${email}: ${res.status} ${JSON.stringify(res.data)}`);
  }
  return res.data.token;
}

export function assert(cond: unknown, message: string): asserts cond {
  if (!cond) {
    throw new Error(`Assertion failed: ${message}`);
  }
}

export async function waitFor(
  fn: () => Promise<boolean>,
  timeoutMs = 15000,
  intervalMs = 200,
  label = 'condition',
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

export function spawnWorker(
  scriptRelPath: string,
  extraEnv: Record<string, string> = {},
  detached = false,
): ChildProcess {
  const tsxBin = path.join(ROOT_DIR, 'node_modules/.bin/tsx');
  const child = spawn(tsxBin, [scriptRelPath], {
    cwd: ROOT_DIR,
    env: { ...process.env, ...extraEnv },
    stdio: 'ignore',
    detached,
  });
  return child;
}
