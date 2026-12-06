# Architecture Decision Records (ADRs)

## ADR-001: Single PostgreSQL Instance with Seven Schema Namespaces
- **Decision**: Use one PostgreSQL instance locally with 7 separate schemas (`identity`, `payments`, `exam_ops`, `assessment`, `results`, `notifications`, `infra`) enforced by convention and Prisma `multiSchema`.
- **Rationale**: Gives strict logical ownership boundaries and straightforward local startup (`docker compose up` or `start-local.sh`) while enabling atomic `BEGIN ... COMMIT` transactions between a service's domain table and `infra.outbox_events`.
- **Scaling Path**: Each schema can be split onto its own PostgreSQL cluster using Debezium CDC or service-local outbox tables without changing application boundaries.

## ADR-002: Database-Level Partial Unique Indexes for Financial & Seat Invariants
- **Decision**: Enforce critical uniqueness invariants directly in PostgreSQL (`packages/database/src/constraints.ts`) in addition to application checks:
  - `uq_payments_one_succeeded_exam_fee`: Unique `(applicationId)` where `purpose = 'EXAM_FEE' AND status IN ('SUCCEEDED', 'REFUNDED')`.
  - `uq_seat_allocations_one_active_per_app`: Unique `(applicationId)` where `status = 'ACTIVE'`.
  - `chk_centre_shifts_capacity`: `CHECK (allocatedCount >= 0 AND allocatedCount <= capacity)`.
  - `uq_result_publications_single_active`: Unique `(isActive)` where `isActive = true`.
- **Rationale**: Eliminates TOCTOU race conditions under concurrent requests or duplicate callbacks.

## ADR-003: Transactional Outbox + BullMQ Instead of Kafka Locally
- **Decision**: Implement Kafka-style at-least-once event envelopes (`eventId`, `eventType`, `eventVersion`, `correlationId`, `idempotencyKey`) persisted in `infra.outbox_events` and published to Redis/BullMQ queues by `workers/outbox-publisher`.
- **Rationale**: BullMQ provides separate priority queues, stalled-job recovery on worker `SIGKILL`, delayed jobs for SMS receipt failover, and low local RAM footprint while preserving event-driven decoupling.

## ADR-004: Separate Object Store (MinIO / Local S3 Protocol)
- **Decision**: Store candidate photos, OMR sheet payloads, and generated admit card PDFs in S3-compatible object storage (`@aws-sdk/client-s3`) rather than PostgreSQL bytea columns.
- **Rationale**: Keeps PostgreSQL backup size and buffer cache focused on transactional state; `simulators/s3-local` implements the exact S3 REST endpoints locally when Docker/MinIO is unavailable, while `docker-compose.yml` runs MinIO.

## ADR-005: Deterministic Allocation Tie-Breaking & Injectable Test Clock
- **Decision**: Order allocation candidates by `(preferenceRank ASC, submittedAt ASC, applicationId ASC, candidateId ASC)` and shifts deterministically via `mulberry32(seed)`. Use `InjectableClock` backed by Redis key `parikshahub:test_clock_iso` for publication time-gate testing.
- **Rationale**: Makes allocation and result publication gates 100% reproducible in automated tests without wall-clock sleeps.
