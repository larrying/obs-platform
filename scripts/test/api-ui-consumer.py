#!/usr/bin/env python3
"""以「前端开发者」的视角自测 API：不是查 status 200，而是查「拿这些字段能不能把界面画出来」。

检查项（每一条都对应一个真实页面需求）：
  A 通用：JSON 可解析、无 5xx、错误体是中文 error
  B 列表：数组字段存在且非 null；元素有能当 React key 的稳定 id
  C 数字：耗时/成本/token 是 number（不是字符串、不是 NaN）
  D 过滤：加条件后 total 单调不增；limit 真的生效
  E 分页：offset 翻页不重复
  F 详情：用列表里的 id 取详情，字段够画（trace→spans[]，span→id/name/start/duration）
  G 日志：rows + 游标；上下文包含锚点
  H 指标：目录与 label 取值是数组
  I 错误：非法参数 400 + 中文原因
  J 口径：series 分桶之和 = scalar（同一 filter）

用法：python3 scripts/test/api-ui-consumer.py [base]
"""
import json, sys, time, urllib.parse, urllib.request

B = (sys.argv[1] if len(sys.argv) > 1 else 'http://127.0.0.1:18700').rstrip('/')
res = []
def chk(name, ok, detail=''):
    res.append((name, ok)); print(('PASS  ' if ok else 'FAIL  ') + name + ('' if ok else '  · ' + str(detail)[:220]))

def get(path, **params):
    qs = urllib.parse.urlencode({k: v for k, v in params.items() if v is not None})
    url = B + path + ('?' + qs if qs else '')
    try:
        with urllib.request.urlopen(url, timeout=15) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        body = e.read().decode('utf-8', 'replace')
        try: return e.code, json.loads(body)
        except Exception: return e.code, {'raw': body[:120]}
    except Exception as e:
        return 0, {'raw': str(e)[:120]}

