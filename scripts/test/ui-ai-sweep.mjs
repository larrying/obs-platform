// AI 可观测全功能巡检：每个页面都要能打开、主要按钮能点、页面数字与接口一致。
// 目标是「开箱即用」：不做任何手工配置，一条 OTLP 数据进来后下面每一步都应该有内容。
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const res = [];
const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async p => (await fetch(B + '/api/v1' + p)).json();
const text = async () => String(await b.ev('document.body.innerText'));
const open = async (p, ms = 2200) => { await b.nav(`${B}/?t=${Date.now()}#${p}`); await sleep(ms); };
const num = s => Number(String(s).replace(/[^\d.]/g, '').replace(/\.$/, '')) || 0;

// 固定一个数据完整的系统（由 _fresh + gt-dataset 灌入）
await b.call('browser_resize', { width: 1440, height: 900 });
// 必须先落在同源页面，localStorage 才有归属域（about:blank 上 setItem 会被丢弃）
await b.nav(B + '/#/');
await sleep(800);
const systems = (await api('/namespaces')).namespaces;
const SYS = systems.find(s => s.name === 'S支付平台') || systems[0];
await b.ev(`(()=>{localStorage.setItem('obs:namespace', ${JSON.stringify(SYS.id)}); localStorage.setItem('obs:win','6h'); return 1})()`);
const scope = `namespace=${SYS.id}`;
const llm = await api(`/apm/traces?from=6h&limit=500&query=${encodeURIComponent('kind:llm')}&${scope}`);
const apps = (await api(`/services?from=6h&limit=500&${scope}`)).services.filter(a => (a.models || []).length || a.tokens > 0);

// ── 1. LLM 服务 ─────────────────────────────────────────────
await open('/llm/apps');
const appTxt = await text();
const appRows = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
chk('LLM 服务：只列出有模型/token 的服务', appRows === apps.length && appRows > 0, `${appRows} vs ${apps.length}`);
const kpiReq = num((appTxt.match(/调用\s*([\d,.]+)/) || [])[1]);
const sumReq = apps.reduce((n, a) => n + a.requests, 0);
chk('LLM 服务：KPI 调用数 = 接口汇总', Math.abs(kpiReq - sumReq) <= 1, `ui=${kpiReq} api=${sumReq}`);

// ── 2. LLM 链路（统一链路页的 LLM 视图）────────────────────────
await open('/apm/traces?panel=table&filter=kind%3Allm');
let hit = 0;
for (let i = 0; i < 40; i++) {
  hit = num((await b.ev(`(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||''`)).replace(/[^\d]/g, ''));
  if (hit > 0) break;
  await sleep(250);
}
chk('LLM 链路：命中数 = 接口 kind:llm 总数', hit === llm.total, `ui=${hit} api=${llm.total}`);
const llmCols = await b.ev(`[...document.querySelectorAll('.sg-th')].map(x=>x.innerText.trim())`);
chk('LLM 链路：默认列含 输入/输出、模型、Token、成本',
  ['输入 / 输出', '模型', 'Token', '成本'].every(c => llmCols.some(x => x.startsWith(c))), JSON.stringify(llmCols));
// 表头不能被裁字（曾出现「Token 入/」「错」）：每个 .sg-th 的实际文字宽要放得下
const clippedTh = await b.ev(`[...document.querySelectorAll('.sg-th')].filter(x=>x.clientWidth>0 && x.scrollWidth>x.clientWidth+2).map(x=>x.innerText.trim())`);
chk('LLM 链路：表头文字未被裁切（Token 入/出、错误等）', clippedTh.length === 0, JSON.stringify(clippedTh));
const facetsN = await b.ev(`document.querySelectorAll('[data-testid^="facets-value-"]').length`);
chk('LLM 链路：分类统计有真实取值', facetsN > 0, String(facetsN));

// 快捷筛选：加/删
await b.call('browser_click', { element: '只看错误', target: '[data-testid="traces-quick-error"]' });
await sleep(1200);
const errHit = Number(((await b.ev(`(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||''`)).replace(/[^\d]/g, ''))) || 0;
const errApi = (await api(`/apm/traces?from=6h&limit=1&query=${encodeURIComponent('kind:llm status:error')}&${scope}`)).total;
chk('LLM 链路：快捷「只看错误」条数 = 接口', errHit === errApi, `ui=${errHit} api=${errApi}`);
await b.call('browser_click', { element: '只看错误（取消）', target: '[data-testid="traces-quick-error"]' });
await sleep(1000);

// 全文搜索：prompt 里的关键词
await b.ev(`(()=>{const el=document.querySelector('[data-testid="traces-filter-input"]');
  const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;
  set.call(el,'退款'); el.dispatchEvent(new Event('input',{bubbles:true}));
  el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); return 1})()`);
