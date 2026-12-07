#!/usr/bin/env python3
"""演示用多系统数据集：一条命令造出「多系统 × 多服务 × LLM 应用」的数据。

与 gt-dataset.py 的区别：gt-dataset 的数字是**手算断言**用的（20 条、固定 p95），
不能随便加数据；这个脚本专门给演示/探索环境造“看起来像真系统”的数据。

用法：
  python3 scripts/demo-dataset.py <otlp_base> [--systems N] [--per-sys M]
"""
import json, os, random, sys, time, urllib.request

OTLP = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:14350").rstrip("/")
SYSTEMS_N = 6
PER_SYS = 6
for i, a in enumerate(sys.argv):
    if a == "--systems" and i + 1 < len(sys.argv):
        SYSTEMS_N = int(sys.argv[i + 1])
    if a == "--per-sys" and i + 1 < len(sys.argv):
        PER_SYS = int(sys.argv[i + 1])

# 系统 → (服务, LLM 应用) 组合，贴近真实组织：一个系统多个服务，一个服务一个应用
CATALOG = [
    ("S支付平台", "pay-gateway", "pay-assistant", "gpt-4o"),
    ("S动卡空间", "card-center", "card-assistant", "qwen-max"),
    ("S风控中台", "risk-engine", "risk-copilot", "deepseek-chat"),
    ("S会员中心", "member-svc", "member-bot", "claude-3-5-sonnet"),
    ("S营销平台", "promo-svc", "promo-bot", "qwen-plus"),
    ("S客服工单", "ticket-svc", "ticket-bot", "glm-4-plus"),
    ("S开放平台", "open-api", "open-bot", "gpt-4o-mini"),
    ("S数据中台", "data-hub", "data-bot", "deepseek-r1"),
]

PROMPTS = [
    "问题{n}：怎么退款？订单还没发货",
    "问题{n}：发票怎么开？需要公司抬头",
    "问题{n}：卡丢了怎么办，能线上挂失吗",
    "问题{n}：你们的利率和同行比有什么优势",
    "问题{n}：额度怎么提升，需要什么材料",
    "问题{n}：这个月账单为什么多了 30 块",
    "问题{n}：我手机号 13800001234，麻烦帮我改一下绑定",
]
S = lambda v: {"stringValue": v}
N = lambda v: {"intValue": str(v)}


def span(trace, sid, parent, name, start_ms, dur_ms, attrs, kind=1, status=None):
    out = {
        "traceId": trace, "spanId": sid, "name": name, "kind": kind,
        "startTimeUnixNano": str(start_ms * 1_000_000),
        "endTimeUnixNano": str((start_ms + dur_ms) * 1_000_000),
        "attributes": [{"key": k, "value": v} for k, v in attrs.items()],
    }
    if parent:
        out["parentSpanId"] = parent
    if status:
        out["status"] = {"code": 2}
    return out


now = int(time.time() * 1000)
sent = 0
# 每个系统下生成 SERVICES_PER_SYS 个服务：一个系统只有一个服务时，服务列表只有 1 行，
# 看起来像"坏了"，也不足以演示筛选/排序/分页。服务名形如 pay-gateway / pay-gateway-b / -c。
SERVICES_PER_SYS = int(os.environ.get("DEMO_SERVICES_PER_SYS", "1"))

for si in range(min(SYSTEMS_N, len(CATALOG))):
    system, base_service, app, model = CATALOG[si]
    for svc_i in range(SERVICES_PER_SYS):
        service = base_service if svc_i == 0 else f"{base_service}-{chr(ord('a') + svc_i)}"
        for k in range(PER_SYS):
            tid = "%032x" % random.getrandbits(128)
            rid = "%016x" % random.getrandbits(64)
            lid = "%016x" % random.getrandbits(64)
            kid = "%016x" % random.getrandbits(64)
            base = now - (si * 3 + k) * 60_000
            dur = 800 + (si * 120) + k * 90
            err = (si + k) % 7 == 0
            sess = f"{system[:2]}-sess-{k % 4}"
            spans = [
                span(tid, rid, None, "agent.run", base, dur, {
                    "gen_ai.agent.name": S(f"{service}-agent"),
                    "gen_ai.conversation.id": S(sess),
                    "user.id": S(f"user-{k % 5}"),
                    "gen_ai.request.model": S(model),
                    "ml_app": S(app),
                }, kind=1),
                span(tid, lid, rid, "llm.chat", base + 50, dur - 200, {
                    "gen_ai.operation.name": S("chat"),
                    "gen_ai.request.model": S(model),
                    "gen_ai.usage.input_tokens": N(120 + k * 10),
                    "gen_ai.usage.output_tokens": N(60 + k * 5),
                    "gen_ai.response.finish_reasons": {"arrayValue": {"values": [{"stringValue": "length" if k % 9 == 0 else "stop"}]}},
                    "ml_app": S(app),
                }, kind=2, status=err),
                span(tid, kid, rid, "tool.lookup", base + dur - 200, 120, {
                    "gen_ai.operation.name": S("execute_tool"),
                    "gen_ai.tool.name": S("query_order" if k % 2 else "refund_check"),
                    "ml_app": S(app),
                }, kind=3),
            ]
            body = {"resourceSpans": [{
                "resource": {"attributes": [
                    {"key": "service.name", "value": S(service)},
                    {"key": "service.namespace", "value": S(system)},
                ]},
                "scopeSpans": [{"scope": {"name": "demo"}, "spans": spans}]}]}
            req = urllib.request.Request(OTLP + "/v1/traces", data=json.dumps(body).encode(),
                                         headers={"Content-Type": "application/json"})
            try:
                with urllib.request.urlopen(req, timeout=8) as r:
                    if r.status == 200:
                        sent += 1
            except Exception as e:  # 网络抖动就跳过，演示数据不要求精确
                print("skip:", e, file=sys.stderr)

print(f"演示数据：{min(SYSTEMS_N, len(CATALOG))} 个系统 × {PER_SYS} 条链路 = {sent} 条已发送")
