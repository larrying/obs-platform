/**
 * 日志浏览器交互回归（真实数据版）
 *
 * 断言口径：页面上的「命中 N 条」必须等于接口返回值，
 * 接口的分组之和必须等于总数 —— 这两条成立，页面数字就能被手算核对。
 * 参照 docs/interaction-design.md 的 P1/P2/P3/P5/P6。
 */
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const res = [];
const chk = (n, ok, d = '') => {
  res.push([n, ok]);
  console.log((ok ? 'PASS  ' : 'FAIL  ') + n + (ok ? '' : '  · ' + d));
};

// 1h 窗口：把 to 对齐到分钟，保证前后两次请求落在同一批桶里
const win = () => {
  const now = Math.floor(Date.now() / 60000) * 60000;
  return { from: now - 3600_000, to: now };
};

/** 直接查接口，作为页面数字的对照 */
async function apiQuery(body) {
  const r = await b.ev(`(async()=>{
    const res = await fetch('/api/v1/query', {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(${JSON.stringify(body)})});
    return await res.json();
  })()`);
  return r;
}

const { from, to } = win();
const ROW_LIMIT = 500; // 与 src/pages/logs.tsx 的 ROW_LIMIT 保持一致
const q = { signal: 'logs', from, to, limit: ROW_LIMIT };

// ---------- P2 列表：命中数 = 接口 rows.length ----------
await b.nav(`${B}/#/logs?panel=list&from=${from}&to=${to}`);
await sleep(2500);
const listApi = await apiQuery(q);
const list = await b.ev(`(()=>{
  const hit=document.querySelector('[data-testid="logs-hit-count"]')?.innerText||'';
  const n=Number((hit.match(/[\\d,]+/)||['0'])[0].replace(/,/g,''));
  return {hit,n, rows:document.querySelectorAll('[data-testid="logs-rows-list"] [data-testid^="logs-row-"]').length,
          text:document.body.innerText.includes('本次查询命中')};
})()`);
chk('列表：命中数 = 接口 rows.length', list.n === listApi.rows.length && list.n > 0,
  `页面 ${list.n} / 接口 ${listApi.rows.length}`);
chk('列表：行已渲染', list.rows > 0, `${list.rows} 行`);

// ---------- P3 详情抽屉：行点击不跳页，URL 带 activeId，Esc 关闭 ----------
const firstId = listApi.rows[0]?.id;
await b.ev(`(()=>{const r=document.querySelector('[data-testid="logs-row-${firstId}"]')||document.querySelector('[data-testid^="logs-row-"]');r&&r.click();return 1})()`);
await sleep(900);
const drawer = await b.ev(`(()=>({
  open: !!document.querySelector('[data-testid="logs-drawer-body"]'),
  hash: location.hash,
  groups: ['body','resource','attributes'].filter(k=>document.body.innerText.toLowerCase().includes(k)).length,
}))()`);
chk('P3：行点击打开抽屉且 URL 带 activeId', drawer.open && /activeId=/.test(drawer.hash), JSON.stringify(drawer));

// 上下文：前后各 10 条 + 锚点高亮
await b.ev(`(()=>{const t=document.querySelector('[data-testid="logs-context-toggle"]');t&&t.click();return 1})()`);
await sleep(1600);
const ctxInfo = await b.ev(`(()=>({
  rows: document.querySelectorAll('[data-testid="logs-context-list"] > *').length,
  anchor: !!document.querySelector('[data-testid="logs-context-anchor"]'),
}))()`);
chk('P3：上下文返回若干条且锚点高亮', ctxInfo.rows > 0 && ctxInfo.anchor, JSON.stringify(ctxInfo));

await b.ev(`(()=>{document.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));return 1})()`);
await sleep(600);
const closed = await b.ev(`(()=>({open:!!document.querySelector('[data-testid="logs-drawer-body"]'), hash:location.hash}))()`);
chk('P6：Esc 关闭抽屉并清掉 activeId', !closed.open && !/activeId=/.test(closed.hash), JSON.stringify(closed));

// ---------- P1 键盘：/ 聚焦查询条 ----------
await b.ev(`(()=>{document.body.click();document.dispatchEvent(new KeyboardEvent('keydown',{key:'/',bubbles:true}));return 1})()`);
await sleep(500);
const focused = await b.ev(`document.activeElement?.getAttribute('data-testid')||''`);
chk('P6：/ 聚焦查询条', focused === 'logs-filter-input', focused);

// ---------- P1 chips ↔ DSL：写表达式回车后 URL 与 chips 同步 ----------
await b.nav(`${B}/#/logs?panel=list&from=${from}&to=${to}&filter=${encodeURIComponent("severity='ERROR'")}`);
await sleep(2500);
const chips = await b.ev(`(()=>({
  chip: !!document.querySelector('[data-testid="logs-chip-severity"]'),
  input: document.querySelector('[data-testid="logs-filter-input"]')?.value||'',
  hit: document.querySelector('[data-testid="logs-hit-count"]')?.innerText||'',
}))()`);
const errApi = await apiQuery({ ...q, filter: "severity='ERROR'" });
const errN = Number((chips.hit.match(/[\d,]+/) || ['0'])[0].replace(/,/g, ''));
chk('P1：DSL 回填输入框并生成 chip', chips.chip && chips.input.includes('ERROR'), JSON.stringify(chips));
chk('P1：ERROR 命中数 = 接口值', errN === errApi.rows.length, `${errN} / ${errApi.rows.length}`);

