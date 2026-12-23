#!/usr/bin/env python3
"""AI 可观测四格式（OTel GenAI / Phoenix / Dify Phoenix / Langfuse v4）全功能数据准确性。

同一份语义数据用四种真实上报形态各发一遍，然后逐项核对 AI 可观测菜单依赖的
所有读接口：服务与智能体、LLM 链路列表/详情、会话、模型/成本、错误、Prompt 使用量、
规则评估评分。所有数字都可手算，四格式必须一致。

数据（每种格式 4 条链路 / 10 个 span）：
  T0  gpt-4o             in=100 out=50   ok    tool(lookup_order, 合法 JSON 入参)  dur=1500
  T1  qwen-max           in=200 out=100  ERROR retriever(2 篇文档)               dur=1200
  T2  claude-3-5-sonnet  in=100 out=50   ok    (OTel 拆 70 + 30 cache write)    dur=900
  T3  gpt-4o             in=300 out=120  ok    finish=length（截断）             dur=1000
  会话 s1 = T0/T1（2 轮，1 错误），s2 = T2/T3（2 轮）
  合计 traces=4 errors=1(25%) tokens_in=700 tokens_out=320 total=1020
  模型 gpt-4o 2 / qwen-max 1 / claude-3-5-sonnet 1；prompt v1×2 / v2×2
  规则评分 18 条（T0 6 条含工具评估；其余各 4 条；T3 truncated 失败）→ 17 通过

用法：python3 scripts/test/ai-4format-accuracy.py
     OTLP=http://127.0.0.1:14320 OBS=http://127.0.0.1:18700 python3 ...
可重复运行：每轮随机 RUN 后缀，只按本轮 service/agent/session 断言，不清库。
"""
import json
import os
import sys
import time
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timezone

OTLP = (os.environ.get("OTLP") or "http://127.0.0.1:14320").rstrip("/")
B = (os.environ.get("OBS") or "http://127.0.0.1:18700").rstrip("/")
RUN = uuid.uuid4().hex[:6]
RES = []


def chk(name, ok, detail=""):
    RES.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name + ("" if ok else "  · " + str(detail)))


def get(path):
    with urllib.request.urlopen(B + "/api/v1" + path, timeout=30) as r:
        return json.load(r)


