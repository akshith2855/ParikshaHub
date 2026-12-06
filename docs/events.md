# Event Contracts & Compatibility

All domain events use a versioned JSON envelope validated via Zod in `packages/event-schemas/src/index.ts`:

```json
{
  "eventId": "uuid",
  "eventType": "string",
  "eventVersion": 1,
  "correlationId": "uuid",
  "idempotencyKey": "string",
  "occurredAt": "ISO-8601 datetime",
  "payload": {}
}
```

## Event Catalog

| Event Name | Versions | Producer | Consumer(s) | Idempotency Key | DLQ & Retry |
| --- | --- | --- | --- | --- | --- |
| `ApplicationSubmitted` | v1, v2 | `identity-application` | `domain-events` consumers | `ApplicationSubmitted:<applicationId>` | Outbox 8 retries -> `infra.dead_letter_records` |
| `PaymentConfirmed` | v1 | `payments` | `domain-events` consumers | `PaymentConfirmed:<paymentId>` | Outbox 8 retries -> DLQ |
| `RefundIssued` | v1 | `payments` | `domain-events` consumers | `RefundIssued:<objectionId>` | Outbox 8 retries -> DLQ |
| `SeatAllocated` | v1 | `examination-operations` | `domain-events` consumers | `SeatAllocated:<allocationId>` | Outbox 8 retries -> DLQ |
| `AdmitCardRequested` | v1 | `examination-operations` | `admit-card-worker` (`admit-card-priority` or `admit-card-bulk`) | `AdmitCardRequested:<cardId>:v<ver>` | 5 BullMQ exponential retries -> stalled recovery |
| `CentreCancelled` | v1 | `examination-operations` | `domain-events` consumers | `CentreCancelled:<centreId>:<runId>` | Outbox 8 retries -> DLQ |
| `SheetUploaded` | v1 | `assessment-results` | `domain-events` consumers | `SheetUploaded:<logicalSheetKey>` | Outbox 8 retries -> DLQ |
| `AnswerKeyRevised` | v1 | `assessment-results` | `domain-events` consumers | `AnswerKeyRevised:<keyVersionId>` | Outbox 8 retries -> DLQ |
| `ScoringRequested` | v1 | `assessment-results` | `scoring-worker` (`scoring-runs`) | `ScoringRequested:<scoringRunId>` | 5 BullMQ retries + idempotent `SheetScore` upserts |
| `ResultPublished` | v1, v2 | `assessment-results` | `notification-worker` (`domain-events`) | `ResultPublished:<pubId>:v<rev>` | `infra.processed_events` inbox dedup + per-channel `dedupKey` |
| `ResultRevised` | v1, v2 | `assessment-results` | `notification-worker` (`domain-events`) | `ResultRevised:<pubId>:v<rev>` | `infra.processed_events` inbox dedup + webhook DLQ + reconcile |

## Versioning & Compatibility Rules
1. Minor additions (e.g., `ApplicationSubmitted` v2 adding optional `category` and `examCycle`, `ResultPublished` v2 adding `schemaTag` and `meritListTotal`) are strictly additive.
2. `upcastEventPayload(eventType, version, payload)` validates the exact schema version and normalises payloads for consumers.
3. Unknown versions (e.g., v99) throw a validation error immediately rather than silently corrupting downstream state.
