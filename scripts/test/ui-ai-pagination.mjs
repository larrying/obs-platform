// AI 可观测：LLM 应用 / LLM 链路分页排序 + 评分标签 / 评分维度弹窗校验 / Playground 对比文案
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const res = [];
const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async p => (await fetch(B + '/api/v1' + p)).json();
const text = async () => String(await b.ev('document.body.innerText'));
const open = async (p, ms = 2000) => { await b.nav(`${B}/?t=${Date.now()}#${p}`); await sleep(ms); };

await b.call('browser_resize', { width: 1440, height: 900 });
await b.nav(B + '/#/');
await sleep(700);
const systems = (await api('/namespaces?env=test')).namespaces;
const SYS = systems.find(s => s.name === 'S支付平台') || systems[0];
await b.ev(`(()=>{localStorage.setItem('obs:env','test'); localStorage.setItem('obs:namespace', ${JSON.stringify(SYS.id)}); localStorage.setItem('obs:win','6h'); return 1})()`);
const scope = `env=test&namespace=${SYS.id}`;

// ── 1. LLM 应用：服务端分页 + 排序 ───────────────────────────
const appsAll = await api(`/applications?from=6h&llm=1&limit=500&${scope}`);
const appTotal = appsAll.total;
await open('/llm/apps?win=6h&size=10', 2200);
for (let i = 0; i < 30; i++) {
  if (await b.ev(`!!document.querySelector('[data-testid="apps-pager"]')`)) break;
  await sleep(250);
}
const appInfo = String(await b.ev(`document.querySelector('[data-testid="apps-pager-info"]')?.innerText || ''`));
const appRows = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
chk('LLM 应用：分页条显示总条数', appInfo.includes(`共 ${appTotal} 条`), `ui=${appInfo} api=${appTotal}`);
chk('LLM 应用：每页条数不超过 size=10', appRows === Math.min(10, appTotal), `${appRows} / total ${appTotal}`);

if (appTotal > 10) {
  await b.call('browser_click', { element: 'LLM 应用下一页', target: '[data-testid="apps-pager-next"]' });
  await sleep(1000);
  const h2 = decodeURIComponent(String(await b.ev('location.hash')));
  const rows2 = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
  chk('LLM 应用：翻到第 2 页写入 URL 且行数正确', /page=2/.test(h2) && rows2 === Math.min(10, appTotal - 10), `${h2} rows=${rows2}`);
  const firstDisabled = await b.ev(`document.querySelector('[data-testid="apps-pager-first"]')?.disabled`);
  const nextDisabled = await b.ev(`document.querySelector('[data-testid="apps-pager-next"]')?.disabled`);
  chk('LLM 应用：第 2 页首页按钮可用、末页下一页禁用', firstDisabled === false && nextDisabled === true, JSON.stringify({ firstDisabled, nextDisabled }));
  await b.call('browser_click', { element: 'LLM 应用第一页', target: '[data-testid="apps-pager-first"]' });
  await sleep(900);
  const h1 = decodeURIComponent(String(await b.ev('location.hash')));
  chk('LLM 应用：回第一页清掉 page', !/[?&]page=/.test(h1), h1);
}

// 点 p95 表头排序，URL 写入 sort/dir
await b.ev(`(()=>{const th=[...document.querySelectorAll('main thead th')].find(x=>x.innerText.startsWith('p95')); th?.click(); return 1})()`);
await sleep(900);
const sortHash = decodeURIComponent(String(await b.ev('location.hash')));
chk('LLM 应用：点 p95 列头服务端排序写入 URL', /sort=p95/.test(sortHash) && (!/[?&]dir=/.test(sortHash) || /[?&]dir=(asc|desc)/.test(sortHash)), sortHash);
await b.ev(`(()=>{const th=[...document.querySelectorAll('main thead th')].find(x=>x.innerText.startsWith('p95')); th?.click(); return 1})()`);
await sleep(800);
const sortHash2 = decodeURIComponent(String(await b.ev('location.hash')));
chk('LLM 应用：再次点同一列头切换方向（dir=asc）', /sort=p95/.test(sortHash2) && /[?&]dir=asc/.test(sortHash2), sortHash2);

// 改每页条数重置回第 1 页
await b.ev(`(()=>{const s=document.querySelector('[data-testid="apps-pager-size"]'); s.value='20'; s.dispatchEvent(new Event('change',{bubbles:true})); return 1})()`);
await sleep(800);
const sizeHash = decodeURIComponent(String(await b.ev('location.hash')));
chk('LLM 应用：切每页 20 条后仍为第 1 页', /[?&]size=20/.test(sizeHash) && !/[?&]page=/.test(sizeHash), sizeHash);

