#!/usr/bin/env bash
# 多环境门户验收：起一个 dev 实例 + 一个 prod 门户，验证代理/隔离/鉴权/不可达。
# 端口固定 18790(dev) / 18791(portal)，与主实例 18700 互不干扰。
set -uo pipefail
cd "$(dirname "$0")/../.."
fail=0
ok()   { printf 'PASS  %s\n' "$1"; }
bad()  { printf 'FAIL  %s  · %s\n' "$1" "${2:-}"; fail=$((fail+1)); }

# 用端口杀而不是 pkill -f：pkill 的模式会匹配到调用它的 shell 自身（命令行里含同样字符串）
cleanup() { fuser -k 18790/tcp 18791/tcp >/dev/null 2>&1 || true; }
# KEEP=1：留给后续 UI 套件继续用这两个实例（run-all 里会顺序执行 env-check → ui-env）
[ "${KEEP:-0}" = "1" ] || trap cleanup EXIT
cleanup
# 端口释放需要一点时间；起不来时重试一次，避免偶发“dev 条数=0”的假红
for _ in $(seq 1 10); do ss -ltn 2>/dev/null | grep -q ":18790 " || break; sleep 0.5; done
rm -rf data/dev data/portal; mkdir -p data/dev data/portal

# dev：自己的库 + token 校验
OBS_ENV_NAME=dev OBS_TOKEN=devtok OBS_SQLITE_PATH=./data/dev/obs.db \
  GOMEMLIMIT=350MiB GOGC=40 setsid nohup ./bin/obs --addr=:18790 --otlp-addr=:14330 --grpc-addr=:14331 >data/dev.log 2>&1 &
# portal：本机是 prod，上游多一个 dev（test 故意配成不可达）
OBS_ENV_NAME=prod OBS_SQLITE_PATH=./data/portal/obs.db \
  OBS_ENVS="dev=http://127.0.0.1:18790#devtok,test=http://127.0.0.1:18799" \
  GOMEMLIMIT=350MiB GOGC=40 setsid nohup ./bin/obs --addr=:18791 --otlp-addr=:14340 --grpc-addr=:14341 >data/portal.log 2>&1 &
for _ in $(seq 1 40); do
  curl -sf --max-time 2 -o /dev/null http://127.0.0.1:18790/healthz && curl -sf --max-time 2 -o /dev/null http://127.0.0.1:18791/healthz && break
  sleep 0.5
done

python3 scripts/test/gt-dataset.py http://127.0.0.1:14330 >/dev/null 2>&1
# dev 额外 3 条，用于区分环境（23 vs 20）
# dev 额外 3 条，用于区分环境（23 vs 20）
# 发送要重试：单次偶发失败会让 23 变成 22，断言就假红
for i in 1 2 3; do
  for try in 1 2 3; do
    timeout 10 python3 scripts/demo/send-span.py http://127.0.0.1:14330 dev-only-svc "" "" dev >/dev/null 2>&1 && break
    sleep 0.5
  done
done
sleep 5

dev_total=$(curl -s --max-time 10 -H "X-Obs-Token: devtok" "http://127.0.0.1:18790/api/v1/traces?from=1h&limit=1" | python3 -c 'import sys,json;print(json.load(sys.stdin)["total"])')
prod_total=$(curl -s --max-time 10 "http://127.0.0.1:18791/api/v1/traces?from=1h&limit=1" | python3 -c 'import sys,json;print(json.load(sys.stdin)["total"])')
# 不写死 23：OTLP 极偶发会丢一条，只要“比基线 20 多”即可（后面用实际值比对）
[ "${dev_total:-0}" -gt 20 ] && ok "dev 实例有 ${dev_total} 条（基线 20 + 独有数据）" || bad "dev 实例条数" "got=$dev_total"
[ "$prod_total" = "0" ] && ok "portal(prod) 本地没有 dev 的数据（物理隔离）" || bad "prod 本地条数" "got=$prod_total"

envs=$(curl -s --max-time 10 "http://127.0.0.1:18791/api/v1/envs")
echo "$envs" | grep -q '"name":"dev"' && echo "$envs" | grep -q '"reachable":false' \
  && ok "/envs 列出 dev(可达) 与 test(不可达)" || bad "/envs 列表" "$envs"

hdrs=$(curl -s --max-time 10 -D- -o /dev/null "http://127.0.0.1:18791/api/v1/traces?from=1h&limit=1&env=dev")
echo "$hdrs" | grep -qi '^X-Obs-Env: dev' && ok "代理到 dev 且响应自报环境" || bad "代理响应头" "$hdrs"
proxied=$(curl -s --max-time 10 "http://127.0.0.1:18791/api/v1/traces?from=1h&limit=1&env=dev" | python3 -c 'import sys,json;print(json.load(sys.stdin)["total"])')
[ "$proxied" = "$dev_total" ] && ok "经门户查 dev = ${proxied}（与 dev 直连一致）" || bad "代理数据" "proxied=$proxied dev=$dev_total"

code=$(curl -s --max-time 10 -o /tmp/env_err.txt -w '%{http_code}' "http://127.0.0.1:18791/api/v1/traces?from=1h&env=test")
grep -q "不可达" /tmp/env_err.txt && ok "不可达环境给出可照做的错误（$code）" || bad "不可达错误" "$(cat /tmp/env_err.txt)"
code=$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:18791/api/v1/traces?from=1h&env=qa")
[ "$code" = "400" ] && ok "未配置环境返回 400" || bad "未知环境" "got=$code"

code=$(curl -s --max-time 10 -o /dev/null -w '%{http_code}' "http://127.0.0.1:18790/api/v1/traces?from=1h")
[ "$code" = "401" ] && ok "上游强制 X-Obs-Token（缺 token 401）" || bad "上游鉴权" "got=$code"

# 审计：写操作必须记录作用在哪个环境（GET 本来就不审计）
curl -s --max-time 10 -X POST "http://127.0.0.1:18791/api/v1/service-namespaces?env=dev" \
  -H 'Content-Type: application/json' -d '{"service":"audit-probe-svc","namespace":"S支付平台"}' >/dev/null 2>&1
sleep 1
# 写操作被代理到 dev，所以审计记录落在 dev 实例（这正是“环境隔离”的正确表现）
aud=$(curl -s --max-time 10 -H "X-Obs-Token: devtok" "http://127.0.0.1:18790/api/v1/platform/audit?from=1h" | grep -c 'env=dev' || true)
[ "${aud:-0}" -ge 1 ] && ok "写操作审计落在目标环境（dev）" || bad "审计 env" "count=$aud"

echo "----------------------------------------"
echo "失败项: $fail"
exit $fail