// ---------- P2 图表：命中数 = 接口 scalar.value；分组合计 = 总数 ----------
await b.ev(`(()=>{const t=document.querySelector('[data-testid="logs-panel-chart"]');t&&t.click();return 1})()`);
await sleep(2600);
const chart = await b.ev(`(()=>({
  canvas: !!document.querySelector('canvas'),
  hash: location.hash,
  hit: document.querySelector('[data-testid="logs-hit-count"]')?.innerText||'',
  filter: new URLSearchParams(location.hash.split('?')[1]||'').get('filter')||'',
}))()`);
const scalarApi = await apiQuery({ ...q, filter: "severity='ERROR'", requestType: 'scalar' });
const chartN = Number((chart.hit.match(/[\d,]+/) || ['0'])[0].replace(/,/g, ''));
chk('P2：图表命中数 = 接口 scalar.value', chartN === scalarApi.value && chartN > 0, `${chartN} / ${scalarApi.value}`);
chk('P2：ECharts canvas 已渲染', chart.canvas === true, '');
chk('P2：视图切换保留 filter/from/to', /panel=chart/.test(chart.hash) && chart.filter.includes('ERROR'), chart.hash);

// 分组求和 = 总数（后端自洽，页面数字因此可手算）
const seriesApi = await apiQuery({ ...q, filter: "severity='ERROR'", groupBy: ['severity'], step: '5m' });
const seriesSum = (seriesApi.series || []).reduce((a, s) => a + s.points.reduce((x, p) => x + p[1], 0), 0);
chk('P2：图表序列求和 = scalar 总数', seriesSum === scalarApi.value, `${seriesSum} / ${scalarApi.value}`);

// ---------- P5 空态：无匹配给解释 + 可执行动作 ----------
await b.nav(`${B}/#/logs?panel=list&from=${from}&to=${to}&filter=${encodeURIComponent("service='no-such-service'")}`);
await sleep(2400);
const empty = await b.ev(`(()=>{
  const t=document.body.innerText;
  return {empty: t.includes('没有匹配的日志')||t.includes('无匹配'),
          action: [...document.querySelectorAll('button')].some(x=>/清除|调整|重试|查看/.test(x.textContent))};
})()`);
chk('P5：空态有解释 + 可执行动作', empty.empty && empty.action, JSON.stringify(empty));

// ---------- P1 非法表达式：就地报错，不清空结果 ----------
await b.nav(`${B}/#/logs?panel=list&from=${from}&to=${to}`);
await sleep(2400);
// 输入框是 Textarea：必须用 HTMLTextAreaElement 的 value setter，否则 React 收不到变更
await b.ev(`(()=>{
  const i=document.querySelector('[data-testid="logs-filter-input"]');
  const setter=Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype,'value').set;
  setter.call(i, "severity='ERROR' AND AND");
  i.dispatchEvent(new Event('input',{bubbles:true}));
  return i.value;
})()`);
await sleep(500);
await b.ev(`(()=>{document.querySelector('[data-testid="logs-run"]')?.click();return 1})()`);
await sleep(1400);
const invalid = await b.ev(`(()=>({
  err: !!document.querySelector('[data-testid="logs-filter-error"]'),
  rows: document.querySelectorAll('[data-testid^="logs-row-"]').length,
}))()`);
chk('P1：非法表达式就地报错且保留结果', invalid.err && invalid.rows > 0, JSON.stringify(invalid));

// ---------- Live：暂停后不再追加 ----------
await b.nav(`${B}/#/logs?panel=live&from=${String(from).slice(0, -5)}&to=${to}`);
await sleep(3000);
const liveStart = await b.ev(`Number(document.querySelector('[data-testid="logs-live-count"]')?.innerText.replace(/[^\\d]/g,'')||0)`);
await b.ev(`(()=>{document.querySelector('[data-testid="logs-live-toggle"]')?.click();return 1})()`);
await sleep(500);
const pausedA = await b.ev(`Number(document.querySelector('[data-testid="logs-live-count"]')?.innerText.replace(/[^\\d]/g,'')||0)`);
await sleep(2500);
const pausedB = await b.ev(`Number(document.querySelector('[data-testid="logs-live-count"]')?.innerText.replace(/[^\\d]/g,'')||0)`);
chk('Live：暂停后不再追加', pausedA === pausedB, `${liveStart} → ${pausedA} → ${pausedB}`);

// ---------- 无运行时错误（favicon 除外：dev 静态服务没有它，生产由 Go 侧提供）----------
const consoleRes = await b.call('browser_console_messages', { level: 'error' });
const realErrs = String(consoleRes.text || '')
  .split('\n')
  .filter((l) => /\[ERROR\]/.test(l) && !/favicon\.ico/.test(l));
chk('无运行时 / 网络错误', realErrs.length === 0, JSON.stringify(realErrs.slice(0, 3)));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close();
process.exit(bad.length ? 1 : 0);
