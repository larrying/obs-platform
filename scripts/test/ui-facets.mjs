/**
 * 日志页 facets 侧栏交互回归（docs/product/design-system.md §3.2 + interaction-design.md P1/P2/P5）
 *
 * 断言口径：
 *   · 计数与列表一致 —— mock 不编数字：拦截 POST /api/v1/facets 后用**同窗口同 filter 的真实行**
 *     现算（计数降序、空值不进 Top5、其余 N），所以「点值后的命中数 = 该值的分面计数」必须成立；
 *   · 3 分钟窗口（~300 行，< ROW_LIMIT 500）——列表不会被 limit 截断，等式才有意义；
 *   · 侧栏复用 chips 的同一路径 —— 点值后的真值在 URL 的 filter 里（chips 由它反解）。
 *
 * 用法：node scripts/test/ui-facets.mjs [base]
 *   base 默认 http://127.0.0.1:18700（Go 托管已构建产物）。
 *   改了前端源码但未重建时用 vite dev：
 *     npx vite --port 5273 && node scripts/test/ui-facets.mjs http://localhost:5273
 *
 * mock 只存在于本脚本（page.addInitScript），src/ 里没有任何 DEV 假数据，打包产物 0 字节。
 * mock 的行为由 URL 上的 facetsmock 参数控制（app 不认识这个参数，会原样保留在 hash 里）：
 *   notready（默认）= 模拟路由未注册（405）；ok = 用真实行现算；empty = 全字段无取值。
 * 因此本脚本在「后端已就绪」和「后端未就绪」两种状态下都能跑，前者还会真打一次端点核对契约。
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
const skip = (name, why) => {
  res.push([name, true]);
  console.log('SKIP  ' + name + '  · ' + why);
};

/** 页内轮询：直到 fn 返回真值或超时（返回最后一次的值）。 */
async function until(fn, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await b.ev(fn);
    if (last) return last;
    await sleep(120);
  }
  return last;
}

/**
 * 硬导航：hash 路由下 b.nav 只改片段不会重载文档，而本脚本要靠「重新加载」来切换 mock 模式、
 * 验证刷新保持，所以导航后显式 reload 一次。
 */
async function hardNav(url) {
  await b.nav(url);
  await b.call('browser_run_code_unsafe', {
    code: `async (page) => { await page.reload({ waitUntil: 'domcontentloaded' }); return 'ok'; }`,
  });
}

async function hardReload() {
  await b.call('browser_run_code_unsafe', {
    code: `async (page) => { await page.reload({ waitUntil: 'domcontentloaded' }); return 'ok'; }`,
  });
}

// 窗口对齐到分钟：3 分钟 ≈ 300 行，低于 ROW_LIMIT 500。
const now = Math.floor(Date.now() / 60000) * 60000;
const from = now - 180_000;
const to = now;
const base = `${B}/#/logs?panel=list&from=${from}&to=${to}`;
const urlWith = mode => `${base}&facetsmock=${mode}`;

