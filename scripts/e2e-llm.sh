#!/usr/bin/env bash
# LLM 开箱即用自检：起一个干净实例 → 发 OTLP → 验证所有 LLM 读路径 → 清理
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH=$PATH:/home/admin/.local/go/bin

HTTP_PORT=${HTTP_PORT:-18790}
OTLP_PORT=${OTLP_PORT:-14330}
GRPC_PORT=${GRPC_PORT:-14331}
DIR=${DIR:-/tmp/obs-e2e}
KEEP=${KEEP:-0}

go build -o bin/obs ./server/cmd/obs
[ "$KEEP" = "1" ] || rm -rf "$DIR"
mkdir -p "$DIR"
OBS_SQLITE_PATH="$DIR/obs.db" setsid nohup ./bin/obs \
  --addr=:"$HTTP_PORT" --otlp-addr=:"$OTLP_PORT" --grpc-addr=:"$GRPC_PORT" \
  >"$DIR/server.log" 2>&1 < /dev/null &
PID=$!
trap '[ "$KEEP" = "1" ] || kill $PID 2>/dev/null || true' EXIT

for _ in $(seq 1 40); do
  curl -sf -o /dev/null "http://127.0.0.1:$HTTP_PORT/healthz" && break
  sleep 0.25
done

python3 scripts/e2e-llm.py "http://127.0.0.1:$HTTP_PORT" "http://127.0.0.1:$OTLP_PORT"
