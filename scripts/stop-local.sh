#!/usr/bin/env bash
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DATA_DIR="$ROOT_DIR/.local-data"
PID_DIR="$DATA_DIR/pids"
PG_DIR="$DATA_DIR/pg"

if [ -d "$PID_DIR" ]; then
  for pid_file in "$PID_DIR"/*.pid; do
    [ -e "$pid_file" ] || continue
    pid="$(cat "$pid_file")"
    name="$(basename "$pid_file" .pid)"
    if [ "$name" = "redis" ]; then
      continue
    fi
    if kill -0 "$pid" 2>/dev/null; then
      kill "$pid" 2>/dev/null || true
      echo "[ParikshaHub] Stopped $name (PID $pid)"
    fi
    rm -f "$pid_file"
  done
fi

if [ -f "$PID_DIR/redis.pid" ]; then
  redis-cli -h 127.0.0.1 -p 6379 shutdown nosave >/dev/null 2>&1 || kill "$(cat "$PID_DIR/redis.pid")" 2>/dev/null || true
  rm -f "$PID_DIR/redis.pid"
  echo "[ParikshaHub] Stopped Redis"
fi

if [ -d "$PG_DIR/base" ] && pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then
  pg_ctl -D "$PG_DIR" stop -m fast >/dev/null 2>&1 || true
  echo "[ParikshaHub] Stopped PostgreSQL"
fi
