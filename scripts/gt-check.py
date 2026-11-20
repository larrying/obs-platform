#!/usr/bin/env python3
"""用可手算的期望值核对 /api/v1 聚合结果。"""
import json, sys, urllib.request, urllib.parse, statistics, collections

B = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18700").rstrip("/")
res = []
def chk(name, ok, detail=""):
    res.append((name, ok))
    print(("PASS  " if ok else "FAIL  ") + name + ("" if ok else "  · " + str(detail)))

def get(path):
    # 查询里可能带中文（system:S支付平台），必须 percent-encode
    safe = urllib.parse.quote(path, safe="/?=&:%")
    with urllib.request.urlopen(B + "/api/v1" + safe, timeout=30) as r:
        return json.load(r)

DURS = [1000 + i * 100 for i in range(20)]
ERR = {3, 9, 15}
EXP_TRACES, EXP_SPANS, EXP_SESS, EXP_TOK = 20, 60, 5, 3000

# ---------- 概览 ----------
ov = get("/overview?from=3h")["overview"]
chk("概览 traces = 20", ov["traces"] == EXP_TRACES, ov["traces"])
chk("概览 spans = 60", ov["spans"] == EXP_SPANS, ov["spans"])
chk("概览 sessions = 5", ov["sessions"] == EXP_SESS, ov["sessions"])
chk("概览 errors = 3（错误链路数）", ov["errors"] == 3, ov["errors"])
chk("概览 error_rate = 15%", abs(ov["error_rate"] - 15) < 0.01, ov["error_rate"])
chk("概览 tokens = 3000", ov["tokens"] == EXP_TOK, ov["tokens"])

# p95：最近秩 = 第 19 个（1-index）= 2800
srt = sorted(DURS)
p95_near = srt[max(0, int(round(0.95 * len(srt))) - 1)]
chk("概览 p95 ≈ 2800ms（最近秩）", abs(ov["p95"] - p95_near) <= 100, f"api={ov['p95']} 期望≈{p95_near}")

# ---------- 分维度 ----------
def bd(field, scope="span"):
    q = f"/breakdown?from=3h&field={field}" + ("&scope=trace" if scope == "trace" else "")
    return {r["key"]: r for r in get(q)["rows"]}

svc = bd("service", "trace")
chk("服务维度：llm-bot = 12", svc.get("llm-bot", {}).get("count") == 12, svc.get("llm-bot"))
chk("服务维度：search-bot = 8", svc.get("search-bot", {}).get("count") == 8, svc.get("search-bot"))
chk("服务维度合计 = 20", sum(r["count"] for r in svc.values()) == 20, sum(r["count"] for r in svc.values()))

mdl = bd("model", "span")
exp_mdl = {"gpt-4o": 8, "qwen-max": 7, "claude-3-5-sonnet": 5}
chk("模型维度计数正确", all(mdl.get(k, {}).get("count") == v for k, v in exp_mdl.items()),
    {k: mdl.get(k, {}).get("count") for k in exp_mdl})
chk("模型 token 合计 = 3000", sum(r["tokens"] for r in mdl.values()) == EXP_TOK, sum(r["tokens"] for r in mdl.values()))

kind = bd("kind", "span")
chk("span 类型：agent/llm/tool 各 20", all(kind.get(k, {}).get("count") == 20 for k in ("agent", "llm", "tool")),
    {k: kind.get(k, {}).get("count") for k in ("agent", "llm", "tool")})

# ---------- 分面 ----------
fac = {f["field"]: {it["value"]: it["count"] for it in f["items"]} for f in get("/facets?from=3h&scope=trace")["facets"]}
chk("分面 service 计数与链路数一致", fac.get("service", {}).get("llm-bot") == 12, fac.get("service"))
chk("分面 model 计数正确", fac.get("model", {}).get("gpt-4o") == 8, fac.get("model"))

# ---------- 分组表 ----------
an_model = get("/analytics?from=3h&group_by=model&query=kind:llm")["rows"]
mp = {r["key"]: r for r in an_model}
chk("分组表 model 计数 = 8/7/5（只算 LLM 调用）",
    all(mp.get(k, {}).get("count") == v for k, v in exp_mdl.items()),
    {k: mp.get(k, {}).get("count") for k in exp_mdl})
