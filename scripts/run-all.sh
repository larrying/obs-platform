#!/usr/bin/env bash
# 全量 UI 回归（L2）。日常请用 ./scripts/check.sh --fast/--changed，见 docs/testing.md。
set -uo pipefail
cd "$(dirname "$0")/.."
B=http://127.0.0.1:18700
. scripts/_fresh.sh
if [ "${1:-}" = "--fresh" ]; then fresh_reset; else fresh_hint "$B"; fi
fail=0
# 每个套件跑完必须回收 chromium：Playwright MCP 是子进程拉起浏览器的，
# 套件崩溃/超时时浏览器会被留下（实测单个 RSS 1.1GB），21 套跑下来直接 OOM。
reap(){ pkill -f playwright-mcp >/dev/null 2>&1; pkill -f chromium >/dev/null 2>&1; sleep 0.3; }
run(){ printf '%-22s ' "$1"; out=$(timeout 900 node "scripts/test/$1.mjs" "$B" 2>&1); tail=$(echo "$out" | tail -1); echo "$tail"; reap
  bad=$(echo "$out" | grep -E '^FAIL|失败: \[' | head -2)
  if [ -n "$bad" ]; then echo "  ↳ $bad"; fail=$((fail+1)); fi
}
python3 scripts/test/gt-check.py "$B" >/tmp/gt.log 2>&1 && echo "gt-check               $(tail -1 /tmp/gt.log)" || { echo "gt-check               FAIL"; fail=$((fail+1)); }
for f in ui-nav ui-nav-groups ui-llm ui-apm ui-apm-traces ui-apm-services ui-apm-errors ui-entity ui-infra ui-logs ui-facets ui-metrics ui-time ui-flows ui-flows2 ui-annotations ui-theme ui-ai-model ui-copilot ui-copilot-entry ui-copilot-pro ui-ux-audit ui-service-types ui-system; do run "$f"; done
# 系统维度专项：会额外灌 3 条链路，必须放在所有断言「20 条」的套件之后
printf '%-22s ' "system-check"
if out=$(python3 scripts/test/system-check.py "$B" http://127.0.0.1:14320 2>&1); then
  echo "$(echo "$out" | tail -1)"
else
  echo "FAIL"; echo "$out" | grep -E "^FAIL" | head -4; fail=$((fail+1))
fi
# 多环境门户：env-check 负责起 dev+portal（KEEP=1 留给 ui-env），跑完再关
printf '%-22s ' "env-check"
if out=$(KEEP=1 timeout 420 ./scripts/test/env-check.sh 2>&1); then
  echo "$(echo "$out" | grep -c '^PASS')/$(echo "$out" | grep -cE '^(PASS|FAIL)') passed"
else
  echo "FAIL"
  echo "$out" | grep -E "^FAIL|不是|error" | head -4
  echo "$out" | tail -3
  fail=$((fail+1))
fi
printf '%-22s ' "ui-env"
out=$(timeout 300 node scripts/test/ui-env.mjs "$B" 2>&1); echo "$(echo "$out" | tail -1)"
echo "$out" | grep -qE "^FAIL" && fail=$((fail+1))
fuser -k 18790/tcp 18791/tcp >/dev/null 2>&1 || true

echo "----------------------------------------"
echo "失败套件数: $fail"
exit $fail
