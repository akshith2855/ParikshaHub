#!/usr/bin/env bash
set -euo pipefail

unset http_proxy https_proxy HTTP_PROXY HTTPS_PROXY ALL_PROXY all_proxy

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

DATA_DIR="$ROOT_DIR/.local-data"
PG_DIR="$DATA_DIR/pg"
REDIS_DIR="$DATA_DIR/redis"
LOG_DIR="$DATA_DIR/logs"
PID_DIR="$DATA_DIR/pids"

mkdir -p "$LOG_DIR" "$PID_DIR" "$REDIS_DIR" "$DATA_DIR/s3"

if [ ! -f "$ROOT_DIR/.env" ]; then
  cp "$ROOT_DIR/.env.example" "$ROOT_DIR/.env"
fi

set -a
# shellcheck source=/dev/null
source "$ROOT_DIR/.env"
set +a

# 1. Start PostgreSQL if not already listening on 5432
if ! pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then
  if [ ! -d "$PG_DIR/base" ]; then
    echo "[ParikshaHub] Initializing local PostgreSQL cluster..."
    initdb -D "$PG_DIR" -U pariksha --auth=trust --encoding=UTF8 >/dev/null
    echo "listen_addresses = '127.0.0.1'" >> "$PG_DIR/postgresql.conf"
    echo "port = 5432" >> "$PG_DIR/postgresql.conf"
    echo "max_connections = 100" >> "$PG_DIR/postgresql.conf"
  fi
  echo "[ParikshaHub] Starting PostgreSQL..."
  pg_ctl -D "$PG_DIR" -l "$LOG_DIR/postgres.log" -o "-k $DATA_DIR" start
  until pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; do sleep 0.3; done
fi

# Create database if missing
if ! psql -h 127.0.0.1 -p 5432 -U pariksha -lqt | cut -d \| -f 1 | grep -qw parikshahub; then
  createdb -h 127.0.0.1 -p 5432 -U pariksha parikshahub
fi

# Ensure schemas exist
psql -h 127.0.0.1 -p 5432 -U pariksha -d parikshahub -c "
  CREATE SCHEMA IF NOT EXISTS identity;
  CREATE SCHEMA IF NOT EXISTS payments;
  CREATE SCHEMA IF NOT EXISTS exam_ops;
  CREATE SCHEMA IF NOT EXISTS assessment;
  CREATE SCHEMA IF NOT EXISTS results;
  CREATE SCHEMA IF NOT EXISTS notifications;
  CREATE SCHEMA IF NOT EXISTS infra;
" >/dev/null

# 2. Start Redis if not already listening on 6379
if ! redis-cli -h 127.0.0.1 -p 6379 ping >/dev/null 2>&1; then
  echo "[ParikshaHub] Starting Redis..."
  redis-server --bind 127.0.0.1 --port 6379 --dir "$REDIS_DIR" --daemonize yes --logfile "$LOG_DIR/redis.log" --pidfile "$PID_DIR/redis.pid"
  until redis-cli -h 127.0.0.1 -p 6379 ping >/dev/null 2>&1; do sleep 0.2; done
fi

# 3. Generate Prisma client, push schema, and seed
echo "[ParikshaHub] Applying Prisma schema & seeding synthetic data..."
npm run db:generate >/dev/null
npm run db:push >/dev/null
npm run db:seed

start_proc() {
  local name="$1"
  local cmd="$2"
  local pid_file="$PID_DIR/$name.pid"
  if [ -f "$pid_file" ] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
    echo "[ParikshaHub] $name already running (PID $(cat "$pid_file"))"
    return
  fi
  nohup bash -c "$cmd" >"$LOG_DIR/$name.log" 2>&1 &
  echo $! >"$pid_file"
  echo "[ParikshaHub] Started $name (PID $!)"
}

# 4. Start Simulators & Local S3
start_proc "s3-local" "./node_modules/.bin/tsx simulators/s3-local/src/index.ts"
start_proc "sim-payment-gateway" "./node_modules/.bin/tsx simulators/payment-gateway/src/index.ts"
start_proc "sim-scanning-hub" "./node_modules/.bin/tsx simulators/scanning-hub/src/index.ts"
start_proc "sim-sms-whatsapp" "./node_modules/.bin/tsx simulators/sms-whatsapp/src/index.ts"
start_proc "sim-department-endpoint" "./node_modules/.bin/tsx simulators/department-endpoint/src/index.ts"

# 5. Start 5 Microservices
start_proc "svc-identity" "./node_modules/.bin/tsx services/identity-application/src/index.ts"
start_proc "svc-payments" "./node_modules/.bin/tsx services/payments/src/index.ts"
start_proc "svc-exam-ops" "./node_modules/.bin/tsx services/examination-operations/src/index.ts"
start_proc "svc-assessment" "./node_modules/.bin/tsx services/assessment-results/src/index.ts"
start_proc "svc-notifications" "./node_modules/.bin/tsx services/notifications/src/index.ts"

# 6. Start 4 Independent Workers
start_proc "wrk-outbox" "./node_modules/.bin/tsx workers/outbox-publisher/src/index.ts"
start_proc "wrk-admit-card" "./node_modules/.bin/tsx workers/admit-card-worker/src/index.ts"
start_proc "wrk-scoring" "./node_modules/.bin/tsx workers/scoring-worker/src/index.ts"
start_proc "wrk-notifications" "./node_modules/.bin/tsx workers/notification-worker/src/index.ts"

# 7. Start Frontend Web App (if built/configured)
if [ -f "$ROOT_DIR/apps/web/src/main.tsx" ]; then
  start_proc "web" "npm --workspace=@parikshahub/web run dev"
fi

echo "[ParikshaHub] Waiting for HTTP health checks..."
for port in 9000 4101 4102 4103 4104 4001 4002 4003 4004 4005; do
  for i in $(seq 1 30); do
    if curl --noproxy '*' -sf "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
      break
    fi
    sleep 0.3
  done
  if ! curl --noproxy '*' -sf "http://127.0.0.1:$port/health" >/dev/null 2>&1; then
    echo "[ParikshaHub] ERROR: Port $port failed health check. Check $LOG_DIR"
    exit 1
  fi
done

echo "[ParikshaHub] All services, simulators, and workers are UP and healthy!"

if [ "${KEEP_ALIVE:-0}" = "1" ] || [ "${1:-}" = "--daemon" ]; then
  trap 'bash "$ROOT_DIR/scripts/stop-local.sh"; exit 0' SIGINT SIGTERM
  while true; do
    sleep 5
  done
fi
