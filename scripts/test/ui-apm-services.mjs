// A4 服务页车道：服务列表（/apps）+ 服务详情（/apps/:name）对齐 SigNoz 的回归。
//
// 断言的都是「口径」而不是像素：
//   · 健康环的颜色必须由错误率推出来（同一行里错误率列与环的 data-health 自洽）；
//   · 列表数字必须能在 /breakdown 里逐行对上（证明没有 mock、没有本地凑数）；
//   · 行点击开抽屉（不跳页）、URL 带 ?activeId=，抽屉概览与行内数字同源，三个快捷入口各自落到正确路由；
//   · 详情页 ?tab= 深链可直达，空态必须有可点出口；
//   · 列表页按设计规范不放 KPI 大卡（docs/product/design-system.md §4）。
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
// 6 · 行点击 = 直达服务详情（对齐 SigNoz：服务名是链接，行上没有第二层「抽屉」）
// ---------------------------------------------------------------------------
const beforeHash = await b.ev('location.hash');
const clicked = await b.ev(`(()=>{const tr=document.querySelector('.tbl tbody tr');if(!tr)return 'no-row';const n=tr.children[0].innerText.trim().split('\\n')[0];tr.click();return {name:n}})()`);
await sleep(1600);
const afterHash = String(await b.ev('location.hash'));
const detail = await b.ev(`(()=>({
  title: document.querySelector('.ph-title')?.innerText.trim() || '',
  drawer: !!document.querySelector('.drawer'),
  tabs: [...document.querySelectorAll('.tab')].map(t=>t.innerText.trim()),
}))()`);
chk('行点击直达服务详情（/apps/:name，不再弹抽屉）',
  /#\/apps\//.test(afterHash) && detail.drawer === false && afterHash.includes(encodeURIComponent(clicked.name)),
  JSON.stringify({ clicked, beforeHash, afterHash, drawer: detail.drawer }));
chk('详情页标题就是这个服务名', detail.title.includes(clicked.name), JSON.stringify({ title: detail.title, name: clicked.name }));

// ---------------------------------------------------------------------------
// 7 · 详情页头部三个跳转：链路 / 日志 / LLM 应用（原始数据不在详情页再嵌一遍）
// ---------------------------------------------------------------------------
const svcName = encodeURIComponent(clicked.name);
const jumps = [];
for (const [tid, want] of [['svc-goto-traces', '/traces'], ['svc-goto-logs', '/logs'], ['svc-goto-llm', '/llm/apps']]) {
  await open('/apps/' + svcName);
  await ready();
  const clickedOk = await b.ev(`(()=>{const b=document.querySelector('[data-testid="${tid}"]');if(!b)return false;b.click();return true;})()`);
  await sleep(1400);
  const h = String(await b.ev('location.hash'));
  // 链路/日志要带上服务过滤条件（否则跳过去是"全部数据"，等于没带上下文）
  const filtered = tid === 'svc-goto-llm' ? /service=/.test(h) : /filter=.*service/.test(decodeURIComponent(h));
  jumps.push({ tid, clickedOk, hash: h, ok: clickedOk && h.includes(want) && filtered });
}
chk('详情页「链路 / 日志 / LLM 应用」跳转带服务过滤条件', jumps.every(x => x.ok), JSON.stringify(jumps).slice(0, 500));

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
for (const tab of ['overview', 'metrics', 'external', 'db', 'operations']) {
  await open('/apps/__no-such-service__?tab=' + tab);
  await ready();
  await poll(async () => (await b.ev(`!!document.querySelector('.empty') || document.querySelectorAll('.tbl tbody tr').length > 0`)) === true);
  const state = await b.ev(`(()=>({on:document.querySelector('.tab.on')?.innerText||'', empty:!!document.querySelector('.empty'), btns:[...document.querySelectorAll('.empty button')].map(x=>x.innerText.trim())}))()`);
  emptyTabs.push({ want: tab, ...state, ok: state.empty && state.btns.length >= 1 });
}
chk('五个 tab 无数据时都给可执行空态（每个空态至少一个按钮）', emptyTabs.every(x => x.ok), JSON.stringify(emptyTabs).slice(0, 700));
// 旧深链 ?tab=logs 不再渲染 tab，而是带去过滤条件跳到日志页（保留可分享的旧链接）
await open('/apps/__no-such-service__?tab=logs');
await sleep(1600);
const legacyLogs = String(await b.ev('location.hash'));
chk('旧深链 ?tab=logs 跳到日志页并带上服务过滤',
  /#\/logs/.test(legacyLogs) && /filter=.*service/.test(decodeURIComponent(legacyLogs)), legacyLogs);

// ---------------------------------------------------------------------------
// 10 · 详情页 tab 深链：?tab= 直达并渲染该 tab 的内容
// ---------------------------------------------------------------------------
const deep = [];
for (const [tab, svc, probe] of [
  ['overview', topSvc, 'P50 / P95 / P99'],
  ['metrics', topSvc, '逐桶 RED'],
  ['operations', topSvc, '操作（Endpoint'],
]) {
  if (!svc) { deep.push({ tab, ok: false, why: '接口里没有可用的服务名' }); continue; }
  await open('/apps/' + encodeURIComponent(svc) + '?tab=' + tab);
  await ready();
  await poll(async () => (await b.ev(`document.body.innerText.includes(${JSON.stringify(probe)})`)) === true, 10000);
  const state = await b.ev(`(()=>({on:document.querySelector('.tab.on')?.innerText||'', has:document.body.innerText.includes(${JSON.stringify(probe)}), hash:location.hash}))()`);
  deep.push({ tab, svc, ...state, ok: state.has && /tab=/.test(state.hash) });
}
chk('?tab= 深链直达三个分析 tab（概览/指标/操作）', deep.every(x => x.ok), JSON.stringify(deep).slice(0, 500));
// 旧深链 ?tab=traces / ?tab=llm 重定向到链路页 / LLM 应用（不再在详情页里出现第 4、5 个 tab）
const legacyJump = [];
for (const [tab, want] of [['traces', '#/traces'], ['llm', '#/llm/apps']]) {
  await open('/apps/' + encodeURIComponent(topSvc) + '?tab=' + tab);
  await sleep(1500);
  const h = String(await b.ev('location.hash'));
  legacyJump.push({ tab, hash: h, ok: h.startsWith(want) });
}
chk('旧深链 ?tab=traces|llm 跳到对应页面', legacyJump.every(x => x.ok), JSON.stringify(legacyJump));
await open('/apps/' + encodeURIComponent(topSvc));
await ready();
await poll(async () => (await b.ev(`document.querySelectorAll('.tab').length`)) > 0, 8000);
const tabLabels = await b.ev(`[...document.querySelectorAll('.tab')].map(t=>t.innerText.replace(/\\d+$/,'').trim())`);
chk('详情页 tab = 概览/指标/外部调用/数据库调用/操作（日志/链路/LLM 改为跳转）',
  ['概览', '指标', '外部调用', '数据库调用', '操作'].every(x => tabLabels.includes(x)) && tabLabels.length === 5,
  JSON.stringify(tabLabels));
chk('详情页头部有 链路/日志/LLM 三个跳转', (await b.ev(`['svc-goto-traces','svc-goto-logs','svc-goto-llm'].every(t=>!!document.querySelector('[data-testid="'+t+'"]'))`)) === true, '');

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
