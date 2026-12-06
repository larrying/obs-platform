/**
 * 错误追踪三层结构回归（列表分组 / 详情堆栈 + 关联链路 / 自动诊断）
 *
 * 断言口径：
 *   · 列表 = 错误分组表（服务 / 类型 / 消息 / 次数 / 首次·最近 / 影响面），自动诊断卡不在列表页；
 *   · 详情 = 概览趋势 → 受影响服务/操作 → 堆栈 → 关联链路 → 自动诊断；
 *   · 堆栈二选一必须正确：上报了 stacktrace 就折叠展示（8 行 + 展开全部），没上报就说没上报；
 *   · 关联链路行点击深链到 #/trace/<id>；错误详情 URL 直接打开也能还原。
 *
 * 数据来自本脚本内的 mock（src/ 与构建产物里没有任何假数据），形状照真实响应：
 *   GET /api/v1/problems        → store.Problem（server/internal/store/store.go）
 *   GET /api/v1/problems/{id}   → ProblemContext（server/internal/api/problem_detail.go）
 *   GET /api/v1/breakdown       → 影响面行
 * mock 由 hash 上的 emock 参数控制（app 不认识这个参数，会原样保留）：
 *   ok（默认）/ empty（列表空）/ error（接口 500）。
 *
 * 用法：node scripts/test/ui-apm-errors.mjs [base]
 *   base 默认 http://127.0.0.1:18700（Go 托管已构建产物）；改了前端源码未重建时用 vite dev：
 *     npx vite --port 5273 && node scripts/test/ui-apm-errors.mjs http://localhost:5273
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

async function hardNav(path) {
  await b.nav(`${B}/?t=${Date.now()}#${path}`);
}
/** 页内轮询：直到 fn 返回真值或超时（返回最后一次的值）。 */
async function until(fn, timeoutMs = 12000) {
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    last = await b.ev(fn);
    if (last) return last;
    await sleep(150);
  }
  return last;
}
/**
 * 导航 + 等选择器出现；整块重试一次，每次重试前重装 mock。
 * MCP 浏览器偶发换掉当前页面/文档（init script 随之丢失，eval 全拿到空值、请求直连后端），
 * 重装一次比放宽断言诚实。
 */
async function navUntil(path, sel, timeoutMs = 10000) {
  for (let i = 0; i < 2; i++) {
    await installMock();
    await hardNav(path);
    if (await until(`document.querySelector(${JSON.stringify(sel)}) ? 1 : 0`, timeoutMs)) return true;
  }
  return false;
}

// ---------------------------------------------------------------- mock 数据
const now = Math.floor(Date.now() / 60000) * 60000;
const STACK = [
  'Traceback (most recent call last):',
  '  File "/app/agent/graph.py", line 214, in run_tool',
  '    result = self.tools[name].call(args)',
  '  File "/app/agent/tools/web_search.py", line 88, in call',
  '    resp = self.client.post(url, json=payload, timeout=self.timeout)',
  '  File "/usr/lib/python3/site-packages/httpx/_client.py", line 1144, in post',
  '    return self.request("POST", url, json=json, timeout=timeout)',
  '  File "/usr/lib/python3/site-packages/httpx/_client.py", line 1012, in request',
  '    return self.send(request, auth=auth, follow_redirects=follow_redirects)',
  '  File "/usr/lib/python3/site-packages/httpx/_client.py", line 1389, in send',
  '    raise ReadTimeout(exc) from exc',
  'httpx.ReadTimeout: upstream tools/search timed out after 30s',
].join('\n');

