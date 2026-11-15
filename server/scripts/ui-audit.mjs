// UI audit harness: walks every route, clicks every interactive control, and
// reports the things a human reviewer would notice.
//
//   CDP_PORT=9222 node scripts/ui-audit.mjs [--routes a,b] [--json out.json]
//
// For each control it records:
//   - console errors / uncaught exceptions / failed requests caused by the click
//   - whether the click produced *any* visible change (dead control detection)
//   - whether a drawer opened and stayed open (dead-end detection)
import fs from 'node:fs';

const CDP = process.env.CDP_PORT || 9222;
const SITE = process.env.SITE || 'http://localhost:8686';
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const ROUTES = (arg('--routes', '') || '').split(',').filter(Boolean);
const JSON_OUT = arg('--json', '');

const page = await (await fetch(`http://127.0.0.1:${CDP}/json`)).json();
const ws = new WebSocket(page.find(t => t.type === 'page').webSocketDebuggerUrl);
let id = 0;
const pend = new Map();
let errors = [];
let netFails = [];

ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.method === 'Runtime.exceptionThrown') {
    errors.push('EXCEPTION ' + (m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text).slice(0, 200));
  } else if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') {
    errors.push('CONSOLE ' + m.params.args.map(a => a.value ?? a.description ?? a.type).join(' ').slice(0, 200));
  } else if (m.method === 'Network.responseReceived' && m.params.response.status >= 400) {
    netFails.push(m.params.response.status + ' ' + m.params.response.url.slice(0, 160));
  } else if (m.id && pend.has(m.id)) {
    const { resolve, reject } = pend.get(m.id);
    pend.delete(m.id);
    m.error ? reject(new Error(JSON.stringify(m.error))) : resolve(m.result);
  }
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const i = ++id;
  pend.set(i, { resolve, reject });
  ws.send(JSON.stringify({ id: i, method, params }));
});
const ev = async (expr) => {
  const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) return undefined;
  return r.result?.value;
};
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
await new Promise(r => (ws.onopen = r));
await send('Runtime.enable');
await send('Page.enable');
await send('Network.enable');
await send('Network.clearBrowserCache');
await send('Network.setCacheDisabled', { cacheDisabled: true });
await send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });

const ROUTE_LIST = ROUTES.length ? ROUTES : [
  'overview', 'traces', 'sessions', 'patterns', 'problems', 'alerts',
  'topology', 'evals', 'experiments', 'prompts',
  'cost', 'platform', 'pipeline', 'catalog', 'storage', 'audit',
];

const waitIdle = async (ms = 30000) => {
  for (let i = 0; i < ms / 250; i++) {
    const ok = await ev("!!document.querySelector('#main') && document.querySelector('#main').innerText.length > 120");
    const busy = await ev("!!document.querySelector('#main.refreshing') || !!document.querySelector('.skeleton')");
    if (ok && !busy) return true;
    await sleep(250);
  }
  return false;
};

// A fingerprint of "did anything visible change".
const fingerprint = () => ev(`(() => {
  const main = document.querySelector('#main') || document.body;
  const drawer = document.getElementById('drawer');
  const panel = document.querySelector('.cp-panel');
  return [
    location.hash,
    main.innerText.length,
    main.querySelectorAll('*').length,
    drawer && drawer.dataset.open === '1' ? 'drawer' : '',
    panel && panel.classList.contains('on') ? 'copilot' : '',
    document.querySelectorAll('.modal,.dialog,[role=dialog]').length,
    document.querySelectorAll('#main svg path, #main svg rect').length,
    document.querySelectorAll('#main .legend-item.off').length,
  ].join('|');
})()`);

