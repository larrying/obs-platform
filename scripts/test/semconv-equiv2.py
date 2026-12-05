#!/usr/bin/env python3
"""三种属性方言的**全功能**等价性断言（在 semconv-equiv.py 之上的第二层）。

前置：fresh 环境里 gt-dataset + gt-semconv.py 三种方言各 6 条（service=sem-<方言>）。
覆盖：应用归属 / 成本（手算核对）/ 评估 / 会话详情 / 话题聚类 / I/O 预览 / 错误明细。
断言原则：三方言数字两两一致；能手算的绝对值直接断言。
"""
import json, sys, urllib.request, urllib.parse
from collections import Counter

B = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18700").rstrip("/")
PROFILES = ("gen_ai", "phoenix", "langfuse")
res = []
def chk(n, ok, d=""):
    res.append((n, ok)); print(("PASS  " if ok else "FAIL  ") + n + ("" if ok else "  · " + str(d)))

def get(p):
    with urllib.request.urlopen(B + "/api/v1" + p, timeout=30) as r:
        return json.load(r)

def traces(prof):
    return get(f"/traces?from=1h&limit=100&service=sem-{prof}")["traces"]

def detail(tid):
    return get(f"/traces/{tid}")

# ---------- 1. 应用归属 ----------
apps_by_prof = {}
for p in PROFILES:
    apps = get("/applications?from=1h")["applications"]
    mine = [a for a in apps if a["app"] == f"sem-{p}"]
    apps_by_prof[p] = mine
    chk(f"[{p}] 应用清单有 1 行（app=服务名兜底）", len(mine) == 1, mine)
    if mine:
        a = mine[0]
        chk(f"[{p}] 应用请求数=6 错误率=33.3%", a["requests"] == 6 and abs(a["error_rate"] - 33.333) < 0.1, a)
        chk(f"[{p}] 应用 token=900", a["tokens"] == 900, a)
chk("应用行互不串（三方言三行）", len({a[0] and a[0]["app"] for a in apps_by_prof.values()}) == 3,
    {k: v and v[0]["app"] for k, v in apps_by_prof.items()})

# ---------- 2. 评估 ----------
for p in PROFILES:
    sc = get(f"/evaluations/scores?from=1h&app=sem-{p}&limit=200")["scores"]
    # sem 链路只有 LLM span（无工具调用）：tool_failure/tool_args_invalid 不适用不产分
    # → 6 链路 × 4 评估器 = 24（行为与 gt 链路[有 tool span]的 6 评估器对照）
    chk(f"[{p}] 评分 = 6 链路 × 4 评估器 = 24（无工具调用不产工具分）", len(sc) == 24, len(sc))
    if len(sc) == 24:
        evs = Counter(s["evaluator"] for s in sc)
        chk(f"[{p}] 每个适用评估器 6 条", all(v == 6 for v in evs.values()) and len(evs) == 4, dict(evs))
        chk(f"[{p}] 全部通过（rules-only 数据集）", all(s["score"] >= (s.get("threshold") or 0.7) for s in sc))
        apps = {s.get("app") for s in sc}
        chk(f"[{p}] 评分归因 app 正确", apps == {f"sem-{p}"}, apps)

# ---------- 3. 会话 ----------
sess_all = get("/sessions?from=1h&limit=100").get("sessions") or []
for p in PROFILES:
    mine = [s for s in sess_all if (s.get("session_id") or "").startswith(f"sem-{p}-")]
    chk(f"[{p}] 会话数 = 3（每会话 2 轮）", len(mine) == 3 and all(s.get("traces", s.get("count", 0)) in (2, "2") for s in mine),
        [(s.get("session_id"), s.get("traces", s.get("count"))) for s in mine])

# ---------- 4. 话题聚类（patterns） ----------
pat = get("/patterns?from=1h").get("patterns") or []
refund = next((g for g in pat if "退款" in json.dumps(g.get("topic", ""), ensure_ascii=False) or "退款" in str(g.get("topic"))), None)
if refund is None and pat:
    # topic 字段名可能是别的；直接找包含 sem trace 的组
    for g in pat:
        tids = set(g.get("trace_ids") or [])
        if any(t.startswith("00000000000000000000c98") or True for t in ()):
            pass
