# ParikshaHub — Event-Driven Recruitment Examination Platform

> Algohire Technologies · Full-Stack Software Engineering Assessment  
> **Local Execution Only · Synthetic Demo Data · Verified Fault-Injection & Load Tests**

ParikshaHub manages the end-to-end recruitment examination lifecycle across five independently runnable TypeScript microservices, four BullMQ/outbox workers, five local failure-injectable simulators, PostgreSQL (7 isolated schemas), Redis, S3-compatible object storage, and a React + Vite web dashboard.

## Architecture Overview

- **Services**:
  - `services/identity-application` (`:4001`, schema `identity`) — Registration, JWT auth, RBAC, S3 candidate photos, 3 district preferences, accessibility, fee waivers, application submission.
  - `services/payments` (`:4002`, schema `payments`) — ₹500 exam fee & ₹100 objection fee, idempotency keys, callback deduplication, timeout reconciliation, exactly-once objection refunds, financial ledger.
  - `services/examination-operations` (`:4003`, schema `exam_ops`) — Districts, centres, shifts, deterministic allocation, centre cancellation & selective reallocation, admit cards, privacy-preserving QR verification, attendance.
  - `services/assessment-results` (`:4004`, schemas `assessment` + `results`) — Resumable scan ingestion, corrupt sheet isolation, manual review, immutable versioned answer keys, objections, scoring runs, atomic publication, numbered revisions, Redis read-model cache.
  - `services/notifications` (`:4005`, schema `notifications`) — Delivery receipts, SMS-to-WhatsApp failover reconciliation, HMAC-SHA256 department webhook retries & reconciliation, queue telemetry.
- **Workers**:
  - `workers/outbox-publisher` — Polls `infra.outbox_events` (`FOR UPDATE SKIP LOCKED`), routes to BullMQ, retries & dead-letters.
  - `workers/admit-card-worker` — Separate `admit-card-priority` and `admit-card-bulk` queues, renders PDF + QR via `pdfkit` & `qrcode` to S3.
  - `workers/scoring-worker` — Scores 150-question OMR sheets (`+1`, `-0.25`, `0`, `+1` dropped, multi-correct), excludes `ABSENT` candidates, runs exact Z-score normalisation, idempotently upserts `SheetScore`.
  - `workers/notification-worker` — Inbox deduplication (`infra.processed_events`), per-channel `dedupKey`, 2% silent SMS drop failover to WhatsApp, HMAC-signed department webhooks + DLQ.
- **Simulators**: `simulators/s3-local` (`:9000`), `simulators/payment-gateway` (`:4101`), `simulators/scanning-hub` (`:4102`), `simulators/sms-whatsapp` (`:4103`), `simulators/department-endpoint` (`:4104`).
- **Frontend**: `apps/web` (`:5173`) — React + Vite + Tailwind + TanStack Query + React Hook Form + Zod.

## Prerequisites & One-Command Local Startup

- Node.js `>= 22`, npm `>= 10`, plus either **Docker Compose** or local **PostgreSQL 16+ & Redis 7+**.

### Native Local Startup (Single Command)
```bash
bash scripts/start-local.sh
```
Stop cleanly with:
```bash
bash scripts/stop-local.sh
```

### Docker Compose Startup (Docker + MinIO)
```bash
docker compose up --build
```

### Migrations, Seeding & Reset
```bash
npm run db:generate
npm run db:push
npm run db:seed
npm run db:reset
```

## Synthetic Demo Credentials
All synthetic demo accounts use password **`Pariksha@2026`**:
- **Candidate 1 (Paid)**: `candidate1@parikshahub.demo`
- **Candidate 2 (Fee Waiver + Wheelchair)**: `candidate2@parikshahub.demo`
- **Board Administrator**: `admin@parikshahub.demo`
- **Examination Officer**: `exam.officer@parikshahub.demo`
- **Finance Officer**: `finance.officer@parikshahub.demo`
- **Department Users**: `dept.revenue@parikshahub.demo`, `dept.education@parikshahub.demo`, `dept.health@parikshahub.demo`

## Testing, Scenario Runner & Load Test Commands
```bash
npm test                   # Unit + fast-check property-based tests (11 tests)
npm run test:integration   # Cross-service live invariant & PII isolation test
npm run scenarios          # All 18 fault-injection scenarios (18/18 PASS)
npm run scenario -- 4      # Run individual scenario (e.g. worker kill & recovery)
npm run loadtest           # Autocannon load test at 25, 50, 100, 250 VUs
npm run verify:gate        # Full gate: unit + property + integration + 18 scenarios
```

## Actual Local Load Test Measurements (`GET /api/results/lookup`)
Measured on local macOS (`RATE_LIMIT_MAX=100000`, Redis read-model cache active):
- **25 VUs (10s)**: 31,686 reqs · **3,169 RPS** · p50 6ms · p95 15ms · p99 19ms · 0% errors
- **50 VUs (10s)**: 50,856 reqs · **4,624 RPS** · p50 10ms · p95 16ms · p99 18ms · 0% errors
- **100 VUs (10s)**: 42,580 reqs · **4,258.9 RPS** · p50 20ms · p95 41ms · p99 80ms · 0% errors
- **250 VUs (10s)**: 58,182 reqs · **5,818.4 RPS** · 99.728% HTTP 429 (crossed 100k/min rate-limit back-pressure; 0 socket/timeout errors)

## Documentation Index
- [Solution & Traceability](docs/solution.md)
- [Architecture Overview](docs/architecture.md) & [9 Mermaid Diagrams](docs/architecture.mmd)
- [Architecture Decision Records](docs/decisions.md)
- [OpenAPI Specification](docs/openapi.yaml)
- [Event Contracts](docs/events.md)
- [Operations & Scaling Runbook](docs/operations.md)
- [Testing Guide](docs/testing.md)
- [Load Test & Scaling Analysis](docs/load-test-results.md)
- [Known Limitations](docs/known-limitations.md)
- [3-Minute Walkthrough Script](docs/walkthrough-script.md)
