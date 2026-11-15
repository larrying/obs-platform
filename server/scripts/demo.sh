#!/usr/bin/env bash
# One-command local demo: build, start, seed 3h of synthetic traffic, print URLs.
set -euo pipefail
cd "$(dirname "$0")/.."

PORT="${PORT:-8686}"
OTLP="${OTLP:-4318}"
RATE="${RATE:-10}"
BACKFILL="${BACKFILL:-3h}"

echo "▸ building"
make build >/dev/null

if [ ! -f bin/agentobs ]; then echo "build failed"; exit 1; fi

mkdir -p data
if "$(command -v curl)" -sf "http://localhost:${PORT}/healthz" >/dev/null 2>&1; then
  echo "▸ server already running on :${PORT}"
else
  echo "▸ starting agentobs (sqlite, memory bus)"
  ARGS="--addr=:${PORT} --otlp-addr=:${OTLP}" \
  GOMEMLIMIT="${GOMEMLIMIT:-1200MiB}" GOGC="${GOGC:-60}" \
    setsid nohup ./scripts/serve.sh >data/supervisor.out 2>&1 &
  echo $! > data/supervisor.pid
  for i in $(seq 1 30); do
    curl -sf "http://localhost:${PORT}/healthz" >/dev/null 2>&1 && break
    sleep 0.3
  done
fi

echo "▸ seeding ${BACKFILL} of demo traffic at ${RATE} traces/s"
./bin/sim -url "http://localhost:${PORT}" -rate "${RATE}" -duration 1s -backfill "${BACKFILL}" -error-rate 0.08

echo
echo "  UI        http://localhost:${PORT}"
echo "  OTLP/HTTP http://localhost:${PORT}/v1/traces"
echo "  Metrics   http://localhost:${PORT}/metrics"
echo "  Logs      tail -f data/server.log"
echo
echo "  停止: kill \$(cat data/supervisor.pid)  # 或 pkill -f '^bash ./scripts/serve.sh'"
