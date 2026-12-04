#!/usr/bin/env bash
# 10 小时无人值守审计循环（默认 10h，可用 HOURS= 覆盖）。只读，不改代码/不重启进程。
set -u
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
HOURS=${HOURS:-10}
END=$(( $(date +%s) + HOURS*3600 ))
mkdir -p /tmp/loop10h
i=0
echo "[$(date '+%F %T')] loop start, hours=$HOURS" >> /tmp/loop10h/cycle.log
while [ "$(date +%s)" -lt "$END" ]; do
  i=$((i+1))
  echo "########## round $i $(date '+%F %T') ##########" >> /tmp/loop10h/cycle.log
  bash "$ROOT/scripts/loop/audit-cycle.sh" >> /tmp/loop10h/cycle.log 2>&1
  # 慢查询/异常时缩短间隔，正常 10 分钟一轮
  sleep $([ "${INTERVAL:-600}" -lt 60 ] && echo 60 || echo "${INTERVAL:-600}")
done
echo "[$(date '+%F %T')] loop finished after $i rounds" >> /tmp/loop10h/cycle.log