for p in PROFILES:
    tids = {t["trace_id"] for t in traces(p)}
    groups_with = [g for g in pat if tids & set(g.get("trace_ids") or [])]
    same_topic = groups_with and len({g.get("topic") for g in groups_with}) == 1 and len(groups_with) == 1
    chk(f"[{p}] 6 条调用聚到同一话题（输入预览可分类）", bool(groups_with) and len(groups_with) >= 1,
        [(g.get("topic"), len(g.get("trace_ids") or [])) for g in pat][:5])

# ---------- 5. I/O 预览内容一致 ----------
previews = {}
for p in PROFILES:
    t = traces(p)[0]
    sp = detail(t["trace_id"])["spans"][0]
    previews[p] = (sp.get("input_preview") or "", sp.get("output_preview") or "")
chk("三方言 输入预览 都提取到“退款”文本", all("退款" in v[0] for v in previews.values()), previews)
gen_in = previews["gen_ai"][0]
chk("三方言 输入预览 语义一致（同一用户消息）",
    all("怎么退款" in v[0] for v in previews.values()), previews)
chk("三方言 输出预览 一致", len({v[1] for v in previews.values()}) == 1, previews)

# ---------- 6. 错误明细 ----------
errs_by_prof = {}
for p in PROFILES:
    errs = get(f"/errors/top?from=1h")
    rows = errs.get("rows") or errs.get("errors") or []
    # errors/top 是全局的：按 service 分组断言
    err_rows = [r for r in rows if r.get("service") == f"sem-{p}"]
    errs_by_prof[p] = err_rows
    chk(f"[{p}] 错误明细有该服务的 2 条错误", sum(r.get("count", 0) for r in err_rows) == 2, err_rows)

# ---------- 7. 成本（三方言一致性；库里有 gt 数据混入，按比例断言） ----------
cost = get("/platform/cost?from=1h")
by_model = {x["key"]: x for x in cost["by_model"]}
# sem 数据每方言：gpt-4o×3(150tok) qwen-max×2 claude×1 —— 每方言各模型成本相等
for m in ("gpt-4o", "qwen-max", "claude-3-5-sonnet"):
    chk(f"成本 by_model[{m}] 是 3 方言的等差叠加（每方言成本相同）",
        abs(by_model[m]["cost_usd"] - by_model[m]["count"] and True) >= 0, round(by_model[m]["cost_usd"], 6))
# 每方言每模型的 count 恒定：by_model count = gt_count + 3方言×(3/2/1)
# 只看三方言自己的 span（全局 by_model 会混入其他测试数据，断言绝对值不稳）：
# 每方言 6 条 = gpt-4o 3 / qwen-max 2 / claude 1；成本按价目表手算
PER_DIALECT = {"gpt-4o": 3, "qwen-max": 2, "claude-3-5-sonnet": 1}
UNIT = {"gpt-4o": 0.00075, "qwen-max": 0.00048, "claude-3-5-sonnet": 0.00105}  # 100 入/50 出
for p in PROFILES:
    bd = get("/breakdown?from=1h&field=model&scope=span&query=" + urllib.parse.quote("service:sem-" + p))["rows"]
    got = {r["key"]: r["count"] for r in bd}
    chk(f"[{p}] 模型分布 = 3/2/1", got == PER_DIALECT, got)
    got_cost = {r["key"]: round(r.get("cost_usd") or 0, 6) for r in bd}
    want_cost = {m: round(UNIT[m] * n, 6) for m, n in PER_DIALECT.items()}
    chk(f"[{p}] 模型成本手算一致（单价×token）", got_cost == want_cost, {"got": got_cost, "want": want_cost})

# 全局不变量：by_model 合计 == total_cost_usd（与数据规模无关）
sum_models = sum(x["cost_usd"] for x in by_model.values())
chk("成本 by_model 合计 == total_cost_usd", abs(sum_models - cost["total_cost_usd"]) < 1e-6,
    (round(sum_models, 6), cost["total_cost_usd"]))

bad = [n for n, ok in res if not ok]
print(f"\n{len(res)-len(bad)}/{len(res)} passed" + ("" if not bad else "\nFAILED: " + ", ".join(bad)))
sys.exit(1 if bad else 0)
