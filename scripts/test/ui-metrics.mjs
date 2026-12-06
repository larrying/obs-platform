// 指标页（真实数据版）回归：目录 / 查询 / 图表 / 图例统计 / 分组 / 错误态 / 未配置态。
// 用法：node scripts/test/ui-metrics.mjs
//
// 自己管环境（不碰 18700 上的既有实例）：
//   :19099  mock Prometheus（scripts/test/mock-prom.py）——确定性公式
//           value(i) = 100 + label_hash%13 + i*7，任何时刻重放同一请求都得到同一组点
//   :18733  指标实例 A：OBS_PROM_URL 指向 mock → 目录/序列/图例全有真数据
//   :18734  指标实例 B：不配 Prometheus → 页面必须说「未配置」，不能画一张空图
// 结束（含失败）时只关自己拉起的进程。
//
// 断言的数字一律两条腿：要么是接口返回的 length（series.length / catalog length），
// 要么是脚本拿**页面实际发出的请求体**重放一次 /api/v1/query 后重算出来的值。
// 页面自己算的东西不重复实现，只与接口对照——否则测试和页面一起错。
import { spawn } from 'node:child_process';
import { connect } from 'node:net';
import { mkdirSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { start } from '../pwlib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const PROM_PORT = 19099;
const PORT_A = 18733;
const PORT_B = 18734;
const A = `http://127.0.0.1:${PORT_A}`;
const B = `http://127.0.0.1:${PORT_B}`;
const PROM = `http://127.0.0.1:${PROM_PORT}`;
const VAR = '/tmp/ui-metrics';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const res = [];
let browser = null;
const chk = (name, ok, detail = '') => {
  res.push([name, ok]);
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  · ' + detail));
};

// ---------------------------------------------------------------------------
// 环境
// ---------------------------------------------------------------------------
const children = [];
let ownedProm = false;

const portOpen = (port) =>
  new Promise((resolve) => {
    const s = connect({ host: '127.0.0.1', port });
    s.setTimeout(500);
    s.once('connect', () => { s.destroy(); resolve(true); });
    s.once('error', () => resolve(false));
    s.once('timeout', () => { s.destroy(); resolve(false); });
  });

async function waitHttp(url, ms = 25000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return true;
    } catch { /* 还没起来 */ }
    await sleep(200);
  }
  return false;
}

function cleanup() {
  for (const p of children.splice(0)) {
    try { process.kill(-p.pid, 'SIGKILL'); } catch { try { p.kill('SIGKILL'); } catch { /* 已退出 */ } }
  }
}
process.on('exit', cleanup);
process.on('SIGINT', () => { cleanup(); process.exit(130); });

function spawnProm() {
  // `-S` 跳过 site.py：并行车道满载时解释器启动能慢到 19~34s（实测），而 mock 只用
  // 标准库。跳过后 <1s 就开始监听，套件不会把「机器忙」误报成「mock 起不来」。
  const p = spawn('python3', ['-S', path.join(HERE, 'mock-prom.py'), String(PROM_PORT)], {
    cwd: ROOT, stdio: 'ignore', detached: true,
  });
  p.on('error', (e) => console.log('mock-prom 启动失败: ' + e.message));
  children.push(p);
  ownedProm = true;
}

/** 起一个临时 obs 实例。
 *
 * 两个例外值得记住：
 *   - OBS_OTLP_ADDR / OBS_GRPC_ADDR 必须避开默认的 :4318/:4317：`--otlp-addr=` 这种空值
 *     会被 main.go 的 `if *otlpAddr != ""` 忽略，两个实例会抢同一个端口，第二个直接退出。
 *   - PROM_URL 等变量要清掉：newMetricsSourceFromEnv 在 OBS_PROM_URL 为空时会回落到
 *     PROM_URL，实例 B 必须真的「没配」。
 */
function spawnObs(port, env, otlpPort, grpcPort) {
  const base = {
    ...process.env,
    OBS_SQLITE_PATH: path.join(VAR, `obs-${port}.db`),
    OBS_OTLP_ADDR: `127.0.0.1:${otlpPort}`,
    OBS_GRPC_ADDR: `127.0.0.1:${grpcPort}`,
  };
  for (const k of ['PROM_URL', 'PROM_TOKEN', 'PROM_USER', 'PROM_PASS', 'OBS_PROM_URL']) delete base[k];
  Object.assign(base, env);
  const p = spawn('./bin/obs', [`--addr=:${port}`, '--otlp-addr=', '--grpc-addr='], {
    cwd: ROOT, env: base, stdio: 'ignore', detached: true,
  });
  p.on('error', (e) => console.log(`obs :${port} 启动失败: ` + e.message));
  children.push(p);
}

