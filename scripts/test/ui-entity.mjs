/**
 * P4 实体芯片 · 跨信号跳转回归（scripts/test/ui-entity.mjs）
 *
 * 断言口径（对应 docs/product/interaction-design.md §P4 与 §3 跳转矩阵「日志详情 → 链路/span」）：
 *   · 日志抽屉里出现「链路」「Span」芯片，短 ID = trace 后 16 位 / span 后 12 位；
 *   · hover 才浮出完整 ID，并带一个复制按钮（复制失败要有 toast，不能静默）；
 *   · 点芯片真的跳到 #/trace/...，且把当前 system / env / 时间窗带到目标 URL；
 *   · trace_id/span_id 缺失时不给可点链接（渲染灰色「—」+ 说明），点了不会导航。
 *
 * 为什么需要 mock：服务端 logs fixture 目前**不填** trace_id / span_id（演示日志没有真实
 * trace 上下文，填假的会制造死链，见 docs/product/known-issues.md）。所以本脚本只在这一层把
 * 真实链路 ID 注入到 /api/v1/query 的 rows 响应里：
 *   - 注入的 trace_id/span_id 取自本环境真实的 /api/v1/query?signal=traces 与 /api/v1/traces/{id}，
 *     不是编的 ID —— 点过去能真的打开那条链路，不会测出「hash 变了但页面 404」；
 *   - 只拦 POST /api/v1/query，且只在 URL 带 entitymock=1 时改 rows；其它请求原样透传。
 * 页面代码里没有任何 mock，打包产物 0 字节。
 *
 * 用法：node scripts/test/ui-entity.mjs [base]
 *   base 默认 http://127.0.0.1:18700（Go 托管已构建产物）。
 *   改了前端源码但未重建时用 vite dev：
 *     npx vite --port 5273 && node scripts/test/ui-entity.mjs http://localhost:5273
 *   （未重建的老产物里根本没有关联区，第 1 条会直接失败 —— 那是「产物旧」，不是交互坏了。）
 */
import { start } from '../pwlib.mjs';

const B = (process.argv[2] || 'http://127.0.0.1:18700').replace(/\/$/, '');
const b = await start();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const res = [];
const chk = (name, ok, detail = '') => {
  res.push([name, ok]);
  console.log((ok ? 'PASS  ' : 'FAIL  ') + name + (ok ? '' : '  · ' + detail));
};

// 窗口对齐到分钟。用 6h 而不是 1h：演示数据是按"灌数时刻"生成的，
// 隔一段时间后 1h 窗口会空（known-issues 里的"演示数据滑出窗口"），
// 那会让本套件误报"取不到真实链路 ID"。
const now = Math.floor(Date.now() / 60000) * 60000;
const from = now - 6 * 3600_000;
const to = now;

/** 先从真实接口取一条链路 + 它第一个 span：注入用的 ID 必须能真的打开。 */
async function pickRealIds() {
  const q = await fetch(`${B}/api/v1/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signal: 'traces', from, to, requestType: 'rows', limit: 1 }),
  }).then(r => r.json());
  const t = (q.rows ?? [])[0];
  if (!t?.trace_id) return null;
  const det = await fetch(`${B}/api/v1/traces/${encodeURIComponent(t.trace_id)}`).then(r => r.json());
  return { traceId: t.trace_id, spanId: (det.spans ?? [])[0]?.span_id ?? '', namespace: t.namespace ?? '', env: t.env ?? '' };
}

const ids = await pickRealIds();
if (!ids?.traceId || !ids.spanId) {
  console.log('无法从后端取到真实 trace/span ID（需要 /api/v1/query?signal=traces 与 /api/v1/traces/{id} 可用）');
  b.close();
  process.exit(1);
}

const MOCK = `(() => {
  const realFetch = window.fetch.bind(window);
  const TRACE = ${JSON.stringify(ids.traceId)};
  const SPAN = ${JSON.stringify(ids.spanId)};
  const mockOn = () => new URLSearchParams(location.hash.split('?')[1] || '').get('entitymock') === '1';
  const json = obj => new Response(JSON.stringify(obj), { status: 200, headers: { 'Content-Type': 'application/json' } });
  window.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : (input && input.url) || '';
    const method = ((init && init.method) || 'GET').toUpperCase();
    if (u.indexOf('/api/v1/query') < 0 || method !== 'POST' || !mockOn()) return realFetch(input, init);
    let req = {};
    try { req = JSON.parse((init && init.body) || '{}'); } catch (e) {}
    const r = await realFetch(input, init);
    if (req.signal !== 'logs' || req.requestType !== 'rows') return r;
    const j = await r.json().catch(() => null);
    if (!j || !Array.isArray(j.rows) || !j.rows.length) return json(j || {});
    // 首行 = 从 trace 上下文写入的日志；其余行强制清空 trace_id / span_id。
    // 不能假设后端日志一定没有 trace 上下文：演示数据集里部分日志本来就带真实 trace，
    // 固定行号会随数据刷新而漂移（已实测 row 1 时而带 ID），测试必须自己造出「缺失」这一态。
    j.rows = j.rows.map((row, i) => (i === 0
      ? { ...row, trace_id: TRACE, span_id: SPAN }
      : { ...row, trace_id: null, span_id: null }));
    return json(j);
  };
})();`;

const install = await b.call('browser_run_code_unsafe', {
  code: `async (page) => { await page.addInitScript({ content: ${JSON.stringify(MOCK)} }); return 'installed'; }`,
});
if (install.err) {
  console.log('无法安装 mock（browser_run_code_unsafe 不可用）：' + install.text.slice(0, 300));
  b.close();
  process.exit(1);
}

const scope = `from=${from}&to=${to}&namespace=${encodeURIComponent(ids.namespace)}&env=${encodeURIComponent(ids.env)}`;
const logsUrl = `${B}/#/logs?panel=list&${scope}&entitymock=1`;

/** 页内轮询：直到 fn 返回真值或超时（返回最后一次的值）。
 *  不能用固定 sleep：vite dev 首次访问要现场编译整包，冷/热两种状态的等待时间差一个量级。 */
async function until(fn, timeoutMs = 25000) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await b.ev(fn);
    if (last) return last;
    await sleep(150);
  }
  return last;
}