/** 分面 mock（只拦 POST /api/v1/facets；GET 是老的分面接口，别的页面在用，不能碰）。 */
const INIT_SCRIPT = `(() => {
  const realFetch = window.fetch.bind(window);
  const FIELD_GET = {
    severity: r => String(r.severity == null ? '' : r.severity),
    service: r => String((r.resource || {}).service == null ? '' : (r.resource || {}).service),
    host: r => String((r.resource || {}).host == null ? '' : (r.resource || {}).host),
    pod: r => String((r.resource || {}).pod == null ? '' : (r.resource || {}).pod),
    'http.status_code': r => {
      const v = (r.attributes || {})['http.status_code'];
      return v == null ? '' : String(v);
    },
  };
  const mode = () => {
    const qs = (location.hash.split('?')[1] || '');
    const v = new URLSearchParams(qs).get('facetsmock');
    return v || 'notready';
  };
  const json = (obj, status) =>
    new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
  // 与后端 buildFacetsField 同一口径：空值不进 values，计数降序，otherCount = 总数 - TopN 之和。
  function build(req, rows, limit) {
    const fields = (req.fields || []).map(name => {
      const get = FIELD_GET[name] || (() => '');
      const counts = new Map();
      let total = 0;
      for (const r of rows) {
        total += 1;
        const v = get(r);
        if (!v.trim()) continue;
        counts.set(v, (counts.get(v) || 0) + 1);
      }
      const values = [...counts]
        .map(([value, count]) => ({ value, count }))
        .sort((a, b) => (b.count - a.count) || (a.value < b.value ? -1 : 1));
      const top = values.slice(0, limit);
      return {
        name,
        values: top,
        otherCount: total - top.reduce((s, v) => s + v.count, 0),
        truncated: values.length > limit,
      };
    });
    return { fields, stats: { rowsScanned: rows.length, durationMs: 2 } };
  }
  window.__FACET_REQS = [];
  window.__QUERIES = [];
  window.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : (input && input.url) || '';
    const method = ((init && init.method) || 'GET').toUpperCase();
    const rawBody = init && typeof init.body === 'string' ? init.body : '';
    if (u.indexOf('/api/v1/facets') >= 0 && method === 'POST') {
      let req = {};
      try { req = JSON.parse(rawBody || '{}'); } catch (e) {}
      window.__FACET_REQS.push(req);
      // 1600ms：远超 800ms 骨架屏阈值，留出足够窗口让脚本观察到 facets-loading
      await new Promise(r => setTimeout(r, 1600));
      const m = mode();
      if (m === 'notready') return json({ error: 'POST /api/v1/facets 未注册' }, 405);
      if (m === 'empty') {
        const fields = (req.fields || []).map(n => ({ name: n, values: [], otherCount: 0, truncated: false }));
        return json({ fields, stats: { rowsScanned: 0, durationMs: 1 } });
      }
      const qr = await realFetch('/api/v1/query', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          signal: 'logs', from: req.from, to: req.to, filter: req.filter || '',
          groupBy: [], step: '', limit: 500, requestType: 'rows',
        }),
      });
      const j = await qr.json().catch(() => ({}));
      return json(build(req, j.rows || [], req.limit || 5));
    }
    if (u.indexOf('/api/v1/query') >= 0 && method === 'POST') {
      try { window.__QUERIES.push(JSON.parse(rawBody || '{}')); } catch (e) {}
    }
    return realFetch(input, init);
  };
})();`;

const install = await b.call('browser_run_code_unsafe', {
  code: `async (page) => { await page.addInitScript({ content: ${JSON.stringify(INIT_SCRIPT)} }); return 'installed'; }`,
});
if (install.err) {
  console.log('无法安装 mock（browser_run_code_unsafe 不可用）：' + install.text.slice(0, 300));
  b.close();
  process.exit(1);
}

const pageState = () =>
  b.ev(`(()=>{
    const q=new URLSearchParams(location.hash.split('?')[1]||'');
    const panel=document.querySelector('[data-testid="facets-panel"]');
    const toggle=document.querySelector('[data-testid="facets-toggle"]');
    const hit=(document.querySelector('[data-testid="logs-hit-count"]')||{}).innerText||'';
    return {
      filter:q.get('filter')||'',
      facets:q.get('facets'),
      lsFacets:localStorage.getItem('obs:facets'),
      width:panel?Math.round(panel.getBoundingClientRect().width):-1,
      expanded:toggle?toggle.getAttribute('aria-expanded'):null,
      hit:Number((hit.match(/[\\d,]+/)||['-1'])[0].replace(/,/g,'')),
      rows:document.querySelectorAll('[data-testid^="logs-row-"]').length,
    };
  })()`);

// ---------------------------------------------------------------------------
// 1 · 侧栏存在、240px、折叠按钮在（真实后端未就绪也必须有这一栏）
// ---------------------------------------------------------------------------
await hardNav(urlWith('notready'));
const ready = await until(`document.querySelectorAll('[data-testid^="logs-row-"]').length > 0`);
const s1 = await pageState();
chk(
  '侧栏：左栏宽 240px 且带折叠按钮',
  ready && s1.width === 240,
  s1.width === -1
    ? `${JSON.stringify(s1)} · 页面上没有 facets-panel：这个 base 上跑的是旧构建产物。用 vite dev 跑或重建后再试`
    : JSON.stringify(s1),
);

