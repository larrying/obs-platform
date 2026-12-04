#!/usr/bin/env bash
set -uo pipefail
cd "$(dirname "$0")/../.."
OUT=/tmp/loop10h; mkdir -p "$OUT"; LOG=$OUT/cycle.log
B=${B:-http://127.0.0.1:18700}
say() { echo "[$(date '+%F %T')] $*" >> "$LOG"; }
say "=== cycle start ==="
curl -s --noproxy '*' -o /dev/null -w "healthz %{http_code} %{time_total}s\n" "$B/healthz" >> "$LOG" 2>&1
python3 - >> "$LOG" 2>&1 <<'PY'
import json,urllib.request,time
B="http://127.0.0.1:18700"
def get(p,t=25):
    with urllib.request.urlopen(B+"/api/v1"+p,timeout=t) as r: return json.load(r)
def timed(p):
    t=time.time()
    try: return round((time.time()-t)*1000), get(p)
    except Exception as e: return -1, {"err":str(e)[:60]}
ps=["/traces?from=6h&limit=50","/facets?from=6h&scope=trace","/breakdown?from=6h&field=model",
    "/analytics?from=6h","/applications?from=6h","/platform/cost?from=6h","/evaluations/scores?from=6h&limit=100",
    "/sessions?from=6h&limit=50","/patterns?from=6h","/prompts?from=6h","/topology?from=6h","/errors/top?from=6h",
    "/evaluations?from=6h","/overview?from=6h","/series?from=6h&scope=trace"]
print("--- api perf ---")
slow=[]
for p in ps:
    ms,d=timed(p)
    n=""
    if isinstance(d,dict):
        for k in ("total","traces","rows","sessions","applications","points","errors","stats"):
            v=d.get(k)
            if isinstance(v,list): n=f"{k}={len(v)}"; break
            if isinstance(v,(int,float)): n=f"{k}={v}"; break
    print(f"  {ms:>5}ms  {p}  {n}")
    if ms>800 or ms<0: slow.append(p)
print("SLOW:", ",".join(slow) if slow else "none")
# sanity
bad=[]
try:
    tr=get("/traces?from=6h&limit=200")["traces"]
    if not tr: bad.append("no traces in 6h window")
    else:
        if sum(t["input_tokens"]+t["output_tokens"] for t in tr)==0: bad.append("tokens all zero")
        if any(t["span_count"]<=0 for t in tr): bad.append("span_count<=0")
        apps=get("/applications?from=6h").get("applications") or []
        if any(a["requests"]<=0 for a in apps): bad.append("app requests<=0")
        c=get("/platform/cost?from=6h")
        s=sum(x["cost_usd"] for x in (c.get("by_model") or []))
        if abs(s-c.get("total_cost_usd",0))>1e-6: bad.append(f"cost mismatch by_model={s:.6f} total={c.get('total_cost_usd')}")
        sc=get("/evaluations/scores?from=6h&limit=200")
        if (sc.get("total") or 0)==0: bad.append("no eval scores")
        elif any(not x.get("app") and not x.get("service") for x in sc["scores"]): bad.append("score missing attribution")
except Exception as e:
    bad.append("sanity exception "+str(e)[:80])
print("SANITY:", "OK" if not bad else "FAIL "+"; ".join(bad))
try:
    st=get("/platform/storage")
    print("storage:", st.get("driver"), "lag_ms", st.get("rollup_lag_ms"), "bytes", st.get("total_bytes"))
    for w in (st.get("warnings") or []): print("WARN", w)
except Exception as e: print("storage err", e)
PY
say "=== cycle end ==="
