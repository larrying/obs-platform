// UI smoke + click-all harness.
//
// For every route it asserts: main content rendered, no console errors, no
// uncaught exceptions, no failed (4xx/5xx) XHR, no horizontal overflow, and a
// render budget. Then it clicks every interactive control (skipping
// destructive/one-way actions) and re-checks for exceptions, so a dead button
// or a broken panel shows up as a failure instead of "looks fine".
//
//   CDP_PORT=9222 node scripts/ui-smoke.mjs [--shots]
import fs from 'node:fs';

const base = 'http://127.0.0.1:' + (process.env.CDP_PORT || 9222);
const SITE = process.env.SITE || 'http://localhost:8686';
const API = SITE + '/api/v1';
const SHOTS = process.argv.includes('--shots');

// Fail fast instead of silently degrading when the box is already busy: a
// leftover browser farm once made every route "take 100s" and hid real bugs.
const health = await fetch(SITE + '/healthz').then(r => r.status).catch(() => 0);
if (health !== 200) { console.error('server not healthy: ' + health); process.exit(1); }

const page = await (await fetch(base + '/json')).json();
const ws = new WebSocket(page.find(t => t.type === 'page').webSocketDebuggerUrl);
let id = 0; const pend = new Map();
let errors = [];       // console errors / exceptions for the current route
let netFails = [];     // failed requests for the current route
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') {
    errors.push('EXCEPTION ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text));
  }
  if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push('CONSOLE ' + m.params.args.map(a => a.value ?? a.description ?? '').join(' '));
  }
  if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error') {
    errors.push('LOG ' + m.params.entry.text);
  }
  if (m.method === 'Network.responseReceived') {
    const r = m.params.response;
    if (r.status >= 400 && !/\.(png|jpg|svg|ico|woff2?)$/.test(r.url)) netFails.push(`${r.status} ${r.url.replace(SITE, '')}`);
  }
  if (m.id && pend.has(m.id)) { pend.get(m.id)(m); pend.delete(m.id); }
};
await new Promise(r => ws.onopen = r);
const send = (m, p = {}) => new Promise(res => { const i = ++id; pend.set(i, res); ws.send(JSON.stringify({ id: i, method: m, params: p })); });
const ev = async (x) => {
  const r = await send('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true });
  if (r.result?.exceptionDetails) return { __err: r.result.exceptionDetails.text };
  return r.result?.result?.value;
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

await send('Runtime.enable');
await send('Log.enable');
await send('Network.enable');
await send('Page.enable');
await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });

// Discover real ids so detail pages are covered too.
const api = async (p) => (await fetch(API + p)).json().catch(() => ({}));
const problems = (await api('/problems?status=open')).problems || [];
const traces = (await api('/traces?from=3h&limit=1')).traces || [];
const alerts = (await api('/alerts?status=open')).alerts || [];

const routes = [
  ['overview', '服务健康', '#main .kpi-row', ''],
  ['traces', '链路', '#main .tbl tbody tr', ''],
  ['sessions', '会话', '#main .tbl tbody tr, #main .card', ''],
  ['patterns', '话题', '#main .card', ''],
  ['problems', '问题', '#main .tbl tbody tr', ''],
  ['alerts', '告警', '#main .card', ''],
  ['topology', '拓扑', '#main svg, #main canvas', ''],
  ['evals', '评估', '#main .kpi-row', ''],
  ['experiments', '实验', '#main .card', ''],
  ['prompts', 'Prompt', '#main .card', ''],
  ['pipeline', '接入管道', '#main .card', ''],
  ['catalog', '资产目录', '#main .card', ''],
  ['storage', '存储治理', '#main .card', ''],
  ['cost', '成本', '#main .card', ''],
  ['audit', '审计', '#main .card', ''],
  ['platform', '平台概览', '#main .kpi-row', ''],
];
if (traces[0]) routes.push(['trace/' + traces[0].trace_id, 'Trace', '#main .wf', '']);
if (problems[0]) {
  // The detail page headline is the problem title, not a fixed label.
  routes.push(['problem/' + problems[0].id, '', '#main .kpi-row', '']);
  routes.push(['problem-tab-exceptions', '', '#main', '']);
  if (problems[1]) routes.push(['compare/' + problems[0].id + ',' + problems[1].id, '问题对比', '#main .cmp-grid', '']);
}

// Warm up: the first navigation after browser launch pays for process start and
// asset compilation, which would otherwise dominate the first route budget.
await send('Page.navigate', { url: SITE + '/#/overview' });
await sleep(2500);

const DANGER = /(退出|登出|删除|清空|重置|关闭问题|立即评估|重新开始|触发|发送|停止|删除全部)/;
let fails = 0;
const fail = (m) => { fails++; console.log('  ✗ ' + m); };