function finish() {
  const bad = res.filter(([, ok]) => !ok);
  console.log(`\n${res.length - bad.length}/${res.length} passed`);
  cleanup();
  try { if (browser) browser.close(); } catch { /* 已退出 */ }
  process.exit(bad.length ? 1 : 0);
}

// ---------------------------------------------------------------------------
// 浏览器辅助（只用 DOM 契约里的 data-testid，不探测实现细节）
// ---------------------------------------------------------------------------
const el = (tid) => `document.querySelector('[data-testid="${tid}"]')`;

let b = null;
const ev = (js) => b.ev(js);
const hasEl = (tid) => ev(`!!${el(tid)}`);
const cntEl = (tid) => ev(`document.querySelectorAll('[data-testid="${tid}"]').length`);
const txtEl = (tid) => ev(`(()=>{const e=${el(tid)};return e?(e.innerText||'').trim():null})()`);
const valEl = (tid) => ev(`(()=>{const e=${el(tid)};if(!e)return null;
  return (e.tagName==='INPUT'||e.tagName==='TEXTAREA'||e.tagName==='SELECT')?String(e.value):(e.innerText||'').trim();})()`);

async function until(fn, ms = 15000, gap = 250) {
  const end = Date.now() + ms;
  let last = null;
  while (Date.now() < end) {
    last = await fn();
    if (last) return last;
    await sleep(gap);
  }
  return last;
}

/** 给受控 input/textarea 赋值：React 只认原型上的 setter + input 事件。 */
const setInput = (tid, value) => ev(`(()=>{const e=${el(tid)};if(!e)return 'missing';
  const proto = e.tagName==='TEXTAREA'?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto,'value').set.call(e, ${JSON.stringify(value)});
  e.dispatchEvent(new Event('input',{bubbles:true}));
  e.dispatchEvent(new Event('change',{bubbles:true}));
  return 'ok';})()`);

/** 下拉：原生 select 直接改 value；自定义下拉（Radix）点开后按文本选项。 */
async function choose(tid, want) {
  const tag = await ev(`(()=>{const e=${el(tid)};return e?e.tagName:'missing'})()`);
  if (tag === 'missing') return 'missing';
  if (tag === 'SELECT') {
    return ev(`(()=>{const e=${el(tid)};const want=${JSON.stringify(want)};
      const opt=[...e.options].find(o=>o.value===want)||[...e.options].find(o=>(o.textContent||'').trim()===want)||[...e.options].find(o=>(o.textContent||'').includes(want));
      if(!opt) return 'no-option:'+[...e.options].map(o=>o.value+'/'+o.textContent.trim()).join(' | ');
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,'value').set.call(e, opt.value);
      e.dispatchEvent(new Event('change',{bubbles:true}));
      return 'ok';})()`);
  }
  await ev(`(()=>{const e=${el(tid)};e.click();return 'clicked'})()`);
  await sleep(350);
  return ev(`(()=>{const want=${JSON.stringify(want)};
    const opts=[...document.querySelectorAll('[role="option"],[role="menuitem"],li,button')].filter(o=>o.offsetParent!==null);
    const hit=opts.find(o=>(o.textContent||'').trim()===want)||opts.find(o=>(o.textContent||'').includes(want));
    if(!hit) return 'no-option';
    hit.click(); return 'ok';})()`);
}

/** 按可见文案点按钮（图形类型切换没有 testid，契约里只给了「折线/面积/柱状」这三个词）。 */
const clickText = (want) => ev(`(()=>{const want=${JSON.stringify(want)};
  const hit=[...document.querySelectorAll('button,[role="tab"],[role="radio"]')]
    .find(e=>e.offsetParent!==null && (e.textContent||'').trim()===want);
  if(!hit) return 'missing';
  hit.click(); return 'ok';})()`);

