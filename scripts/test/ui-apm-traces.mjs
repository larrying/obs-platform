// APM 链路页（profile='apm'）四视图回归：对齐 SigNoz Traces Explorer 的 List / Table /
// Timeseries / Flame，外加统一查询条与 facets 侧栏。
//
// 断言的都是「口径」，不是像素：
//   · 命中数只认接口（rows→total、series→分桶之和、scalar→value），页面不许自己加；
//   · 分桶之和必须等于 scalar（后端构造出来的等式，对不上说明 series/scalar 走了两套 filter）；
//   · 四视图切换只换画法，filter / from / to 一律不动（视图不进查询条件）；
//   · Table 的列选择与服务端排序都写在 URL 上（?cols= / ?sort=&dir=），刷新可还原；
//   · 非法表达式就地报错且保留上一次结果（P1）。
//
// 运行：node scripts/test/ui-apm-traces.mjs [base]（默认 http://127.0.0.1:18700）
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = [];
const chk = (n, ok, d = '') => {
  res.push([n, ok]);
  console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d));
};
const poll = async (fn, ms = 15000) => {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(250);
  }
  return last;
};
/** 打开 hash 路由并破缓存（与既有套件一致：页面会缓存 /api 响应）。 */
const open = async (path, wait = 1800) => {
  await b.nav(`${B}/?t=${Date.now()}#${path}`);
  await sleep(wait);
};
/**
 * 直接查接口，作为页面数字的对照（同源，走的是页面自己用的那条 POST /api/v1/query）。
 * 浏览器刚启动时页面可能还没加载完，相对路径的 fetch 会失败——重试几次，拿不到就返回 {}。
 */
const apiQuery = async body => {
  for (let i = 0; i < 4; i++) {
    const r = await b.ev(`fetch('/api/v1/query', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(${JSON.stringify(
      body,
    )})}).then(r=>r.json())`);
    if (r && typeof r === 'object') return r;
    await sleep(800);
  }
  return {};
};
const urlState = () =>
  b.ev(`(()=>{const q=new URLSearchParams(location.hash.split('?')[1]||'');return {
    hash: location.hash, panel: q.get('panel'), filter: q.get('filter'), namespace: q.get('namespace'),
    from: q.get('from'), to: q.get('to'), cols: q.get('cols'), sort: q.get('sort'), dir: q.get('dir'),
    group: q.get('group'), step: q.get('step'), trace: q.get('trace'),
  };})()`);
/** 页面上的命中数（「本次查询命中 N 条」里的 N）。 */
const hitNumber = async () =>
  b.ev(`(()=>{const t=(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||'';
    const m=t.match(/([\\d,]+)/);return m?Number(m[1].replace(/,/g,'')):null;})()`);

