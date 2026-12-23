#!/usr/bin/env python3
"""三方言属性补全验证（计划 D1）。

覆盖：
  · Phoenix retriever/embedding/reranker kind、Langfuse observation.model.name、
    EVALUATOR/GUARDRAIL 不计 LLM 调用（上一轮的断言，保留）
  · OTel 旧版 gen_ai.prompt/completion、cache_creation_input_tokens、
    max_tokens/temperature/top_p/response.id
  · Phoenix token_count.total、invocation_parameters、prompt_template.*、
    retrieval.documents、embedding.model_name、tool.parameters、mime_type
  · Langfuse usage_details / trace.tags / completion_start_time（TTFT），
    并验证 cost_details 不被采纳（成本走价目表）

可重复运行：每轮用随机 trace id + 带随机后缀的 service 名，只按本轮 id 断言，
不依赖上一轮残留，也不清库。

用法：python3 scripts/test/dialect-check.py
     OTLP=http://127.0.0.1:14330 OBS=http://127.0.0.1:18710 python3 scripts/test/dialect-check.py
"""
import json, os, random, sys, time, urllib.parse, urllib.request, uuid
from datetime import datetime, timezone

OTLP = (os.environ.get("OTLP") or "http://127.0.0.1:14320").rstrip("/")
B = (os.environ.get("OBS") or "http://127.0.0.1:18700").rstrip("/")
RUN = uuid.uuid4().hex[:6]  # 本轮后缀：service 名与 id 都带它，避免和上一轮撞车

S = lambda v: {"stringValue": v}
I = lambda v: {"intValue": str(int(v))}
D = lambda v: {"doubleValue": v}
A = lambda vals: {"arrayValue": {"values": vals}}

now = int(time.time() * 1000)
res = []


def chk(n, ok, d=""):
    res.append((n, ok)); print(("PASS  " if ok else "FAIL  ") + n + ("" if ok else "  · " + str(d)))


def send(svc, spans, ns="dialect-sys"):
    ra = [{"key": "service.name", "value": S(svc)}, {"key": "service.namespace", "value": S(ns)}]
    body = {"resourceSpans": [{"resource": {"attributes": ra}, "scopeSpans": [{"scope": {"name": "d1"}, "spans": spans}]}]}
    r = urllib.request.urlopen(urllib.request.Request(OTLP + "/v1/traces", data=json.dumps(body).encode(),
                                                     headers={"Content-Type": "application/json"}), timeout=15)
    time.sleep(0.2)
    return r.status


def q(p):
    with urllib.request.urlopen(B + "/api/v1" + p, timeout=30) as r:
        return json.load(r)


def mk(tid, name, attrs, parent=None, t0=None, dur=1000):
    t0 = now - 12000 if t0 is None else t0
    sp = {"traceId": tid, "spanId": uuid.uuid4().hex[:16], "name": name,
          "startTimeUnixNano": str(t0 * 10 ** 6), "endTimeUnixNano": str((t0 + dur) * 10 ** 6),
          "attributes": attrs}
    if parent:
        sp["parentSpanId"] = parent
    return sp


def span(tid, name, tries=40):
    """按 trace id 直接取 span：不经过列表接口的时间窗/limit，也不受旧数据影响。"""
    for s in spans_of(tid, tries):
        if s.get("name") == name:
            return s
    return {}


def spans_of(tid, tries=40):
    """轮询直到本轮链路落库（摄入是批量写的，立即查会 404）。"""
    for _ in range(tries):
        try:
            got = q("/apm/traces/" + tid).get("spans", [])
            if got:
                return got
        except Exception:
            pass
        time.sleep(0.5)
    return []


def attr(s, key):
    return (s.get("attributes") or {}).get(key)


