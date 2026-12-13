#!/usr/bin/env python3
"""LLM 应用端到端自检：发一条 OTLP/JSON，然后验证 LLM 相关的每一个读路径。

用法:
    # 1) 起一个干净的实例
    OBS_SQLITE_PATH=/tmp/e2e/obs.db ./bin/obs --addr=:18790 --otlp-addr=:14330 --grpc-addr=:14331 &
    # 2) 跑自检
    python3 scripts/e2e-llm.py http://127.0.0.1:18790 http://127.0.0.1:14330

断言覆盖：入库 → 链路列表/详情 → 分面/分组/曲线 → 会话 → 话题 → 评估（分数/归因/阈值/统计）
→ Prompt/数据集/实验 → SLO/看板/存储。任何一条失败都返回非 0。
"""
import json, time, urllib.request, sys

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18790"
OTLP = sys.argv[2] if len(sys.argv) > 2 else "http://127.0.0.1:14330"

def post(url, obj, ctype="application/json"):
    req = urllib.request.Request(url, data=json.dumps(obj).encode(), headers={"Content-Type": ctype})
    with urllib.request.urlopen(req, timeout=15) as r:
        return r.status, r.read().decode()

def get(path):
    with urllib.request.urlopen(BASE + "/api/v1" + path, timeout=20) as r:
        return json.loads(r.read().decode())

def any_value(v):
    # OTLP/JSON 的 AnyValue：数组必须编码成 arrayValue（否则会被序列化成字符串 "['x']"，
    # 后端的 finish_reason/工具列表就全错了）
    if isinstance(v, bool):
        return {"boolValue": v}
    if isinstance(v, int):
        return {"intValue": str(v)}
    if isinstance(v, float):
        return {"doubleValue": v}
    if isinstance(v, (list, tuple)):
        return {"arrayValue": {"values": [x if isinstance(x, dict) and any(k.endswith("Value") for k in x) else any_value(x) for x in v]}}
    return {"stringValue": str(v)}

def attrs(**kw):
    return [{"key": k, "value": any_value(v)} for k, v in kw.items()]

now_ns = int(time.time() * 1e9)

def span(tid, sid, parent, name, kind, start_off_ms, dur_ms, st=1, **kw):
    st_ns = now_ns + start_off_ms * 1_000_000
    en_ns = st_ns + dur_ms * 1_000_000
    return {
        "traceId": tid, "spanId": sid, "parentSpanId": parent, "name": name, "kind": kind,
        "startTimeUnixNano": str(st_ns), "endTimeUnixNano": str(en_ns),
        "attributes": attrs(**kw),
        "status": {"code": st},
    }

T1 = "11111111111111111111111111111111"
T2 = "22222222222222222222222222222222"
SESS = "sess_e2e_checkout"

def trace_block(tid, spans):
    return {"resourceSpans": [{
        "resource": {"attributes": attrs(**{
            "service.name": "shop-agent", "deployment.environment": "prod",
            "obs.tenant": "default", "telemetry.sdk.name": "opentelemetry",
        })},
        "scopeSpans": [{"scope": {"name": "obs.e2e"}, "spans": spans}],
    }]}

spans_t1 = [
    span(T1, "aaaaaaaaaaaaaaa1", "", "agent.run", 1, 0, 2400, **{
        "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "SupportAgent",
        "session.id": SESS, "user.id": "u_e2e",
    }),
    span(T1, "aaaaaaaaaaaaaaa2", "aaaaaaaaaaaaaaa1", "chain.plan", 1, 10, 200),
    span(T1, "aaaaaaaaaaaaaaa3", "aaaaaaaaaaaaaaa2", "chat gpt-4o", 3, 20, 1800, **{
        "gen_ai.system": "openai", "gen_ai.request.model": "gpt-4o",
        "gen_ai.usage.input_tokens": 1200, "gen_ai.usage.output_tokens": 300,
        "gen_ai.response.finish_reasons": ["stop"], "gen_ai.prompt.name": "support-refund",
        "gen_ai.prompt.version": "v1",
    }),
    span(T1, "aaaaaaaaaaaaaaa4", "aaaaaaaaaaaaaaa2", "tool.query_order", 1, 1900, 320, **{"gen_ai.tool.name": "query_order"}),
]