// ---------------------------------------------------------------------------
// 0 · 先问接口：哪段窗口真的有链路（不写死时间，实例数据可能早就灌好了）
// ---------------------------------------------------------------------------
// 先打开一个同源页面：相对路径 /api/v1/query 要在页面上下文里发（与页面自己用的完全同一条接口）。
await b.nav(`${B}/?t=${Date.now()}#/apm/traces`);
const probeTo = Date.now();
let probeRows = [];
for (let i = 0; i < 20 && !probeRows.length; i++) {
  await sleep(1000);
  const probe = await apiQuery({ signal: 'traces', from: probeTo - 7 * 86400_000, to: probeTo, requestType: 'rows', limit: 500 });
  probeRows = (probe && probe.rows) || [];
}
if (!probeRows.length) {
  console.log('FAIL  实例里没有任何链路数据，无法验证（先灌数据再跑本套件）');
  b.close();
  process.exit(1);
}
const system = probeRows[0].namespace || '';
// 前后各留 1 分钟：桶要对齐，且链路不能压在窗口边界上
const from = Math.min(...probeRows.map(r => r.start_ms)) - 60_000;
const to = Math.max(...probeRows.map(r => r.end_ms || r.start_ms)) + 60_000;
const service = probeRows[0].service;
/** 顶栏「系统」作用域折算成 DSL 里的 namespace: 条件（与 ApmTraceExplorer 的 withSystemScope 同一条规则）。 */
const scoped = filter => {
  if (!system) return filter;
  if (/(^|\s|\()-?namespace:/.test(filter)) return filter;
  return filter ? `namespace:${system} ${filter}` : `namespace:${system}`;
};
const baseQs = `namespace=${encodeURIComponent(system)}&from=${from}&to=${to}`;

// ---------------------------------------------------------------------------
// 1 · List：每条链路一张卡；命中数 = 接口 rows.total
// ---------------------------------------------------------------------------
await open(`/apm/traces?panel=list&${baseQs}`);
const cardsReady = await poll(async () => ((await b.ev(`document.querySelectorAll('[data-testid="traces-card"]').length`)) > 0));
const listApi = await apiQuery({ signal: 'traces', from, to, filter: scoped(''), requestType: 'rows', limit: 200 });
const list = await b.ev(`(()=>{const c=document.querySelector('[data-testid="traces-card"]');
  return {cards: document.querySelectorAll('[data-testid="traces-card"]').length,
    id: c?c.dataset.traceId:'', text: c?c.innerText:'',
    hitSource: (document.querySelector('[data-testid="traces-hit-source"]')||{}).innerText||''};})()`);
const listHit = await hitNumber();
chk('List：卡片已渲染（一条链路一张卡）', cardsReady === true && list.cards > 0, JSON.stringify({ cards: list.cards }));
chk('List：命中数 = 接口 rows.total（不前端自己加）', listHit === listApi.total && listHit > 0,
  `页面 ${listHit} / 接口 ${listApi.total}`);
chk('List：卡片写明命中数统计口径（不暴露接口字段名）', /实时统计/.test(list.hitSource) && !/rows/.test(list.hitSource), list.hitSource);
chk('List：卡片含 服务·操作 / span 数 / 短链路 ID', list.text.includes(service) && /span/.test(list.text) && list.id.length > 12,
  JSON.stringify({ service, text: list.text.replace(/\n/g, ' | ').slice(0, 120), id: list.id }));

// ---------------------------------------------------------------------------
// 2 · 点卡直达链路详情（不是抽屉、不是二次确认）
// ---------------------------------------------------------------------------
await b.ev(`(()=>{document.querySelector('[data-testid="traces-card"]').click();return 1})()`);
const detail = await poll(async () => {
  const h = String(await b.ev('location.hash'));
  return /#\/apm\/traces\//.test(h) ? h : false;
}, 8000);
chk('List：点卡片直达链路详情路由', /#\/apm\/traces\//.test(String(detail)) && String(detail).includes(list.id),
  JSON.stringify({ detail, id: list.id }));

// ---------------------------------------------------------------------------
// 3 · 查询条：回车提交表达式 → URL / chips / 命中数三方一致
// ---------------------------------------------------------------------------
await open(`/apm/traces?panel=list&${baseQs}`);
await poll(async () => (await b.ev(`document.querySelectorAll('[data-testid="traces-card"]').length`)) > 0);
const filter = `service:${service}`;
await b.ev(`(()=>{
  const ta = document.querySelector('[data-testid="traces-filter-input"]');
  const set = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  set.call(ta, ${JSON.stringify(filter)});
  ta.dispatchEvent(new Event('input', {bubbles:true}));
  ta.focus();
  return ta.value;})()`);
await b.call('browser_press_key', { key: 'Enter' });
const submitted = await poll(async () => {
  const st = await urlState();
  return st.filter === filter ? st : false;
}, 8000);
const afterSubmit = await b.ev(`(()=>({
  chip: (document.querySelector('[data-testid="traces-chip-service"]')||{}).innerText||'',
  cards: document.querySelectorAll('[data-testid="traces-card"]').length,
}))()`);
const filteredApi = await apiQuery({ signal: 'traces', from, to, filter: scoped(filter), requestType: 'rows', limit: 200 });
const filteredHit = await hitNumber();
chk('查询条：回车提交后表达式进 URL 且生成 chip',
  !!submitted && /service/.test(afterSubmit.chip) && afterSubmit.chip.includes(service),
  JSON.stringify({ submitted, chip: afterSubmit.chip }));
chk('查询条：过滤后命中数 = 接口值', filteredHit === filteredApi.total && filteredHit > 0,
  `页面 ${filteredHit} / 接口 ${filteredApi.total}`);
chk('查询条：过滤后列表同步刷新（卡片数 = 命中数 或 受上限）',
  afterSubmit.cards > 0 && afterSubmit.cards === Math.min(filteredApi.total, 200),
  JSON.stringify({ cards: afterSubmit.cards, total: filteredApi.total }));

// ---------------------------------------------------------------------------
// 4 · 四视图切换只换画法：filter / from / to / system 一律不动
// ---------------------------------------------------------------------------
const viewHops = [];
let stable = true;
for (const view of ['table', 'timeseries', 'trace', 'list']) {
  await b.ev(`(()=>{const el=document.querySelector('[data-testid="traces-panel-${view}"]');el&&el.click();return !!el})()`);
  await sleep(1800);
  const st = await urlState();
  // 默认值不写进 URL（链接保持短）：panel 缺省就是 table（Langfuse/SigNoz 都是表格优先），dir 缺省就是 desc
  viewHops.push({ view, panel: st.panel ?? 'table', filter: st.filter, from: st.from, to: st.to, namespace: st.namespace });
  if ((st.panel ?? 'table') !== view || st.filter !== filter || st.from !== String(from) || st.to !== String(to) || st.namespace !== system) stable = false;
}
chk('四视图切换不重置查询条件（filter/from/to/system 原样保留）', stable, JSON.stringify(viewHops));

// ---------------------------------------------------------------------------
// 5 · Table：列选择进 URL ?cols=，服务端排序进 ?sort=&dir=
// ---------------------------------------------------------------------------
await b.ev(`(()=>{const el=document.querySelector('[data-testid="traces-panel-table"]');el&&el.click();return !!el})()`);
await poll(async () => (await b.ev(`document.querySelectorAll('[data-testid="traces-table-row"]').length`)) > 0);
const headsBefore = await b.ev(`[...document.querySelectorAll('[data-testid="traces-table-grid"] thead th')].map(t=>t.innerText.replace(/[⇅↑↓↕]/g,'').trim())`);
const opened = await b.ev(`(()=>{const btn=document.querySelector('[data-testid="traces-table"] button');if(!btn)return false;btn.click();return true})()`);
await sleep(400);
const picked = await b.ev(`(()=>{const l=[...document.querySelectorAll('.menu label')].find(x=>x.textContent.trim()==='成本');
  const i=l&&l.querySelector('input');if(!i)return false;i.click();return true})()`);
await sleep(1200);
const colsState = await urlState();
const headsAfter = await b.ev(`[...document.querySelectorAll('[data-testid="traces-table-grid"] thead th')].map(t=>t.innerText.replace(/[⇅↑↓↕]/g,'').trim())`);
chk('Table：列选择写进 URL ?cols= 且表头随之变化',
  opened && picked && /(^|,)cost_usd(,|$)/.test(String(colsState.cols)) && headsAfter.includes('成本') && !headsBefore.includes('成本'),
  JSON.stringify({ cols: colsState.cols, headsBefore, headsAfter }));

// 服务端排序：点两次「耗时」→ dir 依次 desc/asc；行序单调，且与接口同排序的前 N 行逐条一致
const clickSort = () => b.ev(`(()=>{const th=document.querySelector('[data-testid="traces-sort-duration_ms"]');if(!th)return false;th.click();return true})()`);
await clickSort();
await poll(async () => (await urlState()).sort === 'duration_ms');
await sleep(1500);
const descState = await urlState();
await clickSort();
const ascState = await poll(async () => {
  const st = await urlState();
  return st.sort === 'duration_ms' && st.dir === 'asc' ? st : false;
}, 8000);
await sleep(1500);
const uiSecs = await b.ev(`[...document.querySelectorAll('[data-testid="traces-table-row"]')].map(e=>Number(e.dataset.durationMs))`);
const apiSecs = await apiQuery({ signal: 'traces', from, to, filter: scoped(filter), requestType: 'rows', limit: 500, order: 'duration_ms', dir: 'asc' });
const apiDurs = ((apiSecs && apiSecs.rows) || []).map(r => r.duration_ms).slice(0, uiSecs.length);
const mono = uiSecs.every((v, i) => i === 0 || uiSecs[i - 1] <= v);
chk('Table：点列头写进 URL ?sort=&dir=（服务端排序）',
  descState.sort === 'duration_ms' && (descState.dir ?? 'desc') === 'desc' && !!ascState,
  JSON.stringify({ desc: { sort: descState.sort, dir: descState.dir ?? 'desc（缺省值不写进 URL）' }, asc: ascState && { sort: ascState.sort, dir: ascState.dir } }));
chk('Table：升序行序单调且与接口同排序逐条一致（排序确实在服务端）',
  mono && uiSecs.length > 0 && JSON.stringify(uiSecs) === JSON.stringify(apiDurs),
  JSON.stringify({ uiSecs: uiSecs.slice(0, 6), apiDurs: apiDurs.slice(0, 6) }));

// ---------------------------------------------------------------------------
// 6 · Timeseries：分桶之和 = scalar = 页面命中数；GroupBy / step 进 URL
// ---------------------------------------------------------------------------
await b.ev(`(()=>{const el=document.querySelector('[data-testid="traces-panel-timeseries"]');el&&el.click();return !!el})()`);
await poll(async () => (await b.ev(`!!document.querySelector('[data-testid="traces-series-check"]')`)) === true);
await sleep(1500);
const step = await b.ev(`(document.querySelector('[data-testid="traces-step"]')||{}).value||''`);
const groupNow = (await urlState()).group || 'service';
const seriesApi = await apiQuery({ signal: 'traces', from, to, filter: scoped(filter), requestType: 'series', groupBy: [groupNow], step });
const scalarApi = await apiQuery({ signal: 'traces', from, to, filter: scoped(filter), requestType: 'scalar', aggregations: [{ fn: 'count' }] });
const bucketSum = ((seriesApi && seriesApi.series) || []).reduce(
  (a, s) => a + (s.points || []).reduce((x, p) => x + p[1], 0), 0);
const tsCheck = await b.ev(`(()=>{const e=document.querySelector('[data-testid="traces-series-check"]');return {
  text: e?e.innerText:'', canvas: document.querySelectorAll('canvas').length};})()`);
const tsHit = await hitNumber();
chk('Timeseries：接口分桶之和 = scalar.value（同一 filter 的两种形状）',
  bucketSum === scalarApi.value && bucketSum > 0, `分桶之和 ${bucketSum} / scalar ${scalarApi.value}`);
chk('Timeseries：页面把这条等式标成「✓ 相等」，命中数 = scalar', /✓ 相等/.test(tsCheck.text) && tsHit === scalarApi.value,
  JSON.stringify({ text: tsCheck.text.replace(/\n/g, ' '), tsHit, scalar: scalarApi.value }));
chk('Timeseries：两条折线已用 ECharts 画出', tsCheck.canvas >= 2, `${tsCheck.canvas} 个 canvas`);

await b.ev(`(()=>{const el=document.querySelector('[data-testid="traces-group-status"]');el&&el.click();return !!el})()`);
await poll(async () => (await urlState()).group === 'status');
await b.ev(`(()=>{
  const sel = document.querySelector('[data-testid="traces-step"]');
  const set = Object.getOwnPropertyDescriptor(window.HTMLSelectElement.prototype, 'value').set;
  // 6h 窗口的默认步长是 5m，页面会把「等于默认值」的 step 从 URL 里省掉（URL 更短）。
  // 要证明 step 真的写进 URL，必须选一个非默认值：1h。
  set.call(sel, '1h');
  sel.dispatchEvent(new Event('change', {bubbles:true}));
  return sel.value;})()`);
const ts2 = await poll(async () => {
  const st = await urlState();
  return st.group === 'status' && st.step === '1h' ? st : false;
}, 8000);
chk('Timeseries：GroupBy 与 step 写进 URL（status / 1h）', !!ts2, JSON.stringify(ts2));

// 图上点桶 = 把 from/to 固定到该桶（同一条 setU 路径）；这里验证固定区间可一键恢复顶栏时间窗
await open(`/apm/traces?panel=timeseries&${baseQs}&filter=${encodeURIComponent(filter)}`);
await poll(async () => (await b.ev(`!!document.querySelector('[data-testid="traces-series-check"]')`)) === true);
const pinnedBefore = await urlState();
const unpinnedClicked = await b.ev(`(()=>{const btn=[...document.querySelectorAll('button')].find(x=>x.textContent.trim()==='跟随顶栏');
  if(!btn)return false;btn.click();return true})()`);
const unpinned = await poll(async () => {
  const st = await urlState();
  return !st.from && !st.to ? st : false;
}, 8000);
chk('下钻固定区间（URL from/to）后可一键恢复顶栏时间窗',
  !!pinnedBefore.from && unpinnedClicked === true && !!unpinned,
  JSON.stringify({ before: { from: pinnedBefore.from, to: pinnedBefore.to }, clicked: unpinnedClicked, after: unpinned && { from: unpinned.from, to: unpinned.to } }));

// ---------------------------------------------------------------------------
// 7 · 非法表达式：就地报错、不发请求、保留上一次结果（P1）
// ---------------------------------------------------------------------------
await b.ev(`(()=>{const el=document.querySelector('[data-testid="traces-panel-list"]');el&&el.click();return !!el})()`);
await poll(async () => (await b.ev(`document.querySelectorAll('[data-testid="traces-card"]').length`)) > 0);
const beforeInvalid = { cards: await b.ev(`document.querySelectorAll('[data-testid="traces-card"]').length`), hit: await hitNumber() };
await b.ev(`(()=>{
  const ta = document.querySelector('[data-testid="traces-filter-input"]');
  const set = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  set.call(ta, 'service:"未闭合的引号');
  ta.dispatchEvent(new Event('input', {bubbles:true}));
  ta.focus();
  return ta.value;})()`);
await b.call('browser_press_key', { key: 'Enter' });
await sleep(1200);
const invalid = await b.ev(`(()=>({
  err: (document.querySelector('[data-testid="traces-filter-error"]')||{}).innerText||'',
  cards: document.querySelectorAll('[data-testid="traces-card"]').length,
}))()`);
const invalidHit = await hitNumber();
const invalidUrl = await urlState();
chk('非法表达式：输入框下方就地报错（不弹 toast）', /表达式无法使用/.test(invalid.err), JSON.stringify(invalid.err).slice(0, 160));
chk('非法表达式：保留上一次结果，URL 里的条件不变',
  invalid.cards === beforeInvalid.cards && invalidHit === beforeInvalid.hit && (invalidUrl.filter ?? '') === filter,
  JSON.stringify({ before: beforeInvalid, after: { cards: invalid.cards, hit: invalidHit, filter: invalidUrl.filter } }));

// 后端拒绝（400）同样属于「就地报错、保留结果」：字段名不在 traces 白名单里
await b.ev(`(()=>{
  const ta = document.querySelector('[data-testid="traces-filter-input"]');
  const set = Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, 'value').set;
  set.call(ta, 'foo:bar');
  ta.dispatchEvent(new Event('input', {bubbles:true}));
  ta.focus();
  return ta.value;})()`);
await b.call('browser_press_key', { key: 'Enter' });
const serverRejected = await poll(async () => {
  const t = await b.ev(`(document.querySelector('[data-testid="traces-filter-error"]')||{}).innerText||''`);
  return /查询未执行/.test(t) ? t : false;
}, 10000);
const afterServerReject = await b.ev(`document.querySelectorAll('[data-testid="traces-card"]').length`);
chk('后端 400：同样就地报错并保留上一次结果',
  !!serverRejected && afterServerReject === beforeInvalid.cards,
  JSON.stringify({ serverRejected: String(serverRejected).slice(0, 120), cards: afterServerReject }));

// ---------------------------------------------------------------------------
// 8 · facets 侧栏：signal=traces 未就绪时必须明说，不许用占位数字撑住
// ---------------------------------------------------------------------------
// 上一步故意留了一个非法表达式（后端 400）。表达式非法时 facets 会正确地「停止更新」，
// 那不是 501 降级 —— 所以这里先回到一个干净查询，再断言降级文案。
// facets=1 显式展开：localStorage 里可能残留着上一轮的收起偏好（收起时不该有数字）
await open('/apm/traces?' + baseQs + '&facets=1');
await sleep(1200);

// 前面的步骤可能把侧栏收起了（收起时 innerText 为空且 inert），先确保展开再断言：
// 这是测试前置动作，不是放宽断言——收起的侧栏本来就不该显示数字。
await b.ev(`(()=>{const p=document.querySelector('[data-testid="facets-panel"]');
  if(p && getComputedStyle(p).width === '0px'){document.querySelector('[data-testid="facets-toggle"]')?.click();}
  return 1})()`);
await sleep(800);

// 接口现在实现了 signal=traces（此前 501）：先看状态码，再按状态码等对应的 DOM。
const facetsSupported = await b.ev(`fetch('/api/v1/facets',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({signal:'traces',from:${from},to:${to},fields:['service']})}).then(r=>r.status)`);
const facets = await poll(async () => {
  const s = await b.ev(`(()=>{
    const err = document.querySelector('[data-testid="facets-error"]');
    const panel = document.querySelector('[data-testid="facets-panel"]');
    return {err: err?err.innerText:'', panel: !!panel, width: panel?getComputedStyle(panel).width:null,
      title: panel?panel.innerText.slice(0,60):'', values: document.querySelectorAll('[data-testid^="facets-value-"]').length};})()`);
  if (!s) return false;
  // 返回状态对象本身（poll 以「第一个真值」为准，不能只返回 boolean，否则后面读不到 .values）
  const ok = facetsSupported === 200 ? s.values > 0 : !!s.err;
  return ok ? s : false;
}, 15000) || { err: '', panel: false, values: 0 };
if (facetsSupported === 501 || facetsSupported === 404) {
  chk('facets：接口未就绪（501/404）时给降级文案，不显示占位数字',
    /分类统计不可用（接口未就绪）/.test(facets.err) && facets.values === 0 && facets.panel,
    JSON.stringify({ status: facetsSupported, err: facets.err.replace(/\n/g, ' ').slice(0, 160), values: facets.values }));
} else {
const fdbg = await b.ev(`(()=>({url:location.hash, vals:document.querySelectorAll('[data-testid^="facets-value-"]').length,
    panel:!!document.querySelector('[data-testid="facets-panel"]'),
    txt:(document.querySelector('[data-testid="facets-panel"]')||{}).innerText?.slice(0,100)||''}))()`);
  chk('facets：接口可用时渲染真实取值与条数（不使用 mock）', facets.values > 0,
    JSON.stringify({ status: facetsSupported, values: facets.values, dbg: fdbg }));

  // 点一个取值 → 表单出现该条件，但查询条**不能**因为没有焦点而弹出补全浮层。
  // （旧实现只看 suggestions.length，facets 更新 draft 后会弹出一个巨大的「已有取值」框。）
  const facetPick = await b.ev(`(()=>{
    const el=document.querySelector('[data-testid^="facets-value-"]');
    if(!el) return { clicked:false };
    const label=(el.innerText||'').split(/\s+/)[0];
    el.click();
    return { clicked:true, label };
  })()`);
  await sleep(900);
  const afterPick = await b.ev(`(()=>{
    const s=document.querySelector('[data-testid="traces-suggest"]');
    return { hash:decodeURIComponent(location.hash), suggest: !!s && getComputedStyle(s).display!=='none',
      head: document.querySelector('.sg-suggest-head')?.innerText||'' };
  })()`);
  chk('facets：点取值后不弹出补全浮层（无「已有取值」大框）',
    facetPick.clicked && !afterPick.suggest && /filter=/.test(afterPick.hash),
    JSON.stringify({ facetPick, afterPick }));
}

// ---------------------------------------------------------------------------
// 9 · Trace 聚合视图（四视图之一，替代旧 Explorer flame 面板）
// ---------------------------------------------------------------------------
await open(`/apm/traces?panel=trace&${baseQs}`);
const traceReady = await poll(async () => (await b.ev(`document.querySelectorAll('[data-testid="traces-trace-view"] .tbl tbody tr').length`)) > 0);
const traceView = await b.ev(`(()=>{const root=document.querySelector('[data-testid="traces-trace-view"]');
  return {text: root?root.innerText:'', rows: root?root.querySelectorAll('.tbl tbody tr').length:0, slowest: root?root.querySelectorAll('[data-testid="traces-trace-slowest"]').length:0};})()`);
chk('Trace 聚合视图渲染（按服务/操作分组 + 最慢链路）',
  traceReady === true && traceView.rows > 0 && /Trace 聚合视图/.test(traceView.text) && traceView.slowest > 0,
  JSON.stringify({ rows: traceView.rows, slowest: traceView.slowest, text: traceView.text.replace(/\n/g, ' | ').slice(0, 160) }));

// 取数口径：APM 四个视图全部走 POST /api/v1/query，不再碰旧的 /api/v1/apm/traces 分页接口
// （火焰图用的 /api/v1/traces/{id} 是单条详情，不是分页）。
const netLog = String((await b.call('browser_network_requests', {})).text || '');
const netLines = netLog.split('\n');
const pagination = netLines.filter(l => /\[GET\] .*\/api\/v1\/traces\?/.test(l) || /\[POST\] .*\/api\/v1\/traces(\s|$)/.test(l));
const unifiedCalls = netLines.filter(l => /\[POST\] .*\/api\/v1\/query/.test(l) && /\[200\]/.test(l)).length;
chk('取数只走 POST /api/v1/query，没有 /api/v1/apm/traces 分页请求',
  pagination.length === 0 && unifiedCalls > 0,
  JSON.stringify({ pagination: pagination.slice(0, 2), unified200: unifiedCalls }));

// ---------------------------------------------------------------------------
// 10 · profile 分流：AI 区的链路页（#/llm/traces）不受新视图影响
// ---------------------------------------------------------------------------
await open('/llm/traces', 2600);
await poll(async () => (await b.ev(`document.body.innerText.length > 200`)) === true, 20000);
// LLM 链路已合并进本页：同一实现 + 「LLM 视图」芯片（不再有独立 LLM 实现）
const llm = await b.ev(`(()=>({
  newViews: document.querySelectorAll('[data-testid^="traces-panel-"]').length,
  chip: document.querySelector('[data-testid="traces-llm-view"]')?.innerText || '',
  rows: document.querySelectorAll('.sg-table tbody tr').length,
}))()`);
chk('LLM 视图与 APM 同一实现（四视图 + LLM 视图芯片）',
  llm.newViews === 4 && llm.chip === 'LLM 视图' && llm.rows > 0,
  JSON.stringify(llm));

// ---------------------------------------------------------------------------
// 10b · 搜索吸收（对标 Langfuse 全文搜索 + SigNoz QueryBuilder/QuickFilters）
// ---------------------------------------------------------------------------
// (a) 输入补全：字段提示（对齐 SigNoz QueryBuilder 的 key 建议）+ 已有取值
await open(`/apm/traces?panel=table&${baseQs}`);
await sleep(1200);
await b.ev(`(()=>{const el=document.querySelector('[data-testid="traces-filter-input"]');
  const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;
  set.call(el,' dur'); el.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`);
await sleep(400);
const sugs = await b.ev(`[...document.querySelectorAll('[data-testid="traces-suggest-item"]')].map(x=>x.innerText.replace(/\\n/g,' '))`);
chk('补全：输入 "dur" 给出 duration:>1000 提示',
  (sugs||[]).some(x => /duration:>1000/.test(x)), JSON.stringify(sugs).slice(0, 200));
// 取值候选来自当前页的行数据：先用表格里的真实服务名取前缀，再断言补全能给出该服务。
// （直接写死 "service:pa" 会依赖数据集恰好有 pay-* 服务，换数据集就假失败。）
await poll(async () => (await b.ev(`document.querySelectorAll('.sg-table tbody tr').length`)) > 0, 15000);
const svcCell = String(await b.ev(`(()=>{const tr=document.querySelector('.sg-table tbody tr');
  if(!tr)return '';const idx=[...document.querySelectorAll('.sg-th')].findIndex(th=>th.innerText.trim().startsWith('服务'));
  return idx>=0 ? tr.children[idx]?.innerText.trim() : ''})()`));
chk('表格里能读到服务名（补全测试的前置）', !!svcCell, svcCell);
await b.call('browser_type', { element: '过滤表达式', target: '[data-testid="traces-filter-input"]', text: 'service:' + svcCell.slice(0, 3) });
await poll(async () => (await b.ev(`document.querySelectorAll('[data-testid="traces-suggest-item"]').length`)) > 0, 8000);
const vsugs = await b.ev(`[...document.querySelectorAll('[data-testid="traces-suggest-item"]')].map(x=>x.innerText.replace(/\\n/g,' '))`);
chk('补全：输入 "service:<前缀>" 给出当前结果里的服务取值',
  (vsugs||[]).some(x => new RegExp('^service:' + svcCell.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).test(x)),
  JSON.stringify({ svcCell, vsugs }).slice(0, 220));
const sugHead = await b.ev(`(document.querySelector('.sg-suggest-head')||{}).innerText||''`);
chk('补全：取值列表有来源说明与 Tab 提示（不再每行重复「已有取值」）',
  /当前结果里的.*取值/.test(sugHead) && /Tab 补全/.test(sugHead) && !vsugs.some(x => /已有取值/.test(x)),
  JSON.stringify({ sugHead, vsugs }).slice(0, 260));

// (b) 全文搜索：关键词命中输入/输出（Langfuse 的 content 搜索范围），不是只看 span 名
await b.ev(`(()=>{const el=document.querySelector('[data-testid="traces-filter-input"]');
  const set=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set;
  set.call(el,'退款'); el.dispatchEvent(new Event('input',{bubbles:true}));
  el.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); return 1})()`);
await sleep(1600);
const fullText = await b.ev(`(()=>({hash:decodeURIComponent(location.hash), hit:(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||'', rows:document.querySelectorAll('.sg-table tbody tr').length}))()`);
const fullTextApi = await apiQuery({ signal: 'traces', from, to, filter: scoped('退款'), requestType: 'rows', limit: 200 });
chk('全文搜索：关键词命中输入/输出，条数 = 接口值',
  fullText.rows > 0 && fullText.rows === Math.min(fullTextApi.total, 500),
  JSON.stringify({ ui: fullText.rows, api: fullTextApi.total, hash: fullText.hash }));

// (c) 快捷筛选：一次点击把条件写进 URL 并立即出结果；再点移除（SigNoz QuickFilters 的开关语义）
await open(`/apm/traces?panel=table&${baseQs}`);
await sleep(1500);
await poll(async () => (await b.ev(`!!document.querySelector('[data-testid="traces-quick-error"]')`)) === true, 10000);
await b.call('browser_click', { element: '只看错误', target: '[data-testid="traces-quick-error"]' });
await sleep(1500);
const quickOn = await b.ev(`(()=>({hash:decodeURIComponent(location.hash), rows:document.querySelectorAll('.sg-table tbody tr').length, pressed:document.querySelector('[data-testid="traces-quick-error"]')?.getAttribute('aria-pressed')}))()`);
const quickApi = await apiQuery({ signal: 'traces', from, to, filter: scoped('status:error'), requestType: 'rows', limit: 200 });
chk('快捷筛选：点「只看错误」写进 URL 且条数 = 接口值',
  /status:error/.test(quickOn.hash) && quickOn.pressed === 'true' && quickOn.rows === Math.min(quickApi.total, 500),
  JSON.stringify({ quickOn, api: quickApi.total }));
await b.call('browser_click', { element: '只看错误（取消）', target: '[data-testid="traces-quick-error"]' });
await sleep(1500);
const quickOff = await b.ev(`(()=>({hash:decodeURIComponent(location.hash), pressed:document.querySelector('[data-testid="traces-quick-error"]')?.getAttribute('aria-pressed')}))()`);
chk('快捷筛选：再点一次移除条件（URL 里不再有 status:error）',
  !/status:error/.test(quickOff.hash) && quickOff.pressed === 'false', JSON.stringify(quickOff));

// ---------------------------------------------------------------------------
// 10b · 取消查询：保留上一次结果并展示已取消 + 重新运行
// ---------------------------------------------------------------------------
const slowInstall = await b.call('browser_run_code_unsafe', {
  code: `async (page) => { await page.addInitScript(() => {
    const orig = window.fetch.bind(window);
    window.__slowTraceQueries = false;
    window.fetch = (input, init) => {
      const u = typeof input === 'string' ? input : (input && input.url) || '';
      if (window.__slowTraceQueries && u.includes('/api/v1/query')) {
        return new Promise((resolve, reject) => {
          const timer = setTimeout(() => orig(input, init).then(resolve, reject), 4000);
          const sig = init && init.signal;
          if (sig) sig.addEventListener('abort', () => { clearTimeout(timer); reject(new DOMException('Aborted', 'AbortError')); });
        });
      }
      return orig(input, init);
    };
  }); return 'ok'; }`,
});
if (!slowInstall.err) {
  await open(`/apm/traces?panel=table&${baseQs}`);
  await poll(async () => (await b.ev(`document.querySelectorAll('[data-testid="traces-table-row"]').length`)) > 0);
  const rowsBeforeCancel = await b.ev(`document.querySelectorAll('[data-testid="traces-table-row"]').length`);
  await b.ev(`window.__slowTraceQueries = true`);
  await b.ev(`(()=>{const ta=document.querySelector('[data-testid="traces-filter-input"]');const set=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set;set.call(ta,${JSON.stringify('service:'+service)});ta.dispatchEvent(new Event('input',{bubbles:true}));ta.focus();return 1})()`);
  await b.call('browser_press_key', { key: 'Enter' });
  await sleep(450);
  const cancelVisible = await b.ev(`(()=>{const b=document.querySelector('[data-testid="traces-cancel"]');if(!b)return false;const was=!b.disabled;b.click();return was;})()`);
  await sleep(400);
  const cancelled = await b.ev(`({banner:document.querySelector('[data-testid="traces-cancelled"]')?.innerText||'', rows:document.querySelectorAll('[data-testid="traces-table-row"]').length})`);
  await b.ev(`window.__slowTraceQueries = false`);
  await b.ev(`document.querySelector('[data-testid="traces-rerun"]')?.click()`); await sleep(600);
  chk('取消查询显示已取消并保留上次结果，可重新运行', cancelVisible && /已取消/.test(cancelled.banner) && cancelled.rows === rowsBeforeCancel && rowsBeforeCancel > 0, JSON.stringify({ cancelled, rowsBeforeCancel }));
} else {
  chk('取消查询显示已取消并保留上次结果，可重新运行', false, 'init script unavailable');
}

// ---------------------------------------------------------------------------
// 11 · 无 console error（facets 的 501 是「接口未就绪」的既定降级路径，单列放行）
// ---------------------------------------------------------------------------
const consoleRes = await b.call('browser_console_messages', { level: 'error' });
const errLines = String(consoleRes.text || '').split('\n').filter(l => /\[ERROR\]/.test(l));
const unexpected = errLines.filter(l => !/\/api\/v1\/facets/.test(l) && !/favicon\.ico/.test(l));
chk('无 console error（facets 501 降级除外）', unexpected.length === 0,
  JSON.stringify({ unexpected: unexpected.slice(0, 3), errLines: errLines.length }));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close();
process.exit(bad.length ? 1 : 0);
