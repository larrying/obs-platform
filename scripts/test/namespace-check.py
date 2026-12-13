#!/usr/bin/env python3
"""业务系统（system）专项验收：复合键分行 + 映射表兜底。

放在 run-all 的最后跑：它会额外灌 3 条链路（1 条映射表、2 条同名应用跨系统），
如果提前跑会把其它套件依赖的「20 条链路」打破。
"""
import json, random, sys, time, urllib.request, urllib.parse

B = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:18700").rstrip("/")
OTLP = (sys.argv[2] if len(sys.argv) > 2 else "http://127.0.0.1:14320").rstrip("/")
res = []


def chk(name, ok, detail=""):
    res.append((name, ok))
    print(("PASS  " if ok else "FAIL  ") + name + ("" if ok else "  · " + str(detail)))


def systems():
    return {x["name"]: x["id"] for x in get("/namespaces")["namespaces"]}


def get(path):
    with urllib.request.urlopen(B + "/api/v1" + urllib.parse.quote(path, safe="/?=&:%"), timeout=30) as r:
        return json.load(r)


def post(path, body):
    req = urllib.request.Request(B + "/api/v1" + path, data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"}, method="POST")
    with urllib.request.urlopen(req, timeout=30) as r:
        return json.load(r)


S = lambda v: {"stringValue": v}


def send(service, attrs, ml_app, tag):
    # trace_id 必须 32 hex、span_id 必须 16 hex 且不能全 0（否则 OTLP 直接拒）
    trace = "%032x" % random.getrandbits(128)
    span = {
        "traceId": trace, "spanId": "%016x" % random.getrandbits(64), "name": "agent.run",
        "kind": 1, "startTimeUnixNano": str(int(time.time() * 1e9)),
        "endTimeUnixNano": str(int(time.time() * 1e9) + 300000000),
        "attributes": [{"key": "ml_app", "value": S(ml_app)}],
    }
    body = {"resourceSpans": [{
        "resource": {"attributes": [{"key": "service.name", "value": S(service)}] +
                     [{"key": k, "value": S(v)} for k, v in attrs.items()]},
        "scopeSpans": [{"scope": {"name": "syscheck"}, "spans": [span]}]}]}
    req = urllib.request.Request(OTLP + "/v1/traces", data=json.dumps(body).encode(),
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=10) as r:
        return r.status, trace


# 每次运行用唯一名字：链路写进库后删不掉，固定名字会让上一次的数据混进来
RUN = str(int(time.time()))
LEGACY = "legacy-svc-" + RUN
SHARED = "shared-app-" + RUN

# 1) 映射表兜底：legacy 服务不报 service.namespace，靠平台映射补齐
post("/service-namespaces", {"service": LEGACY, "namespace": "S历史系统"})
code, tid = send(LEGACY, {}, "legacy-app", "legacy")
time.sleep(4)
row = get(f"/traces?from=15m&limit=50&query={urllib.parse.quote('trace:' + tid)}")["traces"]
chk("上报成功（legacy 服务）", code == 200, code)
sid = systems().get("S历史系统", "")
chk("映射表兜底：system 被补成 S历史系统", bool(row) and row[0].get("namespace") == sid,
    row[0].get("namespace") if row else "no trace")

# 2) 同名应用跨系统：两个系统各一条 shared-app，必须分行
send("pay-svc-" + RUN, {"service.namespace": "S支付平台"}, SHARED, "pay")
send("card-svc-" + RUN, {"service.namespace": "S动卡空间"}, SHARED, "card")
time.sleep(4)
apps = get("/applications?from=15m")["applications"]
shared = [a for a in apps if a["app"] == SHARED]
chk("同名应用跨系统拆成两行", len(shared) == 2, [(a.get("namespace"), a["app"], a["requests"]) for a in shared])
ids = systems()
chk("两行的系统各自正确",
    sorted(a.get("namespace") for a in shared) == sorted([ids.get("S支付平台"), ids.get("S动卡空间")]),
    [a.get("namespace") for a in shared])
pay_only = get("/applications?from=15m&namespace=" + urllib.parse.quote(ids.get("S支付平台", "")))["applications"]
chk("按系统过滤后只剩该系统", pay_only and all(a.get("namespace") == ids.get("S支付平台") for a in pay_only),
    [a.get("namespace") for a in pay_only])

# 3) 清理映射，避免影响后续手测
post("/service-namespaces", {"service": LEGACY, "delete": True})

bad = [n for n, ok in res if not ok]
print(f"\n{len(res)-len(bad)}/{len(res)} passed" + ("" if not bad else "\nFAILED: " + ", ".join(bad)))
sys.exit(1 if bad else 0)
