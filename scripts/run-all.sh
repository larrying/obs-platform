#!/usr/bin/env bash
# 全量 UI 回归（L2）。日常请用 ./scripts/check.sh --fast/--changed，见 docs/testing.md。
set -uo pipefail
cd "$(dirname "$0")/.."
B=http://127.0.0.1:18700
if [ "${1:-}" = "--fresh" ]; then
  echo "[fresh] 重建干净实例 + 灌确定性数据"
  pkill -x obs 2>/dev/null || true
  sleep 1
  rm -f data/obs.db data/obs.db-shm data/obs.db-wal data/obs.db.control data/obs.db.control-shm data/obs.db.control-wal
  set -a; [ -f scripts/dev-env.sh ] && . scripts/dev-env.sh; set +a
  setsid nohup ./bin/obs --addr=:18700 --otlp-addr=:14320 --grpc-addr=:14321 >data/server.log 2>&1 < /dev/null &
  for _ in $(seq 1 40); do curl -sf -o /dev/null http://127.0.0.1:18700/healthz && break; sleep 0.5; done
  python3 scripts/gt-dataset.py http://127.0.0.1:14320 >/dev/null
  # 等 rollup 追上 + 评估 worker 出分（否则聚合类断言会读到半成品）
  sleep 40
fi
fail=0
run(){ printf '%-22s ' "$1"; out=$(timeout 900 node "scripts/$1.mjs" "$B" 2>&1); tail=$(echo "$out" | tail -1); echo "$tail"
  bad=$(echo "$out" | grep -E '^FAIL|失败: \[' | head -2)
  if [ -n "$bad" ]; then echo "  ↳ $bad"; fail=$((fail+1)); fi
}
python3 scripts/gt-check.py "$B" >/tmp/gt.log 2>&1 && echo "gt-check               $(tail -1 /tmp/gt.log)" || { echo "gt-check               FAIL"; fail=$((fail+1)); }
for f in ui-nav ui-nav-groups ui-llm ui-apm ui-infra ui-logs ui-time ui-flows ui-flows2 ui-annotations ui-theme ui-ai-model ui-copilot ui-copilot-entry ui-copilot-pro ui-ux-audit ui-service-types ui-system; do run "$f"; done
# 系统维度专项：会额外灌 3 条链路，必须放在所有断言「20 条」的套件之后
printf '%-22s ' "system-check"
if out=$(python3 scripts/system-check.py "$B" http://127.0.0.1:14320 2>&1); then
  echo "$(echo "$out" | tail -1)"
else
  echo "FAIL"; echo "$out" | grep -E "^FAIL" | head -4; fail=$((fail+1))
fi
# 多环境门户：env-check 负责起 dev+portal（KEEP=1 留给 ui-env），跑完再关
printf '%-22s ' "env-check"
if out=$(KEEP=1 timeout 300 ./scripts/env-check.sh 2>&1); then
  echo "$(echo "$out" | grep -c '^PASS')/$(echo "$out" | grep -cE '^(PASS|FAIL)') passed"
else
  echo "FAIL"; echo "$out" | grep -E "^FAIL" | head -4; fail=$((fail+1))
fi
printf '%-22s ' "ui-env"
out=$(timeout 300 node scripts/ui-env.mjs http://127.0.0.1:18791 2>&1); echo "$(echo "$out" | tail -1)"
echo "$out" | grep -qE "^FAIL" && fail=$((fail+1))
fuser -k 18790/tcp 18791/tcp >/dev/null 2>&1 || true

echo "----------------------------------------"
echo "失败套件数: $fail"
exit $fail