spans_t2 = [
    span(T2, "bbbbbbbbbbbbbbb1", "", "agent.run", 1, 3000, 5200, **{
        "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": "SupportAgent",
        "session.id": SESS, "user.id": "u_e2e",
    }),
    span(T2, "bbbbbbbbbbbbbbb2", "bbbbbbbbbbbbbbb1", "chat qwen-max", 3, 3100, 4000, st=2, **{
        "gen_ai.system": "dashscope", "gen_ai.request.model": "qwen-max",
        "gen_ai.usage.input_tokens": 900, "gen_ai.usage.output_tokens": 0,
        "gen_ai.response.finish_reasons": ["length"],
        "error.type": "UpstreamTimeout", "error.message": "model call timed out after 30s",
    }),
    span(T2, "bbbbbbbbbbbbbbb3", "bbbbbbbbbbbbbbb1", "tool.search_pricing", 1, 7300, 800, st=2, **{
        "gen_ai.tool.name": "search_pricing", "error.type": "ToolExecutionError",
        "error.message": "upstream returned 503",
    }),
]

t_post = time.time()
print("① 发送 OTLP/JSON：2 条链路（同一会话，第 2 条含超时+工具失败）")
for blk in (trace_block(T1, spans_t1), trace_block(T2, spans_t2)):
    st, body = post(OTLP + "/v1/traces", blk)
    print("   ingest", st, body[:80])
# TTV 分两段量：① 数据可见（从 POST 发起算）② 概览/曲线可读
while time.time() - t_post < 10:
    if (get("/traces?from=1h&limit=1").get("total") or 0) >= 2:
        break
    time.sleep(0.15)
ttv_write = round(time.time() - t_post, 2)
t1 = time.time()
ttv = {}
while time.time() - t1 < 15:
    ttv = get("/overview?from=1h")
    if (ttv.get("overview") or {}).get("traces", 0) >= 2:
        break
    time.sleep(0.2)
ttv_read = round(time.time() - t1, 2)
print(f"   TTV: 写入可见 {ttv_write}s / 概览可读 {ttv_read}s, traces={(ttv.get('overview') or {}).get('traces')}")
time.sleep(1.0)

checks = []
def chk(name, cond, extra=""):
    checks.append((name, bool(cond), extra))
    print(("  PASS " if cond else "  FAIL ") + name + (f"  · {extra}" if extra and not cond else ""))

print("①b 方言兼容：OpenInference / Vercel AI SDK / span event 异常")
T3 = "33333333333333333333333333333333"
oi = [{
    "resourceSpans": [{
        "resource": {"attributes": attrs(**{"service.name": "oi-app"})},
        "scopeSpans": [{"spans": [
            span(T3, "ccccccccccccccc1", "", "openinference.span.kind=LLM", 1, 0, 900, **{
                "openinference.span.kind": "LLM", "llm.model_name": "gpt-4o-mini",
                "llm.token_count.prompt": 300, "llm.token_count.completion": 40,
                "gen_ai.response.finish_reasons": ["max_tokens"],
            }),
        ]}],
    }],
}]
# 带 span event 的异常（status 仍是 unset）
exc = trace_block("44444444444444444444444444444444", [
    span("44444444444444444444444444444444", "ddddddddddddddd1", "", "chat claude", 3, 0, 700, 0,
         **{"gen_ai.request.model": "claude-3-5-sonnet", "gen_ai.usage.input_tokens": 100}),
])
exc["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["events"] = [{
    "name": "exception", "timeUnixNano": str(now_ns),
    "attributes": attrs(**{"exception.type": "RateLimitError", "exception.message": "429 too many requests"}),
}]
for blk in (oi[0], exc):
    st, body = post(OTLP + "/v1/traces", blk)
    print("   ingest", st, body[:60])
time.sleep(2)

T5 = "55555555555555555555555555555555"
msgs = trace_block(T5, [
    span(T5, "eeeeeeeeeeeeeee1", "", "chat gpt-4o", 3, 0, 600, **{
        "gen_ai.request.model": "gpt-4o", "gen_ai.usage.input_tokens": 50,
        # 真实 SDK 发的是 OTLP arrayValue + kvlistValue；这里按协议构造
        "gen_ai.input.messages": [{"kvlistValue": {"values": [
            {"key": "role", "value": {"stringValue": "namespace"}}, {"key": "content", "value": {"stringValue": "你是客服"}}]}},
            {"kvlistValue": {"values": [
                {"key": "role", "value": {"stringValue": "user"}}, {"key": "content", "value": {"stringValue": "我要退货，订单 123"}}]}}],
        "gen_ai.output.messages": [{"kvlistValue": {"values": [
            {"key": "role", "value": {"stringValue": "assistant"}}, {"key": "content", "value": {"stringValue": "已为您发起退货"}}]}}],
        "gen_ai.tool.call.arguments": '{"order_id":"123"}',
    }),
])
st, _ = post(OTLP + "/v1/traces", msgs)
print("   ingest(messages)", st)
time.sleep(1.5)