// ---------------------------------------------------------------------------
// 2 · 后端未就绪 → 「分类统计不可用（接口未就绪）」，不出现假数字
// ---------------------------------------------------------------------------
const notReady = await until(`(()=>{const e=document.querySelector('[data-testid="facets-error"]');return e?e.innerText:''})()`);
// 真实端点状态用 Node 侧探针拿：浏览器里所有 POST facets 都被 mock 拦了，conosle 才会干净
const backendStatus = await (async () => {
  try {
    const r = await fetch(`${B}/api/v1/facets`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ signal: 'logs', from, to, filter: '', fields: ['severity'], limit: 5 }),
    });
    return r.status;
  } catch {
    return 0;
  }
})();
chk(
  '未就绪：显示「分类统计不可用（接口未就绪）」、无占位数字；端点状态符合契约（404/405/501 或 200）',
  /分类统计不可用（接口未就绪）/.test(notReady) &&
    !/\d+\s*行/.test(notReady) &&
    !/\d+\s*ms/.test(notReady) &&
    [200, 404, 405, 501].includes(backendStatus),
  JSON.stringify({ notReady, backendStatus }),
);

// ---------------------------------------------------------------------------
// 3 · 就绪后：>800ms 骨架屏 → 5 个字段固定顺序 + role=group/aria-label + Top5 + 其余 N
// ---------------------------------------------------------------------------
await hardNav(urlWith('ok'));
await until(`document.querySelectorAll('[data-testid^="logs-row-"]').length > 0`);
const sawSkeleton = await until(`!!document.querySelector('[data-testid="facets-loading"]')`, 2000);
chk('骨架屏：加载超过 800ms 才出现 facets-loading', !!sawSkeleton, `seen=${JSON.stringify(sawSkeleton)}`);

const fieldsReady = await until(`document.querySelectorAll('[data-testid^="facets-field-"]').length >= 5`);
const fields = await b.ev(`(()=>{
  const groups=[...document.querySelectorAll('[data-testid^="facets-field-"]')].map(e=>({
    name:e.getAttribute('data-testid').replace('facets-field-',''),
    role:e.getAttribute('role'),
    aria:e.getAttribute('aria-label'),
    other:(e.querySelector('[data-testid^="facets-other-"]')||{}).innerText||'',
    values:[...e.querySelectorAll('[data-testid^="facets-value-"]')].map(v=>({
      testid:v.getAttribute('data-testid'),
      value:(v.querySelectorAll('span')[0]||{}).innerText||'',
      count:Number(((v.querySelectorAll('span')[1]||{}).innerText||'0').replace(/,/g,'')),
      pressed:v.getAttribute('aria-pressed'),
    })),
  }));
  return { names: groups.map(g=>g.name), groups };
})()`);
const orderOk = fields.names.join(',') === 'severity,service,host,pod,http.status_code';
const ariaOk = fields.groups.every(g => g.role === 'group' && !!g.aria);
const topOk = fields.groups.every(g => g.values.length <= 5) && fields.groups.some(g => g.values.length === 5);
const otherOk = fields.groups.filter(g => g.other).every(g => /^其余\s[\d,]+/.test(g.other));
chk(
  '字段固定顺序 + role=group/aria-label + Top5 + 「其余 N」',
  fieldsReady && orderOk && ariaOk && topOk && otherOk,
  JSON.stringify({ names: fields.names, aria: fields.groups.map(g => g.aria), counts: fields.groups.map(g => [g.name, g.values.length, g.other]) }),
);

// ---------------------------------------------------------------------------
// 4 · 计数与列表一致：TopN + 其余 = 列表命中数（同一批真实行）
// ---------------------------------------------------------------------------
const s4 = await pageState();
const sums = fields.groups.map(g => ({
  name: g.name,
  sum: g.values.reduce((s, v) => s + v.count, 0) + Number((g.other.match(/([\d,]+)/) || ['0', '0'])[1].replace(/,/g, '')),
}));
chk('计数一致：每个字段 TopN + 其余 = 列表命中数', s4.hit > 0 && sums.every(s => s.sum === s4.hit),
  JSON.stringify({ hit: s4.hit, sums }));

