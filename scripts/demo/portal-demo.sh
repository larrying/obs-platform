#!/usr/bin/env bash
# 本地演示多环境门户：dev 实例(18790) + 门户(18791)。
# 门户本机是 prod，上游多一个 dev；test 故意指向不存在的端口，用来看“不可达”提示。
set -uo pipefail
cd "$(dirname "$0")/../.."
fuser -k 18790/tcp 18791/tcp >/dev/null 2>&1 || true
sleep 1
mkdir -p data/dev data/portal

OBS_ENV_NAME=dev OBS_TOKEN=devtok OBS_SQLITE_PATH=./data/dev/obs.db \
  setsid nohup ./bin/obs --addr=:18790 --otlp-addr=:14330 --grpc-addr=:14331 >data/dev.log 2>&1 < /dev/null &

for _ in $(seq 1 40); do curl -sf --max-time 2 -o /dev/null http://127.0.0.1:18790/healthz && break; sleep 0.5; done
# dev 里放几条自己的数据，切过去能看出差异
for i in 1 2 3 4 5; do
  timeout 10 python3 scripts/demo/send-span.py http://127.0.0.1:14330 dev-demo-svc "S支付平台" dev-app dev >/dev/null 2>&1 || true
done

OBS_ENV_NAME=prod OBS_SQLITE_PATH=./data/portal/obs.db \
  OBS_ENVS="dev=http://127.0.0.1:18790#devtok,test=http://127.0.0.1:18799" \
  setsid nohup ./bin/obs --addr=:18791 --otlp-addr=:14340 --grpc-addr=:14341 >data/portal.log 2>&1 < /dev/null &
for _ in $(seq 1 40); do curl -sf --max-time 2 -o /dev/null http://127.0.0.1:18791/healthz && break; sleep 0.5; done

cat <<TXT
已启动：
  门户（prod 本机）  http://127.0.0.1:18791   ← 在这里看顶栏「环境」下拉
  dev 实例          http://127.0.0.1:18790   （token: devtok）
  test              http://127.0.0.1:18799   （故意未启动 → 显示“不可达”并禁用）

顶栏「环境」选 dev 后，所有请求都会带 ?env=dev 转发到 dev 实例；
数据是 dev 自己的（dev-demo-svc 5 条），portal 本地看不到，物理隔离。

停止：fuser -k 18790/tcp 18791/tcp
TXT