print("② 链路")
t = get("/traces?from=1h&limit=50")
tr = t.get("traces") or []
ids = {x["trace_id"] for x in tr}
chk("链路已入库（逐条核对）", all(x in ids for x in (T1, T2)), f"total={t.get('total')} ids={sorted(ids)[:3]}")
svc = {x["service"] for x in tr}
chk("服务名来自 resource", "shop-agent" in svc, str(svc))
llm = [x for x in tr if x.get("models")]
chk("模型已识别", any("gpt-4o" in (x.get("models") or []) for x in llm), str([x.get("models") for x in llm]))
chk("token 已统计", any((x.get("input_tokens") or 0) > 0 for x in tr), str([x.get("input_tokens") for x in tr]))
chk("成本已计算", any((x.get("cost_usd") or 0) > 0 for x in tr), str([x.get("cost_usd") for x in tr]))
chk("会话 id 已落库", any(x.get("session_id") == SESS for x in tr))
chk("错误链路已标记", any((x.get("error_count") or 0) > 0 for x in tr))

chk(f"TTV：写入 {ttv_write}s 内可见（<3s）", ttv_write < 3, f"write={ttv_write}s")
chk(f"TTV：概览 {ttv_read}s 内可读（<10s）", ttv_read < 10 and (ttv.get("overview") or {}).get("traces", 0) >= 2,
    f"read={ttv_read}s traces={(ttv.get('overview') or {}).get('traces')}")

print("③ 链路详情")
d = get("/traces/" + T1)
chk("span 全部返回", len(d.get("spans") or []) == 4, f"{len(d.get('spans') or [])}")
chk("瀑布有 bottleneck", bool(d.get("bottleneck")), str(d.get("bottleneck"))[:80])
sp = [s for s in d["spans"] if s["name"].startswith("chat")][0]
chk("span 有 model/token", sp.get("model") == "gpt-4o" and (sp.get("input_tokens") or 0) > 0)
chk("span 有 prompt 版本", (sp.get("prompt_version") or "") == "v1", str(sp.get("prompt_version")))

d3 = get("/traces/" + T3)
sp3 = (d3.get("spans") or [{}])[0]
chk("OpenInference：kind 识别为 llm", sp3.get("kind") == "llm", str(sp3.get("kind")))
chk("OpenInference：model 识别", sp3.get("model") == "gpt-4o-mini", str(sp3.get("model")))
chk("OpenInference：token 识别", (sp3.get("input_tokens") or 0) == 300 and (sp3.get("output_tokens") or 0) == 40)
d4 = get("/traces/44444444444444444444444444444444")
sp4 = (d4.get("spans") or [{}])[0]
chk("span event 异常 → status=error", sp4.get("status") == "error", str(sp4.get("status")))
chk("span event 异常 → error_type", sp4.get("error_type") == "RateLimitError", str(sp4.get("error_type")))
t_agent = [x for x in (get("/traces?from=1h&limit=20").get("traces") or []) if x.get("agent")]
chk("agent 从 span 属性取到", any(x.get("agent") == "SupportAgent" for x in t_agent), str([x.get("agent") for x in t_agent])[:80])

d5 = get("/traces/" + T5)
sp5 = (d5.get("spans") or [{}])[0]
chk("结构化 messages → 输入预览", "退货" in (sp5.get("input_preview") or ""), str(sp5.get("input_preview"))[:60])
chk("结构化 messages → 输出预览（不串台）",
    "已为您发起退货" in (sp5.get("output_preview") or "") and "订单 123" not in (sp5.get("output_preview") or ""),
    str(sp5.get("output_preview"))[:60])

T6 = "66666666666666666666666666666666"
vercel = trace_block(T6, [
    span(T6, "fffffffffffffff1", "", "ai.generateText", 1, 0, 500, **{
        "ai.model.id": "gpt-4o-mini", "ai.usage.promptTokens": 70, "ai.usage.completionTokens": 9,
        "ai.response.finishReason": "length",
    }),
])
st, _ = post(OTLP + "/v1/traces", vercel)
print("   ingest(vercel v4)", st)
time.sleep(1.2)

d6 = get("/traces/" + T6)
sp6 = (d6.get("spans") or [{}])[0]
chk("Vercel v4：model/token/finish", sp6.get("model") == "gpt-4o-mini" and (sp6.get("input_tokens") or 0) == 70
    and sp6.get("finish_reason") == "length", f"{sp6.get('model')}/{sp6.get('input_tokens')}/{sp6.get('finish_reason')}")