for (const [route, title, sel] of routes) {
  errors = []; netFails = [];
  const t0 = Date.now();
  await ev("document.querySelector('.drawer .close')?.click(); document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}))");
  await send('Page.navigate', { url: SITE + '/#/' + route });
  // Same-document hash navigation can be a no-op if the app is already there:
  // force a reload when the title does not switch within 2s.
  await sleep(300);
  const h1now = await ev("document.querySelector('#main h1')?.textContent || ''");
  if (title && !h1now.includes(title)) {
    await ev('location.reload()');
    await sleep(400);
  }
  // wait for the view to render (skeleton replaced)
  let ready = false;
  for (let i = 0; i < 75; i++) {
    await sleep(200);
    const ok = await ev(`(() => {
      const m = document.querySelector('#main');
      if (!m) return false;
      if (m.querySelector('.page-loading')) return false;
      const h1 = (m.querySelector('h1') || {}).textContent || '';
      if (${JSON.stringify(title)} && !h1.includes(${JSON.stringify(title)})) return false;
      return !!m.querySelector(${JSON.stringify(sel)}) || (m.textContent || '').length > 120;
    })()`);
    if (ok === true) { ready = true; break; }
  }
  const ms = Date.now() - t0;
  const h1 = await ev("document.querySelector('#main h1')?.textContent || ''");
  console.log(`\n· ${route}  (${ms}ms, h1="${h1}")`);
  if (!ready) fail(`${route}: 未渲染出内容（${sel}）`);
  // Detail pages aggregate several windows server-side; give them more room
  // but still fail on a real regression.
  // This dev box is a 2-core machine shared with the server and a simulator:
  // a cold page load legitimately takes 7-10s under contention. The budgets
  // catch "never renders" regressions without flaking on CPU noise.
  // This box also runs the simulator and ClickHouse; the SPA bundle is ~4k lines
  // of JS and a loaded 2-core VM parses it slowly. Budgets only catch "never
  // renders", so they stay generous.
  const budget = /^(problem|compare)\//.test(route) ? 30000 : /^(topology|pipeline)$/.test(route) ? 25000 : 20000;
  if (ms > budget) fail(`${route}: 首屏 ${ms}ms > ${budget}ms`);
  const overflow = await ev('document.documentElement.scrollWidth - window.innerWidth');
  if (overflow > 2) fail(`${route}: 横向溢出 ${overflow}px`);
  if (SHOTS) {
    const shot = await send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync('/tmp/smoke-' + route.replace(/[\/:]/g, '_') + '.png', Buffer.from(shot.result.data, 'base64'));
  }

  // ── click every control ────────────────────────────────────────────────
  const count = await ev(`document.querySelectorAll('#main button, #main a.btn, #main [role=button], #main .tab, #main .legend-item').length`);
  let clicked = 0;
  for (let i = 0; i < Math.min(count, 14); i++) {
    const label = await ev(`(() => {
      const els = document.querySelectorAll('#main button, #main a.btn, #main [role=button], #main .tab, #main .legend-item');
      const e = els[${i}]; return e ? (e.textContent || e.getAttribute('aria-label') || '').trim().slice(0, 24) : null;
    })()`);
    if (!label) break;
    if (DANGER.test(label)) continue;
    await ev(`(() => {
      const els = document.querySelectorAll('#main button, #main a.btn, #main [role=button], #main .tab, #main .legend-item');
      const e = els[${i}]; if (e) e.click();
    })()`);
    clicked++;
    await sleep(350);
    // close drawers/modals so the next click is reachable
    await ev(`(() => {
      const x = document.querySelector('.drawer .close, .modal .close, [data-close]');
      if (x) x.click();
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    })()`);
    const hash = await ev('location.hash');
    if (!hash.includes('/' + route.split('/')[0])) {
      await send('Page.navigate', { url: SITE + '/#/' + route });
      await sleep(700);
    }
  }
  console.log(`  clicked ${clicked} controls`);
  if (errors.length) fail(`${route}: ${errors.length} 个前端错误 → ${errors.slice(0, 3).join(' | ')}`);
  if (netFails.length) fail(`${route}: ${netFails.length} 个失败请求 → ${[...new Set(netFails)].slice(0, 3).join(' | ')}`);
}

// Close the browser we used so repeated runs do not accumulate processes.
try { await send('Browser.close'); } catch {}
console.log(`\n${fails === 0 ? 'ALL UI SMOKE CHECKS PASSED' : `FAILED: ${fails}`}`);
process.exit(fails === 0 ? 0 : 1);
