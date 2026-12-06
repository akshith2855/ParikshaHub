# ParikshaHub Engineering Solution & Traceability

## 1. Requirements Traceability Checklist

| Lifecycle Stage | Implementation | Verification |
| --- | --- | --- |
| 1. Registration & Application | `services/identity-application` (register, login, profile, S3 photo, 3 district prefs, accessibility, submit + outbox) | Integration test, Scenario 1, UI Candidate Portal |
| 2. Fee Payment & Waivers | `services/payments` (₹500 exam, ₹100 objection, waiver policy, idempotency keys, callbacks, reconciliation, refunds) | Property test, Scenarios 1 & 9 |
| 3. Centre & Shift Allocation | `services/examination-operations` + `computeDeterministicAllocation` (priority rank -> timestamp -> ID, wheelchair/ground floor, selective reallocation) | Unit + Property tests, Scenarios 2 & 3 |
| 4. Admit Cards & QR Verify | `workers/admit-card-worker` (`admit-card-priority` + `admit-card-bulk` queues, `pdfkit` + `qrcode` to S3) & `/api/admit-cards/verify/:qrToken` | Scenarios 4, 5 & 6 |
| 5. Scanning & Ingestion | `services/assessment-results` (`/api/scanning/batches/:id/upload`, checksum/header validation, logicalSheetKey dedup, corrupt isolation) | Scenarios 7 & 16 |
| 6. Scoring & Normalisation | `workers/scoring-worker` (`+1/-0.25/0/+1 dropped`, multi-correct, absent skip, exact Z-score normalisation, zero-SD guard, manual review) | Unit tests, Scenarios 8, 10, 11, 15 |
| 7. Objections & Revised Keys | Immutable `AnswerKeyVersion`, ₹100 objection fee, expert review, automatic re-scoring trigger, exact-once refunds | Scenarios 9 & 10 |
| 8. Merit List & Tie-Breakers | `rankMeritList` (normalisedMarks DESC, wrongCount ASC, dateOfBirth ASC, applicationNumber ASC) | Unit tests, Scenario 18 |
| 9. Publication & Revisions | Pre-publication gates, `InjectableClock`, atomic `ResultPublication` switch, numbered `ResultRevision`, Redis read-model cache | Scenario 12, Scenario 14, Load Test |
| 10. Notifications & Webhooks | `services/notifications` + `workers/notification-worker` (100 msg/s SMS sim, 2% silent drops -> WhatsApp failover, HMAC webhooks + DLQ) | Scenarios 13 & 14 |

## 2. Ten Non-Negotiable Invariants — Enforcement Mechanisms

1. **No double charge; upheld objection refunded once**: `payments.payments` partial unique indexes (`uq_payments_one_succeeded_exam_fee`, `uq_payments_one_succeeded_objection_fee`) + `payments.refunds.objectionId @unique` + gateway reconciliation.
2. **No centre/shift overbooking**: `exam_ops.centre_shifts` DB constraint `CHECK (allocatedCount >= 0 AND allocatedCount <= capacity)` + atomic allocation transaction.
3. **One active seat; deterministic allocation**: Partial unique index `uq_seat_allocations_one_active_per_app` + seeded deterministic sort `(preferenceRank, submittedAt, applicationId)`.
4. **No lost/duplicate sheets**: `assessment.sheet_images.logicalSheetKey @unique` + `answer_sheets.applicationId @unique` + resumable upload tracking.
5. **Full score traceability**: `assessment.sheet_scores` stores `sheetImageId`, `answerKeyVersionId`, and `normalisationVersionId` for every score; propagated to `results.merit_list_entries`.
6. **Pre-publication gate & independent read model**: `InjectableClock` blocks access (`403`) before `announcedAt`; Redis cache + `results.*` schema serve lookups even when `scoring-worker` is stopped.
7. **Immutable numbered revisions**: `results.result_publications` + `results.result_revisions` preserve every prior revision with `reason` and `SUPERSEDED` status.
8. **Replaced cards/selections invalid everywhere**: `AdmitCardVersion.isValid = false` + `activeVersion` check rejects superseded QR tokens at `/api/admit-cards/verify/:qrToken`.
9. **At least one notification without same-channel duplicates**: `NotificationAttempt.dedupKey @unique` (`"{notificationId}:{channel}"`) + delayed WhatsApp failover on silent SMS drop.
10. **Strict candidate PII/photo isolation**: Backend ownership checks enforce `403 FORBIDDEN` on cross-candidate `/api/applications/:id` and `/api/candidates/:id/photo`.

## 3. AI Usage & Verification Disclosure
- The ParikshaHub codebase, Prisma schema, tests, scenario runner, and documentation were authored using an AI coding agent and verified end-to-end by executing `tsc`, Vitest unit/property/integration suites, the 18-scenario fault-injection runner, and `autocannon` load tests directly against the live local stack.
