#!/usr/bin/env bash
# Supervisor: keeps exactly one server per checkout alive, with a memory cap so
# a bad query cannot OOM-kill the host. Use under Docker/K8s or nohup locally.
set -u
cd "$(dirname "$0")/.."
# Sizing rule: GOMEMLIMIT ≈ min(host_RAM * 0.35, 2GiB). On a 2C/3.5GB box
# 1200MiB plus the SQLite page cache was enough to OOM the host when a docker
# build ran at the same time.
export GOMEMLIMIT="${GOMEMLIMIT:-900MiB}"
export GOGC="${GOGC:-60}"
BIN=./bin/agentobs
ARGS="${ARGS:---addr=:8686 --otlp-addr=:4318}"
mkdir -p data
# Local-only env (AI keys etc.) — never committed.
if [ -f data/local.env ]; then set -a; . data/local.env; set +a; fi

# Single instance per checkout: a second supervisor would only fight over the
# listen port and hot-loop (this actually happened during development).
exec 9>"data/serve.lock"
if command -v flock >/dev/null 2>&1 && ! flock -n 9; then
  echo "[serve] another supervisor holds data/serve.lock; exiting" | tee -a data/supervisor.log
  exit 1
fi

# Fail fast if someone else already owns the port (a stale process or a second
# supervisor): looping here produced thousands of "bind: address already in use"
# lines and two processes fighting over the same SQLite file.
PORT="${ARGS#*--addr=:}"
PORT="${PORT%% *}"
if [ -n "$PORT" ] && (exec 3<>/dev/tcp/127.0.0.1/"$PORT") 2>/dev/null; then
  echo "[serve] port $PORT already in use; refusing to start (kill the other instance first)" | tee -a data/supervisor.log
  exit 1
fi

backoff=2
while true; do
  started=$(date +%s)
  echo "[serve] $(date '+%F %T') starting $BIN $ARGS (GOMEMLIMIT=$GOMEMLIMIT)" | tee -a data/supervisor.log
  $BIN $ARGS >>data/server.log 2>&1
  code=$?
  ran=$(( $(date +%s) - started ))
  # A clean, long-lived exit means an operator stopped us: do not restart.
  if [ "$code" = "0" ] && [ "$ran" -gt 10 ]; then
    echo "[serve] clean exit after ${ran}s; stopping" | tee -a data/supervisor.log
    exit 0
  fi
  if [ "$ran" -lt 10 ]; then
    backoff=$(( backoff * 2 )); [ "$backoff" -gt 30 ] && backoff=30
  else
    backoff=2
  fi
  echo "[serve] $(date '+%F %T') exited code=$code after ${ran}s, restarting in ${backoff}s" | tee -a data/supervisor.log
  sleep "$backoff"
done
