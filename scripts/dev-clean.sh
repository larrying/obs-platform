#!/usr/bin/env bash
# 清理开发/测试残留的 obs 实例、临时 mock、浏览器进程。
#
# 为什么需要它：多环境设计下每个“环境”是**独立实例**（不同端口），测试套件也会
# 临时起实例（ui-metrics 起 :18733/:18734，swap 起 :18745/:18746）。套件崩掉时
# 这些进程不会被回收，攒几个就会把 3.5GB 的机器吃光。
#
# 保留：主实例 :18700（以及它的 OTLP :14320/:14321）、test 环境 :18792。
# 用法：./scripts/dev-clean.sh [--all]   # --all 连 :18700/:18792 一起停
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1

ALL=0
[ "${1:-}" = "--all" ] && ALL=1

# 临时/测试端口：ui-metrics、sources-swap、env-check 等
TEMP_PORTS="18733 18734 18736 18745 18746 18750 18790 18791 18760"
if [ "$ALL" = 1 ]; then
  TEMP_PORTS="$TEMP_PORTS 18700 18792 14320 14321 14350 14351"
fi

for p in $TEMP_PORTS; do fuser -k "$p/tcp" >/dev/null 2>&1 || true; done
# 逻辑落在 /tmp 的 demo/临时二进制（不是 ./bin/obs）
for pid in $(pgrep -f "/tmp/obs-(ls|pr|infra|check)" 2>/dev/null || true); do kill -9 "$pid" 2>/dev/null || true; done
# 浏览器与 MCP：单个 chromium 约 170-250MB，攒 8 个就是 1.5GB
python3 - <<'PY' 2>/dev/null || true
import os, signal, subprocess
me = os.getpid()
out = subprocess.run(["ps","-eo","pid=,args="], capture_output=True, text=True).stdout
n = 0
for line in out.splitlines():
    line = line.strip()
    if not line:
        continue
    pid, _, args = line.partition(' ')
    try:
        pid = int(pid)
    except ValueError:
        continue
    if pid == me:
        continue
    if 'chromium' in args or 'playwright-mcp' in args:
        try:
            os.kill(pid, signal.SIGKILL); n += 1
        except Exception:
            pass
print(f"[dev-clean] 回收浏览器进程 {n} 个")
PY
echo "[dev-clean] 已释放临时端口：$TEMP_PORTS"
ss -ltn 2>/dev/null | grep -E "127.0.0.1:(18|14)[0-9]{3}" | awk '{print "  仍在监听:", $4}' | sort -u