const waitRows = () => until(`document.querySelectorAll('[data-testid^="logs-row-"]').length`);
const waitRelated = () => until(`!!document.querySelector('[data-testid="log-entity-links"]')`);
const waitHash = prefix => until(`location.hash.startsWith(${JSON.stringify(prefix)})`);

const toLogs = async () => {
  await b.ev(`(()=>{ location.hash = '#/logs?panel=list&${scope}&entitymock=1'; return location.hash })()`);
  await waitRows();
};

const openRow = async i => {
  await waitRows();
  await b.ev(`(()=>{ const rows=document.querySelectorAll('[data-testid^="logs-row-"]'); const r=rows[${i}]; if(r) r.click(); return !!r })()`);
  await waitRelated();
};
const hashState = () =>
  b.ev(`(()=>{
    const q = new URLSearchParams(location.hash.split('?')[1] || '');
    const trace = document.querySelector('[data-testid="entity-chip-trace"]');
    const span = document.querySelector('[data-testid="entity-chip-span"]');
    const traceLink = document.querySelector('[data-testid="entity-chip-trace-link"]');
    const spanLink = document.querySelector('[data-testid="entity-chip-span-link"]');
    return {
      hash: location.hash,
      path: location.hash.split('?')[0],
      namespace: q.get('namespace') || '',
      env: q.get('env') || '',
      from: q.get('from') || '',
      to: q.get('to') || '',
      span: q.get('span') || '',
      traceText: trace ? (trace.innerText || '').replace(/\\s+/g, ' ').trim() : '',
      spanText: span ? (span.innerText || '').replace(/\\s+/g, ' ').trim() : '',
      traceFull: document.querySelector('[data-testid="entity-chip-trace-full"]')?.textContent || '',
      traceHref: traceLink ? traceLink.getAttribute('href') : '',
      traceAria: traceLink ? traceLink.getAttribute('aria-label') : '',
      traceAnchor: !!traceLink,
      traceCopy: !!document.querySelector('[data-testid="entity-chip-trace-copy"]'),
      spanHref: spanLink ? spanLink.getAttribute('href') : '',
      spanAnchor: !!spanLink,
      missingTrace: trace ? trace.getAttribute('data-entity-missing') : null,
      missingSpan: span ? span.getAttribute('data-entity-missing') : null,
      emptyHint: document.querySelector('[data-testid="log-entity-empty"]')?.textContent || '',
      related: !!document.querySelector('[data-testid="log-entity-links"]'),
    };
  })()`);

// ---------------------------------------------------------------------------
// 1 · 抽屉标题下方出现关联区（P4：任何页面出现实体都渲染成芯片）
// ---------------------------------------------------------------------------
await b.nav(logsUrl);
await openRow(0);
const s1 = await hashState();
chk('日志抽屉：标题下方出现关联区（链路 + Span 芯片）', s1.related && s1.traceAnchor && s1.traceCopy,
  JSON.stringify({ related: s1.related, anchor: s1.traceAnchor, copy: s1.traceCopy }));