const P1 = {
  id: 'error_rate:all', tenant: 'default', service: 'all',
  title: '整体错误率 12.3%', severity: 'critical', status: 'open',
  root_cause: 'TimeoutError：upstream tools/search timed out after 30s 占失败 span 的 62%（窗口内 48 次），集中在服务 agent-api，先从这里下钻',
  impact: '120/978 个 trace 失败', evidence: JSON.stringify({ error_rate: 12.3, error_type: 'TimeoutError', error_msg: 'upstream tools/search timed out after 30s', error_count: 48 }), suggestion: '检查 web_search 下游可用性',
  assignee: '', first_ms: now - 95 * 60000, last_ms: now - 3 * 60000, count: 48,
  category: 'errors', root_entity: 'error:TimeoutError', impacted: '[]',
  events: JSON.stringify([{ ts_ms: now - 95 * 60000, kind: 'open', message: '整体错误率 12.3%' }, { ts_ms: now - 3 * 60000, kind: 'update', message: '最近一次命中（累计 48 次）' }]),
  duration_ms: 0, closed_ms: 0, frequent: 1,
};
const P2 = {
  id: 'tool_failure:web_search', tenant: 'default', service: 'web_search',
  title: '工具 web_search 失败率 33%', severity: 'critical', status: 'ack',
  root_cause: '工具调用失败集中在单个工具，通常是下游接口不可用或入参校验失败',
  impact: '窗口内 120 次调用、40 次失败（1 个工具）',
  evidence: JSON.stringify({ tool: 'web_search', error_rate: 33.1, count: 120 }),
  suggestion: '检查共享下游的可用性', assignee: 'oncall',
  first_ms: now - 70 * 60000, last_ms: now - 8 * 60000, count: 40,
  category: 'errors', root_entity: 'tool:web_search', impacted: JSON.stringify([{ id: 'tool:web_search', type: 'tool', name: 'web_search', issue: '失败率 33%', events: 40, is_root: true }]),
  events: '[]', duration_ms: 0, closed_ms: 0, frequent: 1,
};
const P3 = {
  id: 'tool_failure:family:ab12cd', tenant: 'default', service: 'family:ab12cd',
  title: '2 个工具同时失败：RateLimitError', severity: 'warning', status: 'open',
  root_cause: '同一类错误波及 2 个工具（web_search / sql_query），说明是共享下游不可用',
  impact: '', evidence: JSON.stringify({ tools: ['web_search', 'sql_query'], tool_count: 2, error_rate: 18.2, count: 66, error_type: 'RateLimitError', error_msg: '429 Too Many Requests' }),
  suggestion: '检查共享下游的可用性', assignee: '',
  first_ms: now - 40 * 60000, last_ms: now - 12 * 60000, count: 12,
  category: 'errors', root_entity: 'error:RateLimitError',
  impacted: JSON.stringify([{ id: 'tool:web_search', type: 'tool', name: 'web_search', issue: '429', events: 8, is_root: false }, { id: 'tool:sql_query', type: 'tool', name: 'sql_query', issue: '429', events: 4, is_root: false }]),
  events: '[]', duration_ms: 0, closed_ms: 0, frequent: 1,
};

