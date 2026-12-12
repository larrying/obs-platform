#!/usr/bin/env bash
# Doris 写路径冒烟：1 条 trace（root+llm+tool）投两遍，校验 spans 去重与 traces 派生。
# 前置：obs 以 OBS_STORAGE=doris 运行；DORIS_DSN 指向同一个库。
set -uo pipefail
BASE=${BASE:-http://127.0.0.1:18790}
OTLP=${OTLP:-http://127.0.0.1:14390}
DSN=${DORIS_DSN:-$(grep -oP "(?<=OBS_DORIS_DSN=')[^']+" /home/admin/doris.env 2>/dev/null)}
if [ -z "${DSN:-}" ]; then echo "缺少 DORIS_DSN"; exit 1; fi
# 从 DSN 拆 host/port/user/pass/db
_user=${DSN%%:*}; _rest=${DSN#*:}; _pass=${_rest%%@*}; _hp=${DSN#*@tcp(}; _hp=${_hp%%)*}; _host=${_hp%%:*}; _port=${_hp##*:}; _db=${DSN#*)/}; _db=${_db%%\?*}
export MYSQL_PWD=$_pass
M=(mysql -h"$_host" -P"$_port" -u"$_user" "$_db" --batch --raw --skip-column-names)
FAIL=0
ok(){ printf '  PASS  %s\n' "$*"; }; bad(){ printf '  FAIL  %s\n' "$*"; FAIL=$((FAIL+1)); }

python3 - "$OTLP" <<'PY'
import json,sys,time,urllib.request,uuid,random
otlp=sys.argv[1]; S=lambda v:{"stringValue":v}; I=lambda v:{"intValue":str(v)}
now=int(time.time()*1000); tid=uuid.uuid4().hex
root='%016x'%random.randrange(1<<64); llm='%016x'%random.randrange(1<<64); tool='%016x'%random.randrange(1<<64)
spans=[
 {"traceId":tid,"spanId":root,"name":"agent.run","startTimeUnixNano":str((now-5000)*10**6),"endTimeUnixNano":str(now*10**6),
  "attributes":[{"key":"gen_ai.agent.name","value":S("RefundAgent")},{"key":"gen_ai.conversation.id","value":S("sess-smoke-%d"%now)},
                {"key":"user.id","value":S("u-1")},{"key":"team","value":S("payments")}]},
 {"traceId":tid,"spanId":llm,"parentSpanId":root,"name":"llm.chat","startTimeUnixNano":str((now-4500)*10**6),"endTimeUnixNano":str((now-1000)*10**6),
  "attributes":[{"key":"gen_ai.request.model","value":S("gpt-4o")},{"key":"gen_ai.usage.input_tokens","value":I(100)},
                {"key":"gen_ai.usage.output_tokens","value":I(50)},{"key":"gen_ai.response.finish_reasons","value":{"arrayValue":{"values":[S("stop")]}}}]},
 {"traceId":tid,"spanId":tool,"parentSpanId":root,"name":"tool.lookup","startTimeUnixNano":str((now-4000)*10**6),"endTimeUnixNano":str((now-3000)*10**6),
  "attributes":[{"key":"gen_ai.tool.name","value":S("lookup_order")}]}]
body={"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":S("refund-svc")},
      {"key":"service.namespace","value":S("S支付平台")},{"key":"deployment.environment.name","value":S("prod")}]},
      "scopeSpans":[{"scope":{"name":"smoke"},"spans":spans}]}]}
def send():
    req=urllib.request.Request(otlp+"/v1/traces",data=json.dumps(body).encode(),headers={"Content-Type":"application/json"})
    with urllib.request.urlopen(req,timeout=15) as r: return r.status
for i in (1,2):
    print(f"send#{i} HTTP",send()); time.sleep(0.5)
json_dump = __import__("json").dump
json_dump({"tid":tid,"sess":"sess-smoke-%d"%now}, open("/tmp/doris-smoke.json","w"))
PY
TID=$(python3 -c 'import json;print(json.load(open("/tmp/doris-smoke.json"))["tid"])')
SESS=$(python3 -c 'import json;print(json.load(open("/tmp/doris-smoke.json"))["sess"])')
n=$("${M[@]}" -e "SELECT COUNT(*) FROM spans WHERE trace_id='$TID'")
[ "$n" = "3" ] && ok "重复投递两遍后 spans = $n 行（去重生效）" || bad "spans = '$n'（期望 3）"
row=$("${M[@]}" -e "SELECT span_count,error_count,input_tokens,output_tokens,models,tools,session_id,agent,team,status FROM traces WHERE trace_id='$TID'")
IFS=$'\t' read -r sc ec it ot models tools sess agent team status <<<"$row"
[ "$sc" = "3" ] && ok "traces.span_count = $sc" || bad "span_count='$sc'（期望 3，重复投递不应翻倍）"
[ "$it" = "100" ] && [ "$ot" = "50" ] && ok "tokens = $it/$ot" || bad "tokens='$it/$ot'（期望 100/50）"
[ "$models" = "gpt-4o" ] && ok "models = $models" || bad "models='$models'"
[ "$tools" = "lookup_order" ] && ok "tools = $tools" || bad "tools='$tools'"
[ "$agent" = "RefundAgent" ] && ok "agent = $agent（子 span 兜底）" || bad "agent='$agent'"
[ "$team" = "payments" ] && ok "team = $team（attrs 提取）" || bad "team='$team'"
[ "$sess" = "$SESS" ] && ok "session_id = $sess" || bad "session_id='$sess'（期望 $SESS）"
[ "$status" = "unset" ] && ok "status = $status" || bad "status='$status'"
srow=$("${M[@]}" -e "SELECT turns,traces,input_tokens,output_tokens,agent FROM sessions WHERE session_id='$SESS'")
IFS=$'\t' read -r turns straces sit sot sagent <<<"$srow"
[ "$turns" = "1" ] && [ "$straces" = "1" ] && ok "sessions turns/traces = $turns/$straces" || bad "sessions turns/traces='$turns/$straces'"
[ "$sit" = "100" ] && [ "$sot" = "50" ] && ok "sessions tokens = $sit/$sot" || bad "sessions tokens='$sit/$sot'"
[ "$sagent" = "RefundAgent" ] && ok "sessions agent = $sagent" || bad "sessions agent='$sagent'"
echo; [ "$FAIL" -eq 0 ] && echo "doris 写路径冒烟: 全部 PASS (trace=$TID)" || echo "FAIL=$FAIL"
exit "$FAIL"
