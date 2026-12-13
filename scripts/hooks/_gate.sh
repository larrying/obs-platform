#!/usr/bin/env bash
# 硬门公共实现：pre-commit / pre-push 共用。
# 只做「最低限度」的三件事：类型、编译、单测。UI 回归交给 check.sh。
#   run_gate commit  → 只看暂存区，没改代码就直接放行（文档/脚本提交不等 26 秒）
#   run_gate push    → 看整个工作区
set -uo pipefail
cd "$(git rev-parse --show-toplevel)" 2>/dev/null || return 0
export PATH=$PATH:/home/admin/.local/go/bin

run_gate() {
  local scope="${1:-push}" name="pre-$1"
  if [ "${SKIP_CHECKS:-0}" = "1" ]; then
    echo "[$name] SKIP_CHECKS=1 → 跳过检查" >&2
    return 0
  fi

  local files
  if [ "$scope" = "commit" ]; then
    files=$(git diff --cached --name-only 2>/dev/null || true)
  else
    files=$( { git diff --name-only HEAD; git ls-files --others --exclude-standard; } 2>/dev/null | sort -u )
  fi

  # 临时产物一律拒绝（图片/日志/构建缓存/临时库）
  local junk
  junk=$(echo "$files" | grep -E '(^|/)[^/]+\.(png|jpg|jpeg|webp|log|tmp)$|(^|/)tsconfig\.tsbuildinfo$' || true)
  if [ -n "$junk" ]; then
    echo "[$name] 禁止提交临时产物：" >&2
    echo "$junk" | sed 's/^/  /' >&2
    echo "  截图放 /tmp；构建缓存/日志不要入库。" >&2
    return 1
  fi

  # 只有碰了代码才检查；纯文档/纯脚本提交不浪费时间
  if ! echo "$files" | grep -qE '^(src/|server/|go\.mod|go\.sum|package\.json|package-lock\.json|vite\.config|tsconfig)'; then
    [ -n "$files" ] && echo "[$name] 无代码改动 → 跳过硬门" >&2
    return 0
  fi

  local fail=0 t0 dur
  t0=$(date +%s)

  if [ -d node_modules ] && echo "$files" | grep -qE '^(src/|tsconfig|vite\.config)'; then
    printf '[%s] tsc --noEmit … ' "$name"
    if out=$(npx tsc --noEmit 2>&1); then echo "ok"; else echo "FAIL"; echo "$out" | head -20; fail=1; fi
  fi

  if echo "$files" | grep -qE '^(server/|go\.mod|go\.sum)'; then
    printf '[%s] go build … ' "$name"
    if out=$(go build ./server/... 2>&1); then echo "ok"; else echo "FAIL"; echo "$out" | head -20; fail=1; fi
    printf '[%s] go test … ' "$name"
    if out=$(go test ./server/... 2>&1); then echo "ok"; else echo "FAIL"; echo "$out" | grep -v "^ok\|no test files" | head -20; fail=1; fi
  fi

  dur=$(( $(date +%s) - t0 ))
  if [ "$fail" != "0" ]; then
    cat >&2 <<EOF

[$name] 检查未通过（${dur}s），已阻止。
  修完重试；确实要跳过：git $([ "$scope" = commit ] && echo commit || echo push) --no-verify
  或 SKIP_CHECKS=1（不推荐）
  UI 回归：./scripts/check.sh --changed（1–3 分钟）
EOF
    return 1
  fi
  echo "[$name] ok（${dur}s）· UI 改动请跑 ./scripts/check.sh --changed"
  return 0
}
