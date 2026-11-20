#!/usr/bin/env bash
# 启用仓库内钩子（.git/hooks 不进版本库，换机器/新克隆跑一次即可）。
set -euo pipefail
cd "$(dirname "$0")/.."
chmod +x scripts/hooks/pre-push scripts/hooks/commit-msg
git config core.hooksPath scripts/hooks
echo "已启用 core.hooksPath=scripts/hooks"
echo "  pre-push   : tsc + go build + go test（约 30s，硬门）"
echo "  commit-msg : 改动提醒（软提示，不阻塞）"
echo "跳过一次：git push --no-verify  或  SKIP_CHECKS=1 git push"
