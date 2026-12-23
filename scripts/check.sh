#!/usr/bin/env bash
# 分层回归入口：日常小改只跑受影响套件，全量留给里程碑。
#
#   ./scripts/check.sh --fast             L0 静态门 + 数据口径（约 1 分钟）
#   ./scripts/check.sh --changed          L0 + 按 git 改动自动选受影响套件（1–3 分钟）
#   ./scripts/check.sh --changed --fresh  同上，但先重建干净实例并灌确定性数据（+40s）
#   ./scripts/check.sh --full [--fresh]   全量 UI 回归（约 13 分钟）
#
# 失败归类只有三种：代码 / 测试 / 数据。禁止为了变绿去放宽断言（见 docs/ops/testing.md）。
# 数据超过 2 小时或断言依赖「20 条链路」时加 --fresh，别改断言。
set -uo pipefail
cd "$(dirname "$0")/.."
export PATH=$PATH:/home/admin/.local/go/bin
B=${OBS_BASE:-http://127.0.0.1:18700}

MODE=changed
FRESH=0
for a in "$@"; do
  case "$a" in
    --fast)    MODE=fast ;;
    --changed) MODE=changed ;;
    --full)    MODE=full ;;
    --fresh)   FRESH=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown arg: $a" >&2; exit 2 ;;
  esac
done

if [ "$MODE" = full ]; then
  if [ "$FRESH" = 1 ]; then exec ./scripts/run-all.sh --fresh; else exec ./scripts/run-all.sh; fi
fi

. scripts/_fresh.sh

fail=0
step() { printf '%-26s ' "$1"; }

# ---------- L0：静态门（每次都跑，<20s） ----------
t0=$(date +%s)
step "tsc --noEmit"
if out=$(npx tsc --noEmit 2>&1); then echo "ok"; else echo "FAIL"; echo "$out" | head -20; fail=$((fail+1)); fi

step "go build"
if out=$(go build ./server/... 2>&1); then echo "ok"; else echo "FAIL"; echo "$out" | head -20; fail=$((fail+1)); fi

step "go test"
if out=$(go test ./server/... 2>&1); then echo "ok"; else echo "FAIL"; echo "$out" | grep -v "^ok\|no test files" | head -20; fail=$((fail+1)); fi

[ "$FRESH" = 1 ] && fresh_reset
[ "$FRESH" = 0 ] && fresh_hint "$B"

step "gt-check（数据可手算）"
if out=$(python3 scripts/test/gt-check.py "$B" 2>&1); then echo "$(echo "$out" | tail -1)"; else echo "FAIL"; echo "$out" | grep -E "^FAIL" | head -8; fail=$((fail+1)); fi

if [ "$MODE" = fast ]; then
  echo "----------------------------------------"
  echo "L0 用时 $(( $(date +%s)-t0 ))s · 失败项: $fail"
  exit $fail
fi

# ---------- L1：按改动路径映射受影响套件 ----------
# 改动路径 → 套件。公共层或数据口径变更请直接用 --full。
changed=$( { git diff --name-only HEAD; git ls-files --others --exclude-standard; } 2>/dev/null | sort -u )
if [ -z "$changed" ]; then
  echo "[changed] 工作区没有改动，只跑 L0（加 --full 可全量）" >&2
  echo "----------------------------------------"
  echo "L0 用时 $(( $(date +%s)-t0 ))s · 失败项: $fail"
  exit $fail
fi
echo "[changed] $(echo "$changed" | wc -l | tr -d ' ') 个文件改动"

declare -a suites=()
add() { for s in "$@"; do [[ " ${suites[*]} " == *" $s "* ]] || suites+=("$s"); done; }

while IFS= read -r f; do
  case "$f" in
    # 公共层 / 路由 / 数据层：影响面太大，提示走全量
    src/ui.tsx|src/styles.css|src/shell.tsx|src/main.tsx|src/data/agentApi.ts|src/hooks.ts)
      echo "[changed] 公共层改动（$f）→ 建议 --full；此次先跑相关套件" >&2
      add ui-nav ui-theme ui-time ui-flows ;;
    src/components/TraceExplorer.tsx|src/components/traces/*|src/pages/traces.tsx|src/pages/apm-traces.tsx|src/pages/trace.tsx)
      add ui-llm ui-apm ui-apm-traces ui-apm-trace-detail ui-time ;;
    src/pages/applications.tsx|src/pages/apm-services.tsx|src/pages/service.tsx)
      add ui-apm ui-apm-services ui-service-types ;;
    src/pages/apm-funnels.tsx|src/pages/apm-funnel-detail.tsx)
      add ui-apm ui-apm-funnels ;;
    src/pages/apm-exceptions.tsx|src/pages/apm-exception-detail.tsx)
      add ui-apm ui-apm-exceptions ;;
    src/pages/apm-service-map.tsx|src/components/topology/*)
      add ui-apm ui-apm-map ;;
    src/pages/logs.tsx|src/pages/patterns.tsx|src/pages/logdetail.tsx)
      add ui-logs ;;
    src/components/Copilot.tsx|src/components/AskAI.tsx|src/data/copilot.ts|src/components/Md.tsx)
      add ui-copilot-entry ui-copilot-pro ;;
    src/pages/quality.tsx|src/pages/annotations.tsx|src/pages/cost.tsx)
      add ui-llm ui-annotations ;;
    src/pages/dashboard.tsx|src/pages/dashboards.tsx|src/components/dashboards/*)
      add ui-dashboards ui-metrics-dashboard-studio ;;
    src/pages/trace.tsx)
      add ui-apm ui-apm-trace-detail ui-flows ;;
    src/pages/datasources.tsx|src/pages/storage.tsx|src/pages/access.tsx|src/pages/alerts.tsx)
      add ui-infra ui-nav ;;
    src/pages/*)
      add ui-nav ;;
    server/internal/store/*|server/internal/query/*|server/internal/ingest/*|server/internal/eval/*)
      # 数据口径：gt-check 已经在 L0 跑过，这里补 UI 侧一致性
      add ui-llm ;;
    server/internal/api/*)
      add ui-llm ui-apm ui-apm-traces ui-apm-services ui-apm-funnels ui-apm-exceptions ui-apm-map ;;
    scripts/*) : ;;            # 测试脚本自身改动不需要再跑套件
    *) : ;;
  esac
done <<< "$changed"

if [ ${#suites[@]} -eq 0 ]; then
  echo "[changed] 改动不涉及 UI 套件，L0 通过即可" >&2
  echo "----------------------------------------"
  echo "L0 用时 $(( $(date +%s)-t0 ))s · 失败项: $fail"
  exit $fail
fi

echo "[changed] 跑 ${#suites[@]} 个套件：${suites[*]}"
for s in "${suites[@]}"; do
  step "$s"
  out=$(timeout 900 node "scripts/test/$s.mjs" "$B" 2>&1)
  echo "$(echo "$out" | tail -1)"
  bad=$(echo "$out" | grep -E '^FAIL|失败: \[' | head -2)
  if [ -n "$bad" ]; then echo "  ↳ $bad"; fail=$((fail+1)); fi
done

echo "----------------------------------------"
echo "总用时 $(( $(date +%s)-t0 ))s · 失败项: $fail"
exit $fail