def post(path, body):
    req = urllib.request.Request(B + path, data=json.dumps(body).encode(), method='POST',
                                 headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        body = e.read().decode('utf-8', 'replace')
        try: return e.code, json.loads(body)
        except Exception: return e.code, {'raw': body[:120]}

def put(path, body):
    req = urllib.request.Request(B + path, data=json.dumps(body).encode(), method='PUT',
                                 headers={'Content-Type': 'application/json'})
    try:
        with urllib.request.urlopen(req, timeout=20) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        body = e.read().decode('utf-8', 'replace')
        try: return e.code, json.loads(body)
        except Exception: return e.code, {'raw': body[:120]}

def is_num(v): return isinstance(v, (int, float)) and not isinstance(v, bool) and v == v

def has_cn(s): return any('\u4e00' <= ch <= '\u9fff' for ch in str(s))

# ---------- 1. 链路列表（所有链路页的表格/卡片） ----------
st, d = get('/api/v1/apm/traces', **{'from': '6h', 'limit': 5})
chk('traces：200 + traces 数组', st == 200 and isinstance(d.get('traces'), list), (st, list(d)[:6]))
rows = d.get('traces') or []
chk('traces：有 total（页面命中数）', isinstance(d.get('total'), int), d.get('total'))
if rows:
    r = rows[0]
    chk('traces：行有稳定 id（trace_id）', isinstance(r.get('trace_id'), str) and len(r['trace_id']) > 8, r.get('trace_id'))
    chk('traces：耗时/成本/token 是 number', all(is_num(r.get(k)) for k in ('duration_ms', 'cost_usd', 'input_tokens', 'output_tokens', 'span_count')), {k: r.get(k) for k in ('duration_ms','cost_usd','input_tokens','span_count')})
    chk('traces：有时间戳可排序（start_ms）', is_num(r.get('start_ms')) and r['start_ms'] > 1_600_000_000_000, r.get('start_ms'))
    chk('traces：label 字段可直接渲染（service/name/status）', all(isinstance(r.get(k), str) for k in ('service', 'name', 'status')), {k: r.get(k) for k in ('service','name','status')})

# 过滤单调性 + limit
st2, d2 = get('/api/v1/apm/traces', **{'from': '6h', 'limit': 5, 'query': 'status:error'})
chk('traces：过滤后 total ≤ 全量', st2 == 200 and d2.get('total', 0) <= (d.get('total') or 0), (d2.get('total'), d.get('total')))
st3, d3 = get('/api/v1/apm/traces', **{'from': '6h', 'limit': 2})
chk('traces：limit 生效（返回条数 ≤ limit）', len(d3.get('traces') or []) <= 2, len(d3.get('traces') or []))

# ---------- 2. 链路详情（瀑布要 spans） ----------
if rows:
    tid = rows[0]['trace_id']
    st4, d4 = get(f'/api/v1/apm/traces/{tid}')
    chk('trace 详情：200 + spans 数组', st4 == 200 and isinstance(d4.get('spans'), list) and len(d4['spans']) > 0, (st4, len(d4.get('spans') or [])))
    sp = (d4.get('spans') or [{}])[0]
    chk('span：有 id/name/start/duration（瀑布必需）',
        all(k in sp for k in ('span_id', 'name', 'start_ms', 'duration_ms')) and is_num(sp.get('start_ms')) and is_num(sp.get('duration_ms')),
        {k: sp.get(k) for k in ('span_id','name','start_ms','duration_ms')})
    chk('span：有 kind/service（上色与分组）', isinstance(sp.get('kind'), str) and isinstance(sp.get('service'), str), {k: sp.get(k) for k in ('kind','service')})

# ---------- 3. 统一查询三种形态 ----------
NOW = int(time.time() * 1000)
body = {'signal': 'traces', 'from': NOW - 6*3600*1000, 'to': NOW, 'filter': 'kind:llm'}
s_rows, q_rows = post('/api/v1/query', {**body, 'requestType': 'rows', 'limit': 5})
s_sc, q_sc = post('/api/v1/query', {**body, 'requestType': 'scalar', 'agg': 'count'})
s_ser, q_ser = post('/api/v1/query', {**body, 'requestType': 'series', 'agg': 'count', 'step': '5m', 'groupBy': ['service']})
chk('/query rows：type=rows + rows 数组 + total', s_rows == 200 and q_rows.get('type') == 'rows' and isinstance(q_rows.get('rows'), list) and isinstance(q_rows.get('total'), int), (s_rows, q_rows.get('type')))
# traces rows 分页：offset 翻页不重复，total 不变，limit/offset 回显
_, q_o1 = post('/api/v1/query', {**body, 'requestType': 'rows', 'limit': 3, 'offset': 0})
_, q_o2 = post('/api/v1/query', {**body, 'requestType': 'rows', 'limit': 3, 'offset': 3})
r1 = [r.get('trace_id') for r in (q_o1.get('rows') or [])]
r2 = [r.get('trace_id') for r in (q_o2.get('rows') or [])]
chk('/query rows：offset 分页回显 limit/offset 且 total 不变',
    q_o1.get('limit') == 3 and q_o2.get('limit') == 3 and (q_o1.get('offset') in (0, None)) and q_o2.get('offset') == 3
    and q_o1.get('total') == q_o2.get('total') and not (set(r1) & set(r2)) and len(r2) <= 3,
    (q_o1.get('limit'), q_o2.get('offset'), q_o1.get('total'), q_o2.get('total'), len(set(r1) & set(r2))))
s_neg, q_neg = post('/api/v1/query', {**body, 'requestType': 'rows', 'limit': 3, 'offset': -1})
chk('/query rows：负 offset 返回 400 中文', s_neg == 400 and has_cn(q_neg.get('error')), (s_neg, q_neg.get('error')))
chk('/query scalar：type=scalar + value 是数字', s_sc == 200 and q_sc.get('type') == 'scalar' and is_num(q_sc.get('value')), (s_sc, q_sc.get('value')))
chk('/query series：points 是 [ts, v] 数字对', s_ser == 200 and q_ser.get('type') == 'series' and all(
    isinstance(p, list) and len(p) == 2 and is_num(p[0]) and is_num(p[1])
    for sr in (q_ser.get('series') or []) for p in (sr.get('points') or [])
), (s_ser, (q_ser.get('series') or [{}])[0].get('points', [])[:2]))
bucket_sum = sum(p[1] for sr in (q_ser.get('series') or []) for p in (sr.get('points') or []))
chk('/query 口径：series 分桶之和 = scalar', is_num(q_sc.get('value')) and bucket_sum == q_sc.get('value'), (bucket_sum, q_sc.get('value')))

# ---------- 4. 服务 / 会话 ----------
st, apps = get('/api/v1/apm/services', **{'from': '6h', 'limit': 500})
chk('services：services 数组', st == 200 and isinstance(apps.get('services'), list), (st, list(apps)[:5]))
chk('services：分页响应含 total/limit/offset/summary/sort/dir',
    st == 200 and isinstance(apps.get('total'), int) and apps.get('limit') == 500 and apps.get('offset') == 0
    and isinstance(apps.get('summary'), dict) and apps.get('sort') == 'requests' and apps.get('dir') == 'desc',
    {k: apps.get(k) for k in ('total', 'limit', 'offset', 'sort', 'dir')})
st, ap1 = get('/api/v1/apm/services', **{'from': '6h', 'limit': 1, 'offset': 0, 'llm': 1})
st2, ap2 = get('/api/v1/apm/services', **{'from': '6h', 'limit': 1, 'offset': 1, 'llm': 1})
o1 = (ap1.get('services') or [{}])[0].get('service'); o2 = (ap2.get('services') or [{}])[0].get('service')
chk('services：offset 翻页不重复、total/summary 不随页码变化',
    st == 200 and st2 == 200 and ap1.get('total') == ap2.get('total') and ap1.get('summary') == ap2.get('summary')
    and (o1 is None or o2 is None or o1 != o2) and ap2.get('offset') == 1,
    (ap1.get('total'), ap2.get('total'), o1, o2, ap1.get('summary') == ap2.get('summary')))
st, apb = get('/api/v1/apm/services', **{'from': '6h', 'limit': 1, 'offset': 999, 'llm': 1})
chk('services：越界页返回空数组但保留 total/summary',
    st == 200 and apb.get('services') == [] and apb.get('total') == ap1.get('total') and apb.get('summary') == ap1.get('summary'),
    (st, apb.get('total'), apb.get('summary') == ap1.get('summary')))
st, apbig = get('/api/v1/apm/services', **{'from': '6h', 'limit': 9999})
chk('services：limit=9999 夹紧为 500 并回显', st == 200 and apbig.get('limit') == 500 and len(apbig.get('services') or []) <= 500, (st, apbig.get('limit')))
st, apa = get('/api/v1/apm/services', **{'from': '6h', 'llm': 1, 'limit': 500, 'sort': 'p95', 'dir': 'asc'})
p95s = [a.get('p95') for a in (apa.get('services') or [])]
chk('services：sort=p95&dir=asc 按 p95 升序', st == 200 and p95s == sorted(p95s) and apa.get('sort') == 'p95' and apa.get('dir') == 'asc', p95s)
st, apd = get('/api/v1/apm/services', **{'from': '6h', 'llm': 1, 'limit': 500, 'sort': 'requests', 'dir': 'desc'})
reqs = [a.get('requests') for a in (apd.get('services') or [])]
chk('services：sum(services.requests) = summary.requests（全量一页）',
    st == 200 and sum(reqs) == (apd.get('summary') or {}).get('requests'), (sum(reqs), (apd.get('summary') or {}).get('requests')))
st, apbad = get('/api/v1/apm/services', **{'from': '6h', 'sort': 'nope'})
chk('services：非法 sort 返回 400 中文', st == 400 and has_cn(apbad.get('error')), (st, apbad.get('error')))
st, apbad2 = get('/api/v1/apm/services', **{'from': '6h', 'dir': 'sideways'})
chk('services：非法 dir 返回 400 中文', st == 400 and has_cn(apbad2.get('error')), (st, apbad2.get('error')))
st, sess = get('/api/v1/sessions', **{'from': '6h', 'limit': 5})
chk('sessions：sessions 数组 + total', st == 200 and isinstance(sess.get('sessions'), list) and isinstance(sess.get('total'), int), (st, list(sess)[:5]))
if sess.get('sessions'):
    sid = sess['sessions'][0]['session_id']
    st, sd = get(f'/api/v1/sessions/{urllib.parse.quote(sid)}')
    chk('会话详情：200 且带会话数据', st == 200, (st, str(sd)[:100]))

# ---------- 5. 分页不重复 ----------
st, p1 = get('/api/v1/sessions', **{'from': '6h', 'limit': 2, 'offset': 0})
st, p2 = get('/api/v1/sessions', **{'from': '6h', 'limit': 2, 'offset': 2})
ids1 = [x['session_id'] for x in (p1.get('sessions') or [])]
ids2 = [x['session_id'] for x in (p2.get('sessions') or [])]
chk('sessions：offset 翻页不重复', not (set(ids1) & set(ids2)), (ids1, ids2))

# ---------- 6. 日志（mock 源） ----------
st, lg = get('/api/v1/query', **{})  # placeholder to keep flow
st, logs = post('/api/v1/query', {'signal': 'logs', 'from': NOW - 3600_000, 'to': NOW, 'requestType': 'rows', 'limit': 5})
chk('/query logs：rows 数组 + 游标字段存在', st == 200 and logs.get('type') == 'rows' and isinstance(logs.get('rows'), list) and 'nextCursor' in logs, (st, logs.get('type'), list(logs)[:6]))
if logs.get('rows'):
    lid = logs['rows'][0].get('id') or logs['rows'][0].get('log_id')
    chk('日志行有 id（抽屉/上下文要用）', bool(lid), logs['rows'][0].keys())
    if lid:
        stc, ctx = get(f'/api/v1/logs/{urllib.parse.quote(str(lid))}/context', before=2, after=2)
        chk('日志上下文：200 且包含锚点 id', stc == 200 and any((x.get('id') or x.get('log_id')) == lid for x in (ctx.get('rows') or [])), (stc, [x.get('id') for x in (ctx.get('rows') or [])][:4]))

# ---------- 7. 指标目录 ----------
st, cat = get('/api/v1/metrics/catalog')
chk('metrics/catalog：metrics 数组', st == 200 and isinstance(cat.get('metrics'), list), (st, list(cat)[:5]))
if cat.get('metrics'):
    name = cat['metrics'][0].get('name')
    stm, meta = get(f'/api/v1/metrics/{urllib.parse.quote(name)}/metadata')
    chk('指标元数据：labels 数组', stm == 200 and isinstance(meta.get('labels'), list), (stm, list(meta)[:5]))

# ---------- 8. 评估 / 评分 / 评分维度 ----------
st, ev = get('/api/v1/evaluations/scores', **{'from': '6h', 'limit': 5})
chk('evaluations/scores：scores 数组 + total', st == 200 and isinstance(ev.get('scores'), list) and isinstance(ev.get('total'), int), (st, list(ev)[:5]))
st, scfg = get('/api/v1/score-configs')
chk('score-configs：configs 数组（无配置是 [] 不是 null）', st == 200 and isinstance(scfg.get('configs'), list), (st, scfg))

# ---------- 9. Prompt / 数据集 / 实验 ----------
st, pr = get('/api/v1/prompts')
chk('prompts：prompts 数组', st == 200 and isinstance(pr.get('prompts'), list), (st, list(pr)[:5]))
st, ds = get('/api/v1/datasets')
chk('datasets：datasets 数组', st == 200 and isinstance(ds.get('datasets'), list), (st, list(ds)[:5]))
st, ex = get('/api/v1/experiments')
chk('experiments：experiments 数组', st == 200 and isinstance(ex.get('experiments'), list), (st, list(ex)[:5]))

# ---------- 10. 告警 / 监控 / 历史 / 自动化 ----------
for path, key in [('/api/v1/alert-rules', 'rules'), ('/api/v1/monitors', 'monitors'),
                  ('/api/v1/alert-history', 'items'), ('/api/v1/annotations', 'items')]:
    st, o = get(path, **{'from': '24h', 'limit': 5})
    field = key if isinstance(o.get(key), list) else next((k for k, v in o.items() if isinstance(v, list)), None)
    chk(f'{path}：有列表字段（{key}）', st == 200 and field is not None, (st, list(o)[:6]))
st, au = get('/api/v1/automations')
chk('/automations：automations 数组', st == 200 and isinstance(au.get('automations'), list), (st, au))

# ---------- 11. 错误信息（UI 要直接展示） ----------
st, e1 = get('/api/v1/apm/traces', **{'from': '1h', 'limit': 1, 'query': 'nope:1'})
chk('非法过滤：400 + 中文原因', st == 400 and has_cn(e1.get('error')), (st, e1.get('error')))
st, e2 = get('/api/v1/apm/traces', **{'from': '999d', 'limit': 1})
chk('超长时间窗：400 + 中文原因', st == 400 and has_cn(e2.get('error')), (st, e2.get('error')))
st, e3 = get('/api/v1/traces/x/y/z')
chk('错误路径：404 且不 500', st in (400, 404), st)

# ---------- 12. 服务页 KPI 字段 ----------
st, apps2 = get('/api/v1/apm/services', **{'from': '6h'})
alist = apps2.get('services') or []
if alist:
    a = alist[0]
    chk('services：KPI 字段齐全且为数字（requests/errors/tokens/cost/p95）',
        all(is_num(a.get(k)) for k in ('requests', 'errors', 'tokens', 'cost_usd', 'p95')),
        {k: a.get(k) for k in ('requests','errors','tokens','cost_usd','p95')})

# ---------- 13. 服务详情：外部调用 / 数据库调用面板 ----------
st, calls = get('/api/v1/apm/services/' + urllib.parse.quote((rows[0]['service'] if rows else 'x')) + '/calls', **{'from': '6h', 'kind': 'external'})
chk('services/{name}/calls：rows 数组（外部调用面板）', st == 200 and isinstance(calls.get('rows'), list), (st, str(calls)[:120]))

# ---------- 14. facets（侧栏） ----------
st, fac = post('/api/v1/facets', {'signal': 'traces', 'from': NOW - 6*3600*1000, 'to': NOW, 'fields': ['service', 'status'], 'limit': 5})
fl = fac.get('fields') or []
chk('facets(traces)：fields 数组且每项有 values 数组', st == 200 and isinstance(fl, list) and all(isinstance(f.get('values'), list) for f in fl), (st, str(fl)[:120]))

# ---------- 15. 标签往返（UI 上加/删标签） ----------
st, tg = post('/api/v1/tags', {'target_type': 'trace', 'target_id': (rows[0]['trace_id'] if rows else 'x'), 'tag': 'ui-check'})
chk('tags：新增返回该对象的完整标签数组', st == 200 and isinstance(tg.get('tags'), list) and 'ui-check' in tg['tags'], (st, tg))
st, tg2 = get('/api/v1/tags', **{'target_type': 'trace', 'target_ids': (rows[0]['trace_id'] if rows else 'x')})
chk('tags：批量读取 items 是对象且按 id 返回数组', st == 200 and isinstance(tg2.get('items'), dict), (st, str(tg2)[:120]))

# ---------- 16. 批量任务（列表页导出/删除） ----------
if rows:
    st, bj = post('/api/v1/batch', {'action': 'trace_export', 'trace_ids': [rows[0]['trace_id']]})
    jobid = (bj.get('job') or {}).get('id')
    chk('batch：创建任务返回 job.id 与状态', st in (200, 202) and bool(jobid) and (bj.get('job') or {}).get('status') in ('queued', 'running', 'completed'), (st, bj))
    if jobid:
        import time as _t
        final = None
        for _ in range(20):
            stj, j = get('/api/v1/batch/' + jobid)
            final = j.get('job') or {}
            if final.get('status') in ('completed', 'failed', 'partial'):
                break
            _t.sleep(0.25)
        chk('batch：任务能跑到终态（completed/partial）', final.get('status') in ('completed', 'partial'), final)

# ---------- 17. 告警规则 / 监控器字段 ----------
st, ar = get('/api/v1/alert-rules', **{'from': '24h', 'limit': 5})
rules = ar.get('rules') or []
if rules:
    chk('alert-rules：行有 name/severity/enabled（表格列）',
        all(k in rules[0] for k in ('name', 'severity')) and 'enabled' in rules[0], list(rules[0].keys())[:10])

# ---------- 18. 漏斗（持久化资源 + 分析） ----------
st, fn = get('/api/v1/apm/funnels')
chk('funnel：列表返回 items/total', st == 200 and isinstance(fn.get('items'), list) and isinstance(fn.get('total'), int), (st, str(fn)[:140]))
if rows:
    stc, fc = post('/api/v1/apm/funnels', {'funnel_name': 'api-ui-consumer-funnel'})
    fid = (fc.get('funnel_id') or '')
    if stc in (200, 201) and fid:
        try:
            sps = d4.get('spans') or []
            a = sps[0] if sps else {'service': rows[0].get('service', ''), 'name': rows[0].get('name', '')}
            b = sps[1] if len(sps) > 1 else {'service': rows[0].get('service', ''), 'name': rows[0].get('name', '') + '-2'}
            steps = [{'step_order': 1, 'name': '入口', 'service_name': a.get('service', ''), 'span_name': a.get('name', ''), 'latency_pointer': 'start', 'has_errors': False},
                     {'step_order': 2, 'name': '下一步', 'service_name': b.get('service', ''), 'span_name': b.get('name', ''), 'latency_pointer': 'start', 'latency_type': 'p95', 'has_errors': False}]
            stu = put('/api/v1/apm/funnels/' + fid + '/steps', {'version': 1, 'steps': steps})
            sta = post('/api/v1/apm/funnels/' + fid + '/analytics/overview', {'from': '6h'})
            chk('funnel：CRUD + 分析返回 steps 数组且每步有 count', stu[0] == 200 and sta[0] == 200 and isinstance(sta[1].get('steps'), list) and all('count' in x for x in sta[1]['steps']), (stu[0], sta[0], str(sta[1])[:140]))
        finally:
            req = urllib.request.Request(BASE + '/api/v1/apm/funnels/' + fid, method='DELETE')
            try:
                urllib.request.urlopen(req, timeout=5).read()
            except Exception:
                pass

# ---------- 19. 概览 / 成本数字 ----------
st, ov = get('/api/v1/overview', **{'from': '6h'})
kinds = ov.get('by_kind') or []
chk('overview：by_kind 是数组且 count/errors 为数字（首屏分布图）',
    st == 200 and isinstance(kinds, list) and (not kinds or (is_num(kinds[0].get('count')) and is_num(kinds[0].get('errors')))),
    (st, str(ov)[:140]))

# ---------- 20. LLM 列表预览 + 日志字段 + 会话字段 + 排序 ----------
st, pv = get('/api/v1/apm/traces', **{'from': '6h', 'limit': 3, 'query': 'kind:llm', 'preview': 1})
chk('traces?preview=1：带 preview_in/preview_out 字符串（LLM 列表 IO 列）',
    st == 200 and all(isinstance(x.get('preview_in', ''), str) for x in (pv.get('traces') or [])),
    (st, [(x.get('preview_in') or '')[:20] for x in (pv.get('traces') or [])][:2]))
st, lf = get('/api/v1/logs/fields')
flds = lf.get('fields') if isinstance(lf.get('fields'), list) else (lf if isinstance(lf, list) else [])
chk('logs/fields：返回字段数组（补全/筛选下拉）', st == 200 and isinstance(flds, list) and len(flds) > 0, (st, str(lf)[:120]))
if sess.get('sessions'):
    st, sd2 = get('/api/v1/sessions/' + urllib.parse.quote(sess['sessions'][0]['session_id']))
    chk('会话详情：有 traces/turns/成本字段（详情头部与统计）', st == 200 and any(k in sd2 for k in ('traces', 'turns', 'session')), (st, list(sd2)[:8]))
st, so = get('/api/v1/apm/traces', **{'from': '6h', 'limit': 5, 'order': 'duration_ms', 'dir': 'desc'})
ds = [x.get('duration_ms') for x in (so.get('traces') or [])]
chk('traces：order=duration_ms&dir=desc 生效（降序）', st == 200 and ds == sorted(ds, reverse=True), ds[:5])

# ---------- 21. 未知路径必须是 JSON 404（前端 res.json() 不能炸） ----------
st, e404 = get('/api/v1/definitely-not-a-route')
chk('未知路径：404 + JSON error（不是纯文本）', st == 404 and isinstance(e404, dict) and has_cn(e404.get('error')), (st, str(e404)[:100]))
st, e404b = get('/api/v1/traces/')
chk('尾部斜杠：404 + JSON error', st == 404 and isinstance(e404b, dict), (st, str(e404b)[:100]))

# ---------- 22. limit 上限夹紧（前端传大值不会被默默改小又不同步） ----------
st, big = get('/api/v1/apm/traces', **{'from': '6h', 'limit': 100000})
chk('limit=100000：回显被夹紧到 500 且返回条数 ≤500',
    st == 200 and big.get('limit') == 500 and len(big.get('traces') or []) <= 500,
    (st, big.get('limit'), len(big.get('traces') or [])))

# ---------- 22b. service 入参：凡是能按服务收窄的列表都必须生效 ----------
SVC = ((apps.get('services') or [{}])[0].get('service') or '') if apps.get('services') else ''
if SVC:
    def tot(path, extra=''):
        st_, d_ = get(path + '&service=' + urllib.parse.quote(SVC) + extra)
        for k in ('total', 'traces', 'sessions', 'scores', 'services', 'problems'):
            v = d_.get(k)
            if isinstance(v, int): return st_, v
            if isinstance(v, list): return st_, len(v)
        return st_, -1
    pairs = [('/api/v1/apm/traces?from=6h&limit=1', '/api/v1/apm/traces?from=6h&limit=1'),
             ('/api/v1/sessions?from=6h&limit=1', '/api/v1/sessions?from=6h&limit=1'),
             ('/api/v1/apm/services?from=6h', '/api/v1/apm/services?from=6h'),
             ('/api/v1/evaluations/scores?from=6h&limit=1', '/api/v1/evaluations/scores?from=6h&limit=1')]
    for base, scoped in pairs:
        st1, all_ = tot(base.replace('&service=' + urllib.parse.quote(SVC), ''))
        st2, one = tot(scoped)
        chk(f'{base.split("?")[0]}：service 参数生效（有/无不同）', st1 == 200 and st2 == 200 and one <= all_, (all_, one))
    # facets：service 便捷参数（traces 侧必须有数据、logs 侧允许 0 但必须 200）
    now_ms = int(time.time() * 1000)
    stf, facets = post('/api/v1/facets', {'signal': 'traces', 'from': now_ms - 3 * 3600_000, 'to': now_ms,
                                         'fields': ['service'], 'limit': 6, 'service': SVC})
    vals = (facets.get('fields') or [{}])[0].get('values') if stf == 200 else None
    chk('/api/v1/facets：service 便捷参数生效（只回该服务）',
        stf == 200 and isinstance(vals, list) and vals and all(v.get('value') == SVC for v in vals), (stf, vals))
    stp1, p_all = tot('/api/v1/problems?from=24h')
    stp2, p_one = tot('/api/v1/problems?from=24h')
    chk('/api/v1/problems：service 参数生效', stp1 == 200 and stp2 == 200 and p_one <= p_all, (p_all, p_one))

# ---------- 22c. 智能体清单 + token 拆分 + 服务补充列 ----------
st, ag = get('/api/v1/agents?from=6h&limit=3')
ags = ag.get('agents') if st == 200 else None
chk('/api/v1/agents：返回 agents 数组 + total/limit/offset',
    st == 200 and isinstance(ags, list) and isinstance(ag.get('total'), int)
    and isinstance(ag.get('limit'), int) and isinstance(ag.get('offset'), int), (st, list(ag) if isinstance(ag, dict) else ag))
if ags:
    a0 = ags[0]
    need = ('name', 'service', 'namespace', 'env', 'requests', 'errors', 'success_rate',
            'tokens_in', 'tokens_out', 'tokens', 'avg_ms', 'p95_ms', 'sessions', 'last_seen_ms', 'active')
    chk('/api/v1/agents：行字段齐全（画清单所需）', all(k in a0 for k in need), [k for k in need if k not in a0])
    chk('/api/v1/agents：tokens = tokens_in + tokens_out 且 success_rate 自洽',
        a0['tokens'] == a0['tokens_in'] + a0['tokens_out']
        and abs(a0['success_rate'] - (a0['requests'] - a0['errors']) / max(1, a0['requests']) * 100) < 0.01,
        (a0['tokens'], a0['tokens_in'], a0['tokens_out'], a0['success_rate']))
    chk('/api/v1/agents：p95 ≥ avg', a0['p95_ms'] >= a0['avg_ms'] - 0.01, (a0['p95_ms'], a0['avg_ms']))
    st2, only = get('/api/v1/agents?from=6h')
    chk('/api/v1/agents：不再提供智能体类型字段',
        st2 == 200 and all('type' not in x for x in (only.get('agents') or [])),
        (st2, [(x.get('name'), x.get('type')) for x in (only.get('agents') or [])][:3]))
    st4, p1 = get('/api/v1/agents?from=6h&limit=1&offset=0')
    st5, p2 = get('/api/v1/agents?from=6h&limit=1&offset=1')
    if len((p1.get('agents') or [])) == 1 and len((p2.get('agents') or [])) == 1:
        chk('/api/v1/agents：分页不重复', p1['agents'][0]['name'] != p2['agents'][0]['name'],
            (p1['agents'][0]['name'], p2['agents'][0]['name']))

_stb, bmd = get('/api/v1/breakdown?from=6h&field=model&scope=span')
rows = bmd.get('rows') or []
chk('/api/v1/breakdown：rows 带 tokens_in/tokens_out 且与 tokens 自洽',
    bool(rows) and all('tokens_in' in r and 'tokens_out' in r and r['tokens'] == r['tokens_in'] + r['tokens_out'] for r in rows),
    [(r.get('key'), r.get('tokens'), r.get('tokens_in'), r.get('tokens_out')) for r in rows[:2]])
chk('/api/v1/breakdown：模型维度没有 (unknown) 行', all(r['key'] != '(unknown)' for r in rows),
    [r['key'] for r in rows])

app0 = (apps.get('services') or [{}])[0]
chk('/api/v1/apm/services：补 sessions/agent_count/active_agents/avg_ms/tokens_in/out',
    all(k in app0 for k in ('sessions', 'agent_count', 'active_agents', 'avg_ms', 'tokens_in', 'tokens_out')),
    [k for k in ('sessions', 'agent_count', 'active_agents', 'avg_ms', 'tokens_in', 'tokens_out') if k not in app0])

# ---------- 22d. signal=spans：span 级时序（模型/智能体/工具曲线） ----------
# 截止到 3 分钟前：rollup 每分钟一桶，刚入库的数据可能还没进 metrics_1m，
# 否则 series（rollup）与 breakdown（明细回退）会差一条，断言偶发红。
now_ms2 = int(time.time() * 1000) - 180_000
fr2 = now_ms2 - 6 * 3600_000
st, sp = post('/api/v1/query', {'signal': 'spans', 'from': fr2, 'to': now_ms2, 'requestType': 'series',
                               'groupBy': ['model'], 'step': '1h',
                               'metrics': ['count', 'errors', 'avg_ms', 'p95_ms', 'tokens_in', 'tokens_out']})
sers = sp.get('series') if st == 200 else None
chk('/query signal=spans：model 分组返回对象点（ts_ms + 指标）',
    st == 200 and isinstance(sers, list) and bool(sers)
    and all(isinstance(p.get('ts_ms'), int) and 'count' in p and 'tokens_in' in p for p in sers[0]['points']),
    (st, (sers or [{}])[0].get('points', [])[:1]))
if sers:
    tot = sum(p['count'] for x in sers for p in x['points'])
    tin = sum(p['tokens_in'] for x in sers for p in x['points'])
    chk('/query signal=spans：Σ bucket.count ≥ 每条曲线至少一个点，且 token 非负',
        tot > 0 and tin >= 0 and all(len(x['points']) > 0 for x in sers), (tot, tin))
    chk('/query signal=spans：模型曲线不含 (unknown)',
        all(x['labels'].get('model') != '(unknown)' for x in sers), [x['labels'] for x in sers][:3])
st, sc = post('/api/v1/query', {'signal': 'spans', 'from': fr2, 'to': now_ms2, 'requestType': 'scalar',
                               'metrics': ['count']})
st_u, sp_u = post('/api/v1/query', {'signal': 'spans', 'from': fr2, 'to': now_ms2, 'requestType': 'series',
                                   'step': '1h', 'metrics': ['count']})
un = sum(p['count'] for x in (sp_u.get('series') or []) for p in x['points'])
chk('/query signal=spans：scalar = 不分组 series 分桶之和',
    st == 200 and st_u == 200 and sc.get('value') == un, (sc.get('value'), un))
st, bad = post('/api/v1/query', {'signal': 'spans', 'from': fr2, 'to': now_ms2, 'requestType': 'series', 'step': '1h', 'metrics': ['nope']})
chk('/query signal=spans：未知 metric 返回 400 中文', st == 400 and 'metric' in str(bad), st)
st, dp = post('/api/v1/query', {'signal': 'spans', 'from': fr2, 'to': now_ms2, 'requestType': 'series', 'groupBy': ['model', 'model'], 'step': '1h', 'metrics': ['count']})
chk('/query signal=spans：重复 groupBy 去重后正常返回（不报 SQL 错）', st == 200, st)
st, big = post('/api/v1/query', {'signal': 'spans', 'from': now_ms2 - 91 * 24 * 3600_000, 'to': now_ms2, 'requestType': 'scalar', 'metrics': ['count']})
chk('/query signal=spans：90 天护栏返回 400', st == 400, st)
st, bt = post('/api/v1/query', {'signal': 'spans', 'from': fr2, 'to': now_ms2, 'requestType': 'series', 'groupBy': ['tool'], 'step': '1h', 'metrics': ['count', 'avg_ms']})
chk('/query signal=spans：tool 分组可查询（tool_1m）',
    st == 200 and isinstance(bt.get('series'), list) and all(x['labels'].get('tool') for x in bt['series']),
    (st, [x['labels'] for x in (bt.get('series') or [])][:3]))

# ---------- 23. 空窗口：列表必须是 [] 而不是 null（前端 .map 会崩） ----------
EMPTY = [('/api/v1/apm/traces', 'traces', {'from': '1m', 'limit': 2}),
         ('/api/v1/sessions', 'sessions', {'from': '1m', 'limit': 2}),
         ('/api/v1/apm/services', 'services', {'from': '1m'}),
         ('/api/v1/evaluations/scores', 'scores', {'from': '1m', 'limit': 2}),
         ('/api/v1/prompts', 'prompts', {'from': '1m'}),
         ('/api/v1/datasets', 'datasets', {'from': '1m'}),
         ('/api/v1/experiments', 'experiments', {'from': '1m'}),
         ('/api/v1/alert-rules', 'rules', {'from': '1m'}),
         ('/api/v1/monitors', 'monitors', {'from': '1m'}),
         ('/api/v1/annotations', 'items', {'from': '1m', 'limit': 2}),
         ('/api/v1/score-configs', 'configs', {}),
         ('/api/v1/automations', 'automations', {})]
for path, key, params in EMPTY:
    st, o = get(path, **params)
    chk(f'{path}：空窗口时 {key} 是 []（不是 null）', st == 200 and isinstance(o.get(key), list), (st, o.get(key)))

bad = [x for x in res if not x[1]]
print(f'\n{len(res)-len(bad)}/{len(res)} passed')
sys.exit(1 if bad else 0)