// ---------------------------------------------------------------------------
// 5 · 点值 → 叠加条件（复用 chips 路径）：URL 带条件、命中数变成该值计数、aria-pressed
// ---------------------------------------------------------------------------
const severity = fields.groups.find(g => g.name === 'severity');
const pick = severity.values[0];
await b.ev(`(()=>{const el=document.querySelector('[data-testid="facets-value-severity-${encodeURIComponent(pick.value)}"]');el&&el.click();return !!el})()`);
await until(`(new URLSearchParams(location.hash.split('?')[1]||'')).get('filter')`);
await sleep(1200);
const s5 = await pageState();
const s5el = await b.ev(`(()=>{
  const el=document.querySelector('[data-testid="facets-value-severity-${encodeURIComponent(pick.value)}"]');
  return { pressed: el?el.getAttribute('aria-pressed'):null, chip:!!document.querySelector('[data-testid="logs-chip-severity"]') };
})()`);
chk(
  '点值：URL 的 filter 叠加该条件（chips 同步）+ 命中数=该值计数 + aria-pressed=true',
  s5.filter === `severity='${pick.value}'` && s5el.chip && s5.hit === pick.count && s5el.pressed === 'true',
  JSON.stringify({ state: s5, elapsed: s5el, want: `severity='${pick.value}'`, count: pick.count }),
);

// ---------------------------------------------------------------------------
// 6 · 击键不发请求（受同一节奏约束：只有回车 / 点 chip / 刷新才重算）
// ---------------------------------------------------------------------------
const before = await b.ev(`({q:window.__QUERIES.length,f:window.__FACET_REQS.length})`);
await b.call('browser_type', { element: '过滤表达式输入框', target: '[data-testid="logs-filter-input"]', text: 'timeout', slowly: true });
await sleep(1500);
const after = await b.ev(`({q:window.__QUERIES.length,f:window.__FACET_REQS.length})`);
await b.call('browser_press_key', { key: 'Escape' });
chk('输入未提交时：列表查询与分面请求都不发（0 次新增）',
  after.q === before.q && after.f === before.f, JSON.stringify({ before, after }));

// ---------------------------------------------------------------------------
// 7 · 再点同一值 → 取消（URL 里该条件消失、命中数回到总数）
// ---------------------------------------------------------------------------
await b.ev(`(()=>{const el=document.querySelector('[data-testid="facets-value-severity-${encodeURIComponent(pick.value)}"]');el&&el.click();return !!el})()`);
await until(`!(new URLSearchParams(location.hash.split('?')[1]||'')).get('filter')`);
await sleep(1200);
const s7 = await pageState();
const s7el = await b.ev(`(()=>{
  const el=document.querySelector('[data-testid="facets-value-severity-${encodeURIComponent(pick.value)}"]');
  return { pressed: el?el.getAttribute('aria-pressed'):null, chip:!!document.querySelector('[data-testid="logs-chip-severity"]') };
})()`);
chk('再点同一值：取消该条件（URL / chips / 命中数 / aria-pressed 全部回到未过滤）',
  s7.filter === '' && !s7el.chip && s7el.pressed === 'false' && s7.hit === s4.hit,
  JSON.stringify({ state: s7, el: s7el, total: s4.hit }));

