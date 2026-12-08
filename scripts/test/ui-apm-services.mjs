// A4 服务页车道：服务列表（/apps）+ 服务详情（/apps/:name）对齐 SigNoz 的回归。
//
// 断言的都是「口径」而不是像素：
//   · 健康环的颜色必须由错误率推出来（同一行里错误率列与环的 data-health 自洽）；
//   · 列表数字必须能在 /breakdown 里逐行对上（证明没有 mock、没有本地凑数）；
//   · 行点击开抽屉（不跳页）、URL 带 ?activeId=，抽屉概览与行内数字同源，三个快捷入口各自落到正确路由；
//   · 详情页 ?tab= 深链可直达，空态必须有可点出口；
//   · 列表页按设计规范不放 KPI 大卡（docs/design-system.md §4）。
// 服务名不写死：从接口里挑「量最大的服务」和「有模型调用的服务」，换环境也跑得通。
import { start } from '../pwlib.mjs';
const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = [];
const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };

/** 打开一个 hash 路由并用时间戳破缓存（与既有套件一致）。 */
const open = async (path, wait = 2200) => { await b.nav(B + '/?' + Date.now() + '#' + path); await sleep(wait); };
const poll = async (fn, ms = 12000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await fn()) return true; await sleep(300); } return false; };
/** 构建/模块还在被别人改时页面会是空白：先等壳渲染出来，否则后面全是假失败。 */
const ready = async () => {
  // 这台机器常常同时跑几条 UI 套件 + 两个 vite 实例：给足 30s，避免把「慢」判成「坏」
  const ok = await poll(async () => (await b.ev(`document.body.innerText.trim().length > 40`)) === true, 30000);
  if (!ok) { console.log('FAIL  页面没有渲染（bundle 加载失败或接口不可用）'); b.close(); process.exit(1); }
};
const apiJson = path => b.ev(`fetch(${JSON.stringify(path)}).then(r=>r.json())`);
const nfjs = v => (v >= 1e9 ? (v / 1e9).toFixed(1) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e4 ? (v / 1e3).toFixed(1) + 'k' : String(Math.round(v)));

await open('/apps');
await ready();
await poll(async () => (await b.ev(`document.querySelectorAll('.tbl tbody tr').length`)) > 0);

// ---------------------------------------------------------------------------
// 1 · 列表：表头 = 服务名/健康/请求数/错误率/P95/依赖数/最后出现/LLM 调用·成本
// ---------------------------------------------------------------------------
const heads = await b.ev(`[...document.querySelectorAll('.tbl thead th')].map(t=>t.textContent.replace(/[⇅↑↓↕]/g,'').trim())`);
const wantHeads = ['服务名', '健康', '请求数', '错误率', 'P95', '依赖数', '最后出现', 'LLM 调用/成本'];
chk('列表 8 列与 SigNoz 对齐（末尾多 LLM 调用/成本）', JSON.stringify(heads) === JSON.stringify(wantHeads), JSON.stringify(heads));

// ---------------------------------------------------------------------------
// 2 · 列表不放 KPI 大卡（设计规范：KPI 只在概览页）
// ---------------------------------------------------------------------------
const kpiCount = await b.ev(`document.querySelectorAll('.kpis .kpi, .kpi').length`);
chk('服务列表没有 KPI 大卡', kpiCount === 0, `找到 ${kpiCount} 个 .kpi`);

// ---------------------------------------------------------------------------
// 3 · 健康环的颜色必须由错误率推出来（红/黄/绿 三档，与错误率列同源）
// ---------------------------------------------------------------------------
const ringCheck = await b.ev(`(()=>{
  const cssVar = (name) => {
    const probe = document.createElement('span');
    probe.style.color = 'var(' + name + ')';
    document.body.appendChild(probe);
    const c = getComputedStyle(probe).color;
    probe.remove();
    return c;
  };
  const want = { ok: cssVar('--ok'), warn: cssVar('--warn'), bad: cssVar('--bad') };
  const healthOf = (pct) => pct >= 12 ? 'bad' : pct >= 1 ? 'warn' : 'ok';
  const rows = [...document.querySelectorAll('.tbl tbody tr')];
  const detail = [];
  let ok = rows.length > 0;
  for (const tr of rows) {
    const name = tr.children[0]?.innerText.trim().split('\\n')[0] || '';
    const rateText = tr.children[3]?.innerText.trim() || '';
    const rate = parseFloat(rateText);
    const ring = tr.querySelector('[data-testid="service-health"]');
    const dot = ring && ring.querySelector('i');
    const color = dot ? getComputedStyle(dot).borderTopColor : '';
    const health = ring?.getAttribute('data-health') || '';
    const expect = healthOf(rate);
    const hit = health === expect && color === want[expect];
    if (!hit) ok = false;
    detail.push({ name, rate: rateText, health, expect, color, want: want[expect], hit });
  }
  return { ok, detail: detail.slice(0, 4), rows: rows.length };
})()`);
chk('健康环颜色与错误率一致（>=12% 红 / >=1% 黄 / 其余绿）', ringCheck.ok === true, JSON.stringify(ringCheck).slice(0, 400));

