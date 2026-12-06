# ParikshaHub Architecture

ParikshaHub is a modular, event-driven recruitment examination platform built as a TypeScript monorepo with five independently runnable microservices, four background worker processes, five failure-injectable simulators (including an S3-compatible local object store), PostgreSQL with seven schema-isolated namespaces, Redis/BullMQ queues, and a React + Vite multi-role frontend.

## Service Boundaries & Database Ownership

| Component | Port | Owned PostgreSQL Schema | Responsibilities |
| --- | --- | --- | --- |
| `services/identity-application` | 4001 | `identity` | Registration, JWT auth, RBAC, candidate profiles, S3 photos, 3 district preferences, accessibility, fee waivers, application submission |
| `services/payments` | 4002 | `payments` | Payment initiation (₹500 exam, ₹100 objection), gateway callback deduplication, timeout reconciliation, exactly-once objection refunds, financial ledger |
| `services/examination-operations` | 4003 | `exam_ops` | Districts, centres, shifts, deterministic allocation, centre cancellation & selective reallocation, admit cards, privacy-preserving QR verification, attendance |
| `services/assessment-results` | 4004 | `assessment`, `results` | Resumable scan batch upload, corrupt sheet isolation, manual reviews, versioned answer keys, objections, scoring triggers, atomic publication, numbered revisions, Redis read-model cache |
| `services/notifications` | 4005 | `notifications` | Delivery receipts, SMS-to-WhatsApp failover reconciliation, HMAC-signed department webhook delivery tracking & reconciliation, BullMQ queue telemetry |

No service queries another service's schema directly. Cross-service workflows use:
1. **Transactional Outbox (`infra.outbox_events`) + `workers/outbox-publisher`**: Database commits and event emission happen atomically inside the same PostgreSQL transaction.
2. **Transactional Inbox (`infra.processed_events`)**: Consumers deduplicate on `(consumerService, eventId)` to achieve effectively-once business outcomes over at-least-once BullMQ delivery.
3. **Internal Service REST Calls**: Authenticated via `x-internal-service-token` and `x-correlation-id` headers for synchronous validation and read lookups.

## Workers & Queues

- `workers/outbox-publisher`: Polls `infra.outbox_events` using `FOR UPDATE SKIP LOCKED`, dispatches to BullMQ queues (`admit-card-priority`, `admit-card-bulk`, `scoring-runs`, `domain-events`), retries with exponential backoff, and routes permanent failures to `infra.dead_letter_records`.
- `workers/admit-card-worker`: Consumes two separate priority queues (`admit-card-priority` concurrency 4, `admit-card-bulk` concurrency 2), renders PDF admit cards with embedded QR codes via `pdfkit` + `qrcode`, uploads to S3, and updates `AdmitCardVersion`.
- `workers/scoring-worker`: Consumes `scoring-runs`, excludes `ABSENT` candidates, scores 150 questions (`+1`, `-0.25`, `0`, `+1` dropped, multiple accepted options), computes shift & overall normalisation (`((raw - shiftMean)/shiftSD) * overallSD + overallMean`), and idempotently upserts `SheetScore`.
- `workers/notification-worker`: Consumes `domain-events`, `notifications-sms`, `notifications-whatsapp`, and `department-webhooks`. Handles 2% silent SMS drops via delayed WhatsApp failover and delivers HMAC-SHA256 signed webhooks with DLQ fallback.

See [`architecture.mmd`](./architecture.mmd) for all nine Mermaid architecture and sequence diagrams matching the implemented code.
