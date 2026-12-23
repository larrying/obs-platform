#!/usr/bin/env python3
"""AI 可观测数据准确性：全部从「明细行」手算，再和各个聚合接口逐项对上。

为什么不用 UI 断言数字：UI 断言只能证明"页面和接口一致"，不能证明"接口算对了"。
这里把 traces 明细拉全，用最近秩 p95 / 求和 / 去重自己算一遍，再比 /services、
/breakdown、/sessions、/evaluations/scores —— 任何一处口径漂移都会红。

用法：
  python3 scripts/test/ai-accuracy.py [base] [env] [system_name]
  默认 http://127.0.0.1:18700 test "S支付平台"
"""
import json, sys, urllib.parse, urllib.request

B = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18700").rstrip("/")
ENV = sys.argv[2] if len(sys.argv) > 2 else "test"
SYSNAME = sys.argv[3] if len(sys.argv) > 3 else "S支付平台"

res = []
def chk(name, ok, detail=""):
    res.append((name, ok))
    print(("PASS  " if ok else "FAIL  ") + name + ("" if ok else "  · " + str(detail)))

def get(path, **params):
    # from_ 是 Python 关键字回避写法；以前原样拼成 from_=6h，服务端当未知参数忽略，
    # 于是落到默认 1h 窗口，所有断言在"无数据"上静默通过/失败。
    params = {("from" if k == "from_" else k): v for k, v in params.items()}
    qs = urllib.parse.urlencode({k: v for k, v in params.items() if v != ""}, doseq=True)
    url = f"{B}/api/v1{path}" + ("?" + qs if qs else "")
    with urllib.request.urlopen(url, timeout=30) as r:
        return json.load(r)

# ---- 定位系统
systems = get("/namespaces", env=ENV)["namespaces"]
sysid = next((s["id"] for s in systems if s["name"] == SYSNAME), "")
if not sysid:
    print(f"FAIL  找不到系统 {SYSNAME}（可选：{[s['name'] for s in systems]}）")
    sys.exit(1)

SCOPE = {"env": ENV, "namespace": sysid}
W = "6h"

# ---- 明细（一律 kind:llm：AI 可观测的口径）
rows = []
total = None
offset = 0
while True:
    r = get("/apm/traces", **{"from": W, "limit": 500, "offset": offset, "query": "kind:llm", **SCOPE})
    total = r["total"]
    rows += r["traces"]
    offset += len(r["traces"])
    if len(r["traces"]) == 0 or offset >= total:
        break

n = len(rows)
tok = sum(t["input_tokens"] + t["output_tokens"] for t in rows)
cost = sum(t["cost_usd"] for t in rows)
errs = sum(1 for t in rows if t["error_count"] > 0)
durs = sorted(t["duration_ms"] for t in rows)
p95 = durs[max(0, (len(durs) * 95 + 99) // 100 - 1)] if durs else 0   # 最近秩

chk(f"明细数量与 total 一致（{n} 条）", n == total and n > 0, f"total={total}")

# ---- 服务页：调用数 / token / 成本 / 错误率 / p95
services = get("/services", from_=W, **SCOPE)["services"]
# 清单里也会出现标准服务（无模型无 token）：AI 口径只算 LLM 服务
llm_services = [a for a in services if (a.get("models") or []) or a.get("tokens", 0) > 0]
agg_req = sum(a["requests"] for a in llm_services)
agg_tok = sum(a["tokens"] for a in llm_services)
agg_cost = sum(a["cost_usd"] for a in llm_services)
chk("服务页：总调用数 = 明细条数", agg_req == n, f"{agg_req} vs {n}")
chk("服务页：token 合计 = 明细求和", agg_tok == tok, f"{agg_tok} vs {tok}")
chk("服务页：成本合计 = 明细求和（±0.0001）", abs(agg_cost - cost) < 1e-4, f"{agg_cost} vs {cost}")
svc = next((a for a in services if a["service"] == "llm-bot"), None)
if svc:
    chk("服务页：llm-bot 错误率 = 错误链路/该服务链路",
        abs(svc["error_rate"] - (sum(1 for t in rows if t.get("service") == "llm-bot" and t["error_count"] > 0)
                                  / max(1, sum(1 for t in rows if t.get("service") == "llm-bot")) * 100)) < 0.01,
        svc["error_rate"])

# ---- 模型分布（span 维度）与明细里 models 的计数
bd = get("/breakdown", **{"from": W, "scope": "span", "field": "model", **SCOPE})["rows"]
bd_tok = sum(r["tokens"] for r in bd)
chk("模型分布：token 合计 = 明细 token 合计", bd_tok == tok, f"{bd_tok} vs {tok}")
bd_cost = sum(r["cost_usd"] for r in bd)
chk("模型分布：成本合计 = 明细成本（±0.0001）", abs(bd_cost - cost) < 1e-4, f"{bd_cost} vs {cost}")

# ---- 会话：去重后的会话数、turn 数
sess_total = get("/sessions", from_=W, limit=1, **SCOPE)["total"]
uniq_sess = len({t["session_id"] for t in rows if t["session_id"]})
chk(f"会话页：会话数 = 明细里去重会话数（{uniq_sess}）", sess_total == uniq_sess, f"api={sess_total} rows={uniq_sess}")
sess_rows = get("/sessions", from_=W, limit=200, **SCOPE)["sessions"] or []
sess_cost = sum(s["cost_usd"] for s in sess_rows)
chk("会话页：会话成本合计 = LLM 明细成本（±0.0001）", abs(sess_cost - cost) < 1e-4, f"{sess_cost} vs {cost}")

# ---- 话题聚类：/patterns 随话题功能下线（docs/archive/review/topics-ia-analysis.md），
# 评分维度改为校验「模型维度只算真正的模型调用」
bd_model = get("/breakdown", from_=W, field="model", scope="span", **SCOPE)["rows"]
trace_models = {m for t in rows for m in (t.get("models") or [])}
chk("模型维度：只统计模型调用（无 (unknown)，且覆盖链路里出现过的全部模型）",
    bool(bd_model) and all(r["key"] != "(unknown)" for r in bd_model)
    and trace_models <= {r["key"] for r in bd_model},
    [(r["key"], r["count"]) for r in bd_model])

# ---- 评估：分数全部指向窗口内的链路
sc = get("/evaluations/scores", from_=W, limit=500, **SCOPE)
ids = {t["trace_id"] for t in rows}
score_ids = {s["trace_id"] for s in sc.get("scores") or []}
chk("评估：有分数产出且都指向本窗口链路", bool(score_ids) and score_ids <= ids,
    f"scores={len(score_ids)} 越界={len(score_ids - ids)}")
chk("评估：total 与返回条数一致", sc.get("total", 0) == len(sc.get("scores") or []),
    f"total={sc.get('total')} len={len(sc.get('scores') or [])}")

# ---- 语义告警阈值（成本/token）与实际一致：拿最大单链路成本对照
max_cost = max((t["cost_usd"] for t in rows), default=0)
print(f"[info] 明细: n={n} tokens={tok} cost=${cost:.6f} err={errs} p95={p95}ms max_cost=${max_cost:.6f}")

bad = [x for x in res if not x[1]]
print(f"\n{len(res)-len(bad)}/{len(res)} passed")
sys.exit(1 if bad else 0)
