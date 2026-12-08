#!/usr/bin/env bash
# 启动本地 mock 数据源（开发/演示用；上生产只改 OBS_PROM_URL / OBS_LOG_API 指向真实系统）。
#
#   ./scripts/mock/up.sh             # 两个都起：logs :19080 + prom :19090
#   ./scripts/mock/up.sh prom        # 只起 Prometheus 协议 mock
#   ./scripts/mock/up.sh logs        # 只起 obs-v1 日志 mock
#   ./scripts/mock/up.sh 19081       # 兼容旧用法：把参数当 logs 端口
#   MOCK_LOG_TOKEN=tok ./scripts/mock/up.sh logs   # 打开 Bearer 鉴权
#
# pid / 日志落在 $OBS_MOCK_STATE（默认 /tmp/obs-mock），down.sh 读同一份。
set -uo pipefail

ARG=${1:-all}
case "$ARG" in
  all|logs|prom) WHAT=$ARG ;;
  *) WHAT=logs; PORT_OVERRIDE=$ARG ;;
esac

LOG_PORT=${PORT_OVERRIDE:-${MOCK_LOG_PORT:-19080}}
PROM_PORT=${MOCK_PROM_PORT:-19090}
HOST=${MOCK_LOG_HOST:-127.0.0.1}
STATE=${OBS_MOCK_STATE:-/tmp/obs-mock}
cd "$(dirname "$0")/../.." || exit 1
mkdir -p "$STATE"

start_one() { # name port cmd...
  local name=$1 port=$2; shift 2
  local pid_file="$STATE/$name-$port.pid" log_file="$STATE/$name-$port.log"
  if [ -f "$pid_file" ] && kill -0 "$(cat "$pid_file")" 2>/dev/null; then
    echo "[mock] $name 已在运行 pid=$(cat "$pid_file")  http://$HOST:$port"
    return 0
  fi
  nohup "$@" >"$log_file" 2>&1 </dev/null &
  echo $! >"$pid_file"
  # 等端口就绪（由调用方给出的健康 URL 判断，最多 8s）
  echo "[mock] $name 启动 pid=$(cat "$pid_file")  http://$HOST:$port  日志 $log_file"
}

if [ "$WHAT" = all ] || [ "$WHAT" = logs ]; then
  start_one logs "$LOG_PORT" python3 scripts/mock/logs.py --port "$LOG_PORT" --host "$HOST"
  curl -sf --max-time 2 -o /dev/null "http://$HOST:$LOG_PORT/health" \
    && echo "        健康：http://$HOST:$LOG_PORT/health  ✓" || echo "        健康检查未通过，见 $STATE/logs-$LOG_PORT.log"
fi

if [ "$WHAT" = all ] || [ "$WHAT" = prom ]; then
  start_one prom "$PROM_PORT" python3 scripts/mock/prom.py --port "$PROM_PORT" --host "$HOST"
  curl -sf --max-time 2 -o /dev/null "http://$HOST:$PROM_PORT/-/ready" \
    && echo "        健康：http://$HOST:$PROM_PORT/-/ready  ✓" || echo "        健康检查未通过，见 $STATE/prom-$PROM_PORT.log"
fi

cat <<TXT

接入我们的实例（开发期）：
  OBS_PROM_URL=http://$HOST:$PROM_PORT
  OBS_LOGSTORE=internal  OBS_LOG_API=http://$HOST:$LOG_PORT

停止：./scripts/mock/down.sh            # 全部
      ./scripts/mock/down.sh logs 19080 # 单个
TXT
