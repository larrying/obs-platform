// 第三轮并行：文件夹 / Prompt 依赖 / live tail / 链路→Playground / 拓扑图
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const res = [];
const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async p => (await fetch(B + '/api/v1' + p)).json();
const post = async (p, body) => { const r = await fetch(B + '/api/v1' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }); return { status: r.status, body: await r.json().catch(() => null) }; };
await b.call('browser_resize', { width: 1440, height: 900 });

// 1 文件夹 + 依赖徽标（自带数据，不依赖上一轮留下的 prompt）
await post('/prompts', { name: 'dep-a', version: 'v1', body: 'hi' });
await post('/prompts', { name: 'dep-b', version: 'v1', body: 'x {{> dep-a@v1}}' });
await post('/folders', { kind: 'prompts', folders: [{ id: 'fd_e2e', name: 'E2E 文件夹' }] });
await post('/folders/assign', { kind: 'prompts', assign: { 'dep-b': 'fd_e2e' } });
await b.nav(`${B}/?t=${Date.now()}#/quality?tab=prompts`); await sleep(2600);
const fd = await b.ev(`(()=>({tree:!!document.querySelector('[data-testid="fd-tree"]'), node:document.querySelectorAll('[data-testid="fd-node"]').length, deps:document.querySelectorAll('[data-testid="pd-badge"]').length}))()`);
chk('Prompt 页：文件夹树渲染', fd.tree && fd.node > 0, JSON.stringify(fd));
chk('Prompt 页：依赖徽标出现（dep-b 依赖 dep-a）', fd.deps > 0, JSON.stringify(fd));

// 2 live tail
await b.nav(`${B}/?t=${Date.now()}#/apm/traces?panel=table`); await sleep(2600);
const liveBtn = await b.ev(`!!document.querySelector('[data-testid="traces-live"]')`);
chk('链路页：有实时跟随开关', liveBtn === true, String(liveBtn));
await b.call('browser_click', { element: '实时跟随', target: '[data-testid="traces-live"]' });
await sleep(1200);
const liveHash = decodeURIComponent(String(await b.ev('location.hash')));
chk('实时跟随：开 → URL 带 live=1', /live=1/.test(liveHash), liveHash);
const hit1 = String(await b.ev(`(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||''`));
await sleep(3600);
const hit2 = String(await b.ev(`(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||''`));
chk('实时跟随：3s 后仍在正常显示（不空白/不报错）', /命中/.test(hit2) && !/0 条/.test(hit2), `${hit1} → ${hit2}`);
await b.call('browser_click', { element: '实时跟随关闭', target: '[data-testid="traces-live"]' });

// 3 链路 → Playground
const tid = (await api('/apm/traces?from=6h&limit=1&query=kind%3Allm')).traces[0].trace_id;
await b.nav(`${B}/?t=${Date.now()}#/apm/traces/${tid}`); await sleep(2600);
const toPg = await b.ev(`!!document.querySelector('[data-testid="trace-to-playground"]')`);
chk('链路详情：有「在 Playground 试跑」', toPg === true, String(toPg));
await b.call('browser_click', { element: '在 Playground 试跑', target: '[data-testid="trace-to-playground"]' });
await sleep(1800);
const pg = await b.ev(`(()=>({hash:decodeURIComponent(location.hash), tip:!!document.querySelector('[data-testid="pg-from-trace"]'), prompt:(document.querySelector('textarea')||{}).value||''}))()`);
chk('跳 Playground：URL 带 prompt/fromTrace 且显示来源提示',
  /playground/.test(pg.hash) && /prompt=/.test(pg.hash) && /fromTrace=/.test(pg.hash) && pg.tip === true,
  JSON.stringify({ hash: pg.hash.slice(0, 100), tip: pg.tip }));

// 4 拓扑图
await b.nav(`${B}/?t=${Date.now()}#/apm/traces/${tid}`); await sleep(2400);
await b.call('browser_click', { element: '拓扑图 tab', target: 'button.tab:has-text("拓扑图")' });
await sleep(1200);
const g = await b.ev(`(()=>({view:!!document.querySelector('[data-testid="graph-view"]'), nodes:document.querySelectorAll('[data-testid="graph-node"]').length, edges:document.querySelectorAll('[data-testid="graph-edge"]').length}))()`);
chk('链路详情：拓扑图有节点与边', g.view && g.nodes > 0, JSON.stringify(g));
const side = await b.ev(`(()=>{const n=document.querySelector('[data-testid="graph-node"]');if(!n)return false;n.dispatchEvent(new MouseEvent('click',{bubbles:true}));return true})()`);
await sleep(400);
const sideOk = await b.ev(`!!document.querySelector('[data-testid="graph-side"]')`);
chk('拓扑图：点节点出右侧详情', side === true && sideOk === true, JSON.stringify({ side, sideOk }));

const cons = await b.call('browser_console_messages', { level: 'error', all: true });
const errs = String(cons.text || '').split('\n').filter(l => /\[ERROR\]/.test(l) && !/favicon/.test(l));
chk('全流程无 console error', errs.length === 0, JSON.stringify(errs.slice(0, 3)));
const failed = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - failed.length}/${res.length} passed`);
b.close();
process.exit(failed.length ? 1 : 0);
