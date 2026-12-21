#!/usr/bin/env python3
"""同一份语义数据，用三种属性方言各发一遍（gen_ai / phoenix / langfuse）。

用途：验证「语义别名层」等价性 —— 三种写法摄入后，平台的调用数/错误率/p95/token/
模型/会话必须完全一致（差异只应在属性名，不在业务数字）。

用法：gt-semconv.py <otlp_base> <gen_ai|phoenix|langfuse> [服务后缀]
"""
import json, sys, time, urllib.request, uuid
from datetime import datetime, timezone

OTLP = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:14320").rstrip("/")
PROFILE = (sys.argv[2] if len(sys.argv) > 2 else "gen_ai").strip()
SUFFIX = (sys.argv[3] if len(sys.argv) > 3 else PROFILE)

N = 6
MODELS = ["gpt-4o", "qwen-max", "gpt-4o", "claude-3-5-sonnet", "qwen-max", "gpt-4o"]
ERR = {1, 4}
DUR = [1000, 1200, 1400, 1600, 1800, 2000]

S = lambda v: {"stringValue": v}
I = lambda v: {"intValue": str(v)}
A = lambda vals: {"arrayValue": {"values": vals}}  # 字符串数组（tags）

# 三种方言表达同一语义时共用的数字：输入 100（其中 30 是 Anthropic 的缓存写，
# OTel 能拆开表达，Phoenix/Langfuse 只能报总数）+ 输出 50 = 总 150。
# 拆开写是为了让 OTel 的 cache_creation_input_tokens 被合并后仍等于 100：
# semconv-equiv 系列断言三方 token 合计一致（6 × 150）。
TOK_IN, TOK_CACHE_WRITE, TOK_OUT = 70, 30, 50
TEMP, MAX_TOK, TOP_P = 0.2, 256, 0.9
TTFT_MS = 400


