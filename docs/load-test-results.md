# Load Test Results & Production Scaling Analysis

## 1. Measured Local Load Test Results (`load-tests/run-load-test.ts`)

- **Measured At**: `2026-12-06T11:27:05.990Z`
- **Target Endpoint**: `GET http://127.0.0.1:4004/api/results/lookup?applicationNumber=PH2026-0001..0010`
- **Environment**: Local macOS single-node `assessment-results` Express service + PostgreSQL 16 + Redis 7 cache (`x-cache: HIT` verified on probe), `RATE_LIMIT_MAX=100000` req/min.
- **Load Tool**: `autocannon` (`npm run loadtest`; k6 script also provided at [`load-tests/result-lookup.k6.js`](../load-tests/result-lookup.k6.js)).

| Virtual Users | Duration | Total Requests | Avg RPS | Non-2xx Errors | Socket/Timeout Errors | Error Rate | p50 | p95 | p99 | Max | Notes |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | --- |
| 25 | 10s | 31,686 | 3,169.0 | 0 | 0 | 0.000% | 6 ms | 15 ms | 19 ms | 99 ms | 100% HTTP 200 (Redis cache hit) |
| 50 | 10s | 50,856 | 4,624.0 | 0 | 0 | 0.000% | 10 ms | 16 ms | 18 ms | 57 ms | Peak zero-error throughput |
| 100 | 10s | 42,580 | 4,258.9 | 0 | 0 | 0.000% | 20 ms | 41 ms | 80 ms | 139 ms | Latency rises smoothly; 0 errors |
| 250 | 10s | 58,182 | 5,818.4 | 58,024 | 0 | 99.728% | 42 ms | 52 ms | 66 ms | 778 ms | Cumulative >100k req/min tripped `429 Too Many Requests` rate limiter |

### Saturation & Back-Pressure Observation
- Up to **100 concurrent virtual users** (125,122 cumulative requests across the first 30 seconds), the Redis-backed read model sustained **~4,259–4,624 RPS** with **0 errors** and **p99 ≤ 80 ms**.
- At **250 virtual users**, total requests across the rolling 60-second window crossed `RATE_LIMIT_MAX=100000`, so `express-rate-limit` enforced back-pressure via HTTP `429` (`non2xxErrors: 58,024`, `timeoutsAndSocketErrors: 0`). This confirms the rate limiter fails fast under local burst saturation without dropping TCP connections.
- **Honest Scope Caveat**: This single-machine benchmark with 10 synthetic result entries in Redis memory does **not** prove production capacity for 20 lakh concurrent users; it validates read-model cache performance and back-pressure locally.

---

## 2. Theoretical Production Scaling Analysis (Full Workload)

Target full assessment scale:
- **9 lakh (900,000) applications** across **450 centres** and **30 districts**
- **2 lakh (200,000) sheet images per night**
- **9 lakh admit-card downloads in 48 hours**
- **20 lakh (2,000,000) result lookups in the first hour**
- **9 lakh notifications within 30 minutes**

| Workload | Peak / Target Rate | Architectural Scaling Plan (Theoretical Projections) |
| --- | --- | --- |
| **9 lakh applications / 450 centres / 30 districts** | Batch allocation over 900k rows | Partition `identity.applications` by `examCycle`; run deterministic allocation in-memory on a dedicated compute worker reading sorted `(preferenceRank, submittedAt, applicationId)` streams and bulk-inserting via PostgreSQL `COPY` + partitioned `seat_allocations` tables. |
| **2 lakh OMR sheets/night** | ~7–15 sheets/sec sustained over 4–8h | Direct pre-signed S3/MinIO multipart uploads from scanning hubs (bypassing API Node memory), queue partitioning by `hubId`/`shiftId`, and horizontal `scoring-worker` replicas. |
| **9 lakh admit-card downloads in 48h** | Avg ~5.2/s; burst ~200–500/s | Pre-generate PDFs onto S3/MinIO via scaled `admit-card-worker` pools (`admit-card-bulk` + `admit-card-priority`), then serve downloads via **CDN signed URLs** directly from object storage instead of streaming PDF buffers through Node.js. |
| **20 lakh result lookups in 1 hour** | Avg ~556 RPS; burst ~5,000–15,000 RPS | Put static/JSON per-candidate snapshots behind a **CDN** + **Redis Cluster** (keyed by `applicationNumber`) + **PostgreSQL read replicas** for cache misses. Horizontally scale stateless `assessment-results` read pods behind an L7 load balancer with distributed Redis rate limiting. |
| **9 lakh notifications in 30 min** | 500 notifications/sec sustained | Single 100 msg/s SMS route would take 150 min for 900k messages -> shard across **6+ SMS aggregator trunks** (or WhatsApp parallel capacity) using partitioned `notifications-sms` BullMQ queues / Kafka topics, with back-pressure and automated failover. |

### Key Bottlenecks to Address Beyond Local Setup
1. **Outbox Polling**: Replace single-table `250ms` polling in `outbox-publisher` with **Debezium PostgreSQL Logical Replication (CDC)** into Kafka partitions.
2. **Distributed Rate Limiting**: Replace per-process `express-rate-limit` memory store with Redis-backed sliding window rate limiting across API replicas.
3. **Observability**: Ship Pino JSON logs, Prometheus `/metrics` (queue depth, p95 latency, DB pool saturation), and OpenTelemetry traces (`correlationId`) to Grafana/Alertmanager.