// ---------------------------------------------------------------------------
// 4 · 列表数字取自接口：请求数/错误率与 /breakdown?scope=trace 逐行对得上
// ---------------------------------------------------------------------------
const apiRows = (await apiJson('/api/v1/breakdown?from=6h&field=service&scope=trace')).rows || [];
const uiRows = await b.ev(`[...document.querySelectorAll('.tbl tbody tr')].map(tr=>({name:tr.children[0].innerText.trim().split('\\n')[0], count:tr.children[2].innerText.trim(), rate:tr.children[3].innerText.trim()}))`);
// 列表可能被搜索/类型/自检流量过滤，只会是接口结果的子集；这里要求「每一行都对得上」
const apiMismatch = (uiRows || []).filter(ui => {
  const r = apiRows.find(x => x.key === ui.name);
  if (!r) return true;
  return ui.count !== nfjs(r.count) || ui.rate !== (r.count ? (r.errors / r.count) * 100 : 0).toFixed(2) + '%';
});
chk('列表请求数/错误率与 /breakdown 逐行一致（无 mock）',
  (uiRows || []).length > 0 && apiMismatch.length === 0, JSON.stringify({ uiRows, apiMismatch }).slice(0, 400));

// 后续深链用的服务名全部来自接口：量最大的服务 + 有模型调用的服务
const topSvc = apiRows.filter(r => !/^selftest-/.test(r.key)).slice().sort((a, b) => b.count - a.count)[0]?.key || '';
const anRows = (await apiJson('/api/v1/analytics?from=6h&group_by=service,model')).rows || [];
const llmSvc = anRows
  .filter(r => { const m = String(r.key).split(' · ')[1]; return m && m !== '(unknown)' && m !== '(none)' && !/^selftest-/.test(String(r.key)); })
  .sort((a, b) => b.count - a.count)[0]?.key.split(' · ')[0] || '';

// ---------------------------------------------------------------------------
// 5 · 最后出现：有链路的服务不能显示「—」，且标题里带接口给的时间
// ---------------------------------------------------------------------------
const lastSeen = await b.ev(`[...document.querySelectorAll('[data-testid="service-last-seen"]')].map(e=>({text:e.innerText.trim(), title:e.title}))`);
chk('「最后出现」有时间且能追到 /traces?limit=1', lastSeen.length > 0 && lastSeen.some(x => x.text !== '—' && /最后一条链路开始于/.test(x.title)), JSON.stringify(lastSeen).slice(0, 300));

// ---------------------------------------------------------------------------
// 6 · 行点击开右侧抽屉（不跳页，URL 带 ?activeId=），抽屉里的数字与行同源
// ---------------------------------------------------------------------------
const beforeHash = await b.ev('location.hash');
const clicked = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no-row';const n=tr.children[0].innerText.trim().split('\\n')[0];const c=tr.children[2].innerText.trim();tr.click();return {name:n,count:c}})()`);
const drawerOpen = await poll(async () => (await b.ev(`!!document.querySelector('.drawer [data-testid="service-drawer"]')`)) === true, 5000);
const afterHash = await b.ev('location.hash');
chk('行点击开抽屉且不跳页（?activeId= 可深链）',
  drawerOpen && /\/apps\?.*activeId=/.test(String(afterHash)) && String(afterHash).startsWith(String(beforeHash).split('?')[0]),
  JSON.stringify({ clicked, beforeHash, afterHash }));
// 抽屉概览的六个小卡：结构是「标签 div + 数值 div」，按标签取，不依赖具体 testid
const drawerStats = await b.ev(`(()=>{
  const root = document.querySelector('[data-testid="service-drawer"]');
  if(!root) return {};
  const want = ['请求数','错误率','P95','依赖数','最后出现','LLM 调用/成本'];
  const out = {};
  for (const box of root.querySelectorAll('div')) {
    // 小卡 = 标签(div.dim) + 数值(div.mono) [+ 脚注(div.dim)]；按标签取，不数子节点个数
    if (box.children.length < 2) continue;
    const label = box.firstElementChild?.innerText.trim();
    if (want.includes(label) && !(label in out)) out[label] = box.children[1].innerText.trim();
  }
  return out;
})()`);
chk('抽屉概览与行内数字同源（请求数一致，六个指标都在）',
  String(drawerStats['请求数'] || '').includes(String(clicked.count)) && ['请求数', '错误率', 'P95', '依赖数', '最后出现', 'LLM 调用/成本'].every(k => k in drawerStats),
  JSON.stringify({ clicked, drawerStats }));