def iso_ms(ms):
    """毫秒时间戳 → Langfuse 发的 ISO8601（毫秒精度、UTC、Z）。"""
    dt = datetime.fromtimestamp(ms / 1000, tz=timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"


def attrs(i, model, is_err, sess, user, start):
    """按方言生成同一语义的属性集合。"""
    if PROFILE == "langfuse":
        return [
            {"key": "langfuse.observation.type", "value": S("GENERATION")},
            {"key": "langfuse.observation.level", "value": S("ERROR" if is_err else "DEFAULT")},
            {"key": "langfuse.session.id", "value": S(sess)},
            {"key": "langfuse.user.id", "value": S(user)},
            {"key": "langfuse.observation.prompt.name", "value": S("refund-bot")},
            {"key": "langfuse.observation.prompt.version", "value": S("v1" if i % 2 == 0 else "v2")},
            {"key": "langfuse.observation.input", "value": S(f"用户：怎么退款 {i}")},
            {"key": "langfuse.observation.output", "value": S(f"回答 {i}")},
            {"key": "gen_ai.request.model", "value": S(model)},
            # Langfuse SDK 的默认写法：用量明细是 JSON 字符串（不是 gen_ai.usage.*）
            {"key": "langfuse.observation.usage_details",
             "value": S(json.dumps({"input": TOK_IN + TOK_CACHE_WRITE, "output": TOK_OUT,
                                    "total": TOK_IN + TOK_CACHE_WRITE + TOK_OUT}))},
            # 平台不采纳 SDK 自算成本（走价目表），发出来只为验证“发了也不影响成本”
            {"key": "langfuse.observation.cost_details", "value": S(json.dumps({"total": 0.99}))},
            {"key": "langfuse.trace.tags", "value": A([S("refund"), S("vip")])},
            # 首字时间：SDK 发 ISO8601；平台算成 ttft_ms = 它 − span 起点
            {"key": "langfuse.observation.completion_start_time", "value": S(iso_ms(start + TTFT_MS))},
        ]
    if PROFILE == "phoenix":
        return [
            {"key": "openinference.span.kind", "value": S("LLM")},
            {"key": "llm.model_name", "value": S(model)},
            {"key": "llm.token_count.prompt", "value": I(TOK_IN + TOK_CACHE_WRITE)},
            {"key": "llm.token_count.completion", "value": I(TOK_OUT)},
            # 总 token 是派生值（input+output），只在 input/output 都缺时才兜底
            {"key": "llm.token_count.total", "value": I(TOK_IN + TOK_CACHE_WRITE + TOK_OUT)},
            {"key": "session.id", "value": S(sess)},
            {"key": "user.id", "value": S(user)},
            {"key": "input.value", "value": S(f"用户：怎么退款 {i}")},
            {"key": "output.value", "value": S(f"回答 {i}")},
            # 调用参数：Phoenix 用一个 JSON 字符串装（与 OTel 的 max_tokens/temperature/top_p 同义）
            {"key": "llm.invocation_parameters",
             "value": S(json.dumps({"temperature": TEMP, "max_tokens": MAX_TOK, "top_p": TOP_P}))},
            {"key": "llm.prompt_template.template", "value": S("退款助手：{{q}}")},
            {"key": "llm.prompt_template.version", "value": S("v1" if i % 2 == 0 else "v2")},
            # RAG：两篇文档（count 进属性，首篇摘要只做预览兜底）
            {"key": "retrieval.documents", "value": S(json.dumps([
                {"document.id": "doc-1", "document.score": 0.91, "document.summary": "退款政策第 3 条：7 天无理由"},
                {"document.id": "doc-2", "document.score": 0.74, "document.summary": "运费规则：满 99 包邮"},
            ], ensure_ascii=False))},
            {"key": "embedding.model_name", "value": S("text-embedding-3-small")},
            {"key": "tool.parameters", "value": S(json.dumps({"order_id": "A1001"}))},
            {"key": "input.mime_type", "value": S("application/json")},
            {"key": "output.mime_type", "value": S("text/plain")},
        ]
    # OTLP/JSON：对象数组必须包 arrayValue/kvlistValue（真实 SDK 的编码方式）
    def msgs(key, role, content):
        return {"key": key, "value": {"arrayValue": {"values": [
            {"kvlistValue": {"values": [{"key": "role", "value": S(role)}, {"key": "content", "value": S(content)}]}}
        ]}}}
    return [  # gen_ai（对照组）
        {"key": "gen_ai.operation.name", "value": S("chat")},
        {"key": "gen_ai.request.model", "value": S(model)},
        # Anthropic 语义：input_tokens 只含未命中缓存的部分，缓存写单独计
        {"key": "gen_ai.usage.input_tokens", "value": I(TOK_IN)},
        {"key": "gen_ai.usage.cache_creation_input_tokens", "value": I(TOK_CACHE_WRITE)},
        {"key": "gen_ai.usage.output_tokens", "value": I(TOK_OUT)},
        {"key": "gen_ai.conversation.id", "value": S(sess)},
        {"key": "user.id", "value": S(user)},
        # 请求参数与响应 id：无对应列，落 attributes（与 Phoenix 的 invocation_parameters 同义）
        {"key": "gen_ai.request.max_tokens", "value": I(MAX_TOK)},
        {"key": "gen_ai.request.temperature", "value": {"doubleValue": TEMP}},
        {"key": "gen_ai.request.top_p", "value": {"doubleValue": TOP_P}},
        {"key": "gen_ai.response.id", "value": S(f"resp-{i:02d}")},
        {"key": "gen_ai.prompt.version", "value": S("v1" if i % 2 == 0 else "v2")},
        msgs("gen_ai.input.messages", "user", f"用户：怎么退款 {i}"),
        msgs("gen_ai.output.messages", "assistant", f"回答 {i}"),
        # 存量 SDK（OTel 1.27 之前）的整段写法，同一段文本
        {"key": "gen_ai.prompt", "value": S(f"用户：怎么退款 {i}")},
        {"key": "gen_ai.completion", "value": S(f"回答 {i}")},
    ]


now = int(time.time() * 1000)
sent = 0
for i in range(N):
    model = MODELS[i]
    is_err = i in ERR
    sess = f"sem-{SUFFIX}-{i // 2}"
    user = f"u{i % 3}"
    start = now - (N - i) * 60_000
    body = {"resourceSpans": [{
        "resource": {"attributes": [
            {"key": "service.name", "value": S("sem-" + SUFFIX)},
            {"key": "service.namespace", "value": S("semconv-test")},
            {"key": "deployment.environment.name", "value": S("test")},
        ]},
        "scopeSpans": [{"scope": {"name": "semconv"}, "spans": [{
            "traceId": uuid.uuid4().hex, "spanId": uuid.uuid4().hex[:16],
            "name": "llm.chat", "kind": 1,
            "startTimeUnixNano": str(start * 1_000_000),
            "endTimeUnixNano": str((start + DUR[i]) * 1_000_000),
            "attributes": attrs(i, model, is_err, sess, user, start),
            # 错误统一走 OTLP status.code=2（Phoenix 无独立错误属性约定；真实 SDK 均如此）
            "status": ({"code": 2, "message": "upstream 500"} if is_err else {"code": 1}),
        }]}],
    }]}
    req = urllib.request.Request(OTLP + "/v1/traces", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        if r.status == 200:
            sent += 1
print(f"{PROFILE}: 已发送 {sent}/{N} 条（service=sem-{SUFFIX}）")