chk("分组表 p95 精确（gpt-4o = 1500ms）", mp.get("gpt-4o", {}).get("p95") == 1500, mp.get("gpt-4o", {}).get("p95"))

an = get("/analytics?from=3h&group_by=service,model")["rows"]
tot = sum(r["count"] for r in an)
chk("分组表 service×model 计数合计 = 20", tot == 20, tot)
chk("分组表 token 合计 = 3000", sum(r["tokens"] for r in an) == EXP_TOK, sum(r["tokens"] for r in an))

# ---------- p95 精确性（最近秩 ceil(0.95n)） ----------
def near_rank(vals, q):
    v = sorted(vals)
    n = len(v)
    idx = (n * int(q*100) + 99) // 100
    return v[max(0, idx-1)]
LLM_BOT = [1000 + 100*i for i in range(12)]
SEARCH  = [1000 + 100*i for i in range(12, 20)]
chk("服务 p95 精确（llm-bot = 2100）", svc.get("llm-bot", {}).get("p95") == near_rank(LLM_BOT, .95),
    f"{svc.get('llm-bot',{}).get('p95')} vs {near_rank(LLM_BOT,.95)}")
chk("服务 p95 精确（search-bot = 2900）", svc.get("search-bot", {}).get("p95") == near_rank(SEARCH, .95),
    f"{svc.get('search-bot',{}).get('p95')} vs {near_rank(SEARCH,.95)}")
LLM_DUR = [1000 + 100*i - 200 for i in range(20)]
kinds = bd("kind", "span")
chk("llm span p95 精确", kinds.get("llm", {}).get("p95") == near_rank(LLM_DUR, .95),
    f"{kinds.get('llm',{}).get('p95')} vs {near_rank(LLM_DUR,.95)}")

# ---------- 话题聚类（只聚 LLM 调用）----------
pat = get("/patterns?from=3h")
chk("话题只统计 LLM 调用（20 条，不含根 span）", pat["total"] == 20, pat["total"])
chk("话题未分类占比 0（不带“其他”假话题）",
    all(p["subtopic"] != "未分类" for p in pat["patterns"]),
    [(p["topic"], p["subtopic"], p["count"]) for p in pat["patterns"]])
chk("话题只出现一簇（同一 prompt）", len(pat["patterns"]) == 1, len(pat["patterns"]))

# ---------- 应用页（trace 口径）----------
apps = {r["key"]: r for r in get("/breakdown?from=3h&field=service&scope=trace")["rows"]}
chk("应用页请求数 = 12/8", apps.get("llm-bot",{}).get("count") == 12 and apps.get("search-bot",{}).get("count") == 8,
    {k: v.get("count") for k, v in apps.items()})
chk("应用页错误数 = 2/1", apps.get("llm-bot",{}).get("errors") == 2 and apps.get("search-bot",{}).get("errors") == 1,
    {k: v.get("errors") for k, v in apps.items()})

# ---------- 评分列表窗口 + 总数 ----------
sc = get("/evaluations/scores?from=3h&limit=500")
chk("评分列表返回窗口内 120 条", len(sc["scores"]) == 120, len(sc["scores"]))
chk("评分列表 total = 120", sc.get("total") == 120, sc.get("total"))

# ---------- 链路列表 ----------
tr = get("/traces?from=3h&limit=100")
chk("链路列表 total = 20", tr["total"] == 20, tr["total"])
rows = tr["traces"]
chk("链路列表返回 20 行", len(rows) == 20, len(rows))
chk("每条链路 span 数 = 3", all(r["span_count"] == 3 for r in rows), sorted({r["span_count"] for r in rows}))
chk("每条链路 token = 150", all(r["input_tokens"] + r["output_tokens"] == 150 for r in rows),
    sorted({r["input_tokens"] + r["output_tokens"] for r in rows}))
chk("错误链路标记正确（3 条 error）", sum(1 for r in rows if r["error_count"] > 0) == 3,
    sum(1 for r in rows if r["error_count"] > 0))
chk("链路耗时与造数一致", sorted(r["duration_ms"] for r in rows) == DURS,
    sorted(r["duration_ms"] for r in rows)[:5])
chk("列表成本合计 = 概览成本",
    abs(sum(r["cost_usd"] for r in rows) - ov["cost_usd"]) < 1e-6,
    (sum(r["cost_usd"] for r in rows), ov["cost_usd"]))

