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
  # 等 rollup 追上 + 评估 worker 出分（否则聚合类断言会读到半成品）
  sleep 40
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
