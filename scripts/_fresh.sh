#!/usr/bin/env bash
# 「干净实例 + 确定性数据」公共逻辑，被 run-all.sh 和 check.sh 共用。
# 用法：. scripts/_fresh.sh  然后调用 fresh_reset
# 依赖：仓库根目录、bin/obs 已构建、scripts/test/gt-dataset.py
fresh_reset() {
  echo "[fresh] 重建干净实例 + 灌确定性数据"
  pkill -x obs 2>/dev/null || true
  sleep 1
  rm -f data/obs.db data/obs.db-shm data/obs.db-wal \
        data/obs.db.control data/obs.db.control-shm data/obs.db.control-wal
  set -a; [ -f scripts/dev-env.sh ] && . scripts/dev-env.sh; set +a
  # 若本地 mock 数据源在跑，自动接上（否则指标/日志页只能看到"未配置"）：
  # 这样 ./scripts/run-all.sh --fresh 出来的实例与生产同构（外部 HTTP 源）。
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
  if curl -sf --max-time 1 -o /dev/null http://127.0.0.1:19090/-/ready 2>/dev/null; then
    DEMO_ENV="$DEMO_ENV OBS_PROM_URL=http://127.0.0.1:19090"
  fi
  if curl -sf --max-time 1 -o /dev/null http://127.0.0.1:19080/health 2>/dev/null; then
    DEMO_ENV="$DEMO_ENV OBS_LOGSTORE=internal OBS_LOG_API=http://127.0.0.1:19080"
  fi
  OBS_PPROF=1 GOMEMLIMIT=350MiB GOGC=40 env $DEMO_ENV setsid nohup ./bin/obs --addr=:18700 --otlp-addr=:14320 --grpc-addr=:14321 \
    >data/server.log 2>&1 < /dev/null &
  for _ in $(seq 1 40); do
    curl -sf -o /dev/null http://127.0.0.1:18700/healthz && break
    sleep 0.5
  done
  python3 scripts/test/gt-dataset.py http://127.0.0.1:14320 >/dev/null
  fresh_test_env
  # 等 rollup 追上 + 评估 worker 出分（否则聚合类断言会读到半成品）
  sleep 40
}

# test 环境实例（18792）：也清库 + 灌一份“明显不同”的数据（5 条），
# 用来验证顶栏切环境时数字真的来自另一套实例。
fresh_test_env() {
  fuser -k 18792/tcp >/dev/null 2>&1 || true
  sleep 1
  rm -rf data/test; mkdir -p data/test
  OBS_ENV_NAME=test OBS_TOKEN=testtok OBS_SQLITE_PATH=./data/test/obs.db \
    GOMEMLIMIT=350MiB GOGC=40 setsid nohup ./bin/obs --addr=:18792 --otlp-addr=:14350 --grpc-addr=:14351 \
    >data/test.log 2>&1 < /dev/null &
  for _ in $(seq 1 40); do curl -sf --max-time 2 -o /dev/null http://127.0.0.1:18792/healthz && break; sleep 0.5; done
  # 5 条“只有 test 有”的数据（用于区分环境），再补多系统演示数据：
  # 5 个系统 × 5 条链路，这样切到 test 后系统选择器里能看到多个系统。
  for i in 1 2 3 4 5; do
    for try in 1 2 3; do
      timeout 10 python3 scripts/demo/send-span.py http://127.0.0.1:14350 test-only-svc "S测试系统" test-app test >/dev/null 2>&1 && break
      sleep 0.4
    done
  done
  # 多系统演示数据（LLM 应用 + 标准应用）：每个系统 2 个服务后缀 × (8 条 LLM + 8 条标准)，
  # 链路 9–14 个 span，含数据库调用与外部调用，够撑满服务/链路/瀑布/依赖面板。
  # 240 条链路 × 9-14 span，实测 ~100s；给足超时并先等 OTLP 端口就绪（否则会静默全失败）。
  for _ in $(seq 1 30); do curl -sf --max-time 1 -o /dev/null -X POST http://127.0.0.1:14350/v1/traces \
    -H 'Content-Type: application/json' -d '{"resourceSpans":[]}' && break; sleep 0.5; done
  DEMO_SERVICES_PER_SYS=2 timeout 300 python3 scripts/demo/demo-dataset.py http://127.0.0.1:14350 \
    --systems 6 --per-sys 10 --std-per-sys 10 >/dev/null 2>&1 || true
  sleep 3
}

# 数据时效提醒：保留只有 3 小时，断言依赖「20 条链路」这类确定值。
# 超过 2 小时或库里没数据时提示先 --fresh，而不是去改断言。
fresh_hint() {
  local base="${1:-http://127.0.0.1:18700}"
  local n
  n=$(curl -s --noproxy '*' -m 5 "$base/api/v1/traces?from=6h&limit=1" 2>/dev/null \
      | python3 -c 'import sys,json
try: print(json.load(sys.stdin).get("total",0))
except Exception: print(-1)' 2>/dev/null)
  if [ "${n:-0}" != "20" ]; then
    echo "[warn] 当前窗口链路数=$n（确定性套件期望 20）→ 数据可能过期/重复，建议加 --fresh" >&2
  fi
}
