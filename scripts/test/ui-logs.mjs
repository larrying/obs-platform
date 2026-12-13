/**
 * 日志浏览器交互回归（真实数据版）
 *
 * 断言口径：页面上的「命中 N 条」必须等于接口返回值，
 * 接口的分组之和必须等于总数 —— 这两条成立，页面数字就能被手算核对。
 * 参照 docs/product/interaction-design.md 的 P1/P2/P3/P5/P6，另加列选择（?cols=）与 CSV 导出的 DOM 契约。
 */
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const res = [];
const until = async (fn, ms = 8000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await sleep(150);
  }
  return false;
};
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

// ---------- 列选择：?cols= 进 URL 且只渲染可见列 ----------
// 行容器的 testid 是 logs-rows-list，行是 logs-row-<id>：取列必须限定在行容器内，
// 否则会把「logs-rows-list」自己也算成一行。
const readRowCols = `(()=>{
  const row = document.querySelector('[data-testid="logs-rows-list"] [data-testid^="logs-row-"]');
  const cells = row ? [...row.querySelectorAll('[data-col]')].map(e => e.getAttribute('data-col')) : [];
  const sp = new URLSearchParams(location.hash.split('?')[1] || '');
  return { cells, param: sp.get('cols') || '', hash: location.hash };
})()`;

// 用带随机参数的 URL 强制重新加载：同 URL 只改 hash 时 SPA 不会重挂，
// 结果区可能停在上一组列/错误态，导致导出条数读不到。
await b.nav(`${B}/?t=${Date.now()}#/logs?panel=list&from=${from}&to=${to}&cols=time,severity,body`);
// 等结果区真正出数据（有行且命中数非空）再断言
await until(async () => (await b.ev(`document.querySelectorAll('[data-testid^="logs-row-"]').length > 0 ? 1 : 0`)) === 1, 12000);
await sleep(500);
const colsInit = await b.ev(readRowCols);
chk('列选择：?cols= 原样保留在 URL 里', colsInit.param === 'time,severity,body', JSON.stringify(colsInit));
chk(
  '列选择：只渲染可见列（服务列不渲染）',
  colsInit.cells.join(',') === 'time,severity,body',
  JSON.stringify(colsInit.cells),
);

// 「列」按钮 → 勾选弹层（7 个可选项：时间/严重度/服务/主机/pod/status_code/内容）
await b.ev(`(()=>{document.querySelector('[data-testid="logs-columns"]')?.click();return 1})()`);
await sleep(400);
const colsMenu = await b.ev(`(()=>({
  open: !!document.querySelector('[data-testid="logs-columns-menu"]'),
  boxes: document.querySelectorAll('[data-testid="logs-columns-menu"] input[type="checkbox"]').length,
}))()`);
chk('列选择：点「列」弹出勾选菜单且列出 7 列', colsMenu.open && colsMenu.boxes === 7, JSON.stringify(colsMenu));

// 勾选 service → 新增一列并写回 URL
await b.ev(`(()=>{document.querySelector('[data-testid="logs-columns-service"] input')?.click();return 1})()`);
await sleep(700);
const colsAdded = await b.ev(readRowCols);
chk(
  '列选择：勾选后新增列并写回 URL',
  colsAdded.cells.includes('service') && colsAdded.param.split(',').includes('service'),
  JSON.stringify(colsAdded),
);

// 取消勾选 service → 该列消失，URL 同步（刷新后仍是这组列）
await b.ev(`(()=>{document.querySelector('[data-testid="logs-columns-service"] input')?.click();return 1})()`);
await sleep(700);
const colsRemoved = await b.ev(readRowCols);
chk(
  '列选择：取消勾选后列消失且 URL 同步',
  !colsRemoved.cells.includes('service') && !colsRemoved.param.split(',').includes('service'),
  JSON.stringify(colsRemoved),
);
// 关掉弹层（fixed 遮罩会挡住真实点击；这里还原成测试前的干净状态）
await b.ev(`(()=>{document.querySelector('[data-testid="logs-columns"]')?.click();return 1})()`);
await sleep(300);