// Every clickable thing that is not a navigation-only link.
const inventory = () => ev(`(() => {
  const out = [];
  const seen = new Set();
  const root = document.querySelector('#main');
  if (!root) return out;
  const sel = 'button, [role=button], .node.clickable, .ac-item, tbody tr[data-click], tbody tr';
  for (const el of root.querySelectorAll(sel)) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4) continue;
    if (r.top > 4000) continue;
    const label = (el.innerText || el.getAttribute('title') || el.getAttribute('aria-label') || el.tagName).trim().replace(/\\s+/g, ' ').slice(0, 48);
    if (!label) continue;
    const key = label + '|' + Math.round(r.x) + ',' + Math.round(r.y);
    if (seen.has(key)) continue;
    seen.add(key);
    const sameLabel = out.filter(o => o.label === label).length;
    out.push({ label, idx: sameLabel, x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),
      tag: el.tagName, cls: (el.className || '').toString().slice(0, 40),
      anchor: el.tagName === 'A' && !!(el.getAttribute('href') || el.hasAttribute('download')) });
    if (out.length >= 14) break;
  }
  return out;
})()`);

const results = [];
const click = async (p) => {
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button: 'left', clickCount: 1 });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button: 'left', clickCount: 1 });
};

for (const route of ROUTE_LIST) {
  errors = []; netFails = [];
  await send('Page.navigate', { url: `${SITE}/#/${route}` });
  await waitIdle();
  await sleep(900);
  const controls = await inventory();
  const baseFp = await fingerprint();
  const routeErrors = [];
  const dead = [];

  for (const c of controls) {
    // Reset to the pristine route before each click so state does not leak.
    await send('Page.navigate', { url: `${SITE}/#/${route}` });
    await waitIdle();
    await sleep(350);
    errors = []; netFails = [];
    const before = await fingerprint();
    // Re-resolve the control: the DOM was rebuilt by the reload.
    const target = await ev(`(() => {
      const root = document.querySelector('#main');
      const sel = 'button, [role=button], .node.clickable, .ac-item, tbody tr';
      const want = ${JSON.stringify(c.label)};
      const wantIdx = ${c.idx};
      let seen = 0;
      for (const el of root.querySelectorAll(sel)) {
        const r0 = el.getBoundingClientRect();
        if (r0.width < 4 || r0.height < 4) continue;
        const label = (el.innerText || el.getAttribute('title') || el.getAttribute('aria-label') || el.tagName).trim().replace(/\\s+/g, ' ').slice(0, 48);
        if (label !== want) continue;
        if (seen++ < wantIdx) continue;
        // Page is 1000px tall: a control at y=1400 is unreachable without this.
        el.scrollIntoView({ block: 'center', inline: 'nearest' });
        const r = el.getBoundingClientRect();
        return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
      }
      return null;
    })()`);
    if (!target) { continue; }
    await click(target);
    await sleep(650);
    const after = await fingerprint();
    const changed = before !== after;
    const drawerOpen = await ev("(document.getElementById('drawer')||{}).dataset?.open === '1'");
    if (errors.length) routeErrors.push({ control: c.label, errors: [...new Set(errors)].slice(0, 3) });
    if (netFails.length) routeErrors.push({ control: c.label, errors: [...new Set(netFails)].slice(0, 3) });
    if (!changed && !drawerOpen && !c.anchor) dead.push((c.tag === 'TR' ? 'row: ' : '') + c.label);
    if (drawerOpen) { await ev("document.querySelector('#drawer .x, #drawer [data-close], #drawer button')?.click()"); await sleep(200); }
    if (await ev("document.querySelector('.cp-panel.on')")) { await ev("document.querySelector('.cp-panel .cp-icon')?.click()"); await sleep(200); }
  }
  results.push({ route, controls: controls.length, dead, errors: routeErrors });
  console.log(`· ${route.padEnd(12)} ${String(controls.length).padStart(2)} controls` +
    (dead.length ? `  dead=${dead.length}` : '') + (routeErrors.length ? `  errors=${routeErrors.length}` : ''));
  for (const d of dead) console.log(`    DEAD   ${d}`);
  for (const e of routeErrors) console.log(`    ERR    ${e.control}: ${e.errors.join(' | ')}`);
}

const totals = results.reduce((a, r) => ({ dead: a.dead + r.dead.length, errs: a.errs + r.errors.length }), { dead: 0, errs: 0 });
console.log(`\n${results.length} routes · ${totals.dead} dead controls · ${totals.errs} error hits`);
if (JSON_OUT) fs.writeFileSync(JSON_OUT, JSON.stringify(results, null, 2));
process.exit(totals.dead + totals.errs > 0 ? 1 : 0);
