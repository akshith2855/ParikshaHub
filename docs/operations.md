# Operations Runbook

## Prerequisites
- Node.js `>= 22.0.0` & npm `>= 10`
- Either **Docker + Docker Compose** OR native **PostgreSQL 16+** (`initdb`, `pg_ctl`, `psql`) and **Redis 7+** (`redis-server`, `redis-cli`) on macOS/Linux.

## One-Command Local Startup

### Option A: Native Local Cluster (macOS / Linux without Docker)
```bash
bash scripts/start-local.sh
```
This initializes `.local-data/pg` and `.local-data/redis` (if needed), creates the 7 PostgreSQL schemas, applies the Prisma schema + DB constraints, seeds synthetic demo data, starts `s3-local` (`:9000`), all 4 domain simulators (`:4101–4104`), all 5 microservices (`:4001–4005`), all 4 BullMQ/outbox workers, and the Vite web portal (`:5173`), and waits for all HTTP `/health` endpoints to return `200 OK`.

To stop the native stack cleanly:
```bash
bash scripts/stop-local.sh
```

### Option B: Docker Compose
```bash
docker compose up --build
```
Starts PostgreSQL (`:5432`), Redis (`:6379`), MinIO (`:9000/:9001`), `db-init`, simulators, services, workers, and web frontend (`:5173`).

## Database Migrations, Seeding & Reset
```bash
npm run db:generate
npm run db:push
npm run db:seed
npm run db:reset   # Truncates all 7 schemas cleanly and re-seeds synthetic demo data
```

## Health Checks & Queue Telemetry
- Service health: `GET http://127.0.0.1:{4001..4005}/health` and `/ready`
- Queue & outbox stats (Board Admin JWT): `GET http://127.0.0.1:4005/api/queues/stats`
- Logs (native mode): `.local-data/logs/*.log` (structured JSON via Pino with `correlationId`)

## Worker Scaling & Fault Recovery Drills

### Scaling Worker Replicas
- **Docker Compose**:
  ```bash
  docker compose up -d --scale admit-card-worker=3 --scale scoring-worker=2
  ```
- **Native**: Spawn additional worker instances pointing to the same `DATABASE_URL` and `REDIS_URL`:
  ```bash
  npx tsx workers/admit-card-worker/src/index.ts &
  npx tsx workers/scoring-worker/src/index.ts &
  ```

### Killing & Restarting a Worker Mid-Job
1. Identify the worker PID (`cat .local-data/pids/wrk-admit-card.pid` or `docker compose ps`).
2. Kill abruptly mid-processing:
   ```bash
   kill -9 $(cat .local-data/pids/wrk-admit-card.pid)
   ```
3. Inspect remaining queued/active jobs via `GET http://127.0.0.1:4005/api/queues/stats`.
4. Restart the worker:
   ```bash
   npx tsx workers/admit-card-worker/src/index.ts &
   ```
   BullMQ stalled-job recovery (`stalledInterval: 2000ms`, `lockDuration: 5000ms`) automatically reclaims incomplete jobs and idempotent DB/S3 writes finish without duplicates.