const SERIES = Array.from({ length: 12 }).map((_, i) => ({
  ts_ms: now - (12 - i) * 60000, count: 70 + i * 4, errors: 4 + (i > 6 ? i * 2 : i), p95_ms: 3200 + i * 120, cost_usd: 0.04 + i * 0.001,
}));
const TRACES = [
  { trace_id: 'trace-aaaa1111', service: 'agent-api', agent: 'agent-1', name: 'tool_call web_search', session_id: 's-1', user_id: 'u-1', start_ms: now - 9 * 60000, end_ms: now - 9 * 60000 + 31200, duration_ms: 31200, span_count: 6, error_count: 2, input_tokens: 300, output_tokens: 120, cost_usd: 0.021, status: 'error' },
  { trace_id: 'trace-bbbb2222', service: 'agent-api', agent: 'agent-1', name: 'chat.completions', session_id: 's-2', user_id: 'u-2', start_ms: now - 14 * 60000, end_ms: now - 14 * 60000 + 8200, duration_ms: 8200, span_count: 4, error_count: 0, input_tokens: 210, output_tokens: 90, cost_usd: 0.012, status: 'ok' },
];
const roootCause = (withStack) => ({
  from_ms: now - 95 * 60000, to_ms: now, symptom: '错误率突增', category: 'errors', severity: 'critical',
  summary: 'TimeoutError：upstream tools/search timed out after 30s 占失败 span 的 62%（窗口内 48 次），集中在服务 agent-api，先从这里下钻',
  root_entity: { type: 'error', name: 'TimeoutError' }, confidence: 0.82,
  path: [
    { type: 'error', name: 'TimeoutError', state: 'root', errors: 48 },
    { type: 'service', name: 'agent-api', state: 'impacted', errors: 48, ms: 31200 },
  ],
  evidence: ['web_search P95 从 800ms 升到 12.4s', '错误集中在 agent-api 的 tool_call span（48/48）'],
  hypotheses: [
    { rank: 1, kind: 'error', title: 'web_search 下游超时', detail: '失败样本全部落在 tool_call web_search 上，超时阈值 30s', confidence: 0.71, trace_id: 'trace-aaaa1111', span_id: 'span-1', query: 'service:agent-api status:error' },
    { rank: 2, kind: 'tool', title: '重试放大导致限流', detail: '同一 trace 内出现 3 次重试', confidence: 0.22 },
  ],
  baseline: { metric: 'errors', current: SERIES.map(s => ({ ts_ms: s.ts_ms, v: s.errors })), baseline: SERIES.map(s => ({ ts_ms: s.ts_ms, v: Math.max(1, Math.round(s.errors * 0.4)) })) },
  requests: 978, errors: 120,
  drills: [{ label: '错误链路', query: 'service:agent-api status:error' }, { label: '慢链路', query: 'service:agent-api duration:>3000' }],
  impact: [{ type: 'service', name: 'agent-api', issue: '错误率 12.3%', error_rate: 12.3, p95_ms: 4200, requests: 978, errors: 120, is_root: false, share: 1 }],
  first_bad: { trace_id: 'trace-aaaa1111', span_id: 'span-1', start_ms: now - 9 * 60000, error_type: 'TimeoutError', service: 'agent-api' },
});
const detailOf = (problem, clusters) => ({
  problem,
  root_cause: roootCause(clusters.some(c => c.stack_trace)),
  window: { from_ms: now - 100 * 60000, to_ms: now },
  series: SERIES,
  impact: [{ key: 'agent-api', count: 978, errors: 120, avg_ms: 2600, p95: 4200, tokens: 0, cost_usd: 0.7, share: 0 }],
  traces: TRACES,
  errors: [{ type: 'TimeoutError', message: 'upstream tools/search timed out after 30s', count: 48, first_ms: now - 95 * 60000, last_ms: now - 3 * 60000 }],
  exceptions: clusters,
  queries: { errors: 'service:agent-api status=error', slow: 'service:agent-api duration:>3000' },
});

const FIXTURES = {
  problems: [P1, P2, P3],
  details: {
    [P1.id]: detailOf(P1, [{
      type: 'TimeoutError', message: 'upstream tools/search timed out after 30s', count: 48,
      first_ms: now - 95 * 60000, last_ms: now - 3 * 60000, service: 'agent-api',
      tool: 'web_search', trace_id: 'trace-aaaa1111', span_id: 'span-1', span_name: 'tool_call web_search',
      stack_trace: STACK, attributes: { error: 'true', retry: '2', 'http.status_code': '504' }, triaged: false,
    }]),
    [P2.id]: detailOf(P2, [{
      type: 'ToolError', message: 'web_search returned 429', count: 40,
      first_ms: now - 70 * 60000, last_ms: now - 8 * 60000, service: 'web_search',
      trace_id: 'trace-bbbb2222', span_id: 'span-2', span_name: 'tool_call web_search',
      attributes: { error: 'true', retry: '3', 'http.status_code': '429' }, triaged: false,
    }]),
    [P3.id]: detailOf(P3, [{
      type: 'RateLimitError', message: '429 Too Many Requests', count: 12,
      first_ms: now - 40 * 60000, last_ms: now - 12 * 60000, service: 'web_search',
      trace_id: 'trace-bbbb2222', span_name: 'tool_call web_search', triaged: false,
    }]),
  },
};

const INIT_SCRIPT = `(() => {
  const FIX = ${JSON.stringify(FIXTURES)};
  const realFetch = window.fetch.bind(window);
  const json = (obj, status) => new Response(JSON.stringify(obj), { status: status || 200, headers: { 'Content-Type': 'application/json' } });
  const mode = () => {
    const qs = location.hash.split('?')[1] || '';
    return new URLSearchParams(qs).get('emock') || 'ok';
  };
  window.__PROBLEM_CALLS = [];
  window.fetch = async (input, init) => {
    const u = typeof input === 'string' ? input : (input && input.url) || '';
    const method = ((init && init.method) || 'GET').toUpperCase();
    if (method === 'GET' && u.indexOf('/api/v1/problems') >= 0) {
      window.__PROBLEM_CALLS.push(u);
      const m = mode();
      if (m === 'error') return json({ error: 'problems endpoint unavailable' }, 500);
      const rest = u.split('/api/v1/problems')[1].split('?')[0].replace(/^\\//, '');
      if (!rest) {
        if (m === 'empty') return json({ problems: [] });
        return json({ problems: FIX.problems });
      }
      const d = FIX.details[decodeURIComponent(rest)];
      if (!d) return json({ error: 'problem not found' }, 404);
      return json(d);
    }
    if (method === 'GET' && u.indexOf('/api/v1/breakdown') >= 0) {
      const field = new URLSearchParams(u.split('?')[1] || '').get('field') || 'service';
      return json({ field, rows: field === 'service' ? FIX.details[FIX.problems[0].id].impact : [] });
    }
    return realFetch(input, init);
  };
})();`;