def iso_ms(ms):
    dt = datetime.fromtimestamp(ms / 1000, tz=timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"


# ---------------------------------------------------------------- 1. kind 识别
tid = uuid.uuid4().hex; root = "%016x" % random.randrange(1 << 64)
send(f"phx-kinds-{RUN}", [mk(tid, "phx.root", [{"key": "openinference.span.kind", "value": S("CHAIN")}], t0=now - 12000, dur=2000)] +
     [mk(tid, f"phx.{k}", [{"key": "openinference.span.kind", "value": S(k)},
                           {"key": "gen_ai.request.model", "value": S("gpt-4o")},
                           {"key": "gen_ai.usage.input_tokens", "value": I(100)},
                           {"key": "gen_ai.usage.output_tokens", "value": I(50)}], parent=root)
      for k in ("RETRIEVER", "EMBEDDING", "RERANKER", "LLM")])
kinds = {s["name"]: s["kind"] for s in spans_of(tid)}
chk("Phoenix RETRIEVER 识别为 retriever", kinds.get("phx.RETRIEVER") == "retriever", kinds)
chk("Phoenix EMBEDDING 识别为 embedding", kinds.get("phx.EMBEDDING") == "embedding", kinds)
chk("Phoenix RERANKER 归 retriever（无独立 kind）", kinds.get("phx.RERANKER") == "retriever", kinds)
chk("Phoenix LLM 识别为 llm", kinds.get("phx.LLM") == "llm", kinds)

tid2 = uuid.uuid4().hex; lroot = "%016x" % random.randrange(1 << 64)
send(f"lf-kinds-{RUN}", [
    mk(tid2, "lf.root", [{"key": "langfuse.observation.type", "value": S("SPAN")}], t0=now - 11000, dur=2000),
    mk(tid2, "lf.generation", [{"key": "langfuse.observation.type", "value": S("GENERATION")},
                               {"key": "langfuse.observation.model.name", "value": S("claude-3-5-sonnet")},
                               {"key": "gen_ai.usage.input_tokens", "value": I(100)},
                               {"key": "gen_ai.usage.output_tokens", "value": I(50)}], parent=lroot, t0=now - 11000),
    mk(tid2, "lf.evaluator", [{"key": "langfuse.observation.type", "value": S("EVALUATOR")},
                              {"key": "gen_ai.request.model", "value": S("gpt-4o")},
                              {"key": "gen_ai.usage.input_tokens", "value": I(100)},
                              {"key": "gen_ai.usage.output_tokens", "value": I(50)}], parent=lroot),
    mk(tid2, "lf.guardrail", [{"key": "langfuse.observation.type", "value": S("GUARDRAIL")},
                              {"key": "gen_ai.request.model", "value": S("gpt-4o")},
                              {"key": "gen_ai.usage.input_tokens", "value": I(100)},
                              {"key": "gen_ai.usage.output_tokens", "value": I(50)}], parent=lroot),
])
gen = span(tid2, "lf.generation")
chk("Langfuse observation.model.name → model=claude-3-5-sonnet", gen.get("model") == "claude-3-5-sonnet", gen.get("model"))
# 按 kind 口径断言（/breakdown 的原始行路径不看 kind，rollup 未生成前会把 chain span
# 也算进模型分布 → 断言会飘）；service+kind:llm 的 span 数就是“LLM 调用数”。
llm_spans = q("/spans?from=1h&limit=100&query=" + urllib.parse.quote(f"service:lf-kinds-{RUN} kind:llm"))["total"]
chk("Langfuse EVALUATOR/GUARDRAIL 不计入 LLM 调用（该链路只有 1 次）", llm_spans == 1, llm_spans)

# ------------------------------------------------- 2. OTel 旧版 + 缓存写 + 请求参数
tid3 = uuid.uuid4().hex
send(f"otel-extras-{RUN}", [mk(tid3, "otel.legacy", [
    {"key": "gen_ai.request.model", "value": S("gpt-4o")},
    {"key": "gen_ai.prompt", "value": S("用户：帮我把这张卡挂失")},          # 1.27 之前的整段写法
    {"key": "gen_ai.completion", "value": S("已挂失，新卡 3 个工作日寄到")},
    {"key": "gen_ai.usage.input_tokens", "value": I(70)},                    # 只含未命中缓存
    {"key": "gen_ai.usage.cache_creation_input_tokens", "value": I(30)},     # Anthropic 缓存写
    {"key": "gen_ai.usage.output_tokens", "value": I(50)},
    {"key": "gen_ai.request.max_tokens", "value": I(256)},
    {"key": "gen_ai.request.temperature", "value": D(0.3)},
    {"key": "gen_ai.request.top_p", "value": D(0.9)},
    {"key": "gen_ai.response.id", "value": S("resp-e2e-otel")},
])])
otel = span(tid3, "otel.legacy")
chk("OTel 旧版 gen_ai.prompt → 输入预览", otel.get("input_preview") == "用户：帮我把这张卡挂失", otel.get("input_preview"))
chk("OTel 旧版 gen_ai.completion → 输出预览", otel.get("output_preview") == "已挂失，新卡 3 个工作日寄到", otel.get("output_preview"))
chk("OTel cache_creation_input_tokens 计入输入 token（70+30=100）", otel.get("input_tokens") == 100, otel.get("input_tokens"))
chk("OTel cache_creation 视为缓存命中（cache_hit）", otel.get("cache_hit") is True, otel.get("cache_hit"))
chk("OTel gen_ai.request.max_tokens 落 attributes", attr(otel, "gen_ai.request.max_tokens") == 256, attr(otel, "gen_ai.request.max_tokens"))
chk("OTel gen_ai.request.temperature 落 attributes", abs((attr(otel, "gen_ai.request.temperature") or 0) - 0.3) < 1e-9, attr(otel, "gen_ai.request.temperature"))
chk("OTel gen_ai.request.top_p 落 attributes", abs((attr(otel, "gen_ai.request.top_p") or 0) - 0.9) < 1e-9, attr(otel, "gen_ai.request.top_p"))
chk("OTel gen_ai.response.id 落 attributes", attr(otel, "gen_ai.response.id") == "resp-e2e-otel", attr(otel, "gen_ai.response.id"))

# --------------------------------------------- 3. Phoenix：total / prompt 模板 / RAG / 工具
tid4 = uuid.uuid4().hex
docs = [{"document.id": "doc-1", "document.score": 0.91, "document.summary": "退款政策第 3 条：7 天无理由"},
        {"document.id": "doc-2", "document.score": 0.74, "document.summary": "运费规则：满 99 包邮"}]
send(f"phx-extras-{RUN}", [
    # 只有 total（没有 prompt/completion）：拆不出来，整体计入输入
    mk(tid4, "phx.total", [{"key": "openinference.span.kind", "value": S("LLM")},
                           {"key": "llm.model_name", "value": S("gpt-4o")},
                           {"key": "llm.token_count.total", "value": I(300)}]),
    mk(tid4, "phx.rag", [{"key": "openinference.span.kind", "value": S("RETRIEVER")},
                         {"key": "retrieval.documents", "value": S(json.dumps(docs, ensure_ascii=False))}]),
    mk(tid4, "phx.embed", [{"key": "openinference.span.kind", "value": S("EMBEDDING")},
                           {"key": "embedding.model_name", "value": S("text-embedding-3-small")}]),
    mk(tid4, "phx.tools", [{"key": "openinference.span.kind", "value": S("CHAIN")},
                           {"key": "llm.prompt_template.template", "value": S("退款助手：{{q}}")},
                           {"key": "llm.prompt_template.version", "value": S("v7")},
                           {"key": "llm.invocation_parameters", "value": S(json.dumps({"temperature": 0.3, "max_tokens": 256}))},
                           {"key": "tool.parameters", "value": S(json.dumps({"order_id": "A1001"}))},
                           {"key": "input.mime_type", "value": S("application/json")},
                           {"key": "output.mime_type", "value": S("text/plain")}]),
])
total = span(tid4, "phx.total"); rag = span(tid4, "phx.rag")
embed = span(tid4, "phx.embed"); toolsp = span(tid4, "phx.tools")
chk("Phoenix llm.token_count.total → 输入 token（input/output 都为 0 时整体计入）", total.get("input_tokens") == 300, total.get("input_tokens"))
chk("Phoenix retrieval.documents → attributes['retrieval.documents.count']=2", attr(rag, "retrieval.documents.count") == 2, attr(rag, "retrieval.documents.count"))
chk("Phoenix retrieval.documents 首篇摘要 → 输入预览兜底", rag.get("input_preview") == "退款政策第 3 条：7 天无理由", rag.get("input_preview"))
chk("Phoenix embedding.model_name → model", embed.get("model") == "text-embedding-3-small", embed.get("model"))
chk("Phoenix llm.prompt_template.version → prompt_version", toolsp.get("prompt_version") == "v7", toolsp.get("prompt_version"))
chk("Phoenix llm.invocation_parameters 落 attributes", bool(attr(toolsp, "llm.invocation_parameters")), attr(toolsp, "llm.invocation_parameters"))
chk("Phoenix llm.prompt_template.template 落 attributes（正文不进 prompt 名）", attr(toolsp, "llm.prompt_template.template") == "退款助手：{{q}}", attr(toolsp, "llm.prompt_template.template"))
chk("Phoenix tool.parameters 落 attributes", bool(attr(toolsp, "tool.parameters")), attr(toolsp, "tool.parameters"))
chk("Phoenix input/output.mime_type 落 attributes",
    attr(toolsp, "input.mime_type") == "application/json" and attr(toolsp, "output.mime_type") == "text/plain",
    (attr(toolsp, "input.mime_type"), attr(toolsp, "output.mime_type")))

# ------------------------------- 4. Langfuse：usage_details / tags / TTFT / cost_details
tid5 = uuid.uuid4().hex
t_usage, t_usage2, t_both = now - 9000, now - 8000, now - 7000
send(f"lf-extras-{RUN}", [
    mk(tid5, "lf.usage", [{"key": "langfuse.observation.type", "value": S("GENERATION")},
                          {"key": "langfuse.observation.model.name", "value": S("gpt-4o")},
                          {"key": "langfuse.observation.usage_details", "value": S(json.dumps({"input": 120, "output": 30, "total": 150}))},
                          {"key": "langfuse.observation.cost_details", "value": S(json.dumps({"total": 0.99}))},
                          {"key": "langfuse.trace.tags", "value": A([S("refund"), S("vip")])},
                          {"key": "langfuse.observation.completion_start_time", "value": S(iso_ms(t_usage + 400))}], t0=t_usage),
    mk(tid5, "lf.usage2", [{"key": "langfuse.observation.type", "value": S("GENERATION")},
                           {"key": "langfuse.observation.usage_details", "value": S(json.dumps({"promptTokens": 200, "completionTokens": 40}))},
                           {"key": "langfuse.observation.completion_start_time", "value": I(t_usage2 + 700)}], t0=t_usage2),
    mk(tid5, "lf.both", [{"key": "langfuse.observation.type", "value": S("GENERATION")},
                         {"key": "gen_ai.usage.input_tokens", "value": I(100)},
                         {"key": "gen_ai.usage.output_tokens", "value": I(50)},
                         {"key": "langfuse.observation.usage_details", "value": S(json.dumps({"input": 999, "output": 999}))}], t0=t_both),
])
u1 = span(tid5, "lf.usage"); u2 = span(tid5, "lf.usage2"); u3 = span(tid5, "lf.both")
chk("Langfuse usage_details.input → input_tokens", u1.get("input_tokens") == 120, u1.get("input_tokens"))
chk("Langfuse usage_details.output → output_tokens", u1.get("output_tokens") == 30, u1.get("output_tokens"))
chk("Langfuse trace.tags → attributes['tags'] 逗号连接", attr(u1, "tags") == "refund,vip", attr(u1, "tags"))
chk("Langfuse completion_start_time（ISO8601）→ ttft_ms=400", attr(u1, "ttft_ms") == 400, attr(u1, "ttft_ms"))
# 价目表：gpt-4o 2.5/10 美元每百万 → 120*2.5e-6 + 30*1e-5 = 0.0006（cost_details 的 0.99 必须被忽略）
chk("Langfuse cost_details 不采纳（成本仍按价目表 0.0006）", abs((u1.get("cost_usd") or 0) - 0.0006) < 1e-9, u1.get("cost_usd"))
chk("Langfuse usage_details.promptTokens → input_tokens", u2.get("input_tokens") == 200, u2.get("input_tokens"))
chk("Langfuse usage_details.completionTokens → output_tokens", u2.get("output_tokens") == 40, u2.get("output_tokens"))
chk("Langfuse completion_start_time（毫秒）→ ttft_ms=700", attr(u2, "ttft_ms") == 700, attr(u2, "ttft_ms"))
chk("Langfuse usage_details 不覆盖已有的 gen_ai.usage.*（100/50）",
    (u3.get("input_tokens"), u3.get("output_tokens")) == (100, 50), (u3.get("input_tokens"), u3.get("output_tokens")))

bad = [n for n, ok in res if not ok]
print(f"\n{len(res)-len(bad)}/{len(res)} passed" + ("" if not bad else "\nFAILED: " + ", ".join(bad)))
sys.exit(1 if bad else 0)
