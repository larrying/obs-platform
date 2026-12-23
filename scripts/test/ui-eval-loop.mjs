// 评估闭环（A1 评分维度 / A2 按评分筛链路 / A3 评估器作业配置 / E1 评分告警）
// 四件事必须能在页面上走通，并且数字与接口一致。
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const res = [];
const chk = (n, ok, d = '') => { res.push([n, ok]); console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d)); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const api = async (p) => (await fetch(B + '/api/v1' + p)).json();
const post = async (p, body) => {
  const r = await fetch(B + '/api/v1' + p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: r.status, body: await r.json().catch(() => null) };
};
const open = async (p, ms = 2000) => { await b.nav(`${B}/?t=${Date.now()}#${p}`); await sleep(ms); };
const setVal = (sel, val) => b.ev(`(()=>{const el=document.querySelector(${JSON.stringify(sel)});if(!el)return 'no-el';
  const proto = el.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
  const set=Object.getOwnPropertyDescriptor(proto,'value').set; set.call(el, ${JSON.stringify(val)});
  el.dispatchEvent(new Event('input',{bubbles:true}));
  el.dispatchEvent(new Event('change',{bubbles:true})); return 'ok'})()`);

await b.call('browser_resize', { width: 1440, height: 900 });

// ── A1 评分维度 ──────────────────────────────────────────────
await open('/score-configs', 2200);
const scPage = await b.ev(`!!document.querySelector('[data-testid="sc-page"]')`);
chk('评分维度页可打开', scPage === true, String(scPage));
await b.call('browser_click', { element: '新建维度', target: '[data-testid="sc-new"]' });
for (let i = 0; i < 20 && (await b.ev(`!!document.querySelector('[data-testid="sc-name"]')`)) === false; i++) await sleep(200);
const cfgName = 'e2e_acc_' + String(Date.now()).slice(-6);
await b.call('browser_type', { element: '维度名称', target: '[data-testid="sc-name"]', text: cfgName });
// 受控输入：给 React 一拍再提交（实测不等会偶发提交空名，弹出校验而不是保存）
await sleep(400);
const typed = await b.ev(`document.querySelector('[data-testid="sc-name"]')?.value || ''`);
chk('评分维度：名称回填到输入框', typed === cfgName, typed);
const scBtn = await b.ev(`(()=>{const all=[...document.querySelectorAll('[data-testid="sc-save"]')];
  return {n:all.length, disabled:all[0]?.disabled, dialog:!!document.querySelector('[role="dialog"]')}})()`);
chk('评分维度：保存按钮可用', scBtn.n===1 && scBtn.disabled===false, JSON.stringify(scBtn));
await b.call('browser_click', { element: '保存维度', target: '[data-testid="sc-save"]' });
// 等列表出现该行（而不是固定 sleep）
for (let i = 0; i < 30; i++) {
  const txt = await b.ev(`[...document.querySelectorAll('[data-testid="sc-row"]')].map(x=>x.innerText).join('|')`);
  if (new RegExp(cfgName).test(txt)) break;
  await sleep(250);
}
const scErr = String(await b.ev(`(document.querySelector('[data-testid="sc-error"]')||{}).innerText||''`));
if (!new RegExp(cfgName).test(await b.ev(`document.body.innerText`))) console.log('[debug/sc]', JSON.stringify({ scErr }));
const cfg = await api('/score-configs');
const saved = (cfg.configs || []).find(c => c.name === cfgName);
chk('新建评分维度保存成功（接口可见）', !!saved && saved.kind === 'numeric', JSON.stringify(cfg.configs || []).slice(0, 160));
await open('/score-configs', 1800);
const scRows = await b.ev(`[...document.querySelectorAll('[data-testid="sc-row"]')].map(x=>x.innerText).join('|')`);
chk('刷新后列表里有该维度', new RegExp(cfgName).test(scRows), scRows.slice(0, 160));

// ── A3 评估器作业配置 ───────────────────────────────────────
await open('/quality?tab=evals', 2600);
const hasJob = await b.ev(`document.querySelectorAll('[data-testid="ev-job-open"]').length`);
chk('评估器行有「作业配置」入口', hasJob > 0, String(hasJob));
await b.call('browser_click', { element: '作业配置', target: '[data-testid="ev-job-open"] >> nth=0' });
for (let i = 0; i < 20 && (await b.ev(`!!document.querySelector('[data-testid="ev-job-sampling"]')`)) === false; i++) await sleep(200);
await b.call('browser_type', { element: '采样', target: '[data-testid="ev-job-sampling"]', text: '50' });
await b.call('browser_type', { element: '延迟', target: '[data-testid="ev-job-delay"]', text: '5' });
await b.call('browser_type', { element: '过滤', target: '[data-testid="ev-job-filter"]', text: 'status:error' });
await sleep(400);
const filled = await b.ev(`(()=>({s:document.querySelector('[data-testid="ev-job-sampling"]')?.value,
  d:document.querySelector('[data-testid="ev-job-delay"]')?.value,
  f:document.querySelector('[data-testid="ev-job-filter"]')?.value}))()`);