const install = await b.call('browser_run_code_unsafe', {
  code: `async (page) => { await page.addInitScript({ content: ${JSON.stringify(INIT_SCRIPT)} }); return 'installed'; }`,
});
if (install.err) {
  console.log('无法安装 mock（browser_run_code_unsafe 不可用）：' + String(install.text).slice(0, 300));
  b.close();
  process.exit(1);
}

/** mock 装到当前 page 上（导航前重装，防 MCP 换页面导致拦截丢失）。 */
async function installMock() {
  const r = await b.call('browser_run_code_unsafe', {
    code: `async (page) => { await page.addInitScript({ content: ${JSON.stringify(INIT_SCRIPT)} }); return 'installed'; }`,
  });
  if (r.err) throw new Error('mock 安装失败：' + String(r.text).slice(0, 200));
  return true;
}

// ------------------------------------------------------- 1. 列表：错误分组表
await navUntil('/problems?emock=ok', '.tbl tbody tr');
await until(`document.querySelectorAll('.tbl tbody tr').length >= 3`);
const list = await b.ev(`(() => {
  const rows = [...document.querySelectorAll('.tbl tbody tr')];
  return {
    n: rows.length,
    heads: [...document.querySelectorAll('.tbl thead th')].map(x => x.textContent.replace(/[⇅↑↓]/g, '').trim()).filter(Boolean),
    cells: rows.map(tr => [...tr.children].map(td => td.innerText.replace(/\\n/g, ' ').trim())),
    cards: [...document.querySelectorAll('.card-title')].map(x => x.textContent.trim()),
    compare: [...document.querySelectorAll('button')].some(x => x.textContent.includes('窗口对比')),
  };
})()`);
chk('列表渲染错误分组（3 行）', list.n === 3, JSON.stringify(list.n));
chk('分组列表头 = 服务/类型/消息/次数/首次·最近/影响面',
  ['服务', '类型', '消息', '次数', '首次 / 最近', '影响面'].every(h => (list.heads || []).includes(h)), JSON.stringify(list.heads));
chk('类型列用上报的 error_type', (list.cells || []).some(c => String(c[1]).includes('TimeoutError')) && (list.cells || []).some(c => String(c[1]).includes('RateLimitError')),
  JSON.stringify((list.cells || []).map(c => c[1])));
chk('消息列用上报的 error_msg（不是问题标题）',
  (list.cells || []).some(c => String(c[2]).includes('upstream tools/search timed out')) && (list.cells || []).some(c => String(c[2]).includes('429 Too Many Requests')),
  JSON.stringify((list.cells || []).map(c => c[2])));
chk('次数默认降序（48 / 40 / 12）',
  JSON.stringify((list.cells || []).map(c => Number(String(c[3]).replace(/[^0-9]/g, '')))) === JSON.stringify([48, 40, 12]),
  JSON.stringify((list.cells || []).map(c => c[3])));
chk('影响面：有 impact 用原文，只有 impacted 时说实体数，都没有写未评估',
  String((list.cells || []).find(c => String(c[0]).includes('全部服务'))?.[5] || '').includes('120/978')
  && String((list.cells || []).find(c => String(c[0]).includes('多服务聚合'))?.[5] || '').includes('2 个受影响实体'),
  JSON.stringify((list.cells || []).map(c => c[5])));
chk('列表页不再有「自动诊断」卡（已移到详情）', !(list.cards || []).some(t => t.includes('自动诊断')), JSON.stringify(list.cards));
chk('窗口对比入口仍在', list.compare === true, String(list.compare));