/** 记录页面实际发出的查询请求体（fetch 是全站统一客户端，包一层即可）。 */
const installRecorder = () => ev(`(()=>{
  if (window.__obsReqs) return 'already';
  window.__obsReqs = [];
  const orig = window.fetch;
  window.fetch = function(input, init) {
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      if (url.indexOf('/api/v1/query') >= 0 || url.indexOf('/api/v1/metrics/') >= 0) {
        window.__obsReqs.push({
          url: url,
          method: String((init && init.method) || (input && input.method) || 'GET'),
          body: init && init.body ? String(init.body) : '',
        });
      }
    } catch (e) {}
    return orig.apply(this, arguments);
  };
  return 'installed';
})()`);

const lastQueryBody = async () => {
  const reqs = await ev('(()=>window.__obsReqs||[])()');
  if (!Array.isArray(reqs)) return null;
  for (let i = reqs.length - 1; i >= 0; i--) {
    if (reqs[i].method === 'POST' && reqs[i].url.indexOf('/api/v1/query') >= 0) return reqs[i].body;
  }
  return null;
};

// ---------------------------------------------------------------------------
// 数字口径工具
// ---------------------------------------------------------------------------
/** Prometheus 的点值都是字符串；这里只做与页面同口径的统计（mean/min/max）。 */
function seriesStats(points) {
  const vals = (points || []).map((p) => Number(p[1])).filter((v) => Number.isFinite(v));
  if (!vals.length) return null;
  let sum = 0;
  let min = vals[0];
  let max = vals[0];
  for (const v of vals) {
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { count: vals.length, avg: sum / vals.length, min, max, last: vals[vals.length - 1] };
}

/** 文本里的数字（含千分位与 k/M 后缀），带上显示的小数位数。 */
function numTokens(text) {
  const out = [];
  const re = /(-?\d[\d,]*(?:\.\d+)?)\s*([kKmMgG])?/g;
  let m;
  while ((m = re.exec(String(text || '')))) {
    const raw = m[1];
    const dec = (raw.split('.')[1] || '').length;
    const mul = /k/i.test(m[2] || '') ? 1e3 : /m/i.test(m[2] || '') ? 1e6 : /g/i.test(m[2] || '') ? 1e9 : 1;
    out.push({ v: Number(raw.replace(/,/g, '')) * mul, dec });
  }
  return out;
}

/** 按「页面显示到第几位」比：显示 140.5 与 140.50 都算一致，140.5 与 141 不算。 */
function matchesDisplay(tokens, want) {
  return tokens.some((t) => {
    const unit = t.dec === 0 ? 1 : Math.pow(10, -t.dec);
    return Math.abs(t.v - want) <= Math.max(1e-6 * Math.max(1, Math.abs(want)), unit / 2 + 1e-9);
  });
}

const num = (s) => {
  const m = String(s ?? '').replace(/,/g, '').match(/-?\d+(\.\d+)?/);
  return m ? Number(m[0]) : NaN;
};

// ---------------------------------------------------------------------------
// 接口基准
// ---------------------------------------------------------------------------
const apiGet = async (base, p) => {
  const r = await fetch(base + p);
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 非 JSON 就是错误体 */ }
  return { status: r.status, json, text };
};

const apiQuery = async (base, body) => {
  const r = await fetch(base + '/api/v1/query', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* 错误体 */ }
  return { status: r.status, json, text };
};

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------
mkdirSync(VAR, { recursive: true });

// 前置：bin/obs 比指标页还旧时，页面必然没有这些 testid —— 先说清楚原因，别让断言看起来像功能坏了。
try {
  const binMs = statSync(path.join(ROOT, 'bin/obs')).mtimeMs;
  const pgMs = statSync(path.join(ROOT, 'src/pages/metrics-explorer.tsx')).mtimeMs;
  if (binMs < pgMs) console.log('[warn] bin/obs 早于 src/pages/metrics-explorer.tsx：先 ./scripts/rebuild.sh 再跑本套件\n');
} catch { /* 文件不存在时交给启动失败路径报错 */ }

