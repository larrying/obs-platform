#!/usr/bin/env bash
# 启动 obs-v1 日志参考实现（scripts/mock/logs.py），默认 http://127.0.0.1:19080。
#
#   ./scripts/mock/up.sh            # 19080
#   ./scripts/mock/up.sh 19081      # 换端口（也可 MOCK_LOG_PORT=19081）
#   MOCK_LOG_TOKEN=tok ./scripts/mock/up.sh   # 顺带打开 Bearer 鉴权（子进程继承）
#
# pid / 日志落在 $OBS_MOCK_STATE（默认 /tmp/obs-mock），down.sh 读同一份。
set -uo pipefail

PORT=${1:-${MOCK_LOG_PORT:-19080}}
HOST=${MOCK_LOG_HOST:-127.0.0.1}
STATE=${OBS_MOCK_STATE:-/tmp/obs-mock}
PID_FILE="$STATE/logs-$PORT.pid"
LOG_FILE="$STATE/logs-$PORT.log"
BASE="http://$HOST:$PORT"

cd "$(dirname "$0")/../.." || exit 1
mkdir -p "$STATE"

if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "已在运行：pid=$(cat "$PID_FILE")  $BASE"
  exit 0
fi

# nohup + & 而不是 setsid：$! 就是 python 的 pid，down.sh 才能准确回收。
nohup python3 scripts/mock/logs.py --port "$PORT" --host "$HOST" >"$LOG_FILE" 2>&1 </dev/null &
PID=$!
echo "$PID" >"$PID_FILE"

for _ in $(seq 1 40); do
  curl -sf --max-time 2 -o /dev/null "$BASE/health" && break
  kill -0 "$PID" 2>/dev/null || break
  sleep 0.25
done
if ! curl -sf --max-time 2 -o /dev/null "$BASE/health"; then
  echo "启动失败（$BASE/health 无响应），日志尾部：" >&2
  tail -20 "$LOG_FILE" >&2
  rm -f "$PID_FILE"
  exit 1
fi

TOK_STATE="未设 MOCK_LOG_TOKEN（不鉴权）"
[ -n "${MOCK_LOG_TOKEN:-}" ] && TOK_STATE="已启用 Bearer 鉴权（Authorization: Bearer $MOCK_LOG_TOKEN）"
NOW=$(($(date +%s) * 1000))
FROM=$((NOW - 6 * 3600 * 1000))

cat <<TXT
obs-v1 log mock 已启动
  base      $BASE        （pid=$(cat "$PID_FILE")，日志 $LOG_FILE）
  数据集    A（默认）/ B（?dataset=B 或 -H 'X-Mock-Dataset: B'）
  鉴权      $TOK_STATE

示例：
  curl -s "$BASE/health"
  curl -s "$BASE/v1/logs/fields" | head -c 400
  curl -s "$BASE/v1/logs?from_ms=$FROM&to_ms=$NOW&limit=3" | head -c 800
  curl -s "$BASE/v1/logs/aggregate?from_ms=$FROM&to_ms=$NOW&group_by=service"
  curl -s "$BASE/v1/logs?from_ms=$FROM&to_ms=$NOW&dataset=B&seed=42&limit=1"

停止：./scripts/mock/down.sh $PORT
TXT
