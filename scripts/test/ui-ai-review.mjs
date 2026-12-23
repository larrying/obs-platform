// AI 可观测剩余页面交互巡检：模型 CRUD/匹配、评估器开关、会话筛选、评分分析按钮、服务行跳转
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const res = [];
const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async p => (await fetch(B + '/api/v1' + p)).json();
const open = async (p, ms = 1800) => { await b.nav(`${B}/?t=${Date.now()}#${p}`); await sleep(ms); };
const setInput = async (sel, val) => b.ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)}); if(!el) return false; const proto=el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype; Object.getOwnPropertyDescriptor(proto,'value').set.call(el, ${JSON.stringify(val)}); el.dispatchEvent(new Event('input',{bubbles:true})); return true})()`);

await b.call('browser_resize', { width: 1440, height: 900 });
await b.nav(B + '/#/'); await sleep(600);

// ── 1. 模型定义：匹配 → 新建 → 编辑 → 删除 ───────────────────
const stamp = Date.now();
const probe = `ui-probe-${stamp}`;
await open('/models?win=6h', 1800);
for (let i = 0; i < 30; i++) { if (await b.ev(`!!document.querySelector('[data-testid="models-page"]')`)) break; await sleep(200); }
const rows0 = await b.ev(`document.querySelectorAll('[data-testid^="models-row-"]').length`);
chk('模型定义：有价目表数据', rows0 >= 1, rows0);

await setInput('[data-testid="models-matcher"]', 'deepseek-chat');
await b.ev(`(()=>{const b=[...document.querySelectorAll('button')].find(x=>x.innerText.trim()==='测试匹配'); b?.click(); return 1})()`);
await sleep(1000);
const matchText = String(await b.ev(`document.querySelector('[data-testid="models-matcher-result"]')?.innerText || ''`));
chk('模型定义：按名称匹配命中 deepseek-chat', /deepseek-chat/.test(matchText) && /(精确命中|命中)/.test(matchText), matchText.slice(0, 120));

await b.call('browser_click', { element: '新建模型定义', target: '[data-testid="models-new"]' });
await sleep(400);
await setInput('.modal input[placeholder="如 gpt-4o"]', probe);
await setInput('.modal input[placeholder="2.5"]', '1.5');
await setInput('.modal input[placeholder="10"]', '2.5');
await b.call('browser_click', { element: '保存模型定义', target: '.modal-foot .btn-primary' });
await sleep(900);
let prices = (await api('/prices')).models || {};
chk('模型定义：UI 新建保存到接口', !!prices[probe] && prices[probe].input === 1.5 && prices[probe].output === 2.5, JSON.stringify(prices[probe]));

await b.call('browser_click', { element: '编辑临时模型', target: `[data-testid="models-row-${probe}"] [data-testid="models-edit"]` });
await sleep(400);
await setInput('.modal input[placeholder="10"]', '3.5');
await b.call('browser_click', { element: '保存模型编辑', target: '.modal-foot .btn-primary' });
await sleep(900);
prices = (await api('/prices')).models || {};
chk('模型定义：编辑改价保存成功', prices[probe]?.output === 3.5, JSON.stringify(prices[probe]));

await b.ev(`window.confirm = () => true`);
await b.call('browser_click', { element: '删除临时模型', target: `[data-testid="models-row-${probe}"] [data-testid="models-delete"]` });
await sleep(900);
prices = (await api('/prices')).models || {};
chk('模型定义：删除临时模型且接口已移除', !prices[probe] && await b.ev(`!document.querySelector('[data-testid="models-row-${probe}"]')`), JSON.stringify(prices[probe]));

// ── 2. 评估器开关：切换并复原 ───────────────────────────────
await open('/quality?tab=evals', 2200);
for (let i = 0; i < 30; i++) { if (await b.ev(`document.querySelectorAll('[role=switch]').length > 0`)) break; await sleep(200); }
const sw0 = await b.ev(`(()=>{const el=document.querySelector('[role=switch]'); return el?{on:el.getAttribute('aria-checked'),label:el.getAttribute('aria-label')}:null})()`);
await b.ev(`document.querySelector('[role=switch]')?.click()`); await sleep(900);
const sw1 = await b.ev(`(()=>{const el=document.querySelector('[role=switch]'); return el?el.getAttribute('aria-checked'):null})()`);
chk('评估器：启用/停用开关真实切换', sw0 && sw1 !== null && sw0.on !== sw1, JSON.stringify({ sw0, sw1 }));
// 复原（开关顺序稳定；aria-label 会随状态从「停用 X」变「启用 X」，不能按旧 label 找）
for (let i = 0; i < 20; i++) {
  const swNow = await b.ev(`document.querySelector('[role=switch]')?.getAttribute('aria-checked')`);
  if (swNow === sw0?.on) break;
  await b.ev(`(()=>{const el=document.querySelector('[role=switch]'); if(el && !el.disabled) el.click(); return 1})()`);
  await sleep(700);
}
const swBack = await b.ev(`document.querySelector('[role=switch]')?.getAttribute('aria-checked')`);
chk('评估器：开关复核回原状态', swBack === sw0?.on, JSON.stringify({ swBack, want: sw0?.on }));

// ── 3. 会话：筛选空态 + 清空 + 本地搜索 + 分页禁用态 ─────────
await open('/sessions?win=6h', 2000);
for (let i = 0; i < 30; i++) { if (await b.ev(`!!document.querySelector('[data-testid="sessions-pager"]')`)) break; await sleep(200); }
const sessRows0 = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
const prevDisabled = await b.ev(`document.querySelector('[data-testid="sessions-prev"]')?.disabled`);
const prevTitle = await b.ev(`document.querySelector('[data-testid="sessions-prev"]')?.title || ''`);
chk('会话：第一页上一页按钮禁用', prevDisabled === true && prevTitle === '上一页', JSON.stringify({ prevDisabled, prevTitle }));
await setInput('input[placeholder="最少轮次"]', '9999'); await sleep(1000);
const emptyShown = await b.ev(`!!document.querySelector('[data-testid="sessions-clear-filters"]')`);
chk('会话：筛选无结果出现 empty 清空按钮', emptyShown && String(await b.ev('document.body.innerText')).includes('没有会话'), emptyShown);
await b.call('browser_click', { element: '清空会话筛选', target: '[data-testid="sessions-clear-filters"]' }); await sleep(900);
const sessRows1 = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
chk('会话：清空筛选恢复列表', sessRows1 === sessRows0 && sessRows0 > 0, `${sessRows1} vs ${sessRows0}`);
await setInput('input[placeholder^="搜索 会话"]', '__no_such_session__'); await sleep(800);
const qText = String(await b.ev('document.body.innerText'));
const qEmpty = await b.ev(`!document.querySelector('.tbl tbody tr') && !!document.querySelector('[data-testid="sessions-clear-filters"]')`);
chk('会话：服务端搜索无命中显示空态（不是只过滤本页）', qText.includes('没有会话') && qEmpty, qText.slice(0, 80));
await setInput('input[placeholder^="搜索 会话"]', 'sess-'); await sleep(800);
const qHit = await b.ev(`document.querySelectorAll('.tbl tbody tr').length`);
chk('会话：服务端搜索 sess- 命中列表', qHit === 3, qHit);

// ── 4. 评分分析：评估器多选/全选/阈值/刷新 ──────────────────
await open('/score-analytics?win=6h', 2200);
for (let i = 0; i < 30; i++) { if (await b.ev(`!!document.querySelector('[data-testid="sa-page"]')`)) break; await sleep(200); }
const chips0 = await b.ev(`[...document.querySelectorAll('[data-testid="sa-page"] .toolbar button[aria-pressed]')].map(x=>({t:x.innerText.trim(),on:x.getAttribute('aria-pressed')}))`);
chk('评分分析：有评估器多选 chips', chips0.length > 0, JSON.stringify(chips0));
if (chips0.length > 0) {
  await b.ev(`document.querySelector('[data-testid="sa-page"] .toolbar button[aria-pressed]')?.click()`); await sleep(700);
  const off = await b.ev(`document.querySelector('[data-testid="sa-page"] .toolbar button[aria-pressed]')?.getAttribute('aria-pressed')`);
  chk('评分分析：点 chip 取消选中并更新状态', off === 'false', off);
  await b.ev(`(()=>{const b=[...document.querySelectorAll('[data-testid="sa-page"] .toolbar button')].find(x=>x.innerText.trim()==='全选'); b?.click(); return 1})()`); await sleep(700);
  const allOn = await b.ev(`[...document.querySelectorAll('[data-testid="sa-page"] .toolbar button[aria-pressed]')].every(x=>x.getAttribute('aria-pressed')==='true')`);
  chk('评分分析：全选恢复所有评估器', allOn === true, allOn);
}
// 1440 下两张并排卡片的副标题（.card-sub）要放得下，不能只剩半句
const saSub = await b.ev(`(()=>{const want=['两评估器相关性','混淆矩阵']; const out={}; for(const c of document.querySelectorAll('.card')){const t=c.querySelector('.card-title')?.innerText.trim(); if(want.includes(t)){const s=c.querySelector('.card-sub'); out[t]=s?{cw:s.clientWidth,sw:s.scrollWidth}:null;}} return out;})()`);
chk('评分分析：相关/混淆矩阵卡片副标题不截断', !!saSub && Object.values(saSub).every(x=>x && x.cw>0 && x.sw<=x.cw+2), JSON.stringify(saSub));
const thInput = await b.ev(`!!document.querySelector('[data-testid="sa-matrix"]') && !!document.querySelector('input[type=number][title*="判定阈值"]')`);
if (thInput) {
  await setInput('input[type=number][title*="判定阈值"]', '0.7'); await sleep(700);
  const hash = decodeURIComponent(String(await b.ev('location.hash')));
  chk('评分分析：阈值写进 URL', /[?&]t=0\.7/.test(hash), hash);
  const totalCell = await b.ev(`(()=>{const t=document.querySelector('[data-testid="sa-matrix"]'); return t?t.innerText:''})()`);
  chk('评分分析：阈值变化后混淆矩阵仍渲染', /准确率/.test(String(totalCell)), String(totalCell).slice(0, 80));
}
await b.ev(`(()=>{const b=[...document.querySelectorAll('[data-testid="sa-page"] button')].find(x=>x.innerText.trim()==='刷新'); b?.click(); return 1})()`); await sleep(600);
chk('评分分析：刷新按钮可点且页面仍在', await b.ev(`!!document.querySelector('[data-testid="sa-page"]')`));

// ── 5. 服务行快捷按钮：链路 → 带 service 过滤的统一链路页 ──────
await open('/llm/apps?win=6h', 2000);
for (let i = 0; i < 30; i++) { if (await b.ev(`document.querySelectorAll('.tbl tbody tr').length > 0`)) break; await sleep(200); }
const appName = String(await b.ev(`document.querySelector('.tbl tbody tr td')?.innerText.trim() || ''`));
await b.ev(`(()=>{const tr=[...document.querySelectorAll('.tbl tbody tr')][0]; [...(tr?.querySelectorAll('button')||[])].find(x=>x.innerText.trim()==='链路')?.click(); return 1})()`); await sleep(1600);
const hash = decodeURIComponent(String(await b.ev('location.hash')));
chk('服务行：点「链路」跳到带 service 过滤的链路页', hash.includes('/apm/traces') && hash.includes('service:') && hash.includes('kind:llm'), hash);

// 服务行另外两个快捷入口：成本 / 评估
await open('/llm/apps?win=6h', 1600);
await b.ev(`(()=>{const tr=[...document.querySelectorAll('.tbl tbody tr')][0]; if(!tr) return 0; [...tr.querySelectorAll('button')].find(x=>x.innerText.trim()==='成本')?.click(); return 1})()`); await sleep(700);
chk('服务行：点「成本」跳到成本页', String(await b.ev('location.hash')).includes('/cost'), await b.ev('location.hash'));
await open('/llm/apps?win=6h', 1600);
await b.ev(`(()=>{const tr=[...document.querySelectorAll('.tbl tbody tr')][0]; if(!tr) return 0; [...tr.querySelectorAll('button')].find(x=>x.innerText.trim()==='评估')?.click(); return 1})()`); await sleep(700);
chk('服务行：点「评估」跳到评分页', String(await b.ev('location.hash')).includes('/quality') && String(await b.ev('location.hash')).includes('tab=scores'), await b.ev('location.hash'));

// ── 6. 链路详情：快捷开关按钮 + 返回列表 ──────────────────
await open('/apm/traces?panel=table&filter=kind%3Allm&win=6h', 2200);
for (let i = 0; i < 30; i++) { if (await b.ev(`document.querySelectorAll('.tbl tbody tr').length > 0`)) break; await sleep(200); }
await b.ev(`(()=>{document.querySelector('[data-testid="traces-table-row"]')?.click(); return 1})()`); await sleep(800);
await b.ev(`(()=>{document.querySelector('[data-testid="trace-peek-open"]')?.click(); return 1})()`); await sleep(1500);
const traceHash = String(await b.ev('location.hash'));
chk('链路详情：点行预览后「打开完整链路」进入详情页', traceHash.includes('/apm/traces/'), traceHash);
const btns = await b.ev(`[...document.querySelectorAll('button')].map(x=>x.innerText.trim())`);
chk('链路详情：工具按钮齐全', ['只看错误','折叠全部','展开全部','时间线'].every(t=>btns.includes(t)), JSON.stringify(btns.filter(Boolean).slice(0,30)));
// IO 预览头：不暴露 gen_ai.* 内部属性名；三视图切换 + 复制在 1440 右栏里不被裁切/折行
const detailTxt = String(await b.ev('document.body.innerText'));
chk('链路详情：IO 预览无开发向属性名提示', !/gen_ai\.(input|output)\.messages/.test(detailTxt) && !detailTxt.includes('没有 gen_ai'), detailTxt.match(/没有 gen_ai[^\n]*/)?.[0] || '');
const ioHead = await b.ev(`(()=>{const segs=[...document.querySelectorAll('[data-io] .seg')]; if(!segs.length) return null; return {n:segs.length, clipped:segs.filter(x=>x.scrollWidth>x.clientWidth+2).length, heights:segs.map(x=>x.getBoundingClientRect().height)};})()`);
chk('链路详情：IO 三视图切换完整显示（Markdown/JSON 不被裁）', !!ioHead && ioHead.n > 0 && ioHead.clipped === 0, JSON.stringify(ioHead));
for (const name of ['只看错误','折叠全部','展开全部','时间线']) {
  await b.ev(`(()=>{const x=[...document.querySelectorAll('button')].find(b=>b.innerText.trim()===${JSON.stringify(name)}); x?.click(); return 1})()`); await sleep(250);
}
const stillOn = String(await b.ev('location.hash')).includes('/apm/traces/');
const errOn = await b.ev(`(()=>{const x=[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='只看错误'); return x?x.className.includes('btn-primary'):null})()`);
chk('链路详情：快捷开关点击后页面仍正常且状态切换', stillOn && errOn === true, JSON.stringify({stillOn, errOn}));

// ── 7. 会话详情：对话视图/只看异常/返回列表 ─────────────────
await open('/sessions?win=6h', 2000);
await b.ev(`(()=>{document.querySelector('.tbl tbody tr')?.click(); return 1})()`); await sleep(1400);
const sessHash = String(await b.ev('location.hash'));
chk('会话详情：点行进入会话页', sessHash.includes('/sessions/'), sessHash);
const conv0 = await b.ev(`(()=>{const x=[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='对话视图'); return x?x.className.includes('btn-primary'):null})()`);
await b.ev(`(()=>{const x=[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='对话视图'); x?.click(); return 1})()`); await sleep(400);
const conv1 = await b.ev(`(()=>{const x=[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='对话视图'); return x?x.className.includes('btn-primary'):null})()`);
chk('会话详情：对话视图按钮可切换', conv0 !== null && conv1 !== null && conv0 !== conv1, JSON.stringify({conv0, conv1}));
const badBtn = await b.ev(`!![...document.querySelectorAll('button')].find(b=>b.innerText.startsWith('只看异常轮次'))`);
if (badBtn) {
  const kpiTurns = () => b.ev(`(()=>{const k=[...document.querySelectorAll('.kpi')].find(x=>x.querySelector('.kpi-label')?.innerText.trim()==='轮次'); return k?.querySelector('.kpi-value')?.innerText.trim()||'';})()`);
  const beforeTurns = String(await kpiTurns());
  await b.ev(`(()=>{const x=[...document.querySelectorAll('button')].find(b=>b.innerText.startsWith('只看异常轮次')); x?.click(); return 1})()`); await sleep(350);
  chk('会话详情：只看异常轮次按钮可点', String(await b.ev('location.hash')).includes('/sessions/'));
  const state = await b.ev(`(()=>{const k=[...document.querySelectorAll('.kpi')].find(x=>x.querySelector('.kpi-label')?.innerText.trim()==='轮次'); return {turns:k?.querySelector('.kpi-value')?.innerText.trim()||'', rows:document.querySelectorAll('.tbl tbody tr').length, noBad:document.body.innerText.includes('没有异常轮次'), restore:!![...document.querySelectorAll('button')].find(x=>x.innerText.trim()==='关闭只看异常轮次')};})()`);
  if (state.rows > 0) chk('会话详情：只看异常轮次时顶部「轮次」KPI 仍为全会话数', state.turns === beforeTurns && !!beforeTurns, JSON.stringify({ beforeTurns, ...state }));
  else chk('会话详情：无异常轮次时显示「没有异常轮次」并提供关闭入口', state.noBad && state.restore === true, JSON.stringify(state));
  if (state.restore) { await b.ev(`(()=>{[...document.querySelectorAll('button')].find(x=>x.innerText.trim()==='关闭只看异常轮次')?.click(); return 1})()`); await sleep(350); }
}
await b.ev(`(()=>{const x=[...document.querySelectorAll('button')].find(b=>b.innerText.trim()==='返回列表'); x?.click(); return 1})()`); await sleep(800);
chk('会话详情：返回列表回到 /sessions', String(await b.ev('location.hash')).includes('/sessions') && !String(await b.ev('location.hash')).includes('/sessions/'), await b.ev('location.hash'));

const errs = await b.call('browser_console_messages', { level: 'error' });
const errTxt = String(errs?.text || '');
const mErr = /Errors:\s*(\d+)/.exec(errTxt);
chk('全流程无 console error', (mErr ? Number(mErr[1]) : 0) === 0, errTxt.slice(0, 200));
console.log(`\n${res.filter(x => x[1]).length}/${res.length} passed`);
await b.close();
process.exit(res.every(x => x[1]) ? 0 : 1);
