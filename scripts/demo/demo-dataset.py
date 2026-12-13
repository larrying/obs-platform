#!/usr/bin/env python3
"""演示用多系统数据集：一条命令造出「多系统 × 多服务 × LLM 应用 × 标准应用」的数据。

与 gt-dataset.py 的区别：gt-dataset 的数字是**手算断言**用的（20 条、固定 p95），
不能随便加数据；这个脚本专门给演示/探索环境造“看起来像真系统”的数据。

与旧版的区别（2026-12）：
  · 每个系统同时有 **LLM 服务**（agent）和 **标准服务**（普通 HTTP API），
    这样「服务」页的 LLM / 标准两种视角都有内容；
  · 链路更深更宽：11–18 个 span，5 层嵌套（server → agent → step → client），
    含 **数据库调用**（db.namespace + client kind）、**外部调用**（peer.service + client kind）、
    缓存、检索、向量化、工具、二次 LLM 调用；
  · 错误按比例注入到具体 span（不是整条链路一刀切），堆栈/事件更接近真实。

用法：
  python3 scripts/demo/demo-dataset.py <otlp_base> [--systems N] [--per-sys M] [--std-per-sys K]
                                     [--seed S] [--env prod]
"""
import json, os, random, sys, time, urllib.request

OTLP = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:14350").rstrip("/")
SYSTEMS_N, PER_SYS, STD_PER_SYS, SEED = 6, 6, 6, 20260101
ENV = os.environ.get("DEMO_ENV_NAME", "prod")
for i, a in enumerate(sys.argv):
    if a == "--systems" and i + 1 < len(sys.argv):
        SYSTEMS_N = int(sys.argv[i + 1])
    if a == "--per-sys" and i + 1 < len(sys.argv):
        PER_SYS = int(sys.argv[i + 1])
    if a == "--std-per-sys" and i + 1 < len(sys.argv):
        STD_PER_SYS = int(sys.argv[i + 1])
    if a == "--seed" and i + 1 < len(sys.argv):
        SEED = int(sys.argv[i + 1])
rnd = random.Random(SEED)

# 系统 → (标准服务, LLM 服务, LLM 应用, 主模型, 备模型)
CATALOG = [
    ("S支付平台", "pay-gateway", "pay-agent", "pay-assistant", "gpt-4o", "gpt-4o-mini"),
    ("S动卡空间", "card-center", "card-agent", "card-assistant", "qwen-max", "qwen-plus"),
    ("S风控中台", "risk-engine", "risk-agent", "risk-copilot", "deepseek-chat", "deepseek-r1"),
    ("S会员中心", "member-svc", "member-agent", "member-bot", "claude-3-5-sonnet", "claude-3-haiku"),
    ("S营销平台", "promo-svc", "promo-agent", "promo-bot", "qwen-plus", "qwen-turbo"),
    ("S客服工单", "ticket-svc", "ticket-agent", "ticket-bot", "glm-4-plus", "glm-4-air"),
    ("S开放平台", "open-api", "open-agent", "open-bot", "gpt-4o-mini", "gpt-4o"),
    ("S数据中台", "data-hub", "data-agent", "data-bot", "deepseek-r1", "deepseek-chat"),
]

PROMPTS = [
    "问题{n}：怎么退款？订单还没发货",
    "问题{n}：发票怎么开？需要公司抬头",
    "问题{n}：卡丢了怎么办，能线上挂失吗",
    "问题{n}：你们的利率和同行比有什么优势",
    "问题{n}：额度怎么提升，需要什么材料",
    "问题{n}：这个月账单为什么多了 30 块",
    "问题{n}：我手机号 13800001234，麻烦帮我改一下绑定",
    "问题{n}：这笔交易被风控拦截了，能人工复核吗",
    "问题{n}：会员权益里的免运费怎么用",
]
ANSWERS = [
    "回答{n}：已受理，预计 3 个工作日处理完成。",
    "回答{n}：可以线上办理，点击「卡管理 → 挂失」即可，新卡 2 天寄出。",
    "回答{n}：这笔订单已提交风控复核，结果会在 30 分钟内通知。",
    "回答{n}：根据您当前等级，额度可提升到 5 万，需要近 3 个月流水。",
]
TOOLS = ["query_order", "refund_check", "risk_score", "member_profile", "invoice_lookup"]
DB_SYSTEMS = [("postgresql", "orders", "pg-orders"), ("mysql", "members", "mysql-member"), ("redis", "session", "redis-cache")]
EXT_HOSTS = ["inventory-api", "payment-api", "sms-gateway", "risk-service", "oss-upload"]