if (!(await portOpen(PROM_PORT))) spawnProm();
// 就绪等待给足 2 分钟：并行车道满载时 python 解释器启动能慢到几十秒（实测 34s），
// 5 秒/20 秒的超时会把「机器忙」误报成「mock 起不来」。
if (!(await waitHttp(PROM + '/-/ready', 120000))) {
  console.log('FAIL  mock Prometheus :19099 没起来');
  finish();
}
console.log(`[env] mock Prometheus :${PROM_PORT}${ownedProm ? '（本次启动）' : '（复用已在跑的）'}`);

spawnObs(PORT_A, { OBS_PROM_URL: PROM }, 19096, 19094);
spawnObs(PORT_B, {}, 19093, 19092);
if (!(await waitHttp(A + '/healthz', 90000)) || !(await waitHttp(B + '/healthz', 90000))) {
  console.log('FAIL  obs 临时实例 :18733 / :18734 没起来（bin/obs 是否已构建？）');
  finish();
}
console.log(`[env] 指标实例 A ${A}（OBS_PROM_URL=${PROM}）· 实例 B ${B}（未配置）`);

// 目录基准：目录项数的唯一真源
const catRes = await apiGet(A, '/api/v1/metrics/catalog');
const catalog = Array.isArray(catRes.json)
  ? catRes.json
  : (catRes.json?.metrics ?? catRes.json?.items ?? catRes.json?.data ?? []);
const catalogNames = (Array.isArray(catalog) ? catalog : []).map((m) => String(m?.name ?? m?.metric ?? ''));
const catNote = catRes.status === 200
  ? (Array.isArray(catalog) ? `${catalog.length} 项` : `响应形状不认识：${catRes.text.slice(0, 120)}`)
  : `HTTP ${catRes.status} ${catRes.text.slice(0, 120)}`;

browser = await start();
b = browser;

// ---- 1. 页面骨架 --------------------------------------------------------
await b.nav(A + '/#/metrics');
const pageReady = await until(() => hasEl('metrics-page'), 15000);
chk('指标页可打开（data-testid=metrics-page）', pageReady,
  '页面没有 metrics-page：bin/obs 可能是旧版（未含真实数据版指标页），先 ./scripts/rebuild.sh');
if (!pageReady) finish();
await installRecorder();

// ---- 2. 目录项数 = 接口 length -----------------------------------------
const items = await until(async () => {
  const n = await cntEl('metrics-catalog-item');
  return n > 0 ? n : 0;
}, 15000);
chk('目录项数 = /api/v1/metrics/catalog 的 length 且 > 0',
  items > 0 && items === catalog.length,
  `页面 ${items} 项 · 接口 ${catNote}`);

// ---- 3. 目录内容与接口同源 ---------------------------------------------
const itemTexts = await ev(`[...document.querySelectorAll('[data-testid="metrics-catalog-item"]')].map(e=>e.innerText)`);
const catalogHit = Array.isArray(itemTexts) && catalogNames.length > 0
  && catalogNames.every((name) => itemTexts.some((t) => String(t).includes(name)));
chk('目录里能逐个找到接口返回的指标名', catalogHit,
  `接口 ${catalogNames.join(',')} · 页面 ${(itemTexts || []).slice(0, 3).join(' / ')}`);

// ---- 4. 搜索过滤 --------------------------------------------------------
await setInput('metrics-catalog-search', 'redis');
const filtered = await until(async () => {
  const n = await cntEl('metrics-catalog-item');
  return n > 0 && n < catalog.length ? n : 0;
}, 8000);
const filteredTexts = await ev(`[...document.querySelectorAll('[data-testid="metrics-catalog-item"]')].map(e=>e.innerText)`);
chk('搜索 "redis" 后目录项变少且命中 redis 指标',
  filtered > 0 && filtered < catalog.length && (filteredTexts || []).some((t) => /redis_commands_processed_total/.test(String(t))),
  `过滤后 ${filtered} 项 · ${JSON.stringify(filteredTexts)}`);

// ---- 5. 清空搜索恢复全量 ------------------------------------------------
await setInput('metrics-catalog-search', '');
const restored = await until(async () => {
  const n = await cntEl('metrics-catalog-item');
  return n === catalog.length ? n : 0;
}, 8000);
chk('清空搜索后目录恢复全量', restored === catalog.length && catalog.length > 0,
  `${restored} / 接口 ${catalog.length}`);

// ---- 6. 选指标生成表达式 -------------------------------------------------
const pickedName = catalogNames.includes('redis_commands_processed_total')
  ? 'redis_commands_processed_total'
  : catalogNames[0];
