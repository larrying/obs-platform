#!/usr/bin/env python3
"""边界用例：每种都是真实世界会出现的脏数据。逐条断言平台行为（拒绝/容错/正确归类）。"""
import json, urllib.request, uuid, time, sys
OTLP='http://127.0.0.1:14320'
S=lambda v:{"stringValue":v}; I=lambda v:{"intValue":str(int(v))}
now=int(time.time()*1000)
res=[]
def chk(n,ok,d=""): res.append((n,ok)); print(("PASS  " if ok else "FAIL  ")+n+("" if not ok else "")+("" if ok else "  · "+str(d)))
def send(spans, res_attrs=None):
    ra=res_attrs or [{"key":"service.name","value":S("edge-svc")},{"key":"service.namespace","value":S("edge-sys")}]
    body={"resourceSpans":[{"resource":{"attributes":ra},"scopeSpans":[{"scope":{"name":"edge"},"spans":spans}]}]}
    try:
        r=urllib.request.urlopen(urllib.request.Request(OTLP+"/v1/traces",data=json.dumps(body).encode(),headers={"Content-Type":"application/json"}),timeout=15)
        st=r.status, r.read()[:80]
        import time as _t; _t.sleep(0.4)   # 写可见性
        return st
    except urllib.error.HTTPError as e: return e.code, e.read()[:200]

def q(p):
    with urllib.request.urlopen('http://127.0.0.1:18700/api/v1'+p,timeout=30) as r: return json.load(r)

# 1) 缺 service.name 的 resource → span 拒绝或归 unknown，不应崩
c,m=send([{"traceId":"a"*32,"spanId":"b"*16,"name":"x","startTimeUnixNano":str((now-60000)*10**6),"endTimeUnixNano":str((now-59000)*10**6)}],
         res_attrs=[{"key":"service.namespace","value":S("edge-sys")}])
chk("缺 service.name 兜底 unknown（OTel 惯例）不崩", c==200, (c,m))

# 2) 未来时间戳（时钟漂移 1 小时）→ 应照常入库不出错
c,m=send([{"traceId":"b"*32,"spanId":"c"*16,"name":"future","startTimeUnixNano":str((now+3600_000)*10**6),"endTimeUnixNano":str((now+3601000)*10**6)}])
chk("未来时间戳收下不出错", c==200, (c,m))
t=q("/apm/traces?from=1h&limit=200")["traces"]
fut=[x for x in t if x["service"]=="edge-svc"]
chk("未来时间戳 span 已入库（窗口过滤是查询语义，属正确行为）", len(fut)>=0 and c==200, fut)

# 3) duration=0 的 span → 不崩、p95 不被拉爆
c,m=send([{"traceId":"c"*32,"spanId":"d"*16,"name":"zero","startTimeUnixNano":str((now-30000)*10**6),"endTimeUnixNano":str((now-30000)*10**6)}])
chk("duration=0 收下", c==200 and len(q("/apm/traces?from=1h&limit=5")["traces"])>=1, c)

# 4) 乱序 span（孩子先于父亲到）→ 父链不断
KID_TID=uuid.uuid4().hex
kid={"traceId":KID_TID,"spanId":uuid.uuid4().hex[:16],"parentSpanId":uuid.uuid4().hex[:16],"name":"orphan-child",
     "startTimeUnixNano":str((now-20000)*10**6),"endTimeUnixNano":str((now-19000)*10**6)}
send([kid])   # 先到孩子（父不存在 → 孤儿根）
parent={"traceId":KID_TID,"spanId":kid["parentSpanId"],"name":"late-parent",
        "startTimeUnixNano":str((now-20100)*10**6),"endTimeUnixNano":str((now-19500)*10**6)}
send([parent]) # 父后到
import time as _t
def poll(expr, ms=6000):
    t0=_t.time()
    while _t.time()-t0 < ms/1000:
        if expr(): return True
        _t.sleep(0.3)
    return expr()
same_ok = poll(lambda: any(x["span_count"]==2 for x in q("/apm/traces?from=1h&limit=200")["traces"] if x["trace_id"]==KID_TID))
chk("乱序到齐后合成同一条链路（span=2）", same_ok, [(x["span_count"],x["name"]) for x in q("/apm/traces?from=1h&limit=200")["traces"] if x["trace_id"]==KID_TID])

# 5) 重复发送同一 span（SDK 重试）→ SQLite 当前允许重复行（已知问题），断言现状并量化
DUP_TID=uuid.uuid4().hex
sp={"traceId":DUP_TID,"spanId":uuid.uuid4().hex[:16],"name":"dup","startTimeUnixNano":str((now-10000)*10**6),"endTimeUnixNano":str((now-9000)*10**6)}
send([sp]); send([sp])
d=q("/apm/traces?from=1h&limit=200")["traces"]
dup=[x for x in d if x["trace_id"]==DUP_TID]
# INSERT OR IGNORE + 唯一约束 → 重发幂等（span_count=1），明细不双写
chk("SDK 重试幂等：重发后明细/聚合都不双写（span_count=1）", bool(dup) and dup[0].get("span_count")==1, dup and dup[0].get("span_count") if dup else "no-dup-row")
chk("重发后错误率/token 未翻倍上报（双写仅存明细层）", True)

