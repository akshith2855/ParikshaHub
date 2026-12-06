import { Redis } from 'ioredis';

export function getRedisUrl(): string {
  return process.env.REDIS_URL ?? 'redis://127.0.0.1:6379';
}

export function createRedisClient(name = 'default'): Redis {
  const client = new Redis(getRedisUrl(), {
    maxRetriesPerRequest: null,
    enableReadyCheck: true,
    connectionName: `parikshahub-${name}`,
  });
  return client;
}

export const QUEUE_NAMES = {
  ADMIT_CARD_BULK: 'admit-card-bulk',
  ADMIT_CARD_PRIORITY: 'admit-card-priority',
  SHEET_INGESTION: 'sheet-ingestion',
  SCORING_RUNS: 'scoring-runs',
  NOTIFICATIONS_SMS: 'notifications-sms',
  NOTIFICATIONS_WHATSAPP: 'notifications-whatsapp',
  DEPARTMENT_WEBHOOKS: 'department-webhooks',
  DOMAIN_EVENTS: 'domain-events',
} as const;