await ev(`(()=>{const want=${JSON.stringify(pickedName)};
  const hit=[...document.querySelectorAll('[data-testid="metrics-catalog-item"]')].find(e=>(e.innerText||'').includes(want));
  if(!hit) return 'missing';
  hit.click(); return 'ok';})()`);
const expr = await until(async () => {
  const v = await valEl('metrics-expr');
  return v && String(v).includes(pickedName) ? v : null;
}, 10000);
chk('选目录指标后 metrics-expr 非空且含该指标名', !!expr, `metrics-expr=${JSON.stringify(await valEl('metrics-expr'))}`);

// ---- 7. 运行 + 序列数与接口对照 -----------------------------------------
await ev(`(()=>{const e=${el('metrics-run')};if(!e) return 'missing';e.click();return 'ok';})()`);
const seriesCountText = await until(async () => {
  const t = await txtEl('metrics-series-count');
  return t && num(t) > 0 ? t : null;
}, 20000);
const body = await lastQueryBody();
const replay = body ? await apiQuery(A, body) : { status: 0, json: null, text: '页面没有发出 /api/v1/query' };
const apiSeries = replay.json?.series ?? [];
chk('运行后 metrics-series-count = /api/v1/query 的 series.length',
  !!seriesCountText && apiSeries.length > 0 && num(seriesCountText) === apiSeries.length,
  `页面 ${JSON.stringify(seriesCountText)} · 接口 series.length=${apiSeries.length} · HTTP ${replay.status} ${replay.text.slice(0, 100)}`);

// ---- 8. 图有 canvas -----------------------------------------------------
const canvasN = await until(async () => ev(`document.querySelectorAll('[data-testid="metrics-chart"] canvas').length`), 10000);
chk('metrics-chart 内存在 canvas', canvasN > 0, `canvas=${canvasN}`);

// ---- 9. 图例列出接口返回的每条序列（标签值） -----------------------------
const legendText = String((await txtEl('metrics-legend')) || '');
const labelValues = [...new Set(apiSeries.flatMap((s) => Object.entries(s.labels || {})
  .filter(([k]) => k !== 'job' && k !== '__name__')
  .map(([, v]) => String(v))))];
chk('图例覆盖接口返回的每条序列标签', labelValues.length > 0 && labelValues.every((v) => legendText.includes(v)),
  `接口标签值 ${JSON.stringify(labelValues)} · 图例 ${legendText.slice(0, 160).replace(/\n/g, ' | ')}`);

// ---- 10~12. 图例 avg/min/max 与接口重算一致 ------------------------------
const stylePool = numTokens(legendText + ' ' + String((await txtEl('metrics-stats')) || ''));
const expected = apiSeries.map((s) => seriesStats(s.points)).filter(Boolean);
for (const field of ['avg', 'min', 'max']) {
  const missing = expected.filter((st) => !matchesDisplay(stylePool, st[field]))
    .map((st) => st[field].toFixed(4));
  chk(`图例 ${field} 与接口 series 重算值一致`, expected.length > 0 && missing.length === 0,
    `接口 ${field}=${expected.map((s) => s[field].toFixed(4)).join(', ')}；页面上找不到 ${missing.join(', ') || '（无）'}`);
}

// ---- 13~14. 图形类型切换 -------------------------------------------------
const exprBefore = await valEl('metrics-expr');
const groupBefore = await valEl('metrics-group');
const switchOk = async (label) => {
  const clicked = await clickText(label);
  await sleep(900);
  const canvases = await ev(`document.querySelectorAll('[data-testid="metrics-chart"] canvas').length`);
  const exprNow = await valEl('metrics-expr');
  const groupNow = await valEl('metrics-group');
  return { ok: clicked === 'ok' && canvases > 0 && exprNow === exprBefore && groupNow === groupBefore, clicked, canvases, exprNow, groupNow };
};
const area = await switchOk('面积');
chk('切面积：仍有图，expr/分组不变', area.ok,
  `click=${area.clicked} canvas=${area.canvases} expr=${JSON.stringify(area.exprNow)} group=${JSON.stringify(area.groupNow)}`);