// ---------------------------------------------------------------------------
// 2 · 短 ID 规则：trace 取后 16 位、span 取后 12 位（避免同前缀的 ID 看起来一样）
// ---------------------------------------------------------------------------
const wantTail = t => '…' + t.slice(-16);
chk('芯片只显示短 ID（trace 后 16 位 / span 后 12 位），完整 ID 在 tooltip 里',
  s1.traceText.includes(wantTail(ids.traceId)) && s1.traceFull === ids.traceId &&
    s1.spanText.includes('…' + ids.spanId.slice(-12)) && !s1.spanText.includes(ids.spanId.slice(0, 8)),
  JSON.stringify({ trace: s1.traceText, span: s1.spanText, tail: wantTail(ids.traceId), full: s1.traceFull }));

// ---------------------------------------------------------------------------
// 3 · hover 浮出完整 ID（短 ID 只是省地方，核对和复制都要全 ID）
// ---------------------------------------------------------------------------
await b.call('browser_run_code_unsafe', {
  code: `async (page) => { await page.hover('[data-testid="entity-chip-trace-link"]'); return 'ok'; }`,
});
await sleep(300);
const hovered = await b.ev(`(()=>{
  const t = document.querySelector('[data-testid="entity-chip-trace-full"]');
  return { display: t ? getComputedStyle(t).display : '', text: t ? t.textContent : '' };
})()`);
chk('hover 显示完整 ID', hovered.display === 'block' && hovered.text === ids.traceId, JSON.stringify(hovered));

// ---------------------------------------------------------------------------
// 4 · 复制按钮：点了要有 toast（剪贴板被拒时也必须给出提示，不能静默失败）
// ---------------------------------------------------------------------------
await b.ev(`(()=>{ document.querySelector('[data-testid="entity-chip-trace-copy"]')?.click(); return 1 })()`);
await sleep(500);
const copied = await b.ev(`(()=>{
  const t=[...document.querySelectorAll('[role="status"]')].map(e=>e.textContent||'').join(' | ');
  return { toast: t, hasCopy: !!document.querySelector('[data-testid="entity-chip-trace-copy"]') };
})()`);
chk('复制按钮存在且点击有反馈（toast）', copied.hasCopy && /复制/.test(copied.toast), JSON.stringify(copied));

// 视觉：按钮是芯片内固定一格，不是 hover 才浮出的独立按钮；图标不能被 flex 压窄。
const chipBox = await b.ev(`(()=>{
  const c=document.querySelector('[data-testid="entity-chip-trace"]');
  const btn=document.querySelector('[data-testid="entity-chip-trace-copy"]');
  const svg=btn?.querySelector('svg');
  return { sameParent: !!c && btn?.parentElement===c, opacity: btn?getComputedStyle(btn).opacity:'',
    w: btn?Math.round(btn.getBoundingClientRect().width):0, h: btn?Math.round(btn.getBoundingClientRect().height):0,
    iw: svg?Math.round(svg.getBoundingClientRect().width):0, ih: svg?Math.round(svg.getBoundingClientRect().height):0 };
})()`);
chk('复制按钮常显且是芯片右端固定一格（图标 12×12 不被压扁）',
  chipBox.sameParent && chipBox.opacity === '1' && chipBox.w >= 20 && chipBox.w <= 28 &&
    chipBox.iw === 12 && chipBox.ih === 12,
  JSON.stringify(chipBox));

// ---------------------------------------------------------------------------
// 4b · 非安全上下文（HTTP + 非 localhost）没有 navigator.clipboard：必须走 execCommand 兜底
// ---------------------------------------------------------------------------
await sleep(1600); // 等上一条 toast / Check 状态退场
await b.ev(`(()=>{ try { Object.defineProperty(navigator,'clipboard',{value:undefined,configurable:true}); } catch(e){} return !navigator.clipboard })()`);
await b.ev(`(()=>{ document.querySelector('[data-testid="entity-chip-trace-copy"]')?.click(); return 1 })()`);
await sleep(400);
const fallback = await b.ev(`(()=>{
  const t=[...document.querySelectorAll('[role="status"]')].map(e=>e.textContent||'').join(' | ');
  const svg=document.querySelector('[data-testid="entity-chip-trace-copy"] svg');
  return { toast: t, icon: svg?.getAttribute('class')||'', clip: !!navigator.clipboard };
})()`);
chk('无 Clipboard API 时走 execCommand 兜底且仍有成功反馈',
  !fallback.clip && /已复制/.test(fallback.toast) && /lucide-check/.test(fallback.icon),
  JSON.stringify(fallback));

