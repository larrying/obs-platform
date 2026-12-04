#!/usr/bin/env python3
"""三方言**新属性**验证：Phoenix retriever/embedding/reranker kind、Langfuse observation.model.name、
EVALUATOR/GUARDRAIL 不计 LLM 调用。每种方言发同语义 4 条，核对 kind/模型/是否计入 LLM 统计。"""
import json,time,urllib.request,uuid,random,sys
OTLP='http://127.0.0.1:14320'; B='http://127.0.0.1:18700'
S=lambda v:{"stringValue":v}; I=lambda v:{"intValue":str(int(v))}
now=int(time.time()*1000); res=[]
def chk(n,ok,d=""): res.append((n,ok)); print(("PASS  " if ok else "FAIL  ")+n+("" if ok else "  · "+str(d)))
def send(svc, spans, ns="dialect-sys"):
    ra=[{"key":"service.name","value":S(svc)},{"key":"service.namespace","value":S(ns)}]
    body={"resourceSpans":[{"resource":{"attributes":ra},"scopeSpans":[{"scope":{"name":"d3"},"spans":spans}]}]}
    r=urllib.request.urlopen(urllib.request.Request(OTLP+"/v1/traces",data=json.dumps(body).encode(),headers={"Content-Type":"application/json"}),timeout=15)
    time.sleep(0.3); return r.status
def q(p):
    with urllib.request.urlopen(B+"/api/v1"+p,timeout=30) as r: return json.load(r)
def mk(tid,sid,parent,name,kindattrs,model=None,tok=True):
    a=list(kindattrs)
    a.append({"key":"gen_ai.request.model","value":S(model or "gpt-4o")})
    if tok:
        a+= [{"key":"gen_ai.usage.input_tokens","value":I(100)},{"key":"gen_ai.usage.output_tokens","value":I(50)}]
    sp={"traceId":tid,"spanId":sid,"name":name,"startTimeUnixNano":str((now-12000)*10**6),"endTimeUnixNano":str((now-11000)*10**6),"attributes":a}
    if parent: sp["parentSpanId"]=parent
    return sp

# Phoenix：RETRIEVER / EMBEDDING / RERANKER / LLM 各一条 → 只有 LLM 计入 LLM 调用数
tid=uuid.uuid4().hex; root='%016x'%random.randrange(1<<64)
send("phx-kinds", [mk(tid,root,None,"phx.root",[{"key":"openinference.span.kind","value":S("CHAIN")}],tok=False)]+
     [mk(tid,'%016x'%random.randrange(1<<64),root,f"phx.{k}",[{"key":"openinference.span.kind","value":S(k)}]) for k in ("RETRIEVER","EMBEDDING","RERANKER","LLM")])
# Langfuse：GENERATION 只在 observation 上给 model；EVALUATOR 不计
tid2=uuid.uuid4().hex; lroot='%016x'%random.randrange(1<<64)
send("lf-kinds", [
  mk(tid2,lroot,None,"lf.root",[{"key":"langfuse.observation.type","value":S("SPAN")}],tok=False),
  {"traceId":tid2,"spanId":'%016x'%random.randrange(1<<64),"parentSpanId":lroot,"name":"lf.generation",
   "startTimeUnixNano":str((now-11000)*10**6),"endTimeUnixNano":str((now-10000)*10**6),
   "attributes":[{"key":"langfuse.observation.type","value":S("GENERATION")},
                 {"key":"langfuse.observation.model.name","value":S("claude-3-5-sonnet")},
                 {"key":"gen_ai.usage.input_tokens","value":I(100)},{"key":"gen_ai.usage.output_tokens","value":I(50)}]},
  mk(tid2,'%016x'%random.randrange(1<<64),lroot,"lf.evaluator",[{"key":"langfuse.observation.type","value":S("EVALUATOR")}],tok=True),
  mk(tid2,'%016x'%random.randrange(1<<64),lroot,"lf.guardrail",[{"key":"langfuse.observation.type","value":S("GUARDRAIL")}],tok=True),
])
time.sleep(4)

# 1) Phoenix kinds：retriever/embedding/reranker 都被识别（kind 字段）
d=q("/traces?from=1h&limit=200")["traces"]
phx=[t for t in d if t["service"]=="phx-kinds"]
det=q("/traces/"+phx[0]["trace_id"]) if phx else None
kinds={s["name"]:s["kind"] for s in (det or {}).get("spans",[])}
chk("Phoenix RETRIEVER 识别为 retriever", kinds.get("phx.RETRIEVER")=="retriever", kinds)
chk("Phoenix EMBEDDING 识别为 embedding", kinds.get("phx.EMBEDDING")=="embedding", kinds)
chk("Phoenix RERANKER 归 retriever（无独立 kind）", kinds.get("phx.RERANKER")=="retriever", kinds)
chk("Phoenix LLM 识别为 llm", kinds.get("phx.LLM")=="llm", kinds)

# 2) Langfuse model 来自 observation（不是 gen_ai.request.model）
lf=[t for t in d if t["service"]=="lf-kinds"]
det2=q("/traces/"+lf[0]["trace_id"]) if lf else None
gen=[s for s in (det2 or {}).get("spans",[]) if s["name"]=="lf.generation"]
chk("Langfuse observation.model.name → model=claude-3-5-sonnet", gen and gen[0].get("model")=="claude-3-5-sonnet", gen and gen[0].get("model"))

# 3) EVALUATOR/GUARDRAIL 不计 LLM 调用（breakdown model 只统计 kind=llm）
bd=q("/breakdown?from=1h&field=model&scope=span&query="+urllib.parse.quote("service:lf-kinds"))["rows"] if False else None
import urllib.parse
bd=q("/breakdown?from=1h&field=model&scope=span&query="+urllib.parse.quote("service:lf-kinds"))["rows"]
tot=sum(r["count"] for r in bd)
chk("Langfuse EVALUATOR/GUARDRAIL 不计入 LLM 调用（该链路只有 1 次）", tot==1, [(r["key"],r["count"]) for r in bd])
bad=[n for n,ok in res if not ok]
print(f"\n{len(res)-len(bad)}/{len(res)} passed"+("" if not bad else "\nFAILED: "+", ".join(bad)))
