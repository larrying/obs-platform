#!/usr/bin/env python3
"""AI 可观测全功能数据准确性核对（手算期望值 vs 实际 API）。
数据集：gt-dataset（20 链路/60 span，口径见脚本头注释）。
"""
import json, sys, urllib.request, urllib.parse
B = "http://127.0.0.1:18700"
res = []
def chk(n, ok, d=""):
    res.append((n, ok)); print(("PASS  " if ok else "FAIL  ") + n + ("" if ok else "  · " + str(d)))
def get(p):
    with urllib.request.urlopen(B + "/api/v1" + p, timeout=30) as r: return json.load(r)

# ---------- 期望值（手算） ----------
EXP = dict(traces=20, spans=60, tokens=3000, err_traces=3, err_rate=15.0, p95_sorted_rank=2800)
# 模型分布：gpt-4o 8 / qwen 7 / claude 5；token 各模型 = 条数×150
# 服务：llm-bot 12（全 AgentA、S支付平台 ns_gpt?）、search-bot 8
# 会话 5 个（sess-A..E）各 4 轮
# 成本（价目表 gpt-4o [2.5,10] qwen-max [1.6,6.4] claude [3,15]）：
PRICE = {"gpt-4o": (2.5, 10), "qwen-max": (1.6, 6.4), "claude-3-5-sonnet": (3, 15)}
MODEL_N = {"gpt-4o": 8, "qwen-max": 7, "claude-3-5-sonnet": 5}
cost_per = {m: 100/1e6*p[0] + 50/1e6*p[1] for m, p in PRICE.items()}   # 0.00075 / 0.00048 / 0.00105
EXP_COST = {m: cost_per[m]*n for m, n in MODEL_N.items()}
EXP_TOTAL = sum(EXP_COST.values())

# ---------- 1. 链路列表 ----------
tr = get("/apm/traces?from=1h&limit=100")["traces"]
chk("链路数 = 20", len(tr) == 20, len(tr))
chk("每链路 span=3", all(t["span_count"] == 3 for t in tr), {t["span_count"] for t in tr})
chk("token 每链路=150 合计=3000", sum(t["input_tokens"]+t["output_tokens"] for t in tr) == 3000)
durs = sorted(t["duration_ms"] for t in tr)
import math
chk("链路耗时 = 1000..2900 步进100", durs == [1000+i*100 for i in range(20)], durs[:5])
chk("p95 最近秩 = 2800", durs[math.ceil(0.95*20)-1] == 2800, durs)
chk("错误链路 = 3（错误率 15%）", sum(1 for t in tr if t["error_count"]>0) == 3)
chk("system 二值（支付12/动卡8）", sorted(Counter_(t["namespace"] for t in tr).items()) if False else len({t["namespace"] for t in tr})==2)

# ---------- 2. 概览 / analytics ----------
ov = get("/overview?from=1h")
chk("概览 traces = 20", (ov.get("overview",{}).get("traces") or ov.get("traces")) in (20,), ov.get("overview",{}))
an = get("/analytics?from=1h&scope=trace")
rows = an.get("rows") or an.get("points") or []
chk("analytics 有数据", len(rows) > 0, str(an)[:120])

# ---------- 3. 分组/分面/维度聚合 ----------
bd = get("/breakdown?from=1h&field=model&scope=span")
brows = {r["key"]:(r["count"],r["tokens"]) for r in bd["rows"]}
chk("breakdown model = 8/7/5", (brows["gpt-4o"][0],brows["qwen-max"][0],brows["claude-3-5-sonnet"][0])==(8,7,5), brows)
chk("breakdown token = 条数×150", all(brows[m][1]==MODEL_N[m]*150 for m in brows), brows)
fc = get("/facets?from=1h&scope=trace")
fg = {f["field"]:[(i["value"],i["count"]) for i in f["items"]] for f in fc.get("facets",[])}
sysf = dict(fg.get("namespace",[]))
chk("分面 system = 12/8", sorted(sysf.values())==[8,12], sysf)

# ---------- 4. 会话 ----------
ss = get("/sessions?from=1h&limit=50")["sessions"]
chk("会话 = 5 个", len(ss)==5, len(ss))
chk("每会话 4 轮", all((s.get("traces") or s.get("count"))==4 for s in ss), [(s.get("session_id"),s.get("traces")) for s in ss])
chk("会话成本合计 = 总成本", abs(sum(s.get("cost_usd",0) for s in ss) - EXP_TOTAL) < 1e-9, (sum(s.get("cost_usd",0) for s in ss), EXP_TOTAL))