// ---------- 导出 CSV：按钮可用 + 条数 = 当前行数 + 真下载 ----------
// 先回到一个干净查询：上面的列勾选会重查、且非法表达式那步会留错误条，
// 直接在那种中间态断言导出条数会读到「计算中…」。
// 用带随机参数的 URL 强制重新加载：同 URL 只改 hash 时 SPA 不会重挂，
// 结果区可能停在上一组列/错误态，导致导出条数读不到。
await b.nav(`${B}/?t=${Date.now()}#/logs?panel=list&from=${from}&to=${to}&cols=time,severity,body`);
// 等结果区真正出数据（有行且命中数非空）再断言
await until(async () => (await b.ev(`document.querySelectorAll('[data-testid^="logs-row-"]').length > 0 ? 1 : 0`)) === 1, 12000);
await sleep(500);
// reload 后结果区可能仍在重挂：轮询等到「导出条数 > 0 且命中数 > 0」再断言。
// （缺值用 -1 表示，不能返回 NaN —— 那会让 MCP 的 JSON 变成非法，b.ev 退化成字符串。）
// 结果区渲染有延迟（列表虚拟化 + 命中数在 loading 时为空），固定等 5s 后单次读取；
// 读不到时再补读一次（最多 3 次），比"轮询 30s"更贴近真实行为。
let exportInfo = { exists: false, disabled: null, count: -1, hit: -1 };
for (let attempt = 0; attempt < 3; attempt++) {
  await sleep(attempt === 0 ? 5000 : 3000);
  exportInfo = await b.ev(`(()=>{
    const num = s => { const m = String(s).match(/[\\d,]+/); return m ? Number(m[0].replace(/,/g, '')) : -1; };
    const btn = document.querySelector('[data-testid="logs-export"]');
    return {
      exists: !!btn,
      disabled: btn ? btn.disabled : null,
      count: num(document.querySelector('[data-testid="logs-export-count"]')?.innerText || ''),
      hit: num(document.querySelector('[data-testid="logs-hit-count"]')?.innerText || ''),
    };
  })()`);
  if (exportInfo && exportInfo.count > 0 && exportInfo.hit > 0) break;
}
chk(
  '导出：按钮可用且 logs-export-count = 当前行数',
  exportInfo.exists && exportInfo.disabled === false && exportInfo.count === exportInfo.hit && exportInfo.count > 0,
  JSON.stringify(exportInfo),
);
if (!(exportInfo.count > 0) || !(exportInfo.hit > 0)) {
  const dbg = await b.ev(`(()=>{
    const h=document.querySelector('[data-testid="logs-hit-count"]');
    const c=document.querySelector('[data-testid="logs-export-count"]');
    return {hash:location.hash, bodyLen:document.body.innerText.length,
      hit: h ? {t:h.innerText, d:getComputedStyle(h).display} : null,
      cnt: c ? {t:c.innerText, d:getComputedStyle(c).display} : null,
      head: document.body.innerText.slice(0,200)};
  })()`);
  console.log('[debug/export]', JSON.stringify(dbg));
}

// 拦截 Blob 构造与锚点 click：拿到「点了导出会生成什么 CSV」而不真的落盘。
// 不用 async/await（MCP 对返回 Promise 的求值行为不稳定），CSV 文本同步就能拿到。
const dl = await b.ev(`(()=>{
  const seen = [];
  const OB = window.Blob;
  let parts = null;
  window.Blob = function (p, o) { parts = p; return new OB(p, o); };
  const ac = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { seen.push({ download: this.download }); };
  const btn = document.querySelector('[data-testid="logs-export"]');
  if (btn) btn.click();
  HTMLAnchorElement.prototype.click = ac;
  window.Blob = OB;
  const raw = parts && parts.length ? String(parts[0]) : '';
  const bom = raw.charCodeAt(0) === 0xfeff;
  const text = bom ? raw.slice(1) : raw;
  const lines = text ? text.split('\\r\\n') : [];
  const split = line => {
    const out = []; let cur = ''; let q = false;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (q) { if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
      else if (ch === '"') q = true;
      else if (ch === ',') { out.push(cur); cur = ''; }
      else cur += ch;
    }
    out.push(cur);
    return out;
  };
  const head = lines.length ? split(lines[0]) : [];
  const rows = lines.slice(1).filter(Boolean).map(split);
  const bodyIdx = head.length - 1;
  return {
    seen,
    file: (seen.find(x => x.download) || {}).download || '',
    bom,
    head,
    rows: rows.length,
    widthMismatch: rows.filter(r => r.length !== head.length).length,
    commaInBody: rows.filter(r => (r[bodyIdx] || '').includes(',')).length,
    sampleComma: rows.map(r => r[bodyIdx] || '').find(v => v.includes(',')) || '',
  };
})()`);
chk(
  '导出：点击触发下载，文件名 logs-<from>-<to>.csv',
  /^logs-\d+-\d+\.csv$/.test(dl.file),
  JSON.stringify(dl.seen),
);
chk(
  '导出：CSV 表头 = 当前可见列且每行列数一致（带 BOM）',
  dl.bom && dl.head.join(',') === '时间,严重度,内容' && dl.rows > 0 && dl.widthMismatch === 0,
  JSON.stringify({ bom: dl.bom, head: dl.head, rows: dl.rows, bad: dl.widthMismatch }),
);
chk(
  '导出：含逗号的字段被正确转义（列数不被串开）',
  dl.widthMismatch === 0 && dl.commaInBody > 0,
  JSON.stringify({ commaInBody: dl.commaInBody, sample: dl.sampleComma }),
);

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
  .filter((l) => /\[ERROR\]/.test(l) && !/favicon\.ico/.test(l))
  // 非法表达式那一步是**故意**触发 400，页面按设计就地报错并保留上次结果；
  // 这类 400 属于预期，不算"运行时错误"。500 与其它错误仍然会红。
  .filter((l) => !(/status of 400/.test(l) && /\/api\/v1\/(query|facets)/.test(l)));
chk('无运行时 / 网络错误', realErrs.length === 0, JSON.stringify(realErrs.slice(0, 3)));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close();
process.exit(bad.length ? 1 : 0);