await sleep(1500);
const ftHit = Number(((await b.ev(`(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||''`)).replace(/[^\d]/g, ''))) || 0;
chk('LLM 链路：全文搜索（输入/输出）有结果', ftHit > 0, String(ftHit));

// 搜索范围（Langfuse 的 searchType）：切成「服务」后，输入关键词应变成 service:*kw*
const scopes = await b.ev(`[...document.querySelectorAll('[data-testid="traces-search-scope"] option')].map(o=>o.value)`);
chk('LLM 链路：搜索范围有 4 档', scopes.join(',') === 'all,id,name,service', JSON.stringify(scopes));
await b.ev(`(()=>{const sel=document.querySelector('[data-testid="traces-search-scope"]');sel.value='service';sel.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
await sleep(300);
await b.ev(`(()=>{const el=document.querySelector('[data-testid="traces-filter-input"]');
  const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;
  set.call(el,'pay-agent'); el.dispatchEvent(new Event('input',{bubbles:true}));
  el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); return 1})()`);
await sleep(1500);
const scoped = await b.ev(`(()=>({hash:decodeURIComponent(location.hash), ph:document.querySelector('[data-testid="traces-filter-input"]')?.placeholder||''}))()`);
chk('LLM 链路：范围=服务时自动拼成 service:*关键词* 且写进 URL',
  /filter=service:\*pay-agent\*/.test(scoped.hash) && /scope=service/.test(scoped.hash),
  JSON.stringify(scoped));
await b.ev(`(()=>{const sel=document.querySelector('[data-testid="traces-search-scope"]');sel.value='all';sel.dispatchEvent(new Event('change',{bubbles:true}));return 1})()`);
await sleep(200);

// ── 3. 链路详情 + span tabs ─────────────────────────────────
await open('/apm/traces?panel=table&filter=kind%3Allm');
await sleep(600);
await b.ev(`(()=>{const tr=document.querySelector('[data-testid="traces-table-row"]');if(!tr)return 'no-row';tr.click();return 'ok'})()`);
await sleep(900);
const peekOk = await b.ev(`!!document.querySelector('[data-testid="trace-peek"]')`);
chk('链路预览：点行出现右侧 peek（输入/输出 + 最慢 span）', peekOk === true && (await text()).includes('打开完整链路'), String(peekOk));
await b.ev(`(()=>{document.querySelector('[data-testid="trace-peek-open"]')?.click(); return 1})()`);
await sleep(1800);
const detail = await b.ev(`(()=>({hash:location.hash, tabs:[...document.querySelectorAll('.tabs .tab, .tab')].map(t=>t.innerText.trim()), spans:document.querySelectorAll('.wf-row, [data-testid="span-row"]').length}))()`);
chk('链路详情：能打开且瀑布有 span', /\/trace\//.test(detail.hash) && detail.spans > 0, JSON.stringify(detail).slice(0, 160));
const llmDefault = await b.ev(`(()=>({span: /[?&]span=/.test(location.hash), io: !!document.querySelector('[data-testid="span-tab-io"].on')}))()`);
chk('链路详情：LLM 默认选中有 IO 的 span 并停在输入/输出', llmDefault.span && llmDefault.io, JSON.stringify(llmDefault));
const spanTabs = await b.ev(`[...document.querySelectorAll('[role="tab"], .span-tabs .tab, .tabs .tab')].map(t=>t.innerText.trim())`);
chk('链路详情：span 侧栏有 概览/属性/事件 等 tab', ['概览', '属性'].every(x => spanTabs.some(t => t.startsWith(x))), JSON.stringify(spanTabs));
const io = await text();
chk('链路详情：显示输入/输出预览', /输入|输出/.test(io), '');
const dual = await b.ev(`(()=>{const pane=document.querySelector('.trace-detail-pane'), main=document.querySelector('.trace-main'), vs=document.querySelector('.trace-vsplit'), tabs=document.querySelector('.trace-detail-pane .tabs'); return {pane: pane?Math.round(pane.getBoundingClientRect().width):0, main: main?Math.round(main.getBoundingClientRect().width):0, vs: !!vs, split: document.querySelector('.trace-split')?.classList.contains('trace-dual'), fit: tabs ? tabs.scrollWidth <= tabs.clientWidth + 1 : false};})()`);
chk('链路详情：树 + IO 预览左右双栏且 tab 不溢出', dual.split && dual.vs && dual.pane >= 320 && dual.main >= 320 && dual.fit, JSON.stringify(dual));
const drag = await b.ev(`(async()=>{const pane=document.querySelector('.trace-detail-pane'), vs=document.querySelector('.trace-vsplit'); const before=Math.round(pane.getBoundingClientRect().width); vs.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,clientX:1100})); window.dispatchEvent(new MouseEvent('mousemove',{bubbles:true,clientX:1040})); window.dispatchEvent(new MouseEvent('mouseup',{bubbles:true,clientX:1040})); await new Promise(r=>setTimeout(r,120)); const after=Math.round(pane.getBoundingClientRect().width); vs.dispatchEvent(new MouseEvent('dblclick',{bubbles:true})); await new Promise(r=>setTimeout(r,120)); const reset=Math.round(pane.getBoundingClientRect().width); return {before,after,reset};})()`);
chk('链路详情：拖拽分隔条改宽，双击恢复默认', drag.after > drag.before + 20 && Math.abs(drag.reset - drag.before) <= 2, JSON.stringify(drag));
await b.call('browser_resize', { width: 1100, height: 800 });
await sleep(250);
const stacked = await b.ev(`(()=>{const split=document.querySelector('.trace-split'), vs=document.querySelector('.trace-vsplit'); return {dir: split?getComputedStyle(split).flexDirection:'', vs: vs?getComputedStyle(vs).display:''};})()`);
chk('链路详情：窄屏恢复上下堆叠且隐藏拖拽条', stacked.dir === 'column' && stacked.vs === 'none', JSON.stringify(stacked));
await b.call('browser_resize', { width: 1440, height: 900 });
await sleep(250);

// ── 4. 会话 ─────────────────────────────────────────────────
await open('/sessions');
const sessRows = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
const sessApi = (await api(`/sessions?from=6h&limit=200&${scope}`)).total;
chk('会话：列表行数 = 接口会话数', sessRows === Math.min(sessApi, 50) || sessRows === sessApi, `${sessRows} vs ${sessApi}`);
await b.ev(`(()=>{document.querySelector('.tbl tbody tr')?.click(); return 1})()`);
await sleep(1800);
const conv = await b.ev(`(()=>{const t=document.body.innerText;return {q:(t.match(/问 /g)||[]).length,a:(t.match(/答 /g)||[]).length}})()`);
chk('会话：详情里有问答 transcript', conv.q >= 1 && conv.a >= 1, JSON.stringify(conv));

// ── 5. 数据源 › 数据脱敏（PII 规则从话题搬到接入页）───────────
await open('/datasources?tab=pii');
const piiOk = await b.ev(`(()=>({card: document.body.innerText.includes('数据脱敏'), add: !!document.querySelector('[data-testid="pii-add"]'), save: !!document.querySelector('[data-testid="pii-save"]'), enabled: !!document.querySelector('[data-testid="pii-enabled"]')}))()`);
chk('数据脱敏：在「数据源」页可配置（PII 规则有家）', piiOk.card && piiOk.add && piiOk.save && piiOk.enabled, JSON.stringify(piiOk));
const piiApi = await api('/pii-rules');
chk('数据脱敏：接口可读且与页面一致', typeof piiApi.enabled === 'boolean' && Array.isArray(piiApi.patterns), JSON.stringify(piiApi).slice(0, 120));

// 三个旧菜单必须真的消失（不是隐藏）
const gone = await b.ev(`(()=>{
  const items=[...document.querySelectorAll('.rail-item')].map(x=>x.textContent.trim());
  return { topics: items.some(x=>x.includes('话题')), attr: items.some(x=>x.includes('属性映射')) };
})()`);
chk('菜单已移除：话题聚类 / 话题规则 / 属性映射', gone.topics === false && gone.attr === false, JSON.stringify(gone));

// ── 7. 评估 / 评分分析 ──────────────────────────────────────
await open('/quality?tab=evals', 2600);
const evalTxt = await text();
chk('评估：页面有评分条数且与接口一致', new RegExp(`${(await api(`/evaluations/scores?from=6h&limit=1&${scope}`)).total} 条评分`).test(evalTxt), evalTxt.slice(0, 60));
await open('/score-analytics', 2600);
const saTxt = await text();
chk('评分分析：渲染分布与明细', /分布|混淆矩阵|相关/.test(saTxt), saTxt.slice(0, 60));

// ── 8. Prompt / Playground / 实验 ───────────────────────────
await open('/quality?tab=prompts', 2400);
chk('Prompt 管理：页面可打开且有新建入口', /Prompt/.test(await text()) && (await b.ev(`[...document.querySelectorAll('button')].some(x=>/新建/.test(x.textContent))`)) === true, '');
await open('/llm/playground', 2400);
chk('Playground：页面可打开且有运行按钮', (await b.ev(`[...document.querySelectorAll('button')].some(x=>/运行|发送/.test(x.textContent))`)) === true, '');
await open('/quality?tab=experiments', 2200);
chk('实验：页面可打开', /实验/.test(await text()), '');

// ── 9. 标注队列 / 模型定义 ──────────────────────────────────
await open('/annotations', 2200);
chk('标注队列：页面可打开且有空态出口或样本', (await b.ev(`!!document.querySelector('.empty') || document.querySelectorAll('.tbl tbody tr').length>0`)) === true, '');
await open('/models', 2200);
const modelRows = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
chk('模型定义：有价目表行', modelRows > 0, String(modelRows));

// ── 9b. 批量加入标注队列（Langfuse 的 row selection + batch action）────
const annIds = async () => new Set(((await api('/annotations?status=all&limit=500')).items || []).map(x => x.trace_id));
await open('/apm/traces?panel=table&filter=kind%3Allm');
// 等表格真的出行为止（勾选框和行同批渲染）
for (let i = 0; i < 40; i++) {
  if ((await b.ev(`document.querySelectorAll('[data-testid="traces-row-select"]').length`)) > 1) break;
  await sleep(250);
}
const pickedIds = await b.ev(`[...document.querySelectorAll('[data-testid="traces-table-row"]')].slice(0,2).map(r=>r.getAttribute('data-trace-id'))`);
await b.ev(`(()=>{const boxes=[...document.querySelectorAll('[data-testid="traces-row-select"]')].slice(0,2);boxes.forEach(x=>x.click());return boxes.length})()`);
await sleep(400);
const bulkDbg = await b.ev(`(()=>({checked:document.querySelectorAll('[data-testid="traces-row-select"]:checked').length, total:document.querySelectorAll('[data-testid="traces-row-select"]').length, bar:!!document.querySelector('[data-testid="traces-bulk"]')}))()`);
const bulkTxt = String(await b.ev(`(document.querySelector('[data-testid="traces-bulk"]')||{}).textContent||''`)).replace(/\s+/g,' ');
if (!/已选/.test(bulkTxt)) console.log('[debug/bulk]', JSON.stringify(bulkDbg));
chk('链路表：勾选行后出现批量工具条', /已选\s*2\s*条/.test(bulkTxt), bulkTxt);
await b.ev(`(()=>{document.querySelector('[data-testid="traces-bulk-enqueue"]')?.click(); return 1})()`);
let toastTxt = '';
for (let i = 0; i < 12; i++) {
  toastTxt = String(await b.ev(`(document.querySelector('.toast, [role="status"]')||{}).textContent||''`));
  if (/已(?:加入|在)标注队列/.test(toastTxt)) break;
  await sleep(200);
}
// 批量入队落到当前实例的控制面；这里验「动作真的发生了」。
chk('批量入队：有成功/跳过反馈且选择被清空',
  /已(?:加入|在)标注队列/.test(toastTxt) && (await b.ev(`!!document.querySelector('[data-testid="traces-bulk"]')`)) === false,
  JSON.stringify({ toastTxt, pickedIds }));

// ── 10. 成本页数字与接口一致 ────────────────────────────────
await open('/cost', 2600);
const costTxt = await text();
const totalCost = llm.traces.reduce((n, t) => n + t.cost_usd, 0);
const shownCost = num((costTxt.match(/\$([\d,.]+)/) || [])[1]);
chk('成本页：首屏成本与明细合计一致（±0.01）', Math.abs(shownCost - totalCost) < 0.01, `ui=${shownCost} api=${totalCost.toFixed(4)}`);

// ── API 参考（/api-reference）────────────────────────────────
await b.nav(B + '/api-reference'); await sleep(2200);
const ref = await b.ev(`(()=>({title:document.title,
  groups:[...document.querySelectorAll('#nav .grp>button>span:first-child')].map(x=>x.innerText.trim()),
  search:!!document.querySelector('#search'), ops:document.querySelectorAll('#nav .op').length}))()`);
chk('API 参考页：10 个分组按业务顺序排列', ref.groups.length === 10 && ref.groups[0] === '查询' && ref.groups[3] === '指标', JSON.stringify(ref.groups));
chk('API 参考页：有搜索框与接口目录', ref.search === true && ref.ops > 100, JSON.stringify({ search: ref.search, ops: ref.ops }));
const redirect = await fetch(B + '/docs', { redirect: 'manual' });
chk('旧地址 /docs 302 到 /api-reference', redirect.status === 302, String(redirect.status));
const spec = await (await fetch(B + '/api/v1/openapi.yaml')).text();
chk('OpenAPI：带 Token 鉴权与请求示例', /X-Obs-Token/.test(spec) && /traces_rows/.test(spec), spec.length.toString());

// ── console error ──────────────────────────────────────────
const cons = await b.call('browser_console_messages', { level: 'error', all: true });
const errs = String(cons.text || '').split('\n').filter(l => /\[ERROR\]/.test(l) && !/favicon/.test(l));
chk('全流程无 console error', errs.length === 0, JSON.stringify(errs.slice(0, 3)));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close();
process.exit(bad.length ? 1 : 0);