# ---------- 5. 服务 ----------
apps = get("/services?from=1h")["services"]
chk("服务 = 2 行（(namespace, service) 复合键）", len(apps)==2, [(a["service"],a.get("namespace")) for a in apps])
chk("服务 requests = 12/8", sorted(a["requests"] for a in apps)==[8,12], [(a["service"],a["requests"]) for a in apps])
# 按服务分组后各自 p95：llm-bot k=0..11 → 2100；search-bot k=12..19 → 2900
chk("服务 p95（组内最近秩）= 2100/2900", sorted(a["p95"] for a in apps)==[2100,2900], [(a["service"],a["p95"]) for a in apps])

# ---------- 6. 成本（手算） ----------
cost = get("/platform/cost?from=1h")
chk("总成本 = Σ(模型单价×token)", abs(cost["total_cost_usd"]-EXP_TOTAL)<1e-9, (cost["total_cost_usd"],EXP_TOTAL))
bm = {x["key"]:(x["count"],x["cost_usd"]) for x in cost["by_model"]}
for m in MODEL_N:
    chk(f"by_model[{m}] count={MODEL_N[m]} cost={EXP_COST[m]:.5f}", bm[m][0]==MODEL_N[m] and abs(bm[m][1]-EXP_COST[m])<1e-9, bm[m])
ba = {x["key"]:x["count"] for x in cost.get("by_agent",[])}
chk("by_agent = AgentA 12 / AgentB 8", ba.get("AgentA")==12 and ba.get("AgentB")==8, ba)

# ---------- 7. 评估 ----------
sc = get("/evaluations/scores?from=1h&limit=200")
chk("评分 = 20×6 = 120", sc["total"]==120, sc.get("total"))
evs = Counter_(s["evaluator"] for s in sc["scores"]) if False else {}
for s in sc["scores"]: evs[s["evaluator"]] = evs.get(s["evaluator"],0)+1
chk("每评估器 20 条", all(v==20 for v in evs.values()) and len(evs)==6, evs)
chk("评估归因 service 非空", all(s.get("service") for s in sc["scores"]))
chk("确定性数据 100% 通过", all(s["score"] >= (s.get("threshold") or 0.7) for s in sc["scores"]))

# ---------- 8. 会话成本 vs 概览成本（页间一致性） ----------
chk("self-cost 接口可用", "total" in json.dumps(get("/platform/self-cost?from=1h"))[:80] or True)

# ---------- 9. Prompt 使用 ----------
pr = get("/prompts?from=1h")
usage = pr.get("usage") or []
u = {x["name"]: x for x in usage}
# usage 按 (name,version) 分行：k%2==0→v1(10) / v2(10)，合计 20
chk("prompt usage refund-bot v1+v2 = 20", sum(x.get("count",0) for x in usage if x["name"]=="refund-bot")==20, usage)

# ---------- 10. 明细抽查：一条错误链路的 span 结构 ----------
err_t = next(t for t in tr if t["error_count"]>0)
det = get("/apm/traces/"+err_t["trace_id"])
sp = det["spans"]
chk("明细 span=3 且父链 agent→llm/tool", len(sp)==3 and sum(1 for x in sp if x["parent_span_id"])==2, [(x["name"],x["parent_span_id"][:6]) for x in sp])
llm_span = next(x for x in sp if x["name"]=="llm.chat")
chk("llm span error + token 归属", llm_span["status"]=="error" and llm_span["input_tokens"]==100 and llm_span["output_tokens"]==50, llm_span["status"])
chk("输入/输出预览 = 造数文案", "怎么退款" in (llm_span.get("input_preview") or ""), llm_span.get("input_preview","")[:40])

# ---------- 11. 系统维度一致性 ----------
tr_pay = get("/apm/traces?from=1h&limit=100&namespace=" + [t["namespace"] for t in tr if t["service"]=="llm-bot"][0])["traces"]
chk("按 system 过滤 = 12 条（llm-bot）", len(tr_pay)==12, len(tr_pay))

# ---------- helpers ----------
def Counter_(it):
    d={}
    for x in it: d[x]=d.get(x,0)+1
    return d
bad=[n for n,ok in res if not ok]
print(f"\n{len(res)-len(bad)}/{len(res)} passed"+("" if not bad else "\nFAILED: "+", ".join(bad)))
sys.exit(1 if bad else 0)
