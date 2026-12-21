#!/usr/bin/env python3
"""API 契约巡检：spec 与实现是否一致 + 每个已文档化接口是否真的可访问。

三件事：
1) 代码路由（api/*.go 的 HandleFunc）vs spec paths：双向差集；
2) 对 spec 里所有 GET /api/v1 路径发一次真实请求（参数用 spec 的 example/默认值），
   只读 POST（/query、/facets）单独测；写操作一律不碰；
3) 输出机器可读结果（--json）供 CI 用。

用法：python3 scripts/test/api-contract.py [base] [--json]
"""
import json, re, sys, urllib.parse, urllib.request, yaml, pathlib

BASE = sys.argv[1] if len(sys.argv) > 1 and not sys.argv[1].startswith('--') else 'http://127.0.0.1:18700'
AS_JSON = '--json' in sys.argv
ROOT = pathlib.Path(__file__).resolve().parents[2]
spec = yaml.safe_load((ROOT / 'api/openapi.yaml').read_text())

# ---- 1) 代码路由 ----
routes = set()
for f in (ROOT / 'server/internal/api').glob('*.go'):
    if f.name.endswith('_test.go'):
        continue
    for m, p in re.findall(r'HandleFunc\("([A-Z]+) ([^"]+)"', f.read_text()):
        if p.startswith('/api/v1'):
            routes.add((m, re.sub(r'\{[^}]+\}', '{}', p)))
spec_routes = set()
for p, ops in spec['paths'].items():
    if not p.startswith('/api/v1'):
        continue
    for m in ops:
        if m in ('get', 'post', 'put', 'patch', 'delete'):
            spec_routes.add((m.upper(), re.sub(r'\{[^}]+\}', '{}', p)))

undocumented = sorted(routes - spec_routes)
missing = sorted(spec_routes - routes)

# ---- 2) 实测 ----
def call(method, path, query=None, body=None, timeout=6):
    url = BASE + path + ('?' + urllib.parse.urlencode(query) if query else '')
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(url, data=data, method=method,
                                 headers={'Content-Type': 'application/json'} if data else {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, ''
    except urllib.error.HTTPError as e:
        return e.code, (e.read().decode('utf-8', 'replace') or '')[:160]
    except Exception as e:
        return 0, str(e)[:160]

def sample(schema, name='', prm=None):
    # 参数级 example 优先：Swagger 常把 list 接口的合法枚举写在 parameter 上
    if prm and prm.get('example') is not None:
        return prm['example']
    schema = schema or {}
    if '$ref' in schema:
        ref = schema['$ref'].split('/')[-1]
        schema = (spec.get('components', {}).get('schemas', {}) or {}).get(ref, {})
    if 'example' in schema:
        return schema['example']
    if 'default' in schema:
        return schema['default']
    if 'enum' in schema:
        return schema['enum'][0]
    t = schema.get('type')
    if t == 'integer' or t == 'number':
        return 1
    if t == 'boolean':
        return True
    return 'x'

results = []
for p, ops in spec['paths'].items():
    if not p.startswith('/api/v1'):
        continue
    if 'get' in ops:
        op = ops['get']
        query = {}
        path = p
        for prm in op.get('parameters', []):
            if prm.get('in') == 'path':
                path = path.replace('{' + prm['name'] + '}', str(sample(prm.get('schema'), prm['name'], prm)))
            elif prm.get('in') == 'query' and prm.get('required'):
                query[prm['name']] = sample(prm.get('schema'), prm['name'], prm)
        # 绝大多数列表接口都需要这个窗口参数
        if re.search(r'\{|from|limit', p) or True:
            query.setdefault('from', '1h')
        code, msg = call('GET', path, query or None)
        expected = {int(k) for k in op.get('responses', {}) if str(k).isdigit()}
        results.append({'method': 'GET', 'path': p, 'status': code, 'msg': msg, 'expected': expected})
    # 只测只读 POST
    if 'post' in ops and p in ('/api/v1/query', '/api/v1/facets'):
        op = ops['post']
        media = (((op.get('requestBody') or {}).get('content') or {}).get('application/json') or {})
        ex = media.get('examples') or {}
        body = (list(ex.values())[0].get('value') if ex else None) or {}
        if p == '/api/v1/query' and not body:
            body = {'signal': 'traces', 'from': 1, 'to': 2, 'requestType': 'scalar'}
        if p == '/api/v1/facets' and not body:
            body = {'signal': 'traces', 'from': 1, 'to': 2, 'fields': ['service']}
        code, msg = call('POST', p, None, body)
        expected = {int(k) for k in op.get('responses', {}) if str(k).isdigit()}
        results.append({'method': 'POST', 'path': p, 'status': code, 'msg': msg, 'expected': expected})

def accepted(r):
    # 示例路径参数是虚构值，404/409 或未配置依赖时的 503 都证明端点真实可达；
    # 500/501/502 仍视为失败，避免把实现错误当成“可访问”。
    return (
        r['status'] != 0
        and r['status'] not in (500, 501, 502)
        and (200 <= r['status'] < 300 or r['status'] in r['expected'] or r['status'] in (400, 401, 403, 404, 409, 422, 503))
    )

ok = [r for r in results if accepted(r)]
bad = [r for r in results if not accepted(r)]

if AS_JSON:
    print(json.dumps({
        'undocumented': [f'{m} {p}' for m, p in undocumented],
        'missing': [f'{m} {p}' for m, p in missing],
        'probed': len(results), 'ok': len(ok),
        'failed': bad,
    }, ensure_ascii=False, indent=2))
else:
    print(f'路由：代码 {len(routes)} 条 / spec {len(spec_routes)} 条 · 未文档化 {len(undocumented)} · 只在 spec {len(missing)}')
    for m, p in undocumented[:40]:
        print(f'  未文档化 {m} {p}')
    if len(undocumented) > 40:
        print(f'  …还有 {len(undocumented)-40} 条')
    for m, p in missing:
        print(f'  只在 spec {m} {p}')
    print(f'\n实测：{len(ok)}/{len(results)} 通过')
    for r in bad:
        print(f"  {r['status']:>3} {r['method']} {r['path']}  {r['msg']}")
    print(f"\n{len(ok)}/{len(results)} passed")
sys.exit(0 if not bad else 1)
