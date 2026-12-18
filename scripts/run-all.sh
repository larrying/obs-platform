#!/usr/bin/env bash
# 全量 UI 回归（L2）。日常请用 ./scripts/check.sh --fast/--changed，见 docs/ops/testing.md。
set -uo pipefail
cd "$(dirname "$0")/.."
B=http://127.0.0.1:18700
. scripts/_fresh.sh
if [ "${1:-}" = "--fresh" ]; then fresh_reset; else fresh_hint "$B"; fi
fail=0
# 每个套件跑完必须回收 chromium：Playwright MCP 是子进程拉起浏览器的，
# 套件崩溃/超时时浏览器会被留下（实测单个 RSS 1.1GB），21 套跑下来直接 OOM。
reap(){ pkill -f playwright-mcp >/dev/null 2>&1; pkill -f chromium >/dev/null 2>&1; sleep 0.3; }
# 逐套件超时：第二个参数（秒，默认 900）。慢套件用调用点上的数字单独放宽，
# 例如 ui-contrast 要 9 页 × 浅/深 = 18 次导航（单页硬超时 45s，最坏约 810s）。
run(){ local tmo=${2:-900} rc out tail bad
  printf '%-22s ' "$1"; out=$(timeout "$tmo" node "scripts/test/$1.mjs" "$B" 2>&1); rc=$?
  # Playwright MCP 偶发自己死掉（exit 13 = unsettled top-level await），
  # 这不是产品失败：回收浏览器后重跑一次；仍失败才计入失败。
  if echo "$out" | grep -q "unsettled top-level await"; then
    reap
    out=$(timeout "$tmo" node "scripts/test/$1.mjs" "$B" 2>&1); rc=$?
  fi
  tail=$(echo "$out" | tail -1); echo "$tail"; reap
  # ^ERROR 是给 ui-contrast 的：页面整页没渲染出来时它只打 ERROR 行、不打 FAIL 行，
  # 只看 ^FAIL 会把这种「不算通过」的页面当成绿。
  bad=$(echo "$out" | grep -E '^FAIL|^ERROR |失败: \[' | head -2)
  if [ -n "$bad" ]; then echo "  ↳ $bad"; fail=$((fail+1));
  elif [ "$rc" -eq 124 ]; then echo "  ↳ 超时 ${tmo}s，被 timeout 终止"; fail=$((fail+1)); fi
}
# 3.5GB 机器实测：obs 长跑后 RSS 会涨到 ~1.5GB 被内核 OOM 杀（GOMEMLIMIT 只约束 Go heap，
# 说明有 off-heap 增长，见 docs/product/known-issues.md）。这里分批重启主实例：数据在 SQLite 里，
# 重启只损失内存状态，不会掉数据。
restart_main(){
  local rss=0 pid
  pid=$(pgrep -f "bin/obs --addr=:18700" | head -1)
  [ -n "$pid" ] && rss=$(( $(awk '/VmRSS/{print $2}' /proc/$pid/status 2>/dev/null || echo 0) / 1024 ))
  printf '[mem] obs RSS=%sMB → 重启主实例\n' "$rss"
  # RSS 异常时抓一份 profile 再重启：这是定位 off-heap/live-heap 增长的唯一证据。
  if [ "${rss:-0}" -gt 700 ]; then
    mkdir -p /tmp/obs-mem
    curl -sf -o "/tmp/obs-mem/heap-$(date +%H%M%S).pprof" "http://127.0.0.1:18700/debug/pprof/heap?debug=1" || true
    curl -sf -o "/tmp/obs-mem/goro-$(date +%H%M%S).txt" "http://127.0.0.1:18700/debug/pprof/goroutine?debug=2" || true
    curl -s http://127.0.0.1:18700/metrics | grep -E "obs_(process_rss|go_heap|go_sys)" >> /tmp/obs-mem/metrics.log || true
    echo "[mem] profile 已存 /tmp/obs-mem"
  fi
  fuser -k 18700/tcp >/dev/null 2>&1 || true
  sleep 1
  GOMEMLIMIT=600MiB GOGC=70 setsid nohup ./bin/obs --addr=:18700 --otlp-addr=:14320 --grpc-addr=:14321 \
    >data/server.log 2>&1 < /dev/null &
  for _ in $(seq 1 40); do curl -sf -o /dev/null http://127.0.0.1:18700/healthz && return 0; sleep 0.5; done
  echo '[mem] 重启后健康检查失败'; return 1
}

python3 scripts/test/gt-check.py "$B" >/tmp/gt.log 2>&1 && echo "gt-check               $(tail -1 /tmp/gt.log)" || { echo "gt-check               FAIL"; fail=$((fail+1)); }
i=0
for f in ui-nav ui-nav-groups ui-llm ui-apm ui-apm-traces ui-apm-services ui-apm-errors ui-entity ui-infra ui-logs ui-facets ui-metrics ui-time ui-flows ui-flows2 ui-annotations ui-annotations-flow ui-theme ui-ai-model ui-ai-pagination ui-ai-review ui-copilot ui-copilot-entry ui-copilot-pro ui-ux-audit ui-service-types ui-namespace ui-eval-loop ui-batch-labels-pg ui-wave2 ui-wave3 ; do
  i=$((i+1))
  # 每 6 套重启一次主实例，把 30 分钟的热身内存清掉（见上方 restart_main 注释）
  # 每套件前都重启：obs 长跑 RSS 会涨到 1.5GB 被内核杀（根因见 known-issues），
  # 重启只花 ~1s（数据在 SQLite），比"跑到一半被 OOM 打断"便宜得多。
  if [ "$i" -gt 1 ]; then reap; restart_main; fi
  run "$f"
done
# 对比度量化（ui-contrast）：只读、不造数据，9 页 × 浅/深共 18 次导航，给独立超时。
# 退出码 1 = 存在 FAIL（或整页没渲染出来）；阈值见 docs/ops/testing.md「对比度量化」。
reap; restart_main
run ui-contrast 1200
# 命名空间维度专项：会额外灌 3 条链路，必须放在所有断言「20 条」的套件之后
printf '%-22s ' "namespace-check"
if out=$(python3 scripts/test/namespace-check.py "$B" http://127.0.0.1:14320 2>&1); then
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