S = lambda v: {"stringValue": v}
N = lambda v: {"intValue": str(v)}
A = lambda vs: {"arrayValue": {"values": [S(x) for x in vs]}}


def span(trace, sid, parent, name, start_ms, dur_ms, attrs, kind=1, error=False, events=None):
    out = {
        "traceId": trace, "spanId": sid, "name": name, "kind": kind,
        "startTimeUnixNano": str(start_ms * 1_000_000),
        "endTimeUnixNano": str((start_ms + max(dur_ms, 1)) * 1_000_000),
        "attributes": [{"key": k, "value": v} for k, v in attrs.items()],
    }
    if parent:
        out["parentSpanId"] = parent
    if error:
        out["status"] = {"code": 2, "message": "upstream error"}
    if events:
        out["events"] = events
    return out


def new_id(bits=128):
    # 必须是「全局唯一」而不是「同一次运行内唯一」：脚本会反复执行（_fresh + 手工补数据），
    # 用固定 seed 的伪随机流会在两次运行之间复用 trace_id，导致两条不同链路被合并成一条
    # （实测出现过 82s 的「幽灵链路」）。uuid4 是 122 位随机，跨运行也不会撞。
    import uuid
    return uuid.uuid4().hex if bits == 128 else uuid.uuid4().hex[: bits // 4]


def send(spans, service, system):
    body = {"resourceSpans": [{
        "resource": {"attributes": [
            {"key": "service.name", "value": S(service)},
            {"key": "service.namespace", "value": S(system)},
            {"key": "deployment.environment", "value": S(ENV)},
        ]},
        "scopeSpans": [{"scope": {"name": "demo", "version": "1.2.0"}, "spans": spans}],
    }]}
    req = urllib.request.Request(OTLP + "/v1/traces", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            return r.status == 200
    except Exception as e:  # 网络抖动就跳过，演示数据不要求精确
        print("skip:", e, file=sys.stderr)
        return False


# ---------------------------------------------------------------- LLM 链路
def llm_trace(system, service, app, model, alt_model, base, k, err_span=None):
    tid, sess = new_id(128), f"{system[:2]}-sess-{k % 5}"
    user = f"user-{k % 7}"
    prompt = PROMPTS[k % len(PROMPTS)].format(n=k)
    answer = ANSWERS[k % len(ANSWERS)].format(n=k)
    rid, agent = new_id(64), new_id(64)
    spans = []
    d = 0
    # 1) 入口：HTTP server span
    dur = 1200 + (k * 130) % 1500
    spans.append(span(tid, rid, None, "POST /v1/agent/chat", base, dur, {
        "http.method": S("POST"), "http.route": S("/v1/agent/chat"), "http.status_code": N(500 if err_span == "entry" else 200),
        "http.url": S("https://api.example.com/v1/agent/chat"),
    }, kind=2, error=(err_span == "entry")))

    # 2) agent.run（内部）
    spans.append(span(tid, agent, rid, "agent.run", base + 10, dur - 40, {
        "gen_ai.agent.name": S(f"{service}-agent"),
        "gen_ai.conversation.id": S(sess), "session.id": S(sess), "user.id": S(user),
        "gen_ai.request.model": S(model), "ml_app": S(app),
    }, kind=1))

    t = base + 20
    # 3) 路由/规划（小模型一次）
    plan = new_id(64)
    spans.append(span(tid, plan, agent, "agent.plan", t, 180, {
        "gen_ai.operation.name": S("chat"), "gen_ai.request.model": S(alt_model),
        "gen_ai.usage.input_tokens": N(60 + k * 3), "gen_ai.usage.output_tokens": N(24 + k),
        "ml_app": S(app),
    }, kind=1))
    t += 190

    # 4) 检索：向量化 + 向量库查询（数据库类外部调用）
    ret = new_id(64)
    spans.append(span(tid, ret, agent, "retriever.search", t, 260, {
        "gen_ai.operation.name": S("retriever"), "retrieval.query": S(prompt),
        "retrieval.documents": A(["faq-refund", "policy-2026"]), "ml_app": S(app),
    }, kind=1))
    spans.append(span(tid, new_id(64), ret, "embeddings", t + 10, 90, {
        "gen_ai.operation.name": S("embeddings"), "gen_ai.request.model": S("text-embedding-3-small"),
        "gen_ai.usage.input_tokens": N(80 + k * 2), "ml_app": S(app),
    }, kind=1))
    dbsys, dbname, pg = DB_SYSTEMS[k % len(DB_SYSTEMS)]
    spans.append(span(tid, new_id(64), ret, f"{dbsys}.query", t + 110, 70, {
        "db.namespace": S(dbsys), "db.name": S(dbname), "db.operation": S("SELECT"),
        "db.statement": S("SELECT id, title, body FROM kb_chunks WHERE embedding <-> $1 LIMIT 5"),
        "peer.service": S(pg), "net.peer.name": S(pg),
    }, kind=3, error=(err_span == "db")))
    t += 270

    # 5) 第一次 LLM 调用（主模型）
    tok_in, tok_out = 320 + k * 17, 128 + k * 9
    spans.append(span(tid, new_id(64), agent, "llm.chat", t, 520, {
        "gen_ai.operation.name": S("chat"), "gen_ai.request.model": S(model),
        "gen_ai.usage.input_tokens": N(tok_in), "gen_ai.usage.output_tokens": N(tok_out),
        "gen_ai.request.temperature": N(0), "gen_ai.response.finish_reasons": A(["stop"]),
        "gen_ai.prompt": S(prompt), "ml_app": S(app),
    }, kind=1, error=(err_span == "llm")))
    t += 530

    # 6) 工具调用 ×2，每个工具带一次外部 HTTP 调用
    for ti in range(2):
        tool = TOOLS[(k + ti) % len(TOOLS)]
        tspan = new_id(64)
        spans.append(span(tid, tspan, agent, f"tool.{tool}", t, 200 + ti * 40, {
            "gen_ai.operation.name": S("execute_tool"), "gen_ai.tool.name": S(tool),
            "tool.parameters": S(json.dumps({"order_id": f"O{1000 + k}", "scene": "demo"})),
            "ml_app": S(app),
        }, kind=1))
        host = EXT_HOSTS[(k + ti) % len(EXT_HOSTS)]
        spans.append(span(tid, new_id(64), tspan, f"GET http://{host}/v1/query", t + 20, 120, {
            "peer.service": S(host), "net.peer.name": S(host), "http.method": S("GET"),
            "http.status_code": N(503 if err_span == "ext" and ti == 1 else 200),
            "http.url": S(f"http://{host}/v1/query?order=O{1000 + k}"),
            "rpc.namespace": S("http"),
        }, kind=3, error=(err_span == "ext" and ti == 1)))
        t += 210 + ti * 40

    # 7) 第二次 LLM 调用（偶尔切换模型，制造「一条链路多个模型」）
    tok2_in, tok2_out = 180 + k * 5, 96 + k * 4
    spans.append(span(tid, new_id(64), agent, "llm.chat.final", t, 380, {
        "gen_ai.operation.name": S("chat"), "gen_ai.request.model": S(alt_model if k % 4 == 0 else model),
        "gen_ai.usage.input_tokens": N(tok2_in), "gen_ai.usage.output_tokens": N(tok2_out),
        "gen_ai.completion": S(answer), "ml_app": S(app),
    }, kind=1))
    t += 390

    # 8) 收尾（含一次缓存写）
    spans.append(span(tid, new_id(64), agent, "cache.set", t, 30, {
        "db.namespace": S("redis"), "db.operation": S("SET"), "peer.service": S("redis-cache"),
        "cache.key": S(f"answer:{sess}:{k}"),
    }, kind=3))
    spans.append(span(tid, new_id(64), rid, "response.write", base + dur - 25, 20, {
        "http.status_code": N(200), "ml_app": S(app),
    }, kind=1))
    return spans


# ------------------------------------------------------------ 标准服务链路
def std_trace(system, service, base, k, err_span=None):
    tid = new_id(128)
    rid, handler = new_id(64), new_id(64)
    route = ["/api/orders", "/api/members/{id}", "/api/cards/{id}/limits", "/api/bills"][k % 4]
    dur = 180 + (k * 37) % 420
    spans = [span(tid, rid, None, f"GET {route}", base, dur, {
        "http.method": S("GET"), "http.route": S(route),
        "http.status_code": N(500 if err_span == "entry" else 200),
        "http.url": S(f"https://{service}.internal{route}"),
    }, kind=2, error=(err_span == "entry"))]
    spans.append(span(tid, handler, rid, "handler." + route.strip("/").split("/")[1], base + 5, dur - 15, {
        "code.function": S("handle"), "user.id": S(f"user-{k % 7}"),
    }, kind=1))
    t = base + 10
    # 数据库调用 ×2（sql + cache）
    dbsys, dbname, pg = DB_SYSTEMS[k % len(DB_SYSTEMS)]
    spans.append(span(tid, new_id(64), handler, f"{dbsys}.query", t, 40 + (k % 30), {
        "db.namespace": S(dbsys), "db.name": S(dbname), "db.operation": S("SELECT"),
        "db.statement": S("SELECT * FROM orders WHERE id = $1"),
        "peer.service": S(pg), "net.peer.name": S(pg),
    }, kind=3, error=(err_span == "db")))
    t += 60
    spans.append(span(tid, new_id(64), handler, "redis.get", t, 12, {
        "db.namespace": S("redis"), "db.operation": S("GET"), "peer.service": S("redis-cache"),
        "cache.key": S(f"order:{k}"),
    }, kind=3))
    t += 25
    # 外部调用 ×2
    for ei, host in enumerate([EXT_HOSTS[(k + ei) % len(EXT_HOSTS)] for ei in range(2)]):
        spans.append(span(tid, new_id(64), handler, f"POST http://{host}/v1/check", t, 60 + ei * 20, {
            "peer.service": S(host), "net.peer.name": S(host), "http.method": S("POST"),
            "http.status_code": N(502 if err_span == "ext" and ei == 0 else 200),
            "http.url": S(f"http://{host}/v1/check"),
        }, kind=3, error=(err_span == "ext" and ei == 0)))
        t += 70 + ei * 20
    # 一次内部计算（让瀑布有非 IO 的叶子）
    spans.append(span(tid, new_id(64), handler, "pricing.calculate", t, 18, {
        "code.function": S("calculatePrice"),
    }, kind=1))
    spans.append(span(tid, new_id(64), rid, "response.write", base + dur - 10, 8, {
        "http.status_code": N(200),
    }, kind=1))
    return spans


now = int(time.time() * 1000)
sent = traces = 0
# 错误只落在 10% 左右的具体 span 上（全零不像真系统，太多又会让「健康」全是异常）：
# 位置 7/8 → ext / db，其余为 None。entry 级失败再少一档（20 条里 1 条）。
ERR_SPANS = [None] * 19 + ["ext"]

for si, (system, std_service, llm_service, app, model, alt_model) in enumerate(CATALOG[:SYSTEMS_N]):
    # 每个系统额外派生服务（DEMO_SERVICES_PER_SYS），让服务列表有多行
    extra = int(os.environ.get("DEMO_SERVICES_PER_SYS", "1"))
    for svc_i in range(extra):
        suffix = "" if svc_i == 0 else f"-{chr(ord('a') + svc_i)}"
        for k in range(PER_SYS):
            base = now - (si * 4 + k) * 60_000 - 15_000
            e = ERR_SPANS[(si * 3 + k) % len(ERR_SPANS)]
            if (si * 7 + k) % 40 == 0:
                e = "entry"  # 整条失败：入口 5xx（约 5%）
            if send(llm_trace(system, llm_service + suffix, app + (suffix or ""), model, alt_model, base, k, e),
                    llm_service + suffix, system):
                sent += 1
            traces += 1
        for k in range(STD_PER_SYS):
            base = now - (si * 4 + k) * 60_000 - 45_000
            e = ERR_SPANS[(si * 5 + k + 2) % len(ERR_SPANS)]
            if (si * 5 + k) % 37 == 0:
                e = "entry"
            if send(std_trace(system, std_service + suffix, base, k, e), std_service + suffix, system):
                sent += 1
            traces += 1

print(f"演示数据：{min(SYSTEMS_N, len(CATALOG))} 个系统 × ({PER_SYS} LLM + {STD_PER_SYS} 标准) "
      f"× {extra} 服务后缀 = {sent}/{traces} 条已发送")
