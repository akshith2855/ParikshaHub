import crypto from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { validateEventPayload } from '@parikshahub/event-schemas';
import type { TxClient } from './client.js';

export interface OutboxInput {
  aggregateType: string;
  aggregateId: string;
  eventType: string;
  eventVersion?: number;
  correlationId?: string;
  idempotencyKey?: string;
  payload: Record<string, unknown>;
}

/**
 * Inserts an outbox event inside the caller's database transaction so business-state
 * mutations and event publication never silently diverge.
 */
export async function enqueueOutboxEvent(tx: TxClient, input: OutboxInput) {
  const version = input.eventVersion ?? 1;
  validateEventPayload(input.eventType, version, input.payload);

  const eventId = crypto.randomUUID();
  const correlationId = input.correlationId ?? crypto.randomUUID();
  const idempotencyKey = input.idempotencyKey ?? `${input.eventType}:${input.aggregateId}:${eventId}`;

  return tx.outboxEvent.create({
    data: {
      eventId,
      aggregateType: input.aggregateType,
      aggregateId: input.aggregateId,
      eventType: input.eventType,
      eventVersion: version,
      correlationId,
      idempotencyKey,
      payload: input.payload as Prisma.InputJsonValue,
      status: 'PENDING',
    },
  });
}

/**
 * Transactional inbox helper: executes handler only if (consumerService, eventId)
 * has not been recorded yet. Returns { duplicate: true } on repeated delivery.
 */
export async function processIdempotently<T>(
  tx: TxClient,
  consumerService: string,
  eventId: string,
  handler: () => Promise<T>,
): Promise<{ duplicate: boolean; result?: T }> {
  try {
    await tx.processedEvent.create({
      data: {
        consumerService,
        eventId,
      },
    });
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code === 'P2002') {
      return { duplicate: true };
    }
    throw err;
  }

  const result = await handler();
  return { duplicate: false, result };
}

export async function recordAuditLog(
  tx: TxClient,
  entry: {
    service: string;
    actorId: string;
    actorRole: string;
    action: string;
    resourceType: string;
    resourceId: string;
    correlationId: string;
    details?: Record<string, unknown>;
  },
) {
  return tx.auditLog.create({
    data: {
      service: entry.service,
      actorId: entry.actorId,
      actorRole: entry.actorRole,
      action: entry.action,
      resourceType: entry.resourceType,
      resourceId: entry.resourceId,
      correlationId: entry.correlationId,
      details: (entry.details ?? {}) as Prisma.InputJsonValue,
    },
  });
}