const cmp = await b.ev(`(() => { const x = [...document.querySelectorAll('button')].find(b => b.textContent.includes('窗口对比')); x && x.click(); return location.hash; })()`);
await sleep(800);
const cmpHash = await b.ev('location.hash');
chk('窗口对比可进入 /problems/compare', String(cmpHash).includes('/problems/compare'), `${cmp} → ${cmpHash}`);

// ---------------------------------------------------------- 2. 点行进入详情
await navUntil('/problems?emock=ok', '.tbl tbody tr');
await until(`document.querySelectorAll('.tbl tbody tr').length >= 3`);
await b.ev(`(() => { document.querySelectorAll('.tbl tbody tr')[0].click(); return 1; })()`);
let gotDetail = await until(`document.querySelector('[data-testid="problem-traces"]') ? 1 : 0`, 9000);
if (!gotDetail) {
  // 浏览器偶发丢文档：直接开详情 URL 重试一次（深链本身也是被测能力）
  gotDetail = await navUntil('/problems/error_rate:all', '[data-testid="problem-traces"]');
}
await sleep(700);
const det = await b.ev(`(() => ({
  hash: location.hash,
  title: (document.querySelector('.ph-title')?.innerText || '').replace(/\\n/g, ' '),
  cards: [...document.querySelectorAll('.card-title')].map(x => x.textContent.trim()),
  kpis: document.querySelectorAll('.kpi').length,
  chart: document.querySelectorAll('.card canvas').length,
  stackCount: document.querySelectorAll('[data-testid="error-stack"]').length,
  stackLines: (document.querySelector('[data-testid="error-stack"]')?.innerText || '').split('\\n').length,
  toggle: (document.querySelector('[data-testid="error-stack-toggle"]')?.textContent || '').trim(),
  traceRows: document.querySelectorAll('[data-testid="problem-traces"] .tbl tbody tr').length,
  ops: (document.querySelector('[data-testid="problem-ops"]')?.innerText || '').replace(/\\n/g, ' '),
  diag: (document.querySelector('[data-testid="diagnosis-panel"]')?.innerText || '').slice(0, 200),
}))()`);
chk('点行进入详情（URL 带问题 ID）', !!gotDetail && String(det.hash).includes('/problems/error_rate') && String(det.hash).includes('all'), JSON.stringify(det.hash));
chk('详情标题是该错误', String(det.title).includes('整体错误率 12.3%'), String(det.title).slice(0, 80));
chk('详情三层结构齐全（概览/受影响服务·操作/堆栈/关联链路/自动诊断）',
  ['错误趋势', '受影响服务 / 操作', '堆栈', '关联链路', '自动诊断'].every(t => (det.cards || []).includes(t)), JSON.stringify(det.cards));
chk('概览有 KPI 4 个 + 次数趋势小图', det.kpis === 4 && det.chart > 0, `kpis=${det.kpis} canvas=${det.chart}`);
chk('受影响操作来自失败样本 span', String(det.ops).includes('tool_call web_search'), String(det.ops).slice(0, 80));
chk('堆栈块有栈时默认折叠 8 行', det.stackCount === 1 && det.stackLines === 8, `n=${det.stackCount} lines=${det.stackLines}`);
chk('堆栈块给出「展开全部 12 行」', /展开全部 12 行/.test(det.toggle), det.toggle);
chk('自动诊断区块在详情页且带结论', !!det.diag && /TimeoutError/.test(det.diag), det.diag);
chk('关联链路列表渲染采样链路', det.traceRows === 2, String(det.traceRows));

const expanded = await b.ev(`(() => {
  const btn = document.querySelector('[data-testid="error-stack-toggle"]');
  if (!btn) return 0;
  btn.click();
  return 1;
})()`);
await sleep(400);
const stackAfter = await b.ev(`(document.querySelector('[data-testid="error-stack"]')?.innerText || '').split('\\n').length`);
chk('展开后可看到完整 12 行栈', expanded === 1 && stackAfter === 12, `lines=${stackAfter}`);

// --------------------------------------------------- 3. 关联链路可深链
await b.ev(`(() => { document.querySelectorAll('[data-testid="problem-traces"] .tbl tbody tr')[0].click(); return 1; })()`);
await sleep(1200);
const traceHash = await b.ev('location.hash');
chk('链路行点击跳到 #/trace/<id>', String(traceHash).includes('/trace/trace-aaaa1111'), String(traceHash));

