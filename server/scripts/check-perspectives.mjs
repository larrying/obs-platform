// Verifies (with real clicks, via CDP) that each lens has its own landing page,
// default time window and dashboard content.
const base = 'http://127.0.0.1:' + (process.env.CDP_PORT || 9222);
const SITE = process.env.BASE || 'http://localhost:8686';
const page = await (await fetch(base + '/json')).json();
const target = page.find(t => t.type === 'page');
const ws = new WebSocket(target.webSocketDebuggerUrl);
let id = 0; const pending = new Map();
ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } };
await new Promise(r => ws.onopen = r);
const send = (method, params = {}) => new Promise(res => { const i = ++id; pending.set(i, res); ws.send(JSON.stringify({ id: i, method, params })); });
const evalJS = async (expr) => (await send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true })).result?.result?.value;
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

await send('Page.enable');
await send('Page.navigate', { url: SITE + '/#/overview' });
await sleep(2500);

const waitForView = async (ms = 8000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const h1 = await evalJS("document.querySelector('#main h1')?.textContent || ''");
    if (h1) return;
    await sleep(250);
  }
};
const read = async () => {
  await waitForView();
  return {
    hash: await evalJS('location.hash'),
    h1: await evalJS("document.querySelector('#main h1')?.textContent || ''"),
    range: await evalJS("document.querySelector('#topbar select:nth-of-type(3)')?.value || ''"),
    quick: await evalJS("[...document.querySelectorAll('.filter-bar button')].map(b=>b.textContent).join(',')"),
  };
};

const rows = [];
let ok = true;
const expect = (name, cond, detail) => {
  if (!cond) { ok = false; console.log(`  ✗ ${name} ${detail || ''}`); }
  else console.log(`  ✓ ${name}`);
};

rows.push(['初始(运维)', await read()]);
expect('运维落地页 = 概览', rows[0][1].hash.includes('/overview') && rows[0][1].h1.includes('概览'), JSON.stringify(rows[0][1]));

await evalJS("document.querySelector('.workspace-btn').click()");
await sleep(300);
await evalJS("document.querySelector('.workspace-item[data-lens=\"dev\"]').click()");
await sleep(1500);
const dev = await read();
expect('开发落地页 = 链路', dev.hash.includes('/traces') && dev.h1.includes('链路'), JSON.stringify(dev));
expect('开发默认时间窗 = 1h', dev.range === '1h', `got ${dev.range}`);
expect('开发有快捷筛选', dev.quick.includes('仅错误'), dev.quick);

await evalJS("document.querySelector('.workspace-btn').click()");
await sleep(300);
await evalJS("document.querySelector('.workspace-item[data-lens=\"platform\"]').click()");
await sleep(1500);
const plat = await read();
expect('平台落地页 = 管道', plat.hash.includes('/pipeline') && plat.h1.includes('管道'), JSON.stringify(plat));
expect('平台默认时间窗 = 24h', plat.range === '24h', `got ${plat.range}`);

await send('Page.navigate', { url: SITE + '/#/overview?perspective=platform' });
await sleep(3000);
const pOv = await read();
expect('平台概览内容不同', pOv.h1.includes('平台概览'), pOv.h1);

await evalJS("document.querySelector('.workspace-btn').click()");
await sleep(300);
await evalJS("document.querySelector('.workspace-item[data-lens=\"ops\"]').click()");
await sleep(1500);
const ops = await read();
expect('运维默认时间窗 = 3h', ops.range === '3h', `got ${ops.range}`);

await send('Page.navigate', { url: SITE + '/' });
await sleep(3000);
const reload = await read();
expect('刷新保持视角与地址', reload.hash.includes('/overview') && reload.h1.includes('概览'), JSON.stringify(reload));

console.log(ok ? 'ALL PERSPECTIVE CHECKS PASSED' : 'PERSPECTIVE CHECKS FAILED');
ws.close();
process.exit(ok ? 0 : 1);
