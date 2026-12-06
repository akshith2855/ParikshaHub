import { z } from 'zod';

export const EventEnvelopeSchema = z.object({
  eventId: z.string().min(1),
  eventType: z.string().min(1),
  eventVersion: z.number().int().min(1),
  correlationId: z.string().min(1),
  idempotencyKey: z.string().min(1),
  occurredAt: z.string().datetime(),
  payload: z.record(z.unknown()),
});

export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;

export const ApplicationSubmittedV1Schema = z.object({
  applicationId: z.string(),
  applicationNumber: z.string(),
  candidateId: z.string(),
  feeWaiverEligible: z.boolean(),
  feeAmountPaise: z.number().int().nonnegative(),
  submittedAt: z.string().datetime(),
});

// v2 adds optional category & examCycle fields while remaining backward compatible with v1 consumers
export const ApplicationSubmittedV2Schema = ApplicationSubmittedV1Schema.extend({
  category: z.string().optional(),
  examCycle: z.string().optional(),
});

export const PaymentConfirmedV1Schema = z.object({
  paymentId: z.string(),
  applicationId: z.string(),
  candidateId: z.string(),
  purpose: z.enum(['EXAM_FEE', 'OBJECTION_FEE']),
  referenceId: z.string(),
  amountPaise: z.number().int().nonnegative(),
  confirmedAt: z.string().datetime(),
});

export const RefundIssuedV1Schema = z.object({
  refundId: z.string(),
  paymentId: z.string(),
  objectionId: z.string(),
  candidateId: z.string(),
  amountPaise: z.number().int().positive(),
  issuedAt: z.string().datetime(),
});

export const SeatAllocatedV1Schema = z.object({
  allocationId: z.string(),
  runId: z.string(),
  applicationId: z.string(),
  candidateId: z.string(),
  centreId: z.string(),
  shiftId: z.string(),
  seatNumber: z.number().int().positive(),
});

export const AdmitCardRequestedV1Schema = z.object({
  admitCardId: z.string(),
  applicationId: z.string(),
  candidateId: z.string(),
  allocationId: z.string(),
  version: z.number().int().positive(),
  priority: z.enum(['BULK', 'PRIORITY']),
  reason: z.string(),
});

export const CentreCancelledV1Schema = z.object({
  centreId: z.string(),
  reason: z.string(),
  affectedApplicationIds: z.array(z.string()),
});

export const SheetUploadedV1Schema = z.object({
  sheetImageId: z.string(),
  batchId: z.string(),
  applicationNumber: z.string(),
  shiftId: z.string(),
  s3Key: z.string(),
});

export const AnswerKeyRevisedV1Schema = z.object({
  answerKeyId: z.string(),
  answerKeyVersionId: z.string(),
  version: z.number().int().positive(),
  isFinal: z.boolean(),
  scoringRunId: z.string(),
});

export const ScoringRequestedV1Schema = z.object({
  scoringRunId: z.string(),
  answerKeyVersionId: z.string(),
  normalisationVersionId: z.string(),
  reason: z.string(),
});

export const ResultPublishedV1Schema = z.object({
  publicationId: z.string(),
  revisionNumber: z.number().int().positive(),
  isRevision: z.boolean(),
  reason: z.string().optional(),
  affectedApplicationIds: z.array(z.string()).optional(),
  affectedDepartments: z.array(z.string()).optional(),
});

export const ResultPublishedV2Schema = ResultPublishedV1Schema.extend({
  schemaTag: z.string().optional(),
  meritListTotal: z.number().int().nonnegative().optional(),
});

export function validateEventPayload(eventType: string, version: number, payload: unknown) {
  switch (eventType) {
    case 'ApplicationSubmitted':
      if (version === 1) return ApplicationSubmittedV1Schema.parse(payload);
      if (version === 2) return ApplicationSubmittedV2Schema.parse(payload);
      throw new Error(`Unsupported event version ${version} for ${eventType}`);
    case 'PaymentConfirmed':
      if (version === 1) return PaymentConfirmedV1Schema.parse(payload);
      throw new Error(`Unsupported event version ${version} for ${eventType}`);
    case 'RefundIssued':
      if (version === 1) return RefundIssuedV1Schema.parse(payload);
      throw new Error(`Unsupported event version ${version} for ${eventType}`);
    case 'SeatAllocated':
      if (version === 1) return SeatAllocatedV1Schema.parse(payload);
      throw new Error(`Unsupported event version ${version} for ${eventType}`);
    case 'AdmitCardRequested':
      if (version === 1) return AdmitCardRequestedV1Schema.parse(payload);
      throw new Error(`Unsupported event version ${version} for ${eventType}`);
    case 'CentreCancelled':
      if (version === 1) return CentreCancelledV1Schema.parse(payload);
      throw new Error(`Unsupported event version ${version} for ${eventType}`);
    case 'SheetUploaded':
      if (version === 1) return SheetUploadedV1Schema.parse(payload);
      throw new Error(`Unsupported event version ${version} for ${eventType}`);
    case 'AnswerKeyRevised':
      if (version === 1) return AnswerKeyRevisedV1Schema.parse(payload);
      throw new Error(`Unsupported event version ${version} for ${eventType}`);
    case 'ScoringRequested':
      if (version === 1) return ScoringRequestedV1Schema.parse(payload);
      throw new Error(`Unsupported event version ${version} for ${eventType}`);
    case 'ResultPublished':
    case 'ResultRevised':
      if (version === 1) return ResultPublishedV1Schema.parse(payload);
      if (version === 2) return ResultPublishedV2Schema.parse(payload);
      throw new Error(`Unsupported event version ${version} for ${eventType}`);
    default:
      throw new Error(`Unknown eventType ${eventType}`);
  }
}

/**
 * Normalizes v1/v2 event payloads into a canonical v1-compatible structure so older/newer
 * consumers can safely process compatible schema evolutions without breaking.
 */
export function upcastEventPayload(eventType: string, version: number, payload: Record<string, unknown>) {
  const validated = validateEventPayload(eventType, version, payload);
  return { ...validated, _sourceVersion: version };
}