print("④ 分面 / 分组 / 曲线")
f = get("/facets?from=1h&query=kind%3Allm")
fg = {g["field"]: g["items"] for g in (f.get("facets") or [])}
chk("facet 有 model", "model" in fg and any(i["value"] == "gpt-4o" for i in fg["model"]))
chk("facet 有 agent", "agent" in fg)
a = get("/analytics?from=1h&group_by=model")
chk("分组按模型", any("gpt-4o" in r["key"] for r in (a.get("rows") or [])), str(a.get("rows"))[:100])
s = get("/series?from=1h&query=kind%3Allm")
chk("LLM 曲线有数据", sum(p["count"] for p in (s.get("series") or [])) >= 2)

print("⑤ 会话")
ss = get("/sessions?from=1h")
sess = [x for x in (ss.get("sessions") or []) if x["session_id"] == SESS]
chk("会话已聚合", bool(sess), str([x["session_id"] for x in ss.get("sessions") or []])[:100])
if sess:
    chk("会话轮次=2", sess[0]["turns"] == 2, str(sess[0].get("turns")))
    sd = get("/sessions/" + SESS)
    chk("会话详情有 2 条链路", len(sd.get("traces") or []) == 2)

print("⑥ 话题聚类")
p = get("/patterns?from=1h")
chk("话题有分类结果", bool(p.get("patterns")), str(p.get("patterns"))[:120])

print("⑦ 评估")
ev = get("/evaluations?from=1h")
chk("评估器目录非空", bool(ev.get("evaluators")), str([e["name"] for e in ev.get("evaluators") or []])[:120])
st, body = post(BASE + "/api/v1/evaluations/run", {"from": "1h", "limit": 20})
print("   触发评估:", st, body[:120])
time.sleep(3)
sc = get("/evaluations/scores?from=1h&limit=20")
rows = sc.get("scores") or []
chk("评估产出分数", bool(rows), f"{len(rows)} rows")
chk("分数带归因", any(r.get("service") for r in rows), str(rows[:1])[:160])
chk("分数带阈值", any((r.get("threshold") or 0) > 0 for r in rows))
st2 = get("/evaluations?from=1h").get("stats") or []
chk("评估统计非空", bool(st2), str(st2)[:120])

print("⑧ Prompt / 数据集 / 实验")
st, _ = post(BASE + "/api/v1/prompts", {"name": "support-refund", "version": "v1", "body": "你是客服。", "model": "gpt-4o"})
chk("Prompt 可创建", st in (200, 201))
pr = get("/prompts")
chk("Prompt 按名称聚合", any(x["name"] == "support-refund" for x in (pr.get("prompts") or [])))
st, body = post(BASE + "/api/v1/datasets", {"name": "e2e 数据集", "query": "", "limit": 5})
ds = json.loads(body) if body.strip().startswith("{") else {}
dsid = (ds.get("dataset") or {}).get("id")
chk("数据集可创建", bool(dsid), str(body)[:120])
if dsid:
    st, body = post(BASE + "/api/v1/experiments", {"name": "e2e 实验", "dataset_id": dsid, "model": "gpt-4o", "evaluators": ["truncated"]})
    chk("实验可创建", st in (200, 201), str(body)[:120])

print("⑨ SLO / 看板 / 存储")
st, body = post(BASE + "/api/v1/slos", {"name": "shop-agent 可用性", "service": "shop-agent", "target": 99.9, "window_days": 7})
chk("SLO 可创建", st in (200, 201), str(body)[:120])
sl = get("/slos")
first = (sl.get("slos") or [{}])[0]
chk("SLO 真吃到请求且有状态", (first.get("requests") or 0) > 0 and bool(first.get("status")),
    f"requests={first.get('requests')} status={first.get('status')}")
db = get("/dashboards")
dbl = db.get("dashboards") or []
chk("首启种子看板存在且有小部件", bool(dbl) and len((dbl[0] or {}).get("widgets") or []) >= 3,
    str([(d.get("name"), len(d.get("widgets") or [])) for d in dbl])[:100])
sto = get("/platform/storage")
chk("存储页有保留窗口", bool(sto.get("retention_keep")), str(sto.get("retention_keep")))

bad = [c for c in checks if not c[1]]
print(f"\n{len(checks)-len(bad)}/{len(checks)} passed")
if bad:
    print("FAILED:", ", ".join(c[0] for c in bad))
    sys.exit(1)
