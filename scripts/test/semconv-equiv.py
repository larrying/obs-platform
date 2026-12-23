#!/usr/bin/env python3
"""三种属性方言的等价性断言：同一份语义数据 → 平台数字必须一致。

前置：python3 scripts/demo/gt-semconv.py <otlp> gen_ai gen_ai
      python3 scripts/demo/gt-semconv.py <otlp> phoenix phoenix
      python3 scripts/demo/gt-semconv.py <otlp> langfuse langfuse
"""
import json, sys, urllib.request

B = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18700").rstrip("/")
res = []
def chk(n, ok, d=""):
    res.append((n, ok)); print(("PASS  " if ok else "FAIL  ") + n + ("" if ok else "  · " + str(d)))

def get(p):
    with urllib.request.urlopen(B + "/api/v1" + p, timeout=30) as r:
        return json.load(r)

def stats(profile):
    svc = "sem-" + profile
    rows = get(f"/breakdown?from=1h&field=model&scope=span&query={urllib.parse.quote('service:' + svc)}")["rows"]
    models = {r["key"]: (r["count"], r["tokens"]) for r in rows}
    tr = get(f"/apm/traces?from=1h&limit=100&service={svc}")["traces"]
    return {
        "traces": len(tr),
        "errors": sum(1 for t in tr if t["error_count"] > 0),
        "tokens": sum(t["input_tokens"] + t["output_tokens"] for t in tr),
        "p95": max((t["duration_ms"] for t in tr), default=0),
        "sessions": len({t["session_id"] for t in tr if t["session_id"]}),
        "models": models,
    }

import urllib.parse
base = stats("gen_ai")
chk("gen_ai 基线有数据（6 条链路）", base["traces"] == 6, base)
for p in ("phoenix", "langfuse"):
    s = stats(p)
    chk(f"{p} 链路数 = 6", s["traces"] == 6, s)
    chk(f"{p} 错误链路数 = 2（level=ERROR/status=error 对齐）", s["errors"] == 2, s)
    chk(f"{p} token 合计 = 900", s["tokens"] == 900, s)
    chk(f"{p} p95（取最大 2000ms）= 2000", s["p95"] == 2000, s)
    chk(f"{p} 会话数 = 3", s["sessions"] == 3, s)
    chk(f"{p} 模型分布与 gen_ai 一致", s["models"] == base["models"], {"got": s["models"], "want": base["models"]})

bad = [n for n, ok in res if not ok]
print(f"\n{len(res)-len(bad)}/{len(res)} passed" + ("" if not bad else "\nFAILED: " + ", ".join(bad)))
sys.exit(1 if bad else 0)