const bars = await switchOk('柱状');
chk('切柱状：仍有图，expr/分组不变', bars.ok,
  `click=${bars.clicked} canvas=${bars.canvases} expr=${JSON.stringify(bars.exprNow)} group=${JSON.stringify(bars.groupNow)}`);
await clickText('折线');
await sleep(400);

// ---- 15. 换分组 → 请求体里的 PromQL 含 by (service) ----------------------
const groupPick = await choose('metrics-group', 'service');
await sleep(500);
await ev(`(()=>{const e=${el('metrics-run')};if(!e) return 'missing';e.click();return 'ok';})()`);
const byBody = await until(async () => {
  const bd = await lastQueryBody();
  if (!bd) return null;
  try { return JSON.parse(bd).filter || null; } catch { return null; }
}, 15000);
const mockSeen = (await apiGet(PROM, '/__requests')).json?.requests ?? [];
const mockLast = [...mockSeen].reverse().find((r) => r.path === '/api/v1/query_range');
chk('换分组 by=service 后请求体里的 PromQL 含 by (service)',
  groupPick === 'ok' && typeof byBody === 'string' && /by\s*\(\s*service\b/.test(byBody),
  `分组选择=${groupPick} · PromQL=${JSON.stringify(byBody)} · 上游实收=${JSON.stringify(mockLast?.query ?? null)}`);

// ---- 16. 无 console error（此时还没制造 400，先快照） --------------------
// browser_console_messages 的文本既有汇总行「Total messages: 2 (Errors: 2 …)」也有
// 逐条「[ERROR] … @ url」。按条数行校验并剔除 favicon，避免把汇总行本身当成一条错误。
const cons = await b.call('browser_console_messages', { level: 'error' });
const consRaw = String(cons.text || '');
const consErrors = consRaw.split('\n').map((s) => s.trim())
  .filter((l) => /^\[(error|ERROR)\]/.test(l) && !/favicon\.ico/.test(l));
chk('控制台无 error（忽略 favicon.ico）', consErrors.length === 0,
  `${consErrors.length} 条：${JSON.stringify(consErrors).slice(0, 400)}`);

// ---- 17. 非法 PromQL → 400 → metrics-error 且保留上次序列 ----------------
const countBefore = await txtEl('metrics-series-count');
await setInput('metrics-expr', 'rate(');
await ev(`(()=>{const e=${el('metrics-run')};if(!e) return 'missing';e.click();return 'ok';})()`);
const errText = await until(() => txtEl('metrics-error'), 15000);
const countAfter = await txtEl('metrics-series-count');
const alertText = await ev(`(()=>{const a=[...document.querySelectorAll('[role="alert"]')].map(e=>(e.innerText||'').trim()).join(' || ');
  return a.slice(0, 200)})()`);
chk('非法 PromQL 后出现 metrics-error 且保留上次序列',
  !!errText && countBefore === countAfter,
  `metrics-error=${JSON.stringify(errText)} series ${JSON.stringify(countBefore)}→${JSON.stringify(countAfter)} 其他错误面=${JSON.stringify(alertText)}`);

// ---- 18. 未配置数据源的实例 ---------------------------------------------
await b.nav(B + '/#/metrics');
const bReady = await until(() => hasEl('metrics-page'), 15000);
let bNote = '';
if (bReady) {
  await installRecorder();
  // 页面首屏可能停在空态，这里主动发起一次查询，让 503（未配置）真的走到错误面上。
  await setInput('metrics-expr', 'sum by (service) (rate(http_requests_total[5m]))');
  await ev(`(()=>{const e=${el('metrics-run')};if(e) e.click();return 'ok';})()`);
  const badge = await until(async () => {
    const t = `${(await txtEl('metrics-source-badge')) || ''} ${(await txtEl('metrics-error')) || ''}`;
    return /未配置/.test(t) ? t.trim() : null;
  }, 15000);
  const bCanvas = await ev(`document.querySelectorAll('[data-testid="metrics-chart"] canvas').length`);
  bNote = `badge/error=${JSON.stringify(badge)} canvas=${bCanvas}`;
  chk('未配置数据源实例：明说「未配置」且不画空图', !!badge && bCanvas === 0, bNote);
} else {
  chk('未配置数据源实例：明说「未配置」且不画空图', false, '实例 B 页面没渲染出来（metrics-page 缺失）');
}

finish();