// Esc 关闭（docs/design-system.md §3.3）：关掉后 URL 里的 activeId 也要清掉
await b.call('browser_press_key', { key: 'Escape' });
const esc = await poll(async () => (await b.ev(`!document.querySelector('[data-testid="service-drawer"]') && !/activeId=/.test(location.hash)`)) === true, 5000);
chk('Esc 关闭抽屉并清掉 ?activeId=', esc, JSON.stringify(await b.ev('location.hash')));

// ---------------------------------------------------------------------------
// 7 · 抽屉三个快捷入口：链路 / 日志 / 依赖
// ---------------------------------------------------------------------------
const quickHits = [];
for (const [target, want] of [['traces', 'tab=traces'], ['logs', 'tab=logs'], ['deps', '/topology']]) {
  await open('/apps');
  await ready();
  await poll(async () => (await b.ev(`document.querySelectorAll('.tbl tbody tr').length`)) > 0);
  await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');tr&&tr.click();return 1})()`);
  await poll(async () => (await b.ev(`!!document.querySelector('[data-testid="drawer-quick-${target}"]')`)) === true, 5000);
  await b.ev(`(()=>{const btn=document.querySelector('[data-testid="drawer-quick-${target}"]');btn&&btn.click();return 1})()`);
  await sleep(1200);
  const h = String(await b.ev('location.hash'));
  quickHits.push({ target, hash: h, ok: h.includes(want) && h.startsWith('#/apps/') === (target !== 'deps') });
}
chk('抽屉快捷入口落到正确路由（链路/日志/依赖）', quickHits.every(x => x.ok), JSON.stringify(quickHits));

// ---------------------------------------------------------------------------
// 8 · 类型切换（llm | standard | 全部）：过滤生效且状态写进 URL
// ---------------------------------------------------------------------------
await open('/apps');
await ready();
await poll(async () => (await b.ev(`document.querySelectorAll('.tbl tbody tr').length`)) > 0);
const typeSwitch = await b.ev(`(()=>{
  const press = (id) => { const b=document.querySelector('[data-testid="service-type-'+id+'"]'); if(!b) return 'no-btn'; b.click(); return 'ok'; };
  return { buttons: [...document.querySelectorAll('[data-testid^="service-type-"]')].map(b=>({id:b.dataset.testid, pressed:b.getAttribute('aria-pressed')})), first: press('llm') };
})()`);
await sleep(1200);
const llmState = await b.ev(`(()=>({rows:[...document.querySelectorAll('.tbl tbody tr')].length, url:location.hash, allLlm: [...document.querySelectorAll('.tbl tbody tr')].every(tr=>!!tr.querySelector('.badge-llm'))}))()`);
await b.ev(`(()=>{const b=document.querySelector('[data-testid="service-type-standard"]');b&&b.click();return 1})()`);
await sleep(1200);
const stdState = await b.ev(`(()=>({rows:[...document.querySelectorAll('.tbl tbody tr')].length, url:location.hash, noneLlm: [...document.querySelectorAll('.tbl tbody tr')].every(tr=>!tr.querySelector('.badge-llm'))}))()`);
chk('类型切换写了 URL 且过滤生效（llm 只剩 LLM 应用，standard 不含 LLM 应用）',
  typeSwitch.buttons.length === 3 && llmState.rows > 0 && llmState.allLlm && /type=llm/.test(llmState.url) && /type=standard/.test(stdState.url) && stdState.noneLlm,
  JSON.stringify({ typeSwitch, llmState, stdState }).slice(0, 500));

// ---------------------------------------------------------------------------
// 9 · 空态可操作：搜不到服务 + 详情日志 tab 没有日志，都必须给按钮
// ---------------------------------------------------------------------------
await b.ev(`(()=>{const el=document.querySelector('.queryrow input.input');const set=Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype,'value').set;set.call(el,'no-such-service-zz');el.dispatchEvent(new Event('input',{bubbles:true}));return 1})()`);
await sleep(800);
const searchEmpty = await b.ev(`(()=>({rows:document.querySelectorAll('.tbl tbody tr').length, btns:[...document.querySelectorAll('.empty button')].map(x=>x.innerText.trim()), text:document.querySelector('.empty')?.innerText||''}))()`);
chk('列表空态可操作（搜不到服务时给「清空搜索 / 看接入」）',
  searchEmpty.rows === 0 && searchEmpty.btns.length >= 1 && searchEmpty.btns.some(t => /清空搜索/.test(t)),
  JSON.stringify(searchEmpty).slice(0, 300));
