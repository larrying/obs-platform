#!/usr/bin/env python3
"""发一条最小 OTLP span（测试/造数用）。

用法：send-span.py <otlp_base> <service> [system] [agent] [env]
"""
import json, random, sys, time, urllib.request

otlp = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:14320").rstrip("/")
service = sys.argv[2] if len(sys.argv) > 2 else "probe-svc"
system = sys.argv[3] if len(sys.argv) > 3 else ""
agent = sys.argv[4] if len(sys.argv) > 4 else ""
env = sys.argv[5] if len(sys.argv) > 5 else ""

S = lambda v: {"stringValue": v}
res_attrs = [{"key": "service.name", "value": S(service)}]
if system:
    res_attrs.append({"key": "service.namespace", "value": S(system)})
if env:
    res_attrs.append({"key": "deployment.environment.name", "value": S(env)})
span_attrs = [{"key": "gen_ai.agent.name", "value": S(agent)}] if agent else []

now = int(time.time() * 1e9)
body = {"resourceSpans": [{
    "resource": {"attributes": res_attrs},
    "scopeSpans": [{"scope": {"name": "send-span"}, "spans": [{
        "traceId": "%032x" % random.getrandbits(128),
        "spanId": "%016x" % random.getrandbits(64),
        "name": "agent.run", "kind": 1,
        "startTimeUnixNano": str(now), "endTimeUnixNano": str(now + 200_000_000),
        "attributes": span_attrs,
    }]}],
}]}
req = urllib.request.Request(otlp + "/v1/traces", data=json.dumps(body).encode(),
                             headers={"Content-Type": "application/json"})
with urllib.request.urlopen(req, timeout=8) as r:
    print(r.status)
