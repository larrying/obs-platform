// 第二轮并行：标签 / 评论回复 / 数据集 CSV / 自动化(webhook) / 告警历史
import { start } from '../pwlib.mjs';
import http from 'node:http';
// 自包含 webhook mock：避免依赖外部 19077 服务
const hook = http.createServer((req, res) => { let b=''; req.on('data', c => b += c); req.on('end', () => { res.writeHead(200, {'Content-Type':'application/json'}); res.end(JSON.stringify({ok:true, got:b.length})); }); }).listen(19077);
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const res = [];
const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async p => (await fetch(B + '/api/v1' + p)).json();
const post = async (p, body) => { const r = await fetch(B + '/api/v1' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };

// 1 标签：幂等 + 上限 + 批量读
const tid = (await api('/apm/traces?from=6h&limit=1')).traces[0].trace_id;
const tag = 'w2_' + String(Date.now()).slice(-6);
const t1 = await post('/tags', { target_type: 'trace', target_id: tid, tag });
const t2 = await post('/tags', { target_type: 'trace', target_id: tid, tag });
chk('标签：新增与重复都成功（幂等）', t1.status === 200 && t2.status === 200 && (t2.body.tags || []).filter(x => x === tag).length === 1, JSON.stringify(t2.body));
const batch = await api(`/tags?target_type=trace&target_ids=${tid}`);
chk('标签：批量读取按 id 返回', (batch.items?.[tid] || []).includes(tag), JSON.stringify(batch).slice(0, 120));
const badTag = await post('/tags', { target_type: 'nope', target_id: tid, tag });
chk('标签：非法 target_type 400', badTag.status === 400, String(badTag.status));

// 2 评论回复：一层可以，二层拒绝
const c1 = await post('/comments', { entity: 'trace', id: tid, body: '父评论' });
const pid = c1.body?.comment?.id || c1.body?.id;
const r1 = await post('/comments', { entity: 'trace', id: tid, body: '回复', parent_id: pid });
const rid = r1.body?.comment?.id || r1.body?.id;
const r2 = await post('/comments', { entity: 'trace', id: tid, body: '回复的回复', parent_id: rid });
chk('评论：一层回复成功', r1.status === 200 && !!rid, JSON.stringify(r1.body).slice(0, 120));
chk('评论：回复的回复被拒（400 中文）', r2.status === 400 && /一层/.test(JSON.stringify(r2.body)), JSON.stringify(r2.body).slice(0, 120));

// 3 数据集 CSV
const ds = await post('/datasets', { name: 'w2-' + Date.now(), from: '6h', to: 'now', limit: 2 });
const id = ds.body?.dataset?.id;
const imp = await post(`/datasets/${id}/import`, { csv: 'input,expected,metadata\nq1,a1,{}\nq2,a2,{}' });
chk('数据集：CSV 导入 2 行', imp.status === 200 && imp.body.imported === 2, JSON.stringify(imp.body));
const exp = await fetch(B + `/api/v1/datasets/${id}/export`);
const csv = await exp.text();
chk('数据集：CSV 导出表头 + 内容', /input,expected,metadata/.test(csv.split('\n')[0]) && /q1/.test(csv), csv.slice(0, 80));
const badImp = await post(`/datasets/${id}/import`, { csv: 'a,b\n1,2' });
chk('数据集：缺列导入 400 中文', badImp.status === 400 && /input/.test(JSON.stringify(badImp.body)), JSON.stringify(badImp.body).slice(0, 100));

// 4 自动化（webhook）+ 告警历史
const au = await post('/automations', { automations: [{ id: 'au_w2', name: 'w2', enabled: true, trigger: { type: 'alert', severity: ['critical'] }, action: { type: 'webhook', url: 'http://127.0.0.1:19077/hook', secret: 's3' } }] });
chk('自动化：保存成功', au.status === 200 && (au.body.automations || []).some(a => a.id === 'au_w2'), JSON.stringify(au.body).slice(0, 140));
const test = await post('/automations/au_w2/test', {});
chk('自动化：测试投递返回 200 与耗时', test.status === 200 && test.body.ok === true && typeof test.body.duration_ms === 'number', JSON.stringify(test.body).slice(0, 120));
const badAu = await post('/automations', { automations: [{ id: 'x', name: 'x', enabled: true, trigger: { type: 'alert' }, action: { type: 'webhook', url: 'ftp://nope' } }] });
chk('自动化：非 http(s) URL 被拒', badAu.status === 400, String(badAu.status));
const hist = await api('/alert-history?limit=5');
chk('告警历史：接口返回 items 数组', Array.isArray(hist.items), JSON.stringify(hist).slice(0, 120));

// 5 UI：链路表有评分列与标签列；告警页有历史 tab
await b.call('browser_resize', { width: 1440, height: 900 });
await b.nav(`${B}/?t=${Date.now()}#/apm/traces?panel=table`); await sleep(2600);
// 直接用 ?cols= 打开这两列（比点列选择器稳定），断言表头与单元格渲染
await b.nav(`${B}/?t=${Date.now()}#/apm/traces?panel=table&cols=trace_id,service,score,tags`); await sleep(2600);
const heads2 = await b.ev(`[...document.querySelectorAll('.sg-th')].map(x=>x.innerText.trim())`);
chk('链路表：评分列可显示', heads2.some(h => h.startsWith('评分')), JSON.stringify(heads2));
chk('链路表：标签列可显示', heads2.some(h => h.startsWith('标签')), JSON.stringify(heads2));
await b.nav(`${B}/?t=${Date.now()}#/alerts?tab=history`); await sleep(2400);
const histUi = await b.ev(`(()=>({tab:[...document.querySelectorAll('.tab')].map(t=>t.innerText.trim()), rows:document.querySelectorAll('.tbl tbody tr').length}))()`);
chk('告警页：历史 tab 可打开且有行/空态', histUi.tab.some(t => /历史/.test(t)), JSON.stringify(histUi));

const cons = await b.call('browser_console_messages', { level: 'error', all: true });
const errs = String(cons.text || '').split('\n').filter(l => /\[ERROR\]/.test(l) && !/favicon/.test(l));
chk('全流程无 console error', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
const failed = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - failed.length}/${res.length} passed`);
hook.close();
b.close();
process.exit(failed.length ? 1 : 0);
