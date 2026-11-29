#!/usr/bin/env python3
"""AI 语义告警 + 评估器深度验证：注入 4 条坏链路（截断+PII+低分），核对评估器判定与语义告警触发。
用法：fresh 环境后跑一次（脚本内断言按"只注入本轮 4 条"计；重复跑需重新 fresh）。
前置：bash -c '. scripts/_fresh.sh && fresh_reset'"""
import json, time, urllib.request, uuid, sys, random
OTLP='http://127.0.0.1:14320'; B='http://127.0.0.1:18700'
S=lambda v:{"stringValue":v}; I=lambda v:{"intValue":str(int(v))}
now=int(time.time()*1000)
res=[]
def chk(n,ok,d=""): res.append((n,ok)); print(("PASS  " if ok else "FAIL  ")+n+("" if ok else "  · "+str(d)))
def send(spans):
    ra=[{"key":"service.name","value":S("bad-svc")},{"key":"service.namespace","value":S("bad-sys")}]
    body={"resourceSpans":[{"resource":{"attributes":ra},"scopeSpans":[{"scope":{"name":"bad"},"spans":spans}]}]}
    r=urllib.request.urlopen(urllib.request.Request(OTLP+"/v1/traces",data=json.dumps(body).encode(),headers={"Content-Type":"application/json"}),timeout=15)
    time.sleep(0.4); return r.status
def q(p):
    with urllib.request.urlopen(B+"/api/v1"+p,timeout=30) as r: return json.load(r)

# 注入 4 条链路：全部截断（finish_reason=length + max_tokens 标记）+ 全部低分（evaluator 会打分）
# 数据形状：llm span 输出超长（截断评估器判 truncated）+ PII（手机号）在输出里（pii_leak 评估器判泄漏）
bad_out="回答：联系 13812345678 或邮箱 foo@bar.com "+"长"*800   # 超长 + PII
for k in range(4):
    tid=uuid.uuid4().hex; root='%016x'%random.randrange(1<<64); llm='%016x'%random.randrange(1<<64)
    sp=[{"traceId":tid,"spanId":root,"name":"agent.run","startTimeUnixNano":str((now-30000+k*1000)*10**6),"endTimeUnixNano":str((now-28000+k*1000)*10**6),
         "attributes":[{"key":"gen_ai.agent.name","value":S("BadAgent")},{"key":"gen_ai.conversation.id","value":S("bad-sess")}]},
        {"traceId":tid,"spanId":llm,"parentSpanId":root,"name":"llm.chat","startTimeUnixNano":str((now-29500+k*1000)*10**6),"endTimeUnixNano":str((now-28500+k*1000)*10**6),
         "attributes":[
            {"key":"gen_ai.request.model","value":S("gpt-4o")},
            {"key":"gen_ai.usage.input_tokens","value":I(100)},{"key":"gen_ai.usage.output_tokens","value":I(50)},
            {"key":"gen_ai.output.messages","value":{"arrayValue":{"values":[{"kvlistValue":{"values":[
                {"key":"role","value":S("assistant")},{"key":"content","value":S(bad_out)}]}}]}}},
            {"key":"gen_ai.response.finish_reasons","value":{"arrayValue":{"values":[S("length")]}}},
            {"key":"gen_ai.request.max_tokens","value":I(16)}]}]
    send(sp)
time.sleep(60)   # 等 eval worker 跑完（Fresh 轨道 ~30s 周期）

# 核对 AIQualityStats 的三个指标（通过 API: alerts simulate 或 evaluator stats）
sc=q("/evaluations/scores?from=1h&limit=200")["scores"]
bad_sc=[s for s in sc if s.get("service")=="bad-svc"]
print(f"bad-svc 评分 {len(bad_sc)} 条")
evs={}
for s in bad_sc: evs[s["evaluator"]]=evs.get(s["evaluator"],0)+1
chk("bad-svc 评分 = 4 链路 × 4 评估器 = 16（无工具链路不产工具分）", len(bad_sc)==16, evs)
trunc=[s for s in bad_sc if s["evaluator"]=="truncated"]
pii=[s for s in bad_sc if s["evaluator"]=="pii_leak"]
chk("truncated 评估器把 4 条全判截断（score<threshold）", len(trunc)==4 and all(s["score"]<(s.get("threshold") or 0.7) for s in trunc), [(s["score"]) for s in trunc])
chk("pii_leak 评估器抓到 PII（4 条全判）", len(pii)==4 and all(s["score"]<(s.get("threshold") or 0.7) for s in pii), [(s["score"]) for s in pii])

# 语义告警模拟：用 alerts/{id}/simulate 或 alerts/eval 触发并读结果
rules=q("/alert-rules")["rules"] if "rules" in q("/alert-rules") else q("/alert-rules")
low=[r for r in rules if r.get("metric")=="low_score_rate"][0]
sim=q(f"/alert-rules/{low['id']}/simulate")
print("simulate:", json.dumps(sim,ensure_ascii=False)[:200])
bad=[n for n,ok in res if not ok]
print(f"\n{len(res)-len(bad)}/{len(res)} passed"+("" if not bad else "\nFAILED: "+", ".join(bad)))
