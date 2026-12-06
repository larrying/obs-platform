#!/usr/bin/env bash
# 起一个 test 环境实例（18792 / OTLP 14350-14351），供门户顶栏「环境」切换演示与测试。
# 数据落在 data/test/，与 prod 完全隔离。
set -uo pipefail
cd "$(dirname "$0")/../.."
fuser -k 18792/tcp >/dev/null 2>&1 || true
sleep 1
mkdir -p data/test
OBS_ENV_NAME=test OBS_TOKEN=testtok OBS_SQLITE_PATH=./data/test/obs.db \
  GOMEMLIMIT=600MiB GOGC=70 setsid nohup ./bin/obs --addr=:18792 --otlp-addr=:14350 --grpc-addr=:14351 \
  >data/test.log 2>&1 < /dev/null &
for _ in $(seq 1 40); do curl -sf --max-time 2 -o /dev/null http://127.0.0.1:18792/healthz && break; sleep 0.5; done
echo "test 实例已启动：http://127.0.0.1:18792  (OTLP :14350, token: testtok)"
echo "门户（:18700）顶栏「环境」应出现 prod / test 两项"