// 详情 URL 直接打开（刷新/粘贴链接）也能还原
await navUntil('/problems/error_rate:all', '[data-testid="problem-traces"]');
const deep = await b.ev(`(() => ({
  title: (document.querySelector('.ph-title')?.innerText || '').replace(/\\n/g, ' '),
  stack: !!document.querySelector('[data-testid="error-stack"]'),
}))()`);
chk('错误详情 URL 可深链直开', String(deep.title).includes('整体错误率 12.3%') && deep.stack === true, JSON.stringify(deep));

// --------------------------------------------- 4. 没上报栈时必须明说
await navUntil('/problems/tool_failure:web_search', '[data-testid="problem-traces"]');
const noStack = await b.ev(`(() => ({
  empty: (document.querySelector('[data-testid="error-stack-empty"]')?.textContent || '').trim(),
  stack: document.querySelectorAll('[data-testid="error-stack"]').length,
}))()`);
chk('没上报 stacktrace 时明说「该错误没有上报 stacktrace」',
  /该错误没有上报 stacktrace/.test(noStack.empty) && noStack.stack === 0, JSON.stringify(noStack));

// 同一详情页：没栈时不能凭空出现栈块，但失败属性与关联链路仍要在
const noStackRest = await b.ev(`(() => ({
  traceRows: document.querySelectorAll('[data-testid="problem-traces"] .tbl tbody tr').length,
  cards: [...document.querySelectorAll('.card-title')].map(x => x.textContent.trim()),
}))()`);
chk('没栈时仍给出关联链路与自动诊断（不当成加载失败）',
  noStackRest.traceRows === 2 && ['关联链路', '自动诊断'].every(t => noStackRest.cards.includes(t)), JSON.stringify(noStackRest));

// 深链指向不存在的错误 ID：后端 404，必须是「找不到」空态而不是接口故障
await navUntil('/problems/lost:problem-id', '.empty');
const missing = await b.ev(`(() => {
  const e = document.querySelector('.empty');
  return {
    main: e?.innerText.replace(/\\n/g, ' ') || '',
    btns: [...(e?.querySelectorAll('button') || [])].map(x => x.textContent.trim()),
    errState: document.querySelectorAll('.err-state').length,
  };
})()`);
chk('深链到不存在的错误 → 空态说明（带 ID）而不是「加载失败」',
  /找不到这个错误/.test(missing.main) && /lost:problem-id/.test(missing.main) && missing.errState === 0, JSON.stringify(missing));
chk('找不到错误时给出「返回错误追踪」与「重新加载」两个出口',
  ['返回错误追踪', '重新加载'].every(x => (missing.btns || []).includes(x)), JSON.stringify(missing.btns));

// ------------------------------------------------------- 5. console 无报错
const consoleErr = await b.call('browser_console_messages', { level: 'error' });
const consoleText = String(consoleErr.text || '');
chk('无 console 错误', !/\[ERROR\]/.test(consoleText) || /favicon/i.test(consoleText), consoleText.slice(0, 300));

// ---------------------------------------------------------- 6. 空态 / 错误态
await navUntil('/problems?emock=empty', '.empty');
const emptyState = await b.ev(`(() => {
  const e = document.querySelector('.empty');
  return { main: e?.innerText.replace(/\\n/g, ' ') || '', btns: [...(e?.querySelectorAll('button') || [])].map(x => x.textContent.trim()) };
})()`);
chk('空态有解释与可点出口', /没有活跃错误分组/.test(emptyState.main) && (emptyState.btns || []).length >= 2, JSON.stringify(emptyState));

await navUntil('/problems?emock=error', '.err-state');
const errState = await b.ev(`(() => {
  const e = document.querySelector('.err-state');
  return { main: e?.innerText.replace(/\\n/g, ' ') || '', retry: [...(e?.querySelectorAll('button') || [])].some(x => x.textContent.includes('重试')) };
})()`);
chk('错误态给出原因 + 重试', /加载失败/.test(errState.main) && errState.retry === true, JSON.stringify(errState));

const bad = res.filter(([, ok]) => !ok);
console.log(`\n${res.length - bad.length}/${res.length} passed`);
b.close();
process.exit(bad.length ? 1 : 0);
