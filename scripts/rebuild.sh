#!/usr/bin/env bash
# 一次到位：前端产物 → embed 进 Go 二进制 → 重启服务
set -euo pipefail
cd "$(dirname "$0")/.."
export OBS_RETENTION_KEEP=${OBS_RETENTION_KEEP:-7d}
export PATH=$PATH:/home/admin/.local/go/bin
# 3.5GB 主机保护：Vite 8/Rolldown + Go 编译与长期运行的 pi/Chromium 叠加时会触发内核 OOM。
# 显式限制 Node 堆与 Go 编译并行度/内存，避免默认配置把整机顶爆。
export NODE_OPTIONS="${NODE_OPTIONS:-} --max-old-space-size=1024"
export GOFLAGS="${GOFLAGS:--p=1}"
export GOMAXPROCS="${GOMAXPROCS:-2}"
export GOMEMLIMIT="${GOMEMLIMIT:-700MiB}"
export GOGC="${GOGC:-40}"
avail_mb=$(awk '/MemAvailable/{print int($2/1024)}' /proc/meminfo 2>/dev/null || echo 0)
if [ "${avail_mb:-0}" -lt 400 ]; then
  echo "[mem] 警告：可用内存仅 ${avail_mb}MB，构建可能失败；建议先关闭浏览器/测试实例" >&2
fi
# 本地密钥/模型配置（不进 git）
if [ -f scripts/dev-env.sh ]; then . scripts/dev-env.sh; fi
# 先写 build 戳，再构建：vite 会把它注入 __BUILD_ID__，与 /api/v1/meta 的 ui_build 必须同一个字符串
# 磁盘守卫：Go 构建缓存会随频繁全量编译涨到十几 G，空间不足时先清掉再编
avail_kb=$(df -P . | awk 'NR==2{print $4}')
if [ "${avail_kb:-9999999}" -lt 4000000 ]; then
  echo "[disk] 剩余 $((avail_kb/1024))MB < 4G，先清 Go 构建缓存"
  go clean -cache 2>/dev/null || true
fi
SHA=$(git rev-parse --short HEAD 2>/dev/null || echo dev)
printf '%s-%s' "$SHA" "$(date +%m-%d\ %H:%M)" > server/web/ui/build.txt
# 清掉上一版产物：vite 的 outDir 里还有 build.txt，不能整目录清空，
# 但 assets 必须清 —— 否则每次构建都留下一个新 hash 的 bundle，
# 目录会涨到几百 M，并被 go:embed 打进二进制（曾把 bin/obs 撑到 518M）。
cp -f api/openapi.yaml server/web/ui/openapi.yaml 2>/dev/null || true
rm -rf server/web/ui/assets
npx vite build >/dev/null
go build -o bin/obs ./server/cmd/obs
# 只重启本实例（:18700）。用 pkill -x obs 会把 test/dev 演示实例一起杀掉。
fuser -k 18700/tcp >/dev/null 2>&1 || true
sleep 1
# 3.5GB 机器上必须给 Go 设内存上限：聚合/分面是短时大分配，GC 默认会把 RSS 顶到 1.5GB，
# 叠加 chromium 测试进程后内核会直接 OOM 杀 obs（已实测：anon-rss 1513904kB）。
# GOMEMLIMIT 让运行时在接近上限时更积极地回收，代价是少量 CPU。
# 本地 mock 数据源在跑就自动接上（与 _fresh.sh 同一规则），否则页面只能显示"未配置"
# mock 数据源没在跑就自动拉起（幂等）：否则实例启动时探测不到，页面会显示"数据源未配置"，
# 而 mock 随后才起来 —— 这类"先有鸡还是先有蛋"的假故障已经踩过两次。
if ! curl -sf --max-time 1 -o /dev/null http://127.0.0.1:19090/-/ready 2>/dev/null \
   || ! curl -sf --max-time 1 -o /dev/null http://127.0.0.1:19080/health 2>/dev/null; then
  ./scripts/mock/up.sh >/dev/null 2>&1 || true
  # python 起监听需要 1~3s：必须轮询等就绪，否则实例先启动、探测失败，
  # 页面就会显示"数据源未配置"（已经踩过两次）。
  for _ in $(seq 1 30); do
    curl -sf --max-time 1 -o /dev/null http://127.0.0.1:19090/-/ready 2>/dev/null \
      && curl -sf --max-time 1 -o /dev/null http://127.0.0.1:19080/health 2>/dev/null && break
    sleep 0.4
  done
fi
DEMO_ENV=""
curl -sf --max-time 1 -o /dev/null http://127.0.0.1:19090/-/ready 2>/dev/null && DEMO_ENV="$DEMO_ENV OBS_PROM_URL=http://127.0.0.1:19090"
{ curl -sf --max-time 1 -o /dev/null http://127.0.0.1:19080/health 2>/dev/null && DEMO_ENV="$DEMO_ENV OBS_LOGSTORE=internal OBS_LOG_API=http://127.0.0.1:19080"; } || true
OBS_PPROF=${OBS_PPROF:-1} GOMEMLIMIT=400MiB GOGC=60 env $DEMO_ENV setsid nohup ./bin/obs --addr=:18700 --otlp-addr=:14320 --grpc-addr=:14321 >data/server.log 2>&1 < /dev/null &
for i in $(seq 1 30); do
  if curl -sf -o /dev/null http://127.0.0.1:18700/healthz; then
    echo "up"
    echo "提示：页面没变化请按 F5（index.html 是 no-store，普通刷新就能拿到新 bundle）"
    exit 0
  fi
  sleep 0.5
done
echo "server failed to start" >&2; tail -5 data/server.log >&2; exit 1
