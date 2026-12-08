#!/usr/bin/env bash
# 停止 scripts/mock/up.sh 起的 mock。
#   ./scripts/mock/down.sh            # 全部（logs + prom）
#   ./scripts/mock/down.sh logs       # 只停 logs
#   ./scripts/mock/down.sh prom       # 只停 prom
#   ./scripts/mock/down.sh logs 19081 # 指定端口
set -uo pipefail
WHAT=${1:-all}
PORT=${2:-}
STATE=${OBS_MOCK_STATE:-/tmp/obs-mock}
cd "$(dirname "$0")/../.." || exit 1

stop_by_pidfile() { # name port
  local f="$STATE/$1-$2.pid"
  if [ -f "$f" ]; then
    local pid; pid=$(cat "$f")
    if kill -0 "$pid" 2>/dev/null; then kill "$pid" 2>/dev/null; sleep 0.4; fi
    rm -f "$f"
    echo "[mock] 已停止 $1:$2"
  fi
}

case "$WHAT" in
  logs) stop_by_pidfile logs "${PORT:-19080}" ;;
  prom) stop_by_pidfile prom "${PORT:-19090}" ;;
  *)    stop_by_pidfile logs "${PORT:-19080}"; stop_by_pidfile prom "${PORT:-19090}" ;;
esac
