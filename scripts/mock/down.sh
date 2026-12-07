#!/usr/bin/env bash
# 停止 scripts/mock/up.sh 起的日志 mock。
#
#   ./scripts/mock/down.sh          # 19080
#   ./scripts/mock/down.sh 19081
set -uo pipefail

PORT=${1:-${MOCK_LOG_PORT:-19080}}
STATE=${OBS_MOCK_STATE:-/tmp/obs-mock}
PID_FILE="$STATE/logs-$PORT.pid"

if [ ! -f "$PID_FILE" ]; then
  echo "未在运行：没有 pid 文件 $PID_FILE"
  exit 0
fi

PID=$(cat "$PID_FILE")
if ! kill -0 "$PID" 2>/dev/null; then
  echo "进程 $PID 已不存在，清理陈旧 pid 文件"
  rm -f "$PID_FILE"
  exit 0
fi

kill "$PID" 2>/dev/null
for _ in $(seq 1 20); do
  kill -0 "$PID" 2>/dev/null || break
  sleep 0.2
done
if kill -0 "$PID" 2>/dev/null; then
  echo "进程 $PID 未在 4s 内退出，强制终止"
  kill -9 "$PID" 2>/dev/null
fi

rm -f "$PID_FILE"
echo "已停止：pid=$PID  port=$PORT"
