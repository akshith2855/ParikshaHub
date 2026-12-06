# ParikshaHub — 3-Minute Walkthrough Video Script & Commands

Target length: **2:50** (strictly under 3:00). Prepare one terminal and one browser tab at `http://127.0.0.1:5173`.

## 0:00–0:25 · Architecture, Services, Queues, Workers, PostgreSQL & Redis
- Show [`docs/architecture.mmd`](./architecture.mmd) and terminal health checks:
  ```bash
  bash scripts/start-local.sh
  ```
- Point out the 5 independent microservices (`:4001–4005`), 4 workers (`outbox-publisher`, `admit-card-worker` with `priority`+`bulk` queues, `scoring-worker`, `notification-worker`), 7 PostgreSQL schemas, Redis/BullMQ, and S3 object storage (`:9000`).

## 0:25–1:00 · Candidate Registration, Application, Payment & Allocation
- In the browser (`http://127.0.0.1:5173`), click **Candidate 1 (Paid)** or register a new synthetic candidate, show 3 district preferences + photo upload.
- Switch to **Board Admin** (`admin@parikshahub.demo`), click **Run Allocation** (`PARIKSHA-2026-SEED-01`), show allocated count & zero overbooking across centres.
- Show **Candidate 1** seat allocation and **QR Verify** at `/verify`.

## 1:00–1:35 · Answer-Sheet Ingestion, Versioned Scoring & Result Flow
- Run Scenarios 7 + 10 or trigger scoring & publication from the Admin UI:
  ```bash
  npm run scenario -- 7 10
  ```
- Highlight `AnswerKeyVersion` v1 -> v2 immutable versioning, automatic re-scoring via outbox, exact normalisation formula, and atomic `ResultPublication`.

## 1:35–2:20 · Live Worker Kill & Crash Recovery Drill
- Run Scenario 4 live (kills `admit-card-worker` with `SIGKILL` halfway through bulk generation, inspects pending work, restarts worker, and verifies 10/10 READY PDFs & invariants):
  ```bash
  npm run scenario -- 4
  ```
- Show queue telemetry at `http://127.0.0.1:4005/api/queues/stats` (with Admin token) or in the Admin UI.

## 2:20–2:50 · Scenario Runner & Actual Load-Test Measurements
- Show full scenario & invariant execution:
  ```bash
  npm run verify:gate
  cat load-tests/results/latest.json
  ```
- Present the measured 25 / 50 / 100 / 250 VU lookup RPS and p50/p95/p99 latencies from `docs/load-test-results.md`.

## 2:50–3:00 · Key Engineering Decision & Principal Limitation
- **Key decision**: Transactional outbox + PostgreSQL partial unique indexes (`uq_payments_one_succeeded_exam_fee`, `uq_seat_allocations_one_active_per_app`, `chk_centre_shifts_capacity`) guarantee correctness even under worker crashes, duplicate callbacks, and concurrent requests.
- **Principal limitation**: Local measurements validate single-node correctness and Redis read-model behaviour up to 250 VUs; scaling to 20 lakh result lookups/hour requires horizontal API replicas, PostgreSQL read replicas, Redis cluster/sharding, and CDN edge caching.