def post_json(url, body):
    req = urllib.request.Request(url, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return r.status


# ---------- 编码工具（OTLP/JSON 真实 AnyValue 形态） ----------
def anyv(v):
    if isinstance(v, bool):
        return {"boolValue": v}
    if isinstance(v, int):
        return {"intValue": str(v)}
    if isinstance(v, float):
        return {"doubleValue": v}
    if isinstance(v, (list, tuple)):
        return {"arrayValue": {"values": [anyv(x) for x in v]}}
    if isinstance(v, dict):
        return {"kvlistValue": {"values": [{"key": str(k), "value": anyv(x)} for k, x in v.items()]}}
    return {"stringValue": str(v)}


def kv(attrs):
    return [{"key": k, "value": anyv(v)} for k, v in attrs.items() if v is not None]


def s(v):
    return {"stringValue": v}


def i(v):
    return {"intValue": str(int(v))}


def msgs(role, content):
    return [{"role": role, "content": content}]  # anyv() 会编码成 arrayValue<kvlistValue>}


def iso_ms(ms):
    dt = datetime.fromtimestamp(ms / 1000, tz=timezone.utc)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.") + f"{ms % 1000:03d}Z"


# ---------- 语义数据集（四格式共用） ----------
NOW = int(time.time() * 1000)
BASE = (NOW // 60000) * 60000 - 8 * 60000  # 8 分钟前整分，落在 RefreshRecent(10min) 窗口内

MODELS = ["gpt-4o", "qwen-max", "claude-3-5-sonnet", "gpt-4o"]
TOK_IN = [100, 200, 100, 300]   # 有效输入（含 cache write）
TOK_OUT = [50, 100, 50, 120]
TOK_CACHE_WRITE = [0, 0, 30, 0]  # OTel 会把 T2 拆成 in=70 + cache=30
DURS = [1500, 1200, 900, 1000]
FINISH = ["stop", "stop", "stop", "length"]
ERR = [False, True, False, False]
SESS = ["s1", "s1", "s2", "s2"]
USER = ["u1", "u1", "u2", "u2"]
VERS = ["v1", "v2", "v1", "v2"]
MESSAGES = [("问题 %d：怎么退款" % k, "回答 %d：已受理" % k) for k in range(4)]

PROMPT_NAME = f"ai4-prompt-{RUN}"
WS = "AI3验证"
DIALECTS = ["otel", "phoenix", "dify_phoenix", "langfuse"]
META = {
    "otel": {"svc": f"ai4-otel-{RUN}", "agent": f"AI4-otel-agent-{RUN}"},
    "phoenix": {"svc": f"ai4-phoenix-{RUN}", "agent": f"AI4-phoenix-agent-{RUN}"},
    "dify_phoenix": {"svc": f"ai4-dify-{RUN}", "agent": f"AI4智能体-{RUN}"},
    "langfuse": {"svc": f"ai4-langfuse-{RUN}", "agent": f"AI4-langfuse-agent-{RUN}"},
}

PRICES = {k: v for k, v in get("/prices")["models"].items()}


def price(model):
    p = PRICES.get(model) or PRICES.get("default") or {"input": 0.5, "output": 1.5}
    return float(p["input"]), float(p["output"])


def cost_of(model, tin, tout):
    pi, po = price(model)
    return (tin * pi + tout * po) / 1_000_000


def session_id(d, k):
    return f"ai4-{RUN}-{d}-{SESS[k]}"


def trace_ids(d):
    return [uuid.uuid4().hex for _ in range(4)]


# ---------- 四格式 OTLP 报文 ----------
def build_dialect(d):
    m = META[d]
    tids = trace_ids(d)

    def span(tid, sid, parent, name, start, dur, attrs, status=1, status_msg=""):
        sp = {
            "traceId": tid, "spanId": sid, "name": name, "kind": 1,
            "startTimeUnixNano": str(start * 1_000_000),
            "endTimeUnixNano": str((start + dur) * 1_000_000),
            "attributes": kv(attrs),
            "status": {"code": status},
        }
        if parent:
            sp["parentSpanId"] = parent
        if status_msg:
            sp["status"]["message"] = status_msg
        return sp

    all_spans = []
    for k in range(4):
        tid = tids[k]
        sess = session_id(d, k)
        user_in, answer = MESSAGES[k]
        model, tin, tout, dur = MODELS[k], TOK_IN[k], TOK_OUT[k], DURS[k]
        root_sid = uuid.uuid4().hex[:16]
        llm_sid = uuid.uuid4().hex[:16]
        st = BASE + k * 60_000
        is_err = ERR[k]

        if d == "otel":
            res = {"service.name": m["svc"], "service.namespace": WS,
                   "deployment.environment.name": "test"}
            root = span(tid, root_sid, None, "agent.run", st, dur, {
                "gen_ai.operation.name": "invoke_agent", "gen_ai.agent.name": m["agent"],
                "gen_ai.conversation.id": sess, "user.id": USER[k],
                "gen_ai.request.model": model,
            })
            llm_attrs = {
                "gen_ai.operation.name": "chat", "gen_ai.request.model": model,
                "gen_ai.usage.input_tokens": tin - TOK_CACHE_WRITE[k],
                "gen_ai.usage.output_tokens": tout,
                "gen_ai.response.finish_reasons": [FINISH[k]],
                "gen_ai.prompt.name": PROMPT_NAME, "gen_ai.prompt.version": VERS[k],
                "gen_ai.input.messages": msgs("user", user_in),
                "gen_ai.output.messages": msgs("assistant", answer),
            }
            if TOK_CACHE_WRITE[k]:
                llm_attrs["gen_ai.usage.cache_creation_input_tokens"] = TOK_CACHE_WRITE[k]
            llm = span(tid, llm_sid, root_sid, "llm.chat", st + 100, dur - 300, llm_attrs,
                       status=2 if is_err else 1, status_msg="upstream 500" if is_err else "")
            spans = [root, llm]
            if k == 0:
                spans.append(span(tid, uuid.uuid4().hex[:16], root_sid, "execute_tool lookup_order",
                                  st + 1300, 100, {
                                      "gen_ai.operation.name": "execute_tool", "gen_ai.tool.name": "lookup_order",
                                      "gen_ai.tool.call.arguments": {"order_id": "A1001"},
                                      "gen_ai.tool.call.result": "{\"status\":\"ok\"}",
                                  }))
            if k == 1:
                spans.append(span(tid, uuid.uuid4().hex[:16], root_sid, "retrieve", st + 50, 200, {
                    "gen_ai.operation.name": "retrieve",
                }))
            all_spans.append({"resource": {"attributes": kv(res)},
                              "scopeSpans": [{"scope": {"name": "ai4-otel"}, "spans": spans}]})
            continue

        if d in ("phoenix", "dify_phoenix"):
            if d == "phoenix":
                res = {"service.name": m["svc"], "service.namespace": WS,
                       "deployment.environment.name": "test"}
                root = span(tid, root_sid, None, "agent.run", st, dur, {
                    "openinference.span.kind": "AGENT", "agent.name": m["agent"],
                    "session.id": sess, "user.id": USER[k],
                    "input.value": user_in, "output.value": answer,
                })
                llm = span(tid, llm_sid, root_sid, "llm", st + 100, dur - 300, {
                    "openinference.span.kind": "LLM", "llm.model_name": model,
                    "llm.token_count.prompt": tin, "llm.token_count.completion": tout,
                    "llm.token_count.total": tin + tout,
                    "llm.prompt_template.version": VERS[k],
                    "llm.finish_reason": FINISH[k],
                    "input.value": user_in, "output.value": answer,
                }, status=2 if is_err else 1, status_msg="upstream 500" if is_err else "")
                spans = [root, llm]
                scope = "ai4-phoenix"
            else:
                # 公司 Dify Phoenix 口径：instance_id=service，metadata.app_id=agent。
                # metadata 里故意混入 app_name / agent_name / app_mode，验证不会污染两维。
                res = {"instance_id": m["svc"], "service.name": "should-not-win",
                       "openinference.project.name": "should-not-win",
                       "deployment.environment.name": "test"}
                root_meta = {
                    "app_id": m["agent"], "app_name": "should-not-win", "workspace_name": WS,
                    "tenant_id": "t-ai4", "conversation_id": sess, "from_end_user_id": USER[k],
                    "from_account_id": "acc-1", "trace_entity_type": "workflow", "app_mode": "workflow",
                    "agent_id": f"agent-{RUN}", "agent_name": "should-not-win", "agent_type": "agent",
                    "level": "DEFAULT",
                }
                root = span(tid, root_sid, None, "workflow_ai4", st, dur, {
                    "openinference.span.kind": "CHAIN", "input.value": user_in,
                    "output.value": answer, "session.id": sess, "user.id": USER[k],
                    "metadata": json.dumps(root_meta, ensure_ascii=False),
                    "dify_project_name": "should-not-win",
                })
                llm_meta = {"node_id": "llm", "app_name": "LLM 节点", "app_mode": "agent", "node_type": "llm",
                            "level": "ERROR" if is_err else "DEFAULT",
                            "status_message": "upstream 500" if is_err else ""}
                llm = span(tid, llm_sid, root_sid, "llm", st + 100, dur - 300, {
                    "openinference.span.kind": "LLM", "llm.model_name": model,
                    "llm.token_count.prompt": tin, "llm.token_count.completion": tout,
                    "llm.token_count.total": tin + tout,
                    "llm.invocation_parameters": json.dumps({"temperature": 0.2, "max_tokens": 256}),
                    "llm.prompt_template.template": "退款助手：{{q}}",
                    "llm.prompt_template.version": VERS[k],
                    "llm.finish_reason": FINISH[k],
                    "input.value": user_in, "output.value": answer,
                    "metadata": json.dumps(llm_meta, ensure_ascii=False),
                })
                spans = [root, llm]
                scope = "ai4-dify-phoenix"

            if k == 0:
                spans.append(span(tid, uuid.uuid4().hex[:16], root_sid, "lookup_order", st + 1300, 100, {
                    "openinference.span.kind": "TOOL", "tool.name": "lookup_order",
                    "tool.parameters": json.dumps({"order_id": "A1001"}),
                    "input.value": json.dumps({"order_id": "A1001"}),
                    "output.value": "{\"status\":\"ok\"}",
                    "metadata": json.dumps({"node_id": "tool", "app_name": "工具节点",
                                            "level": "DEFAULT"}, ensure_ascii=False),
                }))
            if k == 1:
                docs = [
                    {"document.id": "doc-1", "document.score": 0.91, "document.summary": "退款政策第 3 条：7 天无理由"},
                    {"document.id": "doc-2", "document.score": 0.74, "document.summary": "运费规则：满 99 包邮"},
                ]
                spans.append(span(tid, uuid.uuid4().hex[:16], root_sid, "knowledge_retrieval", st + 50, 200, {
                    "openinference.span.kind": "RETRIEVER",
                    "retrieval.documents": json.dumps(docs, ensure_ascii=False),
                    "input.value": "退款政策",
                    "metadata": json.dumps({"node_id": "knowledge", "app_name": "知识检索节点",
                                            "level": "DEFAULT"}, ensure_ascii=False),
                }))
            all_spans.append({"resource": {"attributes": kv(res)},
                              "scopeSpans": [{"scope": {"name": scope}, "spans": spans}]})
            continue

        # langfuse（v4 OTLP 私有属性）
        res = {"service.name": m["svc"], "service.namespace": WS, "deployment.environment.name": "test"}
        root = span(tid, root_sid, None, f"ai4-chat-{k}", st, dur, {
            "langfuse.observation.type": "AGENT",
            "session.id": sess, "user.id": USER[k],
            "langfuse.trace.name": f"ai4-chat-{k}",
            "langfuse.trace.tags": ["ai4", d],
            "langfuse.observation.input": user_in, "langfuse.observation.output": answer,
            "agent.name": m["agent"],
        })
        llm_attrs = {
            "langfuse.observation.type": "GENERATION",
            "langfuse.observation.model.name": model,
            "langfuse.observation.usage_details": json.dumps({"input": tin, "output": tout, "total": tin + tout}),
            # SDK 自算成本不应被采纳（平台成本走价目表）
            "langfuse.observation.cost_details": json.dumps({"total": 0.99}),
            "langfuse.observation.level": "ERROR" if is_err else "DEFAULT",
            "langfuse.observation.input": user_in, "langfuse.observation.output": answer,
            "langfuse.observation.completion_start_time": iso_ms(st + 100 + 400),
            "langfuse.observation.prompt.name": PROMPT_NAME,
            "langfuse.observation.prompt.version": VERS[k],
            "langfuse.trace.tags": ["ai4", d],
            "gen_ai.response.finish_reasons": [FINISH[k]],
        }
        llm = span(tid, llm_sid, root_sid, f"generation-{model}", st + 100, dur - 300, llm_attrs)
        spans = [root, llm]
        if k == 0:
            spans.append(span(tid, uuid.uuid4().hex[:16], root_sid, "lookup_order", st + 1300, 100, {
                "langfuse.observation.type": "TOOL", "tool.name": "lookup_order",
                "langfuse.observation.input": json.dumps({"order_id": "A1001"}),
                "langfuse.observation.output": "{\"status\":\"ok\"}",
            }))
        if k == 1:
            docs = [
                {"document.id": "doc-1", "document.score": 0.91, "document.summary": "退款政策第 3 条：7 天无理由"},
                {"document.id": "doc-2", "document.score": 0.74, "document.summary": "运费规则：满 99 包邮"},
            ]
            spans.append(span(tid, uuid.uuid4().hex[:16], root_sid, "knowledge-retrieval", st + 50, 200, {
                "langfuse.observation.type": "RETRIEVER",
                "retrieval.documents": json.dumps(docs, ensure_ascii=False),
            }))
        all_spans.append({"resource": {"attributes": kv(res)},
                          "scopeSpans": [{"scope": {"name": "ai4-langfuse"}, "spans": spans}]})
    return tids, all_spans


TIDS = {}
TRACE_COST = [cost_of(m, tin, tout) for m, tin, tout in zip(MODELS, TOK_IN, TOK_OUT)]
EXPECT_TOTAL_COST = sum(TRACE_COST)
EXPECT_MODEL = {
    "gpt-4o": {"count": 2, "tokens": 570, "cost": TRACE_COST[0] + TRACE_COST[3]},
    "qwen-max": {"count": 1, "tokens": 300, "cost": TRACE_COST[1]},
    "claude-3-5-sonnet": {"count": 1, "tokens": 150, "cost": TRACE_COST[2]},
}

for d in DIALECTS:
    tids, payloads = build_dialect(d)
    TIDS[d] = tids
    for body in payloads:
        code = post_json(OTLP + "/v1/traces", {"resourceSpans": [body]})
        assert code == 200, (d, code)
    print(f"[send] {d}: {len(tids)} traces / service={META[d]['svc']}")
SENT_AT = time.time()


def wait_until(desc, fn, timeout=180, interval=3):
    t0 = time.time()
    last = None
    while time.time() - t0 < timeout:
        try:
            ok, last = fn()
            if ok:
                return True
        except Exception as e:  # 接口暂时 404/空数据
            last = repr(e)
        time.sleep(interval)
    chk(f"等待 {desc} 就绪（{timeout}s）", False, last)
    return False


# 等四格式链路入库 + 分钟 rollup 刷新（RefreshRecent 每 60s，最多等 3 分钟）
def rollup_ready():
    states = []
    ok = True
    for d in DIALECTS:
        svc = META[d]["svc"]
        q = urllib.parse.quote(f"service:{svc} kind:llm")
        rows = get(f"/breakdown?from=1h&field=model&scope=span&query={q}")["rows"]
        got = {r["key"]: r["count"] for r in rows}
        want = {m: v["count"] for m, v in EXPECT_MODEL.items()}
        states.append((d, got))
        if got != want:
            ok = False
    return ok, states


def rollup_settled():
    # 数据时间戳比当前时间早几分钟（backdated）：分钟 rollup 的 RefreshRecent 每 60s 才刷新最近 10 分钟。
    # 若在第一次查询（raw 回退）就通过、随后 5s tick 把 watermark 推到当前分钟，读路径会切到还没
    # 包含这批数据的 rollup，出现“等到了又变空”的抖动。因此至少等满一轮 RefreshRecent 再确认。
    if time.time() - SENT_AT < 70:
        return False, "等待 RefreshRecent（60s）一轮"
    return rollup_ready()


wait_until("四格式分钟 rollup 覆盖（含一轮 RefreshRecent）", rollup_settled, timeout=200, interval=4)


def scores_ready():
    states = []
    ok = True
    for d in DIALECTS:
        m = META[d]
        sc = get(f"/evaluations/scores?from=1h&limit=500&service={urllib.parse.quote(m['svc'])}")["scores"]
        mine = [x for x in sc if x.get("service") == m["svc"]]
        states.append((d, len(mine)))
        if len(mine) != 18:
            ok = False
    return ok, states


wait_until("规则评估 worker 出分（18 条/格式）", scores_ready, timeout=120, interval=3)

for d in DIALECTS:
    m = META[d]
    svc, agent = m["svc"], m["agent"]
    tag = f"[{d}]"

    # ---------- 1. LLM 服务 ----------
    services = get(f"/services?from=1h&llm=1&limit=500&service={urllib.parse.quote(svc)}")["services"]
    rows = [a for a in services if a["service"] == svc]
    chk(f"{tag} 服务行存在且 service={svc}", len(rows) == 1, [a["service"] for a in services])
    if rows:
        a = rows[0]
        chk(f"{tag} 服务请求=4 错误=1 错误率=25%", a["requests"] == 4 and a["errors"] == 1 and abs(a["error_rate"] - 25) < 0.01, a)
        chk(f"{tag} 服务平均耗时=1150 p95=1500", a.get("avg_ms") == 1150 and a.get("p95") == 1500,
            (a.get("avg_ms"), a.get("p95")))
        chk(f"{tag} 服务 token 700/320/1020", (a["tokens_in"], a["tokens_out"], a["tokens"]) == (700, 320, 1020), a)
        chk(f"{tag} 服务成本按价目表手算", abs(a["cost_usd"] - EXPECT_TOTAL_COST) < 1e-9,
            (round(a["cost_usd"], 6), round(EXPECT_TOTAL_COST, 6)))
        chk(f"{tag} 服务会话数=2 模型=3", a.get("sessions") == 2 and len(a.get("models") or []) == 3,
            (a.get("sessions"), a.get("models")))
        chk(f"{tag} 服务评分 18 条通过 17（94.44%）",
            a.get("evals") == 18 and a.get("eval_passed") == 17 and abs((a.get("eval_pass_rate") or 0) - 17 / 18 * 100) < 0.05,
            (a.get("evals"), a.get("eval_passed"), a.get("eval_pass_rate")))

    # ---------- 2. LLM 链路列表（含预览） ----------
    tl = get(f"/apm/traces?from=1h&limit=100&service={urllib.parse.quote(svc)}&preview=1")
    ts = tl["traces"]
    chk(f"{tag} 链路数=4 且全部带模型", len(ts) == 4 and all(t.get("models") for t in ts), len(ts))
    chk(f"{tag} 链路错误数=1（错误率 25%）", sum(1 for t in ts if t["error_count"] > 0) == 1,
        [(t["trace_id"][:6], t["error_count"]) for t in ts])
    chk(f"{tag} 链路 token 合计 700/320",
        (sum(t["input_tokens"] for t in ts), sum(t["output_tokens"] for t in ts)) == (700, 320),
        [(t["input_tokens"], t["output_tokens"]) for t in ts])
    chk(f"{tag} 链路成本合计=手算", abs(sum(t["cost_usd"] for t in ts) - EXPECT_TOTAL_COST) < 1e-9,
        (round(sum(t["cost_usd"] for t in ts), 6), round(EXPECT_TOTAL_COST, 6)))
    chk(f"{tag} 链路耗时集合=1500/1200/900/1000", sorted(t["duration_ms"] for t in ts) == sorted(DURS),
        [t["duration_ms"] for t in ts])
    chk(f"{tag} 链路会话 s1×2 s2×2",
        sorted(t["session_id"] for t in ts) == sorted(session_id(d, k) for k in range(4)),
        [t["session_id"] for t in ts])
    chk(f"{tag} 链路 user=u1×2 u2×2", sorted(t["user_id"] for t in ts) == ["u1", "u1", "u2", "u2"],
        [t["user_id"] for t in ts])
    chk(f"{tag} 链路归属：service / agent 两维，不再暴露 app/app_mode/agent_type",
        all(t.get("service") == svc and t.get("agent") == agent
            and all(k not in t for k in ("app", "app_mode", "agent_type")) for t in ts),
        [(t.get("service"), t.get("agent"), t.get("app"), t.get("app_mode"), t.get("agent_type")) for t in ts[:2]])
    chk(f"{tag} 链路列表输入/输出预览准确",
        all(("怎么退款" in (t.get("preview_in") or "")) and ("已受理" in (t.get("preview_out") or "")) for t in ts),
        [(t.get("preview_in"), t.get("preview_out")) for t in ts[:1]])
    chk(f"{tag} 链路服务归属正确",
        all(t["service"] == svc for t in ts), [t["service"] for t in ts[:1]])
    chk(f"{tag} 链路 agent 归属正确", all(t.get("agent") == agent for t in ts),
        [t.get("agent") for t in ts[:2]])
    chk(f"{tag} 链路排序（start_ms desc）", [t["start_ms"] for t in ts] == sorted([t["start_ms"] for t in ts], reverse=True))

    # ---------- 3. 链路详情 / span 树 ----------
    by_model = {}
    for t in ts:
        by_model.setdefault(t["models"][0], []).append(t)
    for k, model in enumerate(MODELS):
        # 找到对应那条链路（同模型多条按 duration 区分）
        det = None
        for t in by_model.get(model, []):
            dd = get(f"/apm/traces/{t['trace_id']}")
            if dd["summary"]["duration_ms"] == DURS[k]:
                det = dd
                break
        if det is None:
            chk(f"{tag} T{k} 详情存在", False, model)
            continue
        sm, spans = det["summary"], det["spans"]
        llm_sp = next((x for x in spans if x.get("kind") == "llm"), None)
        chk(f"{tag} T{k} span 数={3 if k in (0, 1) else 2} 且 1 个 llm",
            len(spans) == (3 if k in (0, 1) else 2) and llm_sp is not None,
            [(x.get("name"), x.get("kind")) for x in spans])
        chk(f"{tag} T{k} 详情 token 与成本准确",
            sm["input_tokens"] == TOK_IN[k] and sm["output_tokens"] == TOK_OUT[k]
            and abs(sm["cost_usd"] - cost_of(model, TOK_IN[k], TOK_OUT[k])) < 1e-9,
            (sm["input_tokens"], sm["output_tokens"], round(sm["cost_usd"], 6)))
        if llm_sp:
            chk(f"{tag} T{k} LLM 模型/prompt_version 准确",
                llm_sp.get("model") == model and llm_sp.get("prompt_version") == VERS[k],
                (llm_sp.get("model"), llm_sp.get("prompt_version")))
            chk(f"{tag} T{k} LLM 输入/输出预览准确",
                "怎么退款" in (llm_sp.get("input_preview") or "") and "已受理" in (llm_sp.get("output_preview") or ""),
                (llm_sp.get("input_preview"), llm_sp.get("output_preview")))
            attrs = llm_sp.get("attributes") or {}
            if d == "langfuse":
                chk(f"{tag} T{k} Langfuse TTFT=400ms（completion_start_time − start）",
                    attrs.get("ttft_ms") == 400, attrs.get("ttft_ms"))
                chk(f"{tag} T{k} Langfuse usage_details 解析一致",
                    (llm_sp.get("input_tokens"), llm_sp.get("output_tokens")) == (TOK_IN[k], TOK_OUT[k]),
                    (llm_sp.get("input_tokens"), llm_sp.get("output_tokens")))
            if d == "otel" and k == 2:
                chk(f"{tag} T2 OTel cache_write 30 合并入输入（70+30=100）", llm_sp.get("input_tokens") == 100,
                    llm_sp.get("input_tokens"))
            if k == 3:
                chk(f"{tag} T3 finish_reason=length（截断）", llm_sp.get("finish_reason") == "length",
                    llm_sp.get("finish_reason"))
        if k == 0:
            tool = next((x for x in spans if x.get("kind") == "tool"), None)
            chk(f"{tag} T0 工具 span kind=tool name=lookup_order",
                tool is not None and tool.get("tool_name") == "lookup_order",
                [(x.get("kind"), x.get("tool_name")) for x in spans])
        if k == 1:
            chk(f"{tag} T1 错误链路 status=error error_count=1",
                sm["status"] == "error" and sm["error_count"] == 1, (sm["status"], sm["error_count"]))
            ret = next((x for x in spans if x.get("kind") == "retriever"), None)
            chk(f"{tag} T1 retriever span 识别", ret is not None, [(x.get("name"), x.get("kind")) for x in spans])
            if d in ("dify_phoenix", "langfuse"):
                chk(f"{tag} T1 retrieval.documents.count=2",
                    ret and (ret.get("attributes") or {}).get("retrieval.documents.count") == 2,
                    ret and (ret.get("attributes") or {}).get("retrieval.documents.count"))

    # ---------- 4. 会话 ----------
    sess = get(f"/sessions?from=1h&limit=100&q=ai4-{RUN}-{d}")["sessions"]
    chk(f"{tag} 会话数=2", len(sess) == 2, [(x["session_id"], x.get("traces")) for x in sess])
    for srow in sess:
        label = "s1" if srow["session_id"].endswith("-s1") else "s2"
        want_in, want_out = (300, 150) if label == "s1" else (400, 170)
        want_err = 1 if label == "s1" else 0
        want_cost = (TRACE_COST[0] + TRACE_COST[1]) if label == "s1" else (TRACE_COST[2] + TRACE_COST[3])
        chk(f"{tag} 会话 {label} 2 轮/2 链路/错误 {want_err}/token {want_in}+{want_out}/成本",
            srow.get("traces") == 2 and srow.get("turns") == 2 and srow.get("error_count") == want_err
            and srow["input_tokens"] == want_in and srow["output_tokens"] == want_out
            and abs(srow["cost_usd"] - want_cost) < 1e-9,
            {k: srow.get(k) for k in ("session_id", "traces", "turns", "error_count", "input_tokens", "output_tokens", "cost_usd")})
        chk(f"{tag} 会话 {label} user={USER[0] if label == 's1' else USER[2]}",
            srow.get("user_id") == (USER[0] if label == "s1" else USER[2]), srow.get("user_id"))
        chk(f"{tag} 会话 {label} agent={agent}", srow.get("agent") == agent, srow.get("agent"))
    s1 = next((x for x in sess if x["session_id"].endswith("-s1")), None)
    if s1:
        det = get(f"/sessions/{urllib.parse.quote(s1['session_id'])}")
        chk(f"{tag} 会话详情含 2 条链路预览与错误评分",
            len(det.get("traces") or det.get("items") or []) >= 2 and bool(det.get("previews")),
            {k: (len(v) if isinstance(v, (list, dict)) else v) for k, v in det.items() if k in ("traces", "items", "previews")})

    # ---------- 5. 模型/成本/错误 ----------
    q = urllib.parse.quote(f"service:{svc} kind:llm")
    rows = get(f"/breakdown?from=1h&field=model&scope=span&query={q}")["rows"]
    got = {r["key"]: r for r in rows}
    chk(f"{tag} 模型分布 gpt-4o 2 / qwen-max 1 / claude 1",
        {k: v["count"] for k, v in got.items()} == {k: v["count"] for k, v in EXPECT_MODEL.items()},
        {k: v["count"] for k, v in got.items()})
    chk(f"{tag} 模型 token 400+170 / 200+100 / 100+50",
        all(got.get(k, {}).get("tokens") == v["tokens"] for k, v in EXPECT_MODEL.items()),
        {k: got.get(k, {}).get("tokens") for k in EXPECT_MODEL})
    chk(f"{tag} 模型成本手算一致",
        all(abs((got.get(k, {}).get("cost_usd") or 0) - v["cost"]) < 1e-9 for k, v in EXPECT_MODEL.items()),
        {k: round(got.get(k, {}).get("cost_usd") or 0, 6) for k in EXPECT_MODEL})

    cost = get("/platform/cost?from=1h")
    svc_cost = next((x for x in cost.get("by_service", []) if x.get("key") == svc), None)
    chk(f"{tag} 成本 by_service token=1020 成本=手算",
        svc_cost is not None and svc_cost.get("tokens") == 1020 and abs(svc_cost.get("cost_usd", 0) - EXPECT_TOTAL_COST) < 1e-9,
        svc_cost)

    errs = get(f"/errors/top?from=1h&service={urllib.parse.quote(svc)}")
    er = [r for r in (errs.get("errors") or errs.get("rows") or []) if r.get("service") == svc]
    chk(f"{tag} 错误明细：该服务 1 条错误", sum(r.get("count", 0) for r in er) == 1, er)

    # ---------- 6. Prompt 使用量（OTel gen_ai.prompt.name / Langfuse v4 observation.prompt.*） ----------
    prompts = get("/prompts?from=1h")["prompts"]
    prow = next((p for p in prompts if p["name"] == PROMPT_NAME), None)
    if d in ("otel", "langfuse"):
        vers = {v["version"]: v for v in (prow or {}).get("versions", [])}
        # 同一个 PROMPT_NAME 由 otel + langfuse 两格式共同贡献（各 4 次调用 / 1 错误）
        chk(f"{tag} Prompt 使用量：count=8 errors=2 成本=2×手算",
            prow is not None and prow.get("count") == 8 and prow.get("errors") == 2
            and abs((prow.get("cost_usd") or 0) - 2 * EXPECT_TOTAL_COST) < 1e-9,
            prow and {k: prow.get(k) for k in ("name", "count", "errors", "cost_usd")})
        chk(f"{tag} Prompt 版本 v1/v2 各有记录", set(vers) >= {"v1", "v2"}, list(vers))
    else:
        # Phoenix/OpenInference 的 llm.prompt_template.* 只有版本没有名称，不应误归到某个 prompt
        okv = True
        for k in range(4):
            tt = next(t for t in ts if t["duration_ms"] == DURS[k])
            sps = get(f"/apm/traces/{tt['trace_id']}")["spans"]
            if not any(sp.get("prompt_version") == VERS[k] for sp in sps):
                okv = False
        chk(f"{tag} Phoenix prompt_template.version 落到 span（v1/v2）", okv)

    # ---------- 7. 规则评估（评估器归属与通过率） ----------
    sc = get(f"/evaluations/scores?from=1h&limit=500&service={urllib.parse.quote(svc)}")
    scores = [x for x in sc["scores"] if x.get("service") == svc]
    evs = {}
    for x in scores:
        evs[x["evaluator"]] = evs.get(x["evaluator"], 0) + 1
    want_evs = {"truncated": 4, "empty_answer": 4, "pii_leak": 4, "latency": 4,
                "tool_failure": 1, "tool_args_invalid": 1}
    chk(f"{tag} 规则评分 18 条（含工具评估只对带工具的链路）", len(scores) == 18 and evs == want_evs, (len(scores), evs))
    passed = sum(1 for x in scores if x["score"] >= (x.get("threshold") or 0.5))
    failed_names = sorted((x["evaluator"], x["label"]) for x in scores if x["score"] < (x.get("threshold") or 0.5))
    chk(f"{tag} 评分通过 17 / 失败 1（truncated=length）",
        passed == 17 and failed_names == [("truncated", "truncated")], (passed, failed_names))
    chk(f"{tag} 评分归因 model/prompt_version 准确",
        all(x.get("model") in EXPECT_MODEL for x in scores)
        and all(x.get("prompt_version") in ("v1", "v2") for x in scores)
        and all(x.get("service") == svc for x in scores)
        and all(x.get("agent") == agent for x in scores),
        [(x.get("model"), x.get("prompt_version"), x.get("service"), x.get("agent")) for x in scores[:2]])
    # 过滤条件（evaluator + failed）下 total 必须和过滤后的列表条数一致（曾是无过滤总数）
    scf = get(f"/evaluations/scores?from=1h&limit=500&service={urllib.parse.quote(svc)}&evaluator=truncated&failed=1")
    chk(f"{tag} 评分过滤 evaluator=truncated&failed=1：列表 1 条且 total=1",
        len(scf.get("scores") or []) == 1 and scf.get("total") == 1,
        (len(scf.get("scores") or []), scf.get("total")))

    # ---------- 8. Agent（智能体）聚合 ----------
    ag = get(f"/agents?from=1h&limit=200&q={urllib.parse.quote(agent)}")
    arows = [x for x in ag.get("agents", []) if x.get("service") == svc and x.get("name") == agent]
    chk(f"{tag} 智能体聚合：请求=4 错误=1 token=1020",
        len(arows) == 1 and arows[0].get("requests") == 4 and arows[0].get("errors") == 1
        and arows[0].get("tokens") == 1020, arows[:1])
    chk(f"{tag} 智能体只认显式 agent：服务/名称正确，节点标题不冒充",
        len(arows) == 1 and arows[0].get("name") == agent and arows[0].get("service") == svc
        and all(x.get("name") not in ("should-not-win", "LLM 节点", "工具节点", "知识检索节点") for x in ag.get("agents", [])),
        {"rows": arows[:1], "names": [x.get("name") for x in ag.get("agents", [])]})

# ---------- 9. 概览（/overview 按服务收窄） ----------
for d in DIALECTS:
    m = META[d]
    svc = m["svc"]
    ov = get(f"/overview?from=1h&query={urllib.parse.quote('service:' + svc)}").get("overview") or {}
    want = {
        "traces": 4, "spans": 10, "sessions": 2, "errors": 1, "span_errors": 1,
        "avg_ms": 1150, "p50": 1000, "p95": 1500, "p99": 1500, "tokens": 1020,
        "error_rate": 25, "success_rate": 75, "avg_turns": 2,
    }
    bad = {k: (ov.get(k), v) for k, v in want.items() if ov.get(k) != v}
    if abs((ov.get("cost_usd") or 0) - EXPECT_TOTAL_COST) >= 1e-9:
        bad["cost_usd"] = (ov.get("cost_usd"), EXPECT_TOTAL_COST)
    chk(f"[{d}] 概览按服务收窄：traces/spans/errors/sessions/tokens/p95 全部准确", not bad, bad)
    ss = get(f"/series?from=1h&query={urllib.parse.quote('service:' + svc)}").get("series") or []
    got_series = (sum(x.get("count", 0) for x in ss), sum(x.get("errors", 0) for x in ss),
                  sum(x.get("tokens", 0) for x in ss))
    chk(f"[{d}] 流量曲线按 span 汇总：10 span / 1 错误 / 1020 token",
        got_series == (10, 1, 1020) and abs(sum(x.get("cost_usd", 0) for x in ss) - EXPECT_TOTAL_COST) < 1e-9,
        (got_series, round(sum(x.get("cost_usd", 0) for x in ss), 6)))

# ---------- 10. 多 LLM span 链路：输入取最早、输出取最晚（列表预览 + 会话对话视图） ----------
def send_multi(d):
    svc = f"ai4-multi-{d}-{RUN}"
    sess = f"ai4-{RUN}-multi-{d}"
    tid = uuid.uuid4().hex
    root = uuid.uuid4().hex[:16]
    t0 = int(time.time() * 1000) - 30_000
    q, a = f"多轮问题-{d}", f"多轮回答-{d}"
    if d == "otel":
        res = {"service.name": svc, "service.namespace": WS, "deployment.environment.name": "test"}
        spans = [
            {"traceId": tid, "spanId": root, "name": "agent.run", "kind": 1,
             "startTimeUnixNano": str(t0 * 10**6), "endTimeUnixNano": str((t0 + 500) * 10**6),
             "attributes": kv({"gen_ai.operation.name": "invoke_agent", "gen_ai.conversation.id": sess}),
             "status": {"code": 1}},
            {"traceId": tid, "spanId": uuid.uuid4().hex[:16], "parentSpanId": root, "name": "llm.first", "kind": 1,
             "startTimeUnixNano": str((t0 + 10) * 10**6), "endTimeUnixNano": str((t0 + 200) * 10**6),
             "attributes": kv({"gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o",
                               "gen_ai.usage.input_tokens": 10, **{"gen_ai.input.messages": msgs("user", q)}}),
             "status": {"code": 1}},
            {"traceId": tid, "spanId": uuid.uuid4().hex[:16], "parentSpanId": root, "name": "llm.final", "kind": 1,
             "startTimeUnixNano": str((t0 + 220) * 10**6), "endTimeUnixNano": str((t0 + 480) * 10**6),
             "attributes": kv({"gen_ai.operation.name": "chat", "gen_ai.request.model": "gpt-4o",
                               "gen_ai.usage.output_tokens": 20, **{"gen_ai.output.messages": msgs("assistant", a)}}),
             "status": {"code": 1}},
        ]
    elif d == "phoenix":
        res = {"service.name": svc, "service.namespace": WS, "deployment.environment.name": "test"}
        spans = [
            {"traceId": tid, "spanId": root, "name": "multi-agent", "kind": 1,
             "startTimeUnixNano": str(t0 * 10**6), "endTimeUnixNano": str((t0 + 500) * 10**6),
             "attributes": kv({"openinference.span.kind": "AGENT", "agent.name": f"多轮智能体-{RUN}",
                               "session.id": sess, "user.id": "u-multi",
                               "input.value": q, "output.value": a}), "status": {"code": 1}},
            {"traceId": tid, "spanId": uuid.uuid4().hex[:16], "parentSpanId": root, "name": "llm.first", "kind": 1,
             "startTimeUnixNano": str((t0 + 10) * 10**6), "endTimeUnixNano": str((t0 + 200) * 10**6),
             "attributes": kv({"openinference.span.kind": "LLM", "llm.model_name": "gpt-4o",
                               "llm.token_count.prompt": 10, "input.value": q}), "status": {"code": 1}},
            {"traceId": tid, "spanId": uuid.uuid4().hex[:16], "parentSpanId": root, "name": "llm.final", "kind": 1,
             "startTimeUnixNano": str((t0 + 220) * 10**6), "endTimeUnixNano": str((t0 + 480) * 10**6),
             "attributes": kv({"openinference.span.kind": "LLM", "llm.model_name": "gpt-4o",
                               "llm.token_count.completion": 20, "output.value": a}), "status": {"code": 1}},
        ]
    elif d == "dify_phoenix":
        res = {"instance_id": svc, "openinference.project.name": "should-not-win",
               "deployment.environment.name": "test"}
        meta = json.dumps({"app_id": f"多轮智能体-{RUN}", "app_name": "should-not-win", "conversation_id": sess, "from_end_user_id": "u-multi",
                           "trace_entity_type": "workflow", "app_mode": "workflow", "level": "DEFAULT"}, ensure_ascii=False)
        spans = [
            {"traceId": tid, "spanId": root, "name": "workflow_multi", "kind": 1,
             "startTimeUnixNano": str(t0 * 10**6), "endTimeUnixNano": str((t0 + 500) * 10**6),
             "attributes": kv({"openinference.span.kind": "CHAIN", "metadata": meta,
                               "dify_project_name": "should-not-win",
                               "input.value": q, "output.value": a}), "status": {"code": 1}},
            {"traceId": tid, "spanId": uuid.uuid4().hex[:16], "parentSpanId": root, "name": "llm.first", "kind": 1,
             "startTimeUnixNano": str((t0 + 10) * 10**6), "endTimeUnixNano": str((t0 + 200) * 10**6),
             "attributes": kv({"openinference.span.kind": "LLM", "llm.model_name": "gpt-4o",
                               "llm.token_count.prompt": 10, "input.value": q}), "status": {"code": 1}},
            {"traceId": tid, "spanId": uuid.uuid4().hex[:16], "parentSpanId": root, "name": "llm.final", "kind": 1,
             "startTimeUnixNano": str((t0 + 220) * 10**6), "endTimeUnixNano": str((t0 + 480) * 10**6),
             "attributes": kv({"openinference.span.kind": "LLM", "llm.model_name": "gpt-4o",
                               "llm.token_count.completion": 20, "output.value": a}), "status": {"code": 1}},
        ]
    else:
        res = {"service.name": svc, "service.namespace": WS, "deployment.environment.name": "test"}
        spans = [
            {"traceId": tid, "spanId": root, "name": "multi-chat", "kind": 1,
             "startTimeUnixNano": str(t0 * 10**6), "endTimeUnixNano": str((t0 + 500) * 10**6),
             "attributes": kv({"langfuse.observation.type": "AGENT", "session.id": sess,
                               "user.id": "u-multi", "agent.name": f"多轮智能体-{RUN}",
                               "langfuse.observation.input": q, "langfuse.observation.output": a}),
             "status": {"code": 1}},
            {"traceId": tid, "spanId": uuid.uuid4().hex[:16], "parentSpanId": root, "name": "generation.first", "kind": 1,
             "startTimeUnixNano": str((t0 + 10) * 10**6), "endTimeUnixNano": str((t0 + 200) * 10**6),
             "attributes": kv({"langfuse.observation.type": "GENERATION", "session.id": sess,
                               "langfuse.observation.model.name": "gpt-4o",
                               "langfuse.observation.usage_details": json.dumps({"input": 10}),
                               "langfuse.observation.input": q}), "status": {"code": 1}},
            {"traceId": tid, "spanId": uuid.uuid4().hex[:16], "parentSpanId": root, "name": "generation.final", "kind": 1,
             "startTimeUnixNano": str((t0 + 220) * 10**6), "endTimeUnixNano": str((t0 + 480) * 10**6),
             "attributes": kv({"langfuse.observation.type": "GENERATION", "session.id": sess,
                               "langfuse.observation.model.name": "gpt-4o",
                               "langfuse.observation.usage_details": json.dumps({"output": 20}),
                               "langfuse.observation.output": a}), "status": {"code": 1}},
        ]
    return svc, sess, tid, {"resourceSpans": [{"resource": {"attributes": kv(res)},
                                               "scopeSpans": [{"scope": {"name": "ai4-multi"}, "spans": spans}]}]}


for d in DIALECTS:
    svc, sess, tid, body = send_multi(d)
    post_json(OTLP + "/v1/traces", body)

    def multi_ready():
        try:
            rows = get(f"/apm/traces?from=1h&limit=10&service={urllib.parse.quote(svc)}&preview=1").get("traces") or []
            return (len(rows) == 1 and "多轮问题" in (rows[0].get("preview_in") or "")
                    and "多轮回答" in (rows[0].get("preview_out") or "")), rows
        except Exception as e:
            return False, repr(e)

    wait_until(f"[{d}] 多 LLM 链路预览入库", multi_ready, timeout=30)
    rows = get(f"/apm/traces?from=1h&limit=10&service={urllib.parse.quote(svc)}&preview=1").get("traces") or []
    chk(f"[{d}] 多 LLM 链路：列表预览输入=最早有输入的 span / 输出=最晚有输出的 span",
        len(rows) == 1 and ("多轮问题" in (rows[0].get("preview_in") or "")) and ("多轮回答" in (rows[0].get("preview_out") or "")),
        rows[0] if rows else rows)
    det = get(f"/sessions/{urllib.parse.quote(sess)}")
    pv = (det.get("previews") or {}).get(tid) or {}
    chk(f"[{d}] 会话对话视图：同一条链路的输入/输出分 span 时仍两侧齐全",
        "多轮问题" in (pv.get("in") or "") and "多轮回答" in (pv.get("out") or ""), pv)

# ---------- 10. 四格式横向一致 ----------
def signature(d):
    m = META[d]
    a = [x for x in get(f"/services?from=1h&llm=1&limit=500&service={urllib.parse.quote(m['svc'])}")["services"]
         if x["service"] == m["svc"]][0]
    return {
        "requests": a["requests"], "errors": a["errors"], "error_rate": round(a["error_rate"], 4),
        "avg_ms": a["avg_ms"], "p95": a["p95"], "tokens_in": a["tokens_in"], "tokens_out": a["tokens_out"],
        "tokens": a["tokens"], "cost_usd": round(a["cost_usd"], 8),
        "sessions": a["sessions"], "models": sorted(a["models"]), "evals": a["evals"], "eval_passed": a["eval_passed"],
    }


sigs = {d: signature(d) for d in DIALECTS}
base_d = DIALECTS[0]
for d in DIALECTS[1:]:
    chk(f"四格式数字一致：{d} == {base_d}", sigs[d] == sigs[base_d], {base_d: sigs[base_d], d: sigs[d]})

bad = [n for n, ok in RES if not ok]
print(f"\n{len(RES) - len(bad)}/{len(RES)} passed（RUN={RUN}）" + ("" if not bad else "\nFAILED: " + "; ".join(bad[:12])))
sys.exit(1 if bad else 0)