// 深链 page 超出末页时回退到最后一页
await open('/llm/apps?win=6h&size=10&page=99', 2000);
for (let i = 0; i < 30; i++) {
  if (await b.ev(`!!document.querySelector('[data-testid="apps-pager"]')`)) break;
  await sleep(200);
}
const fallbackHash = decodeURIComponent(String(await b.ev('location.hash')));
const fallbackRows = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
const lastPage = Math.max(1, Math.ceil(appTotal / 10));
chk('LLM 应用：越界 page 回退到末页且有数据',
  fallbackRows > 0 && (lastPage <= 1 ? !/[?&]page=/.test(fallbackHash) : fallbackHash.includes(`page=${lastPage}`)),
  `${fallbackHash} rows=${fallbackRows} last=${lastPage}`);

// ── 2. LLM 链路：服务端分页 + 排序 ───────────────────────────
const tracesAll = await api(`/traces?from=6h&limit=500&query=${encodeURIComponent('kind:llm')}&${scope}`);
const traceTotal = tracesAll.total;
await open('/traces?filter=kind%3Allm&win=6h&size=10&page=1', 2500);
for (let i = 0; i < 40; i++) {
  if ((await b.ev(`document.querySelectorAll('[data-testid="traces-table-row"]').length`)) > 0) break;
  await sleep(250);
}
const tInfo = String(await b.ev(`document.querySelector('[data-testid="traces-pager-info"]')?.innerText || ''`));
const tRows = await b.ev(`document.querySelectorAll('[data-testid="traces-table-row"]').length`);
chk('LLM 链路：分页条显示总条数', tInfo.includes(`共 ${traceTotal} 条`), `ui=${tInfo} api=${traceTotal}`);
chk('LLM 链路：每页 10 条', tRows === Math.min(10, traceTotal), `${tRows} / total ${traceTotal}`);

if (traceTotal > 10) {
  await b.call('browser_click', { element: 'LLM 链路下一页', target: '[data-testid="traces-pager-next"]' });
  await sleep(1200);
  const h2 = decodeURIComponent(String(await b.ev('location.hash')));
  const rows2 = await b.ev(`document.querySelectorAll('[data-testid="traces-table-row"]').length`);
  chk('LLM 链路：翻到第 2 页写入 URL 且行数正确', /page=2/.test(h2) && rows2 === Math.min(10, traceTotal - 10), `${h2} rows=${rows2}`);
  await b.call('browser_click', { element: 'LLM 链路上一页', target: '[data-testid="traces-pager-prev"]' });
  await sleep(1000);
  const h1 = decodeURIComponent(String(await b.ev('location.hash')));
  chk('LLM 链路：上一页回第 1 页', !/[?&]page=2/.test(h1), h1);
}

// 页码输入跳页
if (traceTotal > 10) {
  await b.ev(`(()=>{const i=document.querySelector('[data-testid="traces-pager-page"]'); const set=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set; set.call(i,'2'); i.dispatchEvent(new Event('input',{bubbles:true})); return 1})()`);
  await sleep(150);
  await b.ev(`(()=>{const i=document.querySelector('[data-testid="traces-pager-page"]'); i.dispatchEvent(new KeyboardEvent('keydown',{key:'Enter',bubbles:true})); return 1})()`);
  await sleep(1000);
  const hPage = decodeURIComponent(String(await b.ev('location.hash')));
  chk('LLM 链路：页码输入回车跳页', /page=2/.test(hPage), hPage);
  await b.call('browser_click', { element: 'LLM 链路第一页', target: '[data-testid="traces-pager-first"]' });
  await sleep(900);
}

// 点耗时排序写 URL
await b.ev(`(()=>{const th=[...document.querySelectorAll('main thead th')].find(x=>x.innerText.includes('耗时')); th?.click(); return 1})()`);
await sleep(1000);
const tSort = decodeURIComponent(String(await b.ev('location.hash')));
chk('LLM 链路：点耗时列头服务端排序写入 URL', /sort=duration_ms/.test(tSort) && (!/[?&]dir=/.test(tSort) || /[?&]dir=(asc|desc)/.test(tSort)), tSort);
await b.ev(`(()=>{const th=[...document.querySelectorAll('main thead th')].find(x=>x.innerText.includes('耗时')); th?.click(); return 1})()`);
await sleep(900);
const tSort2 = decodeURIComponent(String(await b.ev('location.hash')));
chk('LLM 链路：再次点耗时列头切换方向', /sort=duration_ms/.test(tSort2) && /[?&]dir=asc/.test(tSort2), tSort2);