chk('作业配置：三个字段都落进了输入框', filled.s === '50' && filled.d === '5' && filled.f === 'status:error', JSON.stringify(filled));
await b.call('browser_click', { element: '保存作业配置', target: '[data-testid="ev-job-save"]' });
await sleep(600);
const evErrTxt = String(await b.ev(`(()=>{const d=document.querySelector('.drawer')||document.querySelector('[role="dialog"]');
  return d ? (d.innerText.match(/[^\n]*失败[^\n]*|[^\n]*必须[^\n]*|[^\n]*不合法[^\n]*/)||[''])[0] : ''})()`));
if (evErrTxt) console.log('[debug/ev-save]', evErrTxt);
// 该接口有 5s 响应缓存（cachedResponse），POST 后立刻读会拿到旧体：轮询 + 缓存穿透参数
let withOpts = null;
let evs = { evaluators: [] };
for (let i = 0; i < 20; i++) {
  evs = await api('/evaluator-configs?_=' + Date.now());
  withOpts = (evs.evaluators || []).find(e => e.options && e.options.sampling === 50);
  if (withOpts) break;
  await sleep(500);
}
chk('作业配置保存成功（sampling=50 / delay=300000 / filter=status:error）',
  !!withOpts && withOpts.options.delay_ms === 300000 && withOpts.options.filter === 'status:error',
  JSON.stringify((evs.evaluators || []).map(e => ({ n: e.name, o: e.options }))).slice(0, 240));
const timeScopeOff = await b.ev(`(()=>{const el=document.querySelector('[data-testid="ev-job-time-scope"]');return el ? el.disabled : 'none'})()`);
chk('回填（time_scope）明确禁用，不放假选项', timeScopeOff === true || timeScopeOff === 'none', String(timeScopeOff));

// ── A2 按评分筛链路 ─────────────────────────────────────────
// 先保证有评分：跑一轮评估（最多 50 条未评分链路）
await post('/evaluations/run', { limit: 50 });
await sleep(1200);
const sys = String(await b.ev(`localStorage.getItem('obs:namespace')||''`));
const scope = sys ? '&namespace=' + encodeURIComponent(sys) : '';
const withScore = await api('/apm/traces?from=6h&limit=1&query=' + encodeURIComponent('score:>=0.5') + scope);
const all = await api('/apm/traces?from=6h&limit=1' + scope);
chk('评分过滤生效（命中 ≤ 全量，且 >0）', withScore.total > 0 && withScore.total <= all.total,
  `score=${withScore.total} all=${all.total}`);
await open('/apm/traces?panel=table&filter=' + encodeURIComponent('score:>=0.5'), 2600);
let hit = 0;
for (let i = 0; i < 40; i++) {
  hit = Number(String(await b.ev(`(document.querySelector('[data-testid="traces-hit-count"]')||{}).innerText||''`)).replace(/[^\d]/g, '')) || 0;
  if (hit > 0) break;
  await sleep(300);
}
chk('链路页命中数 = 接口 score:>=0.5', hit === withScore.total, `ui=${hit} api=${withScore.total}`);

// ── E1 评分告警 ─────────────────────────────────────────────
const mon = await post('/monitors', {
  kind: 'metric', name: 'e2e-score-avg', view: 'traces', metric: 'score_avg',
  window_minutes: 1440, alert_threshold: -1, comparator: '>', enabled: true,
});
chk('可创建「平均分」监控', mon.status === 200, JSON.stringify(mon.body).slice(0, 160));
const id = mon.body?.monitor?.id || mon.body?.id;
if (id) {
  const run = await post(`/monitors/${id}/run`, {});
  const v = run.body?.value;
  chk('评分监控能跑出数值（value 是数字，不是 null）',
    run.status === 200 && typeof v === 'number' && Number.isFinite(v),
    JSON.stringify(run.body).slice(0, 200));
  await fetch(B + '/api/v1/monitors', { method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id }) });
} else {
  chk('评分监控能跑出数值（value 是数字，不是 null）', false, '创建响应没有 id');
}

// 页面：监控器表单里能选到评分类指标
await open('/monitors?kind=metric', 2400);
const hasScoreOption = await b.ev(`[...document.querySelectorAll('button')].some(x=>/新建指标监控/.test(x.textContent))`);
chk('指标监控 tab 可打开并有新建入口', hasScoreOption === true, String(hasScoreOption));

const cons = await b.call('browser_console_messages', { level: 'error', all: true });
const errs = String(cons.text || '').split('\n').filter(l => /\[ERROR\]/.test(l) && !/favicon/.test(l));
chk('全流程无 console error', errs.length === 0, JSON.stringify(errs.slice(0, 3)));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close();
process.exit(bad.length ? 1 : 0);
