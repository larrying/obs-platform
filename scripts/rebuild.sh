#!/usr/bin/env bash
# 一次到位：前端产物 → embed 进 Go 二进制 → 重启服务
set -euo pipefail
cd "$(dirname "$0")/.."
export OBS_RETENTION_KEEP=${OBS_RETENTION_KEEP:-3h}
export PATH=$PATH:/home/admin/.local/go/bin
# 本地密钥/模型配置（不进 git）
if [ -f scripts/dev-env.sh ]; then . scripts/dev-env.sh; fi
# 先写 build 戳，再构建：vite 会把它注入 __BUILD_ID__，与 /api/v1/meta 的 ui_build 必须同一个字符串
SHA=$(git rev-parse --short HEAD 2>/dev/null || echo dev)
printf '%s-%s' "$SHA" "$(date +%m-%d\ %H:%M)" > server/web/ui/build.txt
npx vite build >/dev/null
go build -o bin/obs ./server/cmd/obs
pkill -x obs 2>/dev/null || true
sleep 1
setsid nohup ./bin/obs --addr=:18700 --otlp-addr=:14320 --grpc-addr=:14321 >data/server.log 2>&1 < /dev/null &
for i in $(seq 1 30); do
  if curl -sf -o /dev/null http://127.0.0.1:18700/healthz; then
    echo "up"
    echo "提示：页面没变化请按 F5（index.html 是 no-store，普通刷新就能拿到新 bundle）"
    exit 0
  fi
  sleep 0.5
done
echo "server failed to start" >&2; tail -5 data/server.log >&2; exit 1