# ---------- 会话 ----------
ss = get("/sessions?from=3h&limit=50")
chk("会话数 = 5", ss["total"] == 5, ss["total"])
chk("每个会话 4 轮", all(x["turns"] == 4 for x in ss["sessions"]),
    [(x["session_id"], x["turns"]) for x in ss["sessions"]])
chk("会话链路合计 = 20", sum(x["traces"] for x in ss["sessions"]) == 20,
    sum(x["traces"] for x in ss["sessions"]))
chk("每个会话 token = 4×150（子 span 归到链路会话）",
    all(x["input_tokens"] == 400 and x["output_tokens"] == 200 for x in ss["sessions"]),
    [(x["session_id"], x["input_tokens"], x["output_tokens"]) for x in ss["sessions"]])
chk("会话错误数 = 3（子 span 报错也算）", sum(x["error_count"] for x in ss["sessions"]) == 3,
    [(x["session_id"], x["error_count"]) for x in ss["sessions"]])
chk("会话成本合计 = 概览成本",
    abs(sum(x["cost_usd"] for x in ss["sessions"]) - ov["cost_usd"]) < 1e-6,
    (sum(x["cost_usd"] for x in ss["sessions"]), ov["cost_usd"]))

# ---------- 评估 ----------
import time as _t
scores = []
for _ in range(40):
    scores = get("/evaluations/scores?from=3h&limit=500").get("scores") or []
    if len(scores) >= 120:
        break
    _t.sleep(2)
chk("评估分数条数 = 20×6 = 120", len(scores) == 120, len(scores))
by = collections.Counter(s["evaluator"] for s in scores)
chk("每个评估器 20 条", all(v == 20 for v in by.values()), dict(by))
passed = sum(1 for s in scores if s["label"] in ("ok",))
chk("确定性数据集应 100% 通过", passed == len(scores), f"{passed}/{len(scores)}")
# 归因列
chk("评估带归因（service/model/prompt_version）",
    all(s["service"] and s["model"] and s["prompt_version"] for s in scores),
    scores[0] if scores else None)

# ---------- 业务系统（service.namespace）与 (system, app) 复合键 ----------
# 参数一律用系统 id（sys_xxx），中文名只用于展示。
SYS = {x["name"]: x["id"] for x in get("/systems")["systems"]}
PAY_ID, CARD_ID = SYS.get("S支付平台", ""), SYS.get("S动卡空间", "")
pay = get(f"/traces?from=6h&limit=1&system={PAY_ID}")["total"]
card = get(f"/traces?from=6h&limit=1&system={CARD_ID}")["total"]
chk("系统过滤：S支付平台 = 12", pay == 12, pay)
chk("系统过滤：S动卡空间 = 8", card == 8, card)
chk("两个系统之和 = 20", pay + card == 20, f"{pay}+{card}")
apps_all = get("/applications?from=6h")["applications"]
chk("应用按 (系统, 应用) 分行",
    sorted((a.get("system") or "", a["app"]) for a in apps_all) == sorted([(CARD_ID, "search-bot"), (PAY_ID, "llm-bot")]),
    [(a.get("system"), a["app"]) for a in apps_all])
pay_apps = get(f"/applications?from=6h&system={PAY_ID}")["applications"]
chk("按系统过滤应用清单只含该系统的应用",
    len(pay_apps) == 1 and pay_apps[0]["requests"] == 12, pay_apps)
# system=- 是“未归属”哨兵：本次数据都带系统，应为 0
unknown = get("/traces?from=6h&limit=1&system=-")["total"]
chk("system=- 只匹配未归属数据（此处 0）", unknown == 0, unknown)
facet_sys = {f["field"]: f for f in get("/facets?from=6h&scope=trace")["facets"]}.get("system")
chk("分面含系统且 12/8",
    facet_sys is not None and {i["value"]: i["count"] for i in facet_sys["items"]} == {PAY_ID: 12, CARD_ID: 8},
    facet_sys)

bad = [n for n, ok in res if not ok]
print(f"\n{len(res)-len(bad)}/{len(res)} passed" + ("" if not bad else "\nFAILED: " + ", ".join(bad)))
sys.exit(1 if bad else 0)
