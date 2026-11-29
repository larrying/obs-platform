#!/usr/bin/env python3
"""同一份语义数据，用三种属性方言各发一遍（gen_ai / phoenix / langfuse）。

用途：验证「语义别名层」等价性 —— 三种写法摄入后，平台的调用数/错误率/p95/token/
模型/会话必须完全一致（差异只应在属性名，不在业务数字）。

用法：gt-semconv.py <otlp_base> <gen_ai|phoenix|langfuse> [服务后缀]
"""
import json, sys, time, urllib.request, uuid

OTLP = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:14320").rstrip("/")
PROFILE = (sys.argv[2] if len(sys.argv) > 2 else "gen_ai").strip()
SUFFIX = (sys.argv[3] if len(sys.argv) > 3 else PROFILE)

N = 6
MODELS = ["gpt-4o", "qwen-max", "gpt-4o", "claude-3-5-sonnet", "qwen-max", "gpt-4o"]
ERR = {1, 4}
DUR = [1000, 1200, 1400, 1600, 1800, 2000]

S = lambda v: {"stringValue": v}
I = lambda v: {"intValue": str(v)}


def attrs(i, model, is_err, sess, user):
    """按方言生成同一语义的属性集合。"""
    if PROFILE == "langfuse":
        return [
            {"key": "langfuse.observation.type", "value": S("GENERATION")},
            {"key": "langfuse.observation.level", "value": S("ERROR" if is_err else "DEFAULT")},
            {"key": "langfuse.session.id", "value": S(sess)},
            {"key": "langfuse.user.id", "value": S(user)},
            {"key": "langfuse.prompt.name", "value": S("refund-bot")},
            {"key": "langfuse.prompt.version", "value": S("v1" if i % 2 == 0 else "v2")},
            {"key": "langfuse.observation.input", "value": S(f"用户：怎么退款 {i}")},
            {"key": "langfuse.observation.output", "value": S(f"回答 {i}")},
            {"key": "gen_ai.request.model", "value": S(model)},
            {"key": "gen_ai.usage.input_tokens", "value": I(100)},
            {"key": "gen_ai.usage.output_tokens", "value": I(50)},
        ]
    if PROFILE == "phoenix":
        return [
            {"key": "openinference.span.kind", "value": S("LLM")},
            {"key": "llm.model_name", "value": S(model)},
            {"key": "llm.token_count.prompt", "value": I(100)},
            {"key": "llm.token_count.completion", "value": I(50)},
            {"key": "session.id", "value": S(sess)},
            {"key": "user.id", "value": S(user)},
            {"key": "input.value", "value": S(f"用户：怎么退款 {i}")},
            {"key": "output.value", "value": S(f"回答 {i}")},
        ]
    # OTLP/JSON：对象数组必须包 arrayValue/kvlistValue（真实 SDK 的编码方式）
    def msgs(key, role, content):
        return {"key": key, "value": {"arrayValue": {"values": [
            {"kvlistValue": {"values": [{"key": "role", "value": S(role)}, {"key": "content", "value": S(content)}]}}
        ]}}}
    return [  # gen_ai（对照组）
        {"key": "gen_ai.operation.name", "value": S("chat")},
        {"key": "gen_ai.request.model", "value": S(model)},
        {"key": "gen_ai.usage.input_tokens", "value": I(100)},
        {"key": "gen_ai.usage.output_tokens", "value": I(50)},
        {"key": "gen_ai.conversation.id", "value": S(sess)},
        {"key": "user.id", "value": S(user)},
        msgs("gen_ai.input.messages", "user", f"用户：怎么退款 {i}"),
        msgs("gen_ai.output.messages", "assistant", f"回答 {i}"),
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
            "attributes": attrs(i, model, is_err, sess, user),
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