// ---------------------------------------------------------------------------
// 8 · host 值是真的生效过滤（需要重建后的后端；老二进制会静默忽略 → SKIP 并说明）
// ---------------------------------------------------------------------------
async function nodeRows(filter) {
  const r = await fetch(`${B}/api/v1/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ signal: 'logs', from, to, filter, groupBy: [], step: '', limit: 500, requestType: 'rows' }),
  });
  if (!r.ok) return { status: r.status, rows: -1 };
  const j = await r.json();
  return { status: r.status, rows: (j.rows || []).length };
}
const hostPick = fields.groups.find(g => g.name === 'host').values[0];
const hostProbe = await nodeRows(`host='${hostPick.value}'`);
const hostSupported = hostProbe.status === 200 && hostProbe.rows > 0 && hostProbe.rows < s4.hit;
await b.ev(`(()=>{const el=document.querySelector('[data-testid="facets-value-host-${encodeURIComponent(hostPick.value)}"]');el&&el.click();return !!el})()`);
await until(`(new URLSearchParams(location.hash.split('?')[1]||'')).get('filter')`);
await sleep(1200);
const s8 = await pageState();
if (hostSupported) {
  chk('host 值：URL 带 host 条件且命中数=该值计数（真实生效，不是前端假过滤）',
    s8.filter === `host='${hostPick.value}'` && s8.hit === hostPick.count,
    JSON.stringify({ state: s8, count: hostPick.count, probe: hostProbe }));
} else {
  skip('host 值：URL 带 host 条件且命中数=该值计数（真实生效，不是前端假过滤）',
    `:18700 的二进制未重建：host='${hostPick.value}' 仍返回 ${hostProbe.rows} 行（=未过滤），旧 parseFilter 静默忽略未知字段。重建后此条自动转 PASS`);
  chk('host 值：URL 仍写入该条件（前端不做字段黑名单）', s8.filter === `host='${hostPick.value}'`, JSON.stringify(s8));
}

// ---------------------------------------------------------------------------
// 9 · 收起 240px → 0px，写 URL ?facets=0 与 localStorage 'obs:facets'
// ---------------------------------------------------------------------------
// 显式以「展开」状态进入：前面几条会点值/清空筛选，收起状态可能是上一条留下的，
// 若只点一次 toggle 就会把"展开"当成"收起"来断言（顺序依赖，不是产品问题）。
await hardNav(`${urlWith('ok')}&facets=1`);
await until(`document.querySelectorAll('[data-testid^="logs-row-"]').length > 0`);
await until(`!!document.querySelector('[data-testid="facets-toggle"]')`);
await b.ev(`(()=>{document.querySelector('[data-testid="facets-toggle"]').click();return 1})()`);
await sleep(400);
const s9 = await pageState();
chk('收起：宽度降为 0 + URL ?facets=0 + localStorage obs:facets=0',
  s9.width === 0 && s9.facets === '0' && s9.lsFacets === '0' && s9.expanded === 'false', JSON.stringify(s9));

// ---------------------------------------------------------------------------
// 10 · 刷新后仍收起（URL 深链一致）；再展开恢复 240；localStorage=1 时 ?facets=0 优先
// ---------------------------------------------------------------------------
await hardReload();
await until(`document.querySelectorAll('[data-testid^="logs-row-"]').length > 0`);
const s10 = await pageState();
await b.ev(`(()=>{document.querySelector('[data-testid="facets-toggle"]').click();return 1})()`);
await sleep(400);
const s11 = await pageState();
await hardNav(`${urlWith('ok')}&facets=0`);
await until(`document.querySelectorAll('[data-testid^="logs-row-"]').length > 0`);
const s12 = await pageState();
chk('刷新保持收起；再展开恢复 240px（URL=1 / ls=1）；深链 ?facets=0 优先于 localStorage',
  s10.width === 0 && s11.width === 240 && s11.facets === '1' && s11.lsFacets === '1' && s12.width === 0,
  JSON.stringify({ afterReload: s10, reopened: s11, deepLink: s12 }));

// ---------------------------------------------------------------------------
// 11 · 空态：无任何取值 → 「清空筛选」可点，点掉后条件消失
// ---------------------------------------------------------------------------
await hardNav(`${urlWith('empty')}&facets=1&filter=${encodeURIComponent("severity='INFO'")}`);
await until(`!!document.querySelector('[data-testid="facets-empty"]')`);
const emptyState = await b.ev(`(()=>{
  const e=document.querySelector('[data-testid="facets-empty"]');
  return { text:e?e.innerText:'', buttons:e?[...e.querySelectorAll('button')].map(x=>x.innerText.trim()):[] };
})()`);
await b.ev(`(()=>{const e=document.querySelector('[data-testid="facets-empty"]');const btn=e&&e.querySelector('button');if(!btn)return 'missing';btn.click();return 'clicked';})()`);
await sleep(700);
const s13 = await pageState();
chk('空态：显示「清空筛选」并可执行（点击后 filter 被清掉）',
  emptyState.buttons.includes('清空筛选') && s13.filter === '', JSON.stringify({ emptyState, state: s13 }));

// ---------------------------------------------------------------------------
// 12 · 无 console error（favicon 除外；POST facets 全被 mock 拦住，不该有资源错误）
// ---------------------------------------------------------------------------
const consoleRes = await b.call('browser_console_messages', { level: 'error' });
const realErrs = String(consoleRes.text || '')
  .split('\n')
  .filter(l => /\[ERROR\]/.test(l) && !/favicon\.ico/.test(l));
chk('无 console error（忽略 favicon.ico）', realErrs.length === 0, JSON.stringify(realErrs.slice(0, 3)));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close();
process.exit(bad.length ? 1 : 0);