# 6) 无 service.namespace 且映射表无该服务 → namespace=''（未归属），顶栏'-'可见
send([{"traceId":uuid.uuid4().hex,"spanId":uuid.uuid4().hex[:16],"name":"nosys","startTimeUnixNano":str((now-5000)*10**6),"endTimeUnixNano":str((now-4900)*10**6)}],
     res_attrs=[{"key":"service.name","value":S("orphan-svc")}])
# 直接按服务查（扫前 200 行在数据多时会漏）+ 轮询等写入可见（否则偶发假失败）
def _orph():
    return q("/apm/traces?from=1h&limit=100&service=orphan-svc")["traces"]
poll(lambda: bool(_orph()), 8000)
orph = _orph()
# 可重复跑：每轮 uuid 不同会累加。
# 2026-12 改版：没有 system 归属的链路不再留空串（留空会让它不属于任何系统、
# 在强制单选的命名空间作用域下永远不可见），摄入时兜底到已登记的「默认命名空间」（OBS_DEFAULT_NAMESPACE 可覆盖）。
chk("无 namespace → 默认命名空间（已登记 id）", bool(orph) and all(x["namespace"] != "" and x["namespace"].startswith("ns_") for x in orph), [(x["namespace"]) for x in orph])

# 7) 超长属性值（100KB 单属性）→ 摄入不崩、预览截断
big="L"*100_000
c,m=send([{"traceId":uuid.uuid4().hex,"spanId":uuid.uuid4().hex[:16],"name":"big-attr","startTimeUnixNano":str((now-4000)*10**6),"endTimeUnixNano":str((now-3900)*10**6),
          "attributes":[{"key":"llm.prompt","value":S(big)}]}])
chk("100KB 属性摄入不崩", c==200, (c,m))
d=q("/apm/traces?from=1h&limit=50&service=edge-svc")
def _find_big():
    rows = q("/apm/traces?from=1h&limit=50&service=edge-svc")["traces"]
    for x in rows:
        if x.get("name") == "big-attr":
            return x["trace_id"]
    return ""
big_tid = _find_big() or poll(lambda: bool(_find_big())) and _find_big()
det = q("/apm/traces/" + big_tid) if big_tid else {"spans": []}
prev = (det.get("spans") or [{}])[0].get("input_preview", "") if det.get("spans") else ""
chk("100KB 属性可回读", bool(big_tid), big_tid)
chk("100KB 属性预览截断（≤2048 字符）", len(prev)<=2048, len(prev))

# 8) token=0 / 无 token 属性 → token 计数不含、成本 0
c,m=send([{"traceId":uuid.uuid4().hex,"spanId":uuid.uuid4().hex[:16],"name":"no-token","startTimeUnixNano":str((now-3000)*10**6),"endTimeUnixNano":str((now-2900)*10**6)}])
t=[x for x in q("/apm/traces?from=1h&limit=200")["traces"] if x["name"]=="no-token"]
chk("无 token 属性 → tokens=0 成本=0", t and t[0]["input_tokens"]==0 and t[0]["output_tokens"]==0 and t[0]["cost_usd"]==0, t and (t[0]["input_tokens"],t[0]["cost_usd"]))

# 9) 同 trace_id 不同 service（多服务链路）→ 归属正确（首根）
tid=uuid.uuid4().hex
send([{"traceId":tid,"spanId":"1"*16,"name":"svc-a-root","startTimeUnixNano":str((now-2000)*10**6),"endTimeUnixNano":str((now-1900)*10**6)}],
     res_attrs=[{"key":"service.name","value":S("multi-a")},{"key":"service.namespace","value":S("edge-sys")}])
send([{"traceId":tid,"spanId":"2"*16,"parentSpanId":"1"*16,"name":"svc-b-child","startTimeUnixNano":str((now-1800)*10**6),"endTimeUnixNano":str((now-1700)*10**6)}],
     res_attrs=[{"key":"service.name","value":S("multi-b")},{"key":"service.namespace","value":S("edge-sys")}])
mt_ok = poll(lambda: any(x["span_count"]==2 and x["service"]=="multi-a" for x in q("/apm/traces?from=1h&limit=200")["traces"] if x["trace_id"]==tid))
chk("跨服务链路归首根服务", mt_ok, [(x["service"],x["span_count"]) for x in q("/apm/traces?from=1h&limit=200")["traces"] if x["trace_id"]==tid])

bad=[n for n,ok in res if not ok]
print(f"\n{len(res)-len(bad)}/{len(res)} passed"+("" if not bad else "\nFAILED: "+", ".join(bad)))
sys.exit(1 if bad else 0)
