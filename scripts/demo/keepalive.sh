#!/usr/bin/env bash
# 演示数据续期：每 N 秒检查一次，6h 窗口内没有链路就补一批。
#
# 为什么需要它：演示数据的 trace 时间戳是"灌数那一刻"的过去几分钟，静置 6 小时后
# 全部滑出默认时间窗，页面变成空页（已多次出现在隔夜 review 里）。这个脚本让
# 演示/评测环境一直"有数据"，而不是依赖人记得重跑 demo-dataset。
#
# 用法：./scripts/demo/keepalive.sh [otlp_base] [interval_sec]
#   默认 http://127.0.0.1:14320，间隔 600s。日志写 data/keepalive.log。
set -uo pipefail
cd "$(dirname "$0")/../.." || exit 1
OTLP=${1:-http://127.0.0.1:14320}
INTERVAL=${2:-600}
API=${OBS_API:-http://127.0.0.1:18700}
mkdir -p data

count_traces() {
  curl -sf --max-time 5 "$API/api/v1/traces?from=6h&limit=1" 2>/dev/null \
    | python3 -c "import json,sys;print(json.load(sys.stdin).get('total',0))" 2>/dev/null || echo 0
}

echo "[keepalive] $(date '+%F %T') 启动 otlp=$OTLP api=$API interval=${INTERVAL}s"
while true; do
  n=$(count_traces)
  if [ "${n:-0}" -lt 30 ]; then
    echo "[keepalive] $(date '+%F %T') 6h 内只有 ${n} 条 → 补数据"
    DEMO_SERVICES_PER_SYS=${DEMO_SERVICES_PER_SYS:-3} \
      timeout 180 python3 scripts/demo/demo-dataset.py "$OTLP" --systems 5 --per-sys 6 >/dev/null 2>&1
  fi
  sleep "$INTERVAL"
done