// 行 peek：评分通过率按标签语义计算（不是只认 label==='pass'）
let scRes = null;
for (let i = 0; i < 24; i++) {
  scRes = await api(`/evaluations/scores?from=6h&limit=500&${scope}`);
  const mine = (scRes.scores || []).filter(x => x.namespace === SYS.id);
  if (mine.length > 0) break;
  await sleep(500);
}
const byTrace = {};
for (const s of (scRes?.scores || [])) {
  if (s.namespace !== SYS.id) continue;
  (byTrace[s.trace_id] ||= []).push(s);
}
await open('/traces?filter=kind%3Allm&win=6h&size=100', 2200);
for (let i = 0; i < 40; i++) {
  if ((await b.ev(`document.querySelectorAll('[data-testid="traces-table-row"]').length`)) > 0) break;
  await sleep(250);
}
const rowIds = await b.ev(`[...document.querySelectorAll('[data-testid="traces-table-row"]')].map(r=>r.getAttribute('data-trace-id'))`);
const peekId = rowIds.find(id => byTrace[id]?.length);
const passLabels = new Set(['pass', 'ok', 'true', '1', 'yes', '通过']);
const peekScores = peekId ? byTrace[peekId] : [];
const passed = peekScores.filter(s => passLabels.has(String(s.label || '').toLowerCase())).length;
const expectedPct = peekScores.length ? Math.round(100 * passed / peekScores.length) : 0;
if (peekId) {
  await b.ev(`(()=>{document.querySelector('[data-testid="traces-table-row"][data-trace-id="${peekId}"] td:nth-child(4)')?.click(); return 1})()`);
  await sleep(800);
}
const peekTxt = String(await b.ev(`document.querySelector('[data-testid="trace-peek"]')?.innerText || ''`));
const pm = peekTxt.match(/评分\s*(\d+)\s*条\s*·\s*通过率\s*(\d+)%/);
chk('LLM 链路 peek：评分通过率按标签语义计算（不是只认 pass）',
  !!peekId && !!pm && Number(pm[1]) === peekScores.length && Number(pm[2]) === expectedPct,
  peekId ? `${pm ? pm[0] : '无评分行'} · expected ${peekScores.length} / ${expectedPct}%` : '当前页无带评分的链路');
await b.ev(`(()=>{document.querySelector('[data-testid="trace-peek-close"]')?.click(); return 1})()`);
await sleep(250);

// ── 3. 评分标签中文显示 ─────────────────────────────────────
await open('/quality?tab=scores&win=6h', 2400);
const scoreTxt = await text();
chk('评分列表：结论列中文（通过/不通过），不直接显示 true/ok/empty', /通过/.test(scoreTxt) && /不通过/.test(scoreTxt) && !/\b(empty|ok|true)\b/.test(scoreTxt), scoreTxt.slice(0, 260));

// ── 4. 评分维度弹窗空名校验 ─────────────────────────────────
await open('/score-configs?win=6h', 1800);
await b.ev(`(()=>{const btn=[...document.querySelectorAll('main button')].find(x=>/新建/.test(x.innerText)); btn?.click(); return !!btn})()`);
await sleep(500);
await b.ev(`(()=>{const btn=[...document.querySelectorAll('[role="dialog"] button,.modal button')].find(x=>x.innerText.trim()==='保存'); btn?.click(); return !!btn})()`);
await sleep(400);
const modal = String(await b.ev(`document.querySelector('[role="dialog"],.modal')?.innerText || ''`));
chk('评分维度弹窗：空名称点保存不关闭并提示必填', /不能为空/.test(modal) && /保存/.test(modal), modal.slice(-200));
await b.ev(`(()=>{const btn=[...document.querySelectorAll('[role="dialog"] button,.modal button')].find(x=>x.innerText.trim()==='取消'||x.innerText.trim()==='✕'); btn?.click(); return !!btn})()`);

// ── 5. Playground 对比模式文案 ──────────────────────────────
await open('/llm/playground?win=6h', 2000);
await b.call('browser_click', { element: 'Playground 对比模式', target: '[data-testid="pg-mode-compare"]' });
await sleep(500);
const pgTxt = await text();
chk('Playground 对比：说明文案为「每个模型」且无旧「三列」', /每个模型/.test(pgTxt) && !/三列/.test(pgTxt), pgTxt.slice(0, 220));

// ── console error ───────────────────────────────────────────
const cons = await b.call('browser_console_messages', { level: 'error', all: true });
const errs = String(cons.text || '').split('\n').filter(l => /\[ERROR\]/.test(l) && !/favicon/.test(l));
chk('全流程无 console error', errs.length === 0, JSON.stringify(errs.slice(0, 3)));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close();
process.exit(bad.length ? 1 : 0);