// ---------------------------------------------------------------------------
// 5 · 点链路芯片 → #/trace/<id>，且保留 system / env / 时间窗
// ---------------------------------------------------------------------------
const before5 = await hashState();
chk('链路芯片是 <a> 且 href 指向 #/trace/<trace_id>（键盘可直接激活）',
  before5.traceHref.startsWith('#/trace/' + ids.traceId) && before5.traceAria.includes(ids.traceId),
  JSON.stringify({ href: before5.traceHref, aria: before5.traceAria }));
await b.ev(`(()=>{ document.querySelector('[data-testid="entity-chip-trace-link"]').click(); return 1 })()`);
await waitHash('#/trace/' + ids.traceId);
const s5 = await hashState();
chk('点击链路芯片 → hash 跳到 #/trace/ 且保留 namespace/env/时间窗',
  s5.path === '#/trace/' + ids.traceId && s5.namespace === ids.namespace && s5.env === ids.env &&
    s5.from === String(from) && s5.to === String(to),
  JSON.stringify({ path: s5.path, namespace: s5.namespace, env: s5.env, from: s5.from, to: s5.to }));

// ---------------------------------------------------------------------------
// 6 · 点 Span 芯片 → #/trace/<trace_id>?span=<span_id>（同样保留作用域）
// ---------------------------------------------------------------------------
await toLogs();
await openRow(0);
const s6pre = await hashState();
chk('Span 芯片 href 指向 #/trace/<trace_id>?span=<span_id>', s6pre.spanHref.includes('?span=' + ids.spanId) && s6pre.spanHref.startsWith('#/trace/' + ids.traceId), s6pre.spanHref);
await b.ev(`(()=>{ document.querySelector('[data-testid="entity-chip-span-link"]').click(); return 1 })()`);
await waitHash('#/trace/' + ids.traceId);
await until(`new URLSearchParams(location.hash.split('?')[1]||'').get('span')`);
const s6 = await hashState();
chk('点击 Span 芯片 → hash 带 ?span= 且保留 namespace/env',
  s6.path === '#/trace/' + ids.traceId && s6.span === ids.spanId && s6.namespace === ids.namespace && s6.env === ids.env,
  JSON.stringify({ path: s6.path, span: s6.span, namespace: s6.namespace, env: s6.env }));

// ---------------------------------------------------------------------------
// 7 · trace_id/span_id 缺失：不给可点链接，点了不导航（不制造 404 死链）
// ---------------------------------------------------------------------------
// 必须整页重开：只在同一 SPA 里改 hash，上一条抽屉仍开着，点击第二行会被遮罩吞掉，
// 结果读到的是上一条（有 trace_id）而不是「没有 trace 上下文」的那条。
await b.nav(logsUrl);
await sleep(600);
await openRow(1);
const s7 = await hashState();
const navBefore = s7.hash;
await b.ev(`(()=>{
  document.querySelector('[data-testid="entity-chip-trace"]')?.click();
  document.querySelector('[data-testid="entity-chip-span"]')?.click();
  return 1;
})()`);
await sleep(600);
const s7after = await hashState();
chk('无 trace_id：芯片显示「—」不可点、给出说明、点击不导航',
  s7.missingTrace === '1' && s7.missingSpan === '1' && !s7.traceAnchor && !s7.spanAnchor &&
    s7.traceText.includes('—') && /不是从 trace 上下文写入/.test(s7.emptyHint) && s7after.hash === navBefore,
  JSON.stringify({ missingTrace: s7.missingTrace, anchor: s7.traceAnchor, text: s7.traceText, hint: s7.emptyHint, before: navBefore, after: s7after.hash }));

// ---------------------------------------------------------------------------
// 8 · 无运行时 / 网络错误（favicon 除外：dev 静态服务没有它，生产由 Go 侧提供）
// ---------------------------------------------------------------------------
const consoleRes = await b.call('browser_console_messages', { level: 'error' });
const realErrs = String(consoleRes.text || '')
  .split('\n')
  .filter(l => /\[ERROR\]/.test(l) && !/favicon\.ico/.test(l));
chk('无运行时 / 网络错误', realErrs.length === 0, JSON.stringify(realErrs.slice(0, 3)));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close();
process.exit(bad.length ? 1 : 0);
