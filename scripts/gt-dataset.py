#!/usr/bin/env python3
"""确定性数据集：数字全部可手算，用来核对平台聚合是否准确。

20 条链路 / 每条 3 span（agent + llm + tool）/ 60 span
服务:   llm-bot 12 条, search-bot 8 条
系统:   S支付平台 12 条(llm-bot), S动卡空间 8 条(search-bot)
模型:   gpt-4o 8 条, qwen-max 7 条, claude-3-5-sonnet 5 条
token:  每条 llm span 输入 100 / 输出 50 → 每条 150, 合计 3000
耗时:   第 i 条 = 1000 + i*100 ms (i=0..19) → 1000..2900, 最近秩 p95 = 2800
错误:   i ∈ {3,9,15} 的 llm span 为 error → 3 条错误链路 / 3 个错误 span, 错误率 15%
会话:   每 4 条一个会话 → 5 个会话，每个 4 轮
"""
import json, sys, time, urllib.request

OTLP = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:14320").rstrip("/")
BASE_MS = int(time.time() * 1000) - 20 * 60 * 1000   # 20 分钟前的整点，避免跨窗口边界抖动

SERVICES = ["llm-bot"] * 12 + ["search-bot"] * 8
# 业务系统（service.namespace）：两个服务属于不同系统，用于验证系统维度与隔离
SYSTEMS = {"llm-bot": "S支付平台", "search-bot": "S动卡空间"}
MODELS = ["gpt-4o"] * 8 + ["qwen-max"] * 7 + ["claude-3-5-sonnet"] * 5
ERR = {3, 9, 15}

def s(v): return {"stringValue": v}
def i(v): return {"intValue": str(int(v))}

def anyv(v):
    if isinstance(v, bool): return {"boolValue": v}
    if isinstance(v, int):  return i(v)
    if isinstance(v, float):return {"doubleValue": v}
    if isinstance(v, (list, tuple)): return {"arrayValue": {"values": [anyv(x) for x in v]}}
    if isinstance(v, dict):
        return {"kvlistValue": {"values": [{"key": str(k), "value": anyv(x)} for k, x in v.items()]}}
    return s(str(v))

# 每次运行用不同的 id 前缀：重复运行不会因为 upsert 保留旧的 start_ms
# （traces 表对同一 trace_id 取 MIN(start_ms)/MAX(end_ms)，重发同一批会停在旧时间）。
import random
NONCE = random.randrange(0x1000, 0xF000) << 16

ids = []
for k in range(20):
    trace = "%032x" % (NONCE + 0xA00000 + k)
    root = "%016x" % (NONCE // 16 + 0xB00000 + k * 10 + 1)
    llm  = "%016x" % (NONCE // 16 + 0xB00000 + k * 10 + 2)
    tool = "%016x" % (NONCE // 16 + 0xB00000 + k * 10 + 3)
    dur = 1000 + k * 100
    start = BASE_MS + k * 60_000
    sess = "sess-" + "ABCDE"[k // 4]
    svc, model = SERVICES[k], MODELS[k]
    agent = "AgentA" if svc == "llm-bot" else "AgentB"
    llm_status = 2 if k in ERR else 1

    def sp(sid, parent, name, offset, span_dur, attrs, status=1, kind=1):
        out = {"traceId": trace, "spanId": sid, "name": name, "kind": kind,
               "startTimeUnixNano": str((start + offset) * 1_000_000),
               "endTimeUnixNano": str((start + offset + span_dur) * 1_000_000),
               "attributes": [{"key": kk, "value": anyv(vv)} for kk, vv in attrs.items()]}
        if parent: out["parentSpanId"] = parent
        if status == 2: out["status"] = {"code": 2}
        return out

    spans = [
        sp(root, None, "agent.run", 0, dur, {
            "gen_ai.agent.name": agent, "gen_ai.operation.name": "invoke_agent",
            "gen_ai.conversation.id": sess, "user.id": "user-%d" % (k % 5),
            "gen_ai.request.model": model}, kind=1),
        sp(llm, root, "llm.chat", 100, dur - 200, {
            "gen_ai.operation.name": "chat", "gen_ai.request.model": model,
            "gen_ai.usage.input_tokens": 100, "gen_ai.usage.output_tokens": 50,
            "gen_ai.response.finish_reasons": ["stop"],
            "gen_ai.prompt.name": "refund-bot", "gen_ai.prompt.version": "v1" if k % 2 == 0 else "v2",
            "gen_ai.input.messages": [{"role": "user", "content": "问题 %d：怎么退款" % k}],
            "gen_ai.output.messages": [{"role": "assistant", "content": "回答 %d：已受理，预计 3 个工作日。" % k}]},
            status=llm_status, kind=2),
        sp(tool, root, "tool.lookup", dur - 150, 60, {
            "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order",
            "gen_ai.tool.arguments": {"id": str(k)}}, kind=3),
    ]
    body = {"resourceSpans": [{
        "resource": {"attributes": [
            {"key": "service.name", "value": s(svc)},
            # 业务系统：OTel 标准字段 service.namespace（S支付平台 / S动卡空间）
            {"key": "service.namespace", "value": s(SYSTEMS[svc])},
            {"key": "deployment.environment.name", "value": s("prod")}]},
        "scopeSpans": [{"scope": {"name": "gt"}, "spans": spans}]}]}
    req = urllib.request.Request(OTLP + "/v1/traces", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        code = r.status
    ids.append(trace)
    print(f"{k:>2} {code} {svc:<11} {model:<18} dur={dur} err={k in ERR} sess={sess} trace={trace}")

json.dump(ids, open("/tmp/gt-ids.json", "w"))
print("\n20 条 / 60 span 已发送")
