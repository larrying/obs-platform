#!/usr/bin/env bash
# 一次到位：前端产物 → embed 进 Go 二进制 → 重启服务
set -euo pipefail
cd "$(dirname "$0")/.."
export OBS_RETENTION_KEEP=${OBS_RETENTION_KEEP:-3h}
export PATH=$PATH:/home/admin/.local/go/bin
npx vite build >/dev/null
go build -o bin/obs ./server/cmd/obs
pkill -x obs 2>/dev/null || true
sleep 1
setsid nohup ./bin/obs --addr=:18700 --otlp-addr=:14320 --grpc-addr=:14321 >data/server.log 2>&1 < /dev/null &
for i in $(seq 1 30); do
  if curl -sf -o /dev/null http://127.0.0.1:18700/healthz; then echo "up"; exit 0; fi
  sleep 0.5
done
echo "server failed to start" >&2; tail -5 data/server.log >&2; exit 1