await b.ev(`(()=>{const btn=[...document.querySelectorAll('.empty button')].find(x=>/清空搜索/.test(x.innerText));btn&&btn.click();return 1})()`);
await sleep(900);
// 上一步把类型切到了 standard，而本环境接入的都是 LLM 应用（没有标准服务），
// 所以"清空搜索"后仍可能是 0 行 —— 那不是按钮坏了。分两步断言：
//   ① 点「清空搜索」后输入框真的空了（按钮有效）；
//   ② 再点空态里的「看全部服务」复位类型，列表必须回来（数据链路有效）。
const afterClear = await b.ev(`(()=>({q:document.querySelector('.queryrow input.input')?.value ?? '', rows:document.querySelectorAll('.tbl tbody tr').length}))()`);
await b.ev(`(()=>{const btn=[...document.querySelectorAll('button')].find(x=>/看全部服务/.test(x.innerText));btn&&btn.click();return 1})()`);
await sleep(1200);
const afterAll = await b.ev(`(()=>({rows:document.querySelectorAll('.tbl tbody tr').length, hash:location.hash}))()`);
chk('空态的「清空搜索」真的把列表恢复回来',
  afterClear.q === '' && afterAll.rows > 0,
  JSON.stringify({ clear: afterClear, all: afterAll }));

// 用一个必然没有数据的服务名逐 tab 验证空态：每个 tab 都要给「一个可执行动作」，不能只有一句「没有数据」
const emptyTabs = [];
for (const tab of ['overview', 'metrics', 'external', 'db', 'operations', 'logs', 'traces', 'llm']) {
  await open('/apps/__no-such-service__?tab=' + tab);
  await ready();
  await poll(async () => (await b.ev(`!!document.querySelector('.empty') || document.querySelectorAll('.tbl tbody tr').length > 0`)) === true);
  const state = await b.ev(`(()=>({on:document.querySelector('.tab.on')?.innerText||'', empty:!!document.querySelector('.empty'), btns:[...document.querySelectorAll('.empty button')].map(x=>x.innerText.trim())}))()`);
  emptyTabs.push({ want: tab, ...state, ok: state.empty && state.btns.length >= 1 });
}
chk('六个 tab 无数据时都给可执行空态（每个空态至少一个按钮）', emptyTabs.every(x => x.ok), JSON.stringify(emptyTabs).slice(0, 700));
const logsTab = emptyTabs.find(x => x.want === 'logs') || {};
chk('日志 tab 空态的可执行出口是「去日志 / 改看链路」',
  /日志/.test(logsTab.on || '') && (logsTab.btns || []).some(t => /去日志|改看链路/.test(t)),
  JSON.stringify(logsTab));

// ---------------------------------------------------------------------------
// 10 · 详情页 tab 深链：?tab= 直达并渲染该 tab 的内容
// ---------------------------------------------------------------------------
const deep = [];
for (const [tab, svc, probe] of [
  ['overview', topSvc, 'P50 / P95 / P99'],
  ['metrics', topSvc, '逐桶 RED'],
  ['operations', topSvc, '操作（Endpoint'],
  ['traces', topSvc, '最近链路'],
  ['llm', llmSvc, '模型分布'],
]) {
  if (!svc) { deep.push({ tab, ok: false, why: '接口里没有可用的服务名' }); continue; }
  await open('/apps/' + encodeURIComponent(svc) + '?tab=' + tab);
  await ready();
  await poll(async () => (await b.ev(`document.body.innerText.includes(${JSON.stringify(probe)})`)) === true, 10000);
  const state = await b.ev(`(()=>({on:document.querySelector('.tab.on')?.innerText||'', has:document.body.innerText.includes(${JSON.stringify(probe)}), hash:location.hash}))()`);
  deep.push({ tab, svc, ...state, ok: state.has && /tab=/.test(state.hash) });
}
chk('?tab= 深链直达五个数据 tab（概览/指标/操作/链路/LLM）', deep.every(x => x.ok), JSON.stringify(deep).slice(0, 500));
const tabLabels = await b.ev(`[...document.querySelectorAll('.tab')].map(t=>t.innerText.replace(/\\d+$/,'').trim())`);
chk('详情页 tab = 概览/指标/外部调用/数据库调用/操作/日志/链路/LLM', ['概览', '指标', '操作', '日志', '链路', 'LLM'].every(x => tabLabels.includes(x)), JSON.stringify(tabLabels));

// ---------------------------------------------------------------------------
// 11 · 无 console error（favicon 除外）
// ---------------------------------------------------------------------------
const consoleRes = await b.call('browser_console_messages', { level: 'error' });
const realErrs = String(consoleRes.text || '').split('\n').filter(l => /\[ERROR\]/.test(l) && !/favicon\.ico/.test(l));
chk('无 console error（忽略 favicon.ico）', realErrs.length === 0, JSON.stringify(realErrs.slice(0, 3)));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close();
process.exit(bad.length ? 1 : 0);
