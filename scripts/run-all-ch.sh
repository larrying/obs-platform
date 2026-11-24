#!/usr/bin/env bash
# ClickHouse 后端全量回归：起 CH（compose）+ obs（CH 后端），灌确定性数据，跑与 SQLite 相同的套件。
# 用法：./scripts/run-all-ch.sh [--fresh]
set -uo pipefail
cd "$(dirname "$0")/.."
B=${CH_BASE:-http://127.0.0.1:18801}
OTLP=${CH_OTLP:-http://127.0.0.1:14821}
export CH_PASSWORD=${CH_PASSWORD:-obs123}

cat > /tmp/ch-run.env <<ENV
OBS_HTTP_PORT=18801
OBS_OTLP_PORT=14821
OBS_GRPC_PORT=14822
OBS_ENV_NAME=prod
OBS_DEMO_SEED=0
OBS_RETENTION_KEEP=6h
OBS_CH_PASSWORD=${CH_PASSWORD}
ENV

echo "[ch] 构建镜像（必须！否则跑的是上一次构建的二进制）…"
GO_IMAGE=${GO_IMAGE:-golang:1.27-alpine}
if ! docker images -q "$GO_IMAGE" | grep -q .; then GO_IMAGE=docker.1panel.live/library/golang:1.27-alpine; fi
docker build --build-arg GO_IMAGE="$GO_IMAGE" -t "${OBS_IMAGE:-obs-platform:latest}" . >/dev/null 2>&1 || {
  echo "镜像构建失败"; exit 1; }

echo "[ch] 启动 ClickHouse + obs …"
docker compose --env-file /tmp/ch-run.env down -v >/dev/null 2>&1
docker compose --env-file /tmp/ch-run.env up -d >/dev/null 2>&1
for _ in $(seq 1 90); do curl -sf --max-time 2 -o /dev/null "$B/healthz" && break; sleep 2; done

echo "[ch] 灌确定性数据 …"
python3 scripts/test/gt-dataset.py "$OTLP" >/dev/null
# 等 rollup / 评估出分（CH 侧评估 worker 15s 一轮）
for _ in $(seq 1 30); do
  n=$(docker exec obs-clickhouse clickhouse-client --password "$CH_PASSWORD" -q "SELECT count() FROM obs.eval_scores" 2>/dev/null)
  [ "${n:-0}" -ge 120 ] && break
  sleep 3
done

fail=0
run(){ printf '%-20s ' "$1"; out=$(timeout 900 node "scripts/test/$1.mjs" "$B" 2>&1); echo "$(echo "$out" | tail -1)"
  bad=$(echo "$out" | grep -E '^FAIL|失败: \[' | head -2)
  [ -n "$bad" ] && { echo "  ↳ $bad"; fail=$((fail+1)); }; }

printf '%-20s ' "gt-check"
if out=$(python3 scripts/test/gt-check.py "$B" 2>&1); then echo "$(echo "$out" | tail -1)"; else
  echo "FAIL"; echo "$out" | grep -E "^FAIL" | head -6; fail=$((fail+1)); fi

for f in ui-nav ui-llm ui-apm ui-infra ui-logs ui-time ui-flows ui-flows2 ui-annotations ui-theme ui-ux-audit ui-system; do run "$f"; done

printf '%-20s ' "system-check"
if out=$(python3 scripts/test/system-check.py "$B" "${OTLP}" 2>&1); then echo "$(echo "$out" | tail -1)"; else
  echo "FAIL"; echo "$out" | grep -E "^FAIL" | head -3; fail=$((fail+1)); fi

echo "----------------------------------------"
echo "CH 失败套件数: $fail"
docker compose --env-file /tmp/ch-run.env down >/dev/null 2>&1
exit $fail
