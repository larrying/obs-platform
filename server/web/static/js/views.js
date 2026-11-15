// All page views. Data comes from the REST API; state lives in the URL.
import {
  el, card, kpi, table, badge, kindChip, num, ms, money, pct, timeShort, dateTime, ago,
  shortId, midId, drawerOpen, tabs, toast, stateNote, skeleton, chip, download, copy, heat, store, saveStore,
  byteSize, svg, jsonView,
} from './ui.js';
import { get, post, state, navigate, traceLink, addHistory } from './api.js';
import { openCopilot } from './copilot.js';
import { attachQueryAssist } from './searchbox.js';
import { lineChart, barChart, donut, histogram, durationHistogram, waterfall, kindColor, sparkline } from './charts.js';

// Title and context share one baseline: a description alone on its own row read
// like a stray paragraph. The sub wraps under the title only when it must.
const PAGE = (title, sub, ...actions) => el('div', { class: 'page-head' },
  el('div', { class: 'ph-main' },
    el('h1', {}, title),
    sub ? el('div', { class: 'ph-sub' }, sub) : null),
  el('div', { class: 'ph-actions row' }, ...actions.filter(Boolean)));

// Brush a chart to narrow the global window; the URL stays shareable.
function applyRange(t0, t1) {
  state.from = String(Math.round(t0));
  state.to = String(Math.round(t1));
  navigate(currentRouteForRange());
}
function currentRouteForRange() {
  const h = (location.hash || '#/overview').replace(/^#\//, '');
  return h.split('?')[0] || 'overview';
}

const rangeLabel = () => {
  if (/^\d+$/.test(state.from)) return '自定义时间段';
  return ({ '15m': '最近 15 分钟', '1h': '最近 1 小时', '3h': '最近 3 小时', '6h': '最近 6 小时', '24h': '最近 24 小时', '7d': '最近 7 天', '30d': '最近 30 天' })[state.from] || state.from;
};

// ---------------------------------------------------------------------------
// Explorer preferences (persisted like Datadog column config / saved views)
// ---------------------------------------------------------------------------
const BASE_EX = {
  limit: 50, mode: 'list', live: false,
  cols: ['time', 'service', 'session', 'model', 'duration', 'spans', 'tokens', 'cost', 'status'],
  groupBy: 'service', metric: 'count',
};
let ex = null;
let exPage = { offset: 0, order: 'start_ms', desc: true };
function ensureEx() {
  if (!ex) ex = { ...BASE_EX, ...store('explorer', {}) };
  return ex;
}
const saveEx = () => saveStore('explorer', ex);

const COLS = {
  time: { label: '时间', width: '92px', render: r => el('span', { class: 'mono dim' }, timeShort(r.start_ms)) },
  service: {
    label: '服务 / Agent',
    render: r => el('div', { class: 'svc-cell', title: `${r.service || '—'} / ${r.agent || '—'}` },
      el('b', {}, r.service || '—'),
      r.agent ? el('span', { class: 'svc-agent' }, r.agent) : null),
  },
  name: { label: '入口操作', render: r => el('div', { class: 'clip', title: r.name }, r.name || '—') },
  model: {
    label: '模型', render: r => el('div', { class: 'row', style: { gap: '4px' } },
      ...(r.models || []).slice(0, 2).map(m => el('span', { class: 'chip', style: { fontSize: '10.5px' } }, m))),
  },
  duration: { label: '耗时', align: 'right', sortable: true, sortKey: 'duration_ms', render: r => el('span', { class: 'mono' }, ms(r.duration_ms)) },
  spans: { label: 'Spans', align: 'right', sortable: true, sortKey: 'start_ms', render: r => num(r.span_count) },
  tokens: { label: 'Token', align: 'right', render: r => num((r.input_tokens || 0) + (r.output_tokens || 0)) },
  cost: { label: '成本', align: 'right', sortable: true, sortKey: 'cost_usd', render: r => el('span', { class: 'mono' }, money(r.cost_usd)) },
  status: { label: '状态', render: r => r.error_count > 0 ? badge('error') : badge('ok') },
  session: {
    label: '会话',
    render: r => el('span', { class: 'mono dim nowrap', title: r.session_id || '' }, midId(r.session_id, 12)),
  },
  user: { label: '用户', render: r => el('span', { class: 'dim' }, r.user_id || '—') },
};
const ALL_COLS = Object.keys(COLS);

// ---------------------------------------------------------------------------
// Query <-> chips
// ---------------------------------------------------------------------------
function splitQuery(q) {
  const out = []; let cur = ''; let quote = false;
  for (const ch of q || '') {
    if (ch === '"') { quote = !quote; cur += ch; continue; }
    if (ch === ' ' && !quote) { if (cur) out.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}
function setQuery(parts) {
  state.query = parts.filter(Boolean).join(' ');
  navigate('traces');
}
function removeTerm(term) {
  const parts = splitQuery(state.query);
  const i = parts.indexOf(term);
  if (i >= 0) parts.splice(i, 1);
  setQuery(parts);
}
function toggleExclude(term) {
  const parts = splitQuery(state.query);
  const neg = term.startsWith('-') ? term.slice(1) : '-' + term;
  const i = parts.indexOf(term);
  if (i >= 0) parts[i] = neg;
  else {
    const j = parts.indexOf(neg);
    if (j >= 0) parts.splice(j, 1);
    else parts.push(neg.startsWith('-') ? neg : neg);
  }
  setQuery(parts);
}
function addTerm(term, exclude) {
  const parts = splitQuery(state.query);
  const t = exclude ? (term.startsWith('-') ? term : '-' + term) : term;
  const inv = exclude ? (term.startsWith('-') ? term.slice(1) : term) : (term.startsWith('-') ? term.slice(1) : null);
  if (inv && parts.includes(inv)) parts.splice(parts.indexOf(inv), 1);
  if (!parts.includes(t)) parts.push(t);
  setQuery(parts);
}

// In-page query bar. Datadog-style: syntax highlight, inline clear, the run
// button next to the field, and an inline error instead of a silent empty list.
function queryBar() {
  const input = el('input', {
    id: 'query-input', class: 'query-input', value: state.query, spellcheck: 'false',
    autocomplete: 'off', autocapitalize: 'off', autocorrect: 'off', name: 'agentobs-query',
    placeholder: '输入筛选条件，例如 service:cs-agent status:error',
  });
  const hl = el('div', { class: 'qhl', 'aria-hidden': 'true' });
  const errBox = el('div', { class: 'qerr hidden' });

  const paint = () => {
    const parts = (input.value || '').split(/(\s+)/);
    hl.innerHTML = '';
    for (const part of parts) {
      if (/^\s+$/.test(part)) { hl.appendChild(document.createTextNode(part)); continue; }
      if (!part) continue;
      const neg = part.startsWith('-');
      const body = neg ? part.slice(1) : part;
      const ci = body.indexOf(':');
      const span = el('span', {});
      if (neg) span.appendChild(el('span', { class: 'tok-neg' }, '-'));
      if (ci > 0) {
        span.appendChild(el('span', { class: 'tok-field' }, body.slice(0, ci)));
        span.appendChild(el('span', { class: 'tok-colon' }, ':'));
        const v = body.slice(ci + 1);
        const opMatch = v.match(/^(>=|<=|>|<|=)/);
        if (opMatch) {
          span.appendChild(el('span', { class: 'tok-op' }, opMatch[1]));
          span.appendChild(el('span', { class: 'tok-val' }, v.slice(opMatch[1].length)));
        } else {
          span.appendChild(el('span', { class: 'tok-val' }, v));
        }
      } else {
        span.appendChild(el('span', { class: 'tok-val' }, body));
      }
      hl.appendChild(span);
    }
    hl.scrollLeft = input.scrollLeft;
  };

  attachQueryAssist(input, { from: state.from, to: state.to, onRun: () => run() });
  const showErr = (msg) => {
    errBox.textContent = msg;
    errBox.classList.toggle('hidden', !msg);
  };
  const KNOWN_FIELDS = ['service', 'agent', 'kind', 'model', 'tool', 'status', 'env', 'user', 'session', 'trace', 'duration', 'cost', 'tokens', 'prompt'];
  let forceOnce = false;
  const run = async () => {
    const q = input.value.trim();
    showErr('');
    const bad = q.split(/\s+/).map(t => t.replace(/^-/, ''))
      .filter(t => /^[a-zA-Z_]+:/.test(t))
      .map(t => t.split(':')[0])
      .find(f => !KNOWN_FIELDS.includes(f));
    if (bad && !forceOnce) {
      forceOnce = true;
      showErr(`未知字段「${bad}」：再按一次 Enter 按全文搜索，或改用 ${KNOWN_FIELDS.slice(0, 6).join(' / ')} …`);
      return;
    }
    forceOnce = false;
    state.query = q;
    addHistory(q);
    // Validate before navigating so a typo does not silently empty the table.
    try {
      await get('/api/v1/traces', { query: q, limit: 1 });
    } catch (e) {
      showErr('查询语法有误：' + (e.message || e));
      return;
    }
    navigate('traces');
  };
  input.addEventListener('input', paint);
  input.addEventListener('scroll', () => { hl.scrollLeft = input.scrollLeft; });
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); run(); return; }
    if (e.key === 'Escape' && !e.defaultPrevented) {
      if (input.value) { input.value = ''; paint(); showErr(''); }
      else { state.query = ''; navigate('traces'); }
    }
  });
  requestAnimationFrame(paint);

  const clear = el('button', {
    class: 'qclear' + (state.query ? '' : ' hidden'), title: '清空查询（Esc）',
    onclick: () => {
      input.value = ''; paint(); showErr('');
      clear.classList.add('hidden');
      state.query = ''; navigate('traces');
      input.focus();
    },
  }, '✕');
  input.addEventListener('input', () => clear.classList.toggle('hidden', !input.value));

  const wrap = el('div', { class: 'querybar' },
    el('span', { class: 'qb-icon', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' }),
    el('div', { class: 'querywrap' }, hl, input, clear),
    (() => {
      // An empty box has nothing to run: disable instead of a silent no-op.
      const b = el('button', { class: 'btn primary small qrun', onclick: run }, '查询');
      const sync = () => { b.disabled = !input.value.trim() && !state.query; };
      input.addEventListener('input', sync);
      requestAnimationFrame(sync);
      return b;
    })(),
    el('span', { class: 'qhint' },
      el('kbd', { title: '聚焦搜索框' }, '/'),
      el('kbd', { title: '执行查询' }, '⌘↵')));
  return el('div', { class: 'querybar-wrap' }, wrap, errBox);
}

function filterBar() {
  const parts = splitQuery(state.query);
  if (!parts.length) return null;
  const bar = el('div', { class: 'filter-bar' }, el('span', { class: 'sub' }, '筛选'));
  for (const p of parts) {
    const excluded = p.startsWith('-');
    const body = p.replace(/^-/, '');
    const c = el('span', { class: 'filter-chip' + (excluded ? ' excluded' : '') },
      el('span', { class: 'k', title: '点击编辑' }, body));
    c.addEventListener('click', (e) => { e.stopPropagation(); openChipEditor(c, body, excluded); });
    c.appendChild(el('button', {
      class: 'x', title: '移除',
      onclick: (e) => { e.stopPropagation(); removeTerm(p); },
    }, '✕'));
    bar.appendChild(c);
  }
  bar.appendChild(el('button', {
    class: 'btn ghost small', onclick: () => { state.query = ''; navigate('traces'); },
  }, '清空'));
  bar.appendChild(el('button', {
    class: 'btn ghost small', title: '在查询栏里继续输入',
    onclick: () => document.getElementById('query-input')?.focus(),
  }, '+ 添加条件'));
  return bar;
}

// Chip editor: change field value or switch include/exclude without retyping
// the whole query (Datadog lets you edit filters in place).
function openChipEditor(chipEl, body, excluded) {
  document.querySelectorAll('.chip-editor').forEach(x => x.remove());
  const idx = body.indexOf(':');
  const field = idx > 0 ? body.slice(0, idx) : '';
  const value = idx > 0 ? body.slice(idx + 1) : body;

  const opSel = el('select', {},
    el('option', { value: 'inc', selected: !excluded }, '包含'),
    el('option', { value: 'exc', selected: excluded }, '排除'));
  const valInput = el('input', { value, placeholder: '值，支持 * 通配' });
  const editor = el('div', { class: 'chip-editor' },
    field ? el('span', { class: 'chip', style: { marginRight: '6px' } }, field) : el('span', { class: 'sub' }, '全文'),
    opSel, valInput,
    el('button', {
      class: 'btn primary small',
      onclick: () => {
        const parts = splitQuery(state.query).filter(x => x.replace(/^-/, '') !== body);
        const term = (opSel.value === 'exc' ? '-' : '') + (field ? field + ':' : '') + valInput.value.trim();
        if (valInput.value.trim()) parts.push(term);
        editor.remove();
        setQuery(parts);
      },
    }, '应用'),
    el('button', {
      class: 'btn ghost small',
      onclick: () => {
        editor.remove();
        removeTerm(body.startsWith('-') ? body : (excluded ? '-' + body : body));
      },
    }, '删除'));

  chipEl.parentElement.appendChild(editor);
  setTimeout(() => { valInput.focus(); valInput.select(); }, 0);
  valInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') editor.querySelector('.btn.primary').click();
    if (e.key === 'Escape') editor.remove();
  });
}

const facetCache = { at: 0, map: {} };
async function facetValues(field) {
  if (Date.now() - facetCache.at > 30000) {
    try {
      const d = await get('/api/v1/facets', { from: state.from });
      facetCache.map = {};
      for (const f of d.facets || []) facetCache.map[f.field] = (f.items || []).map(i => i.value);
      facetCache.at = Date.now();
    } catch { /* ignore */ }
  }
  return facetCache.map[field] || [];
}

// ---------------------------------------------------------------------------
// Overview — Operational Insights + SLO (Datadog/Dynatrace parity)
// ---------------------------------------------------------------------------
export async function overview() {
  const [d, slo, meta] = await Promise.all([
    get('/api/v1/overview'),
    get('/api/v1/slo', { target: 99, from: state.from === '15m' ? '24h' : state.from }).catch(() => null),
    get('/api/v1/meta').catch(() => null),
  ]);
  const o = d.overview;
  const s = d.series || [];
  const pts = (f) => s.map(p => [p.ts_ms, f(p)]);
  const drill = (ts) => {
    const step = d.step_ms || 60000;
    navigate('traces', { from: String(ts - step / 2), to: String(ts + step / 2) });
  };
  if ((o.traces || 0) === 0 && (await isFreshInstall())) {
    const wrap0 = el('div');
    wrap0.appendChild(PAGE('服务健康', '还没有收到任何链路'));
    wrap0.appendChild(emptyDataCard('成功率、延迟、Token 与成本'));
    return wrap0;
  }
  const okRate = o.success_rate;
  const bad = okRate < 99;

  const wrap = el('div');
  wrap.appendChild(PAGE('服务健康', `${rangeLabel()} · ${state.env || '全部环境'}${meta && meta.rollup_lag_ms > 90000 ? ' · 聚合延迟 ' + Math.round(meta.rollup_lag_ms / 60000) + 'm' : ''}`,
    el('button', { class: 'btn', onclick: () => navigate('traces', { query: 'status:error' }) }, '查看错误链路'),
    el('button', { class: 'btn primary', onclick: () => navigate('traces') }, '在链路中下钻')));

  // ── Section 1: one hero metric + 4 supporting stats ──────────────────────
  wrap.appendChild(el('div', { class: 'section' },
    el('div', { class: 'hero-card' },
      el('div', { class: 'hero-main' + (bad ? ' bad' : '') },
        el('div', { class: 'lbl' }, '成功率（目标 99%）'),
        el('div', { class: 'big' }, pct(okRate, 1), el('small', {}, '/ 目标 99%')),
        el('div', { class: 'delta' }, `${num(o.traces)} 条链路 · ${num(o.errors)} 次失败 · 错误率 ${pct(o.error_rate)}`)),
      el('div', { class: 'stats' },
        el('div', { class: 'stat' }, el('div', { class: 'k' }, '请求量'), el('div', { class: 'v' }, num(o.traces)), el('div', { class: 'f' }, `${num(o.spans)} spans`)),
        el('div', { class: 'stat' }, el('div', { class: 'k' }, 'P95 延迟'), el('div', { class: 'v' }, ms(o.p95)), el('div', { class: 'f' }, `P50 ${ms(o.p50)} · P99 ${ms(o.p99)}`)),
        el('div', { class: 'stat' }, el('div', { class: 'k' }, 'Token'), el('div', { class: 'v' }, num(o.tokens)), el('div', { class: 'f' }, `${num(o.sessions)} 个会话`)),
        el('div', { class: 'stat' }, el('div', { class: 'k' }, '成本'), el('div', { class: 'v' }, money(o.cost_usd)), el('div', { class: 'f' }, `每任务 ${money(o.avg_cost)}`)))),
    card('请求量与错误', `${rangeLabel()} · spans / 分钟 · 点击数据点下钻到该时间窗`,
      lineChart({
        series: [
          { name: 'span 数', color: 'var(--chart-1)', points: pts(p => p.count), area: true },
          { name: '错误 span', color: 'var(--red)', points: pts(p => p.errors), area: false },
        ], unit: 'spans / min', onSelect: drill, onBrush: applyRange,
      }))));

  // ── Section 2: trends (2 charts, restrained palette) ────────────────────
  wrap.appendChild(el('div', { class: 'section' },
    el('div', { class: 'section-head' }, el('h2', {}, '趋势'), el('span', { class: 'hint' }, '点击数据点下钻到该时间窗')),
    el('div', { style: { display: 'grid', gridTemplateColumns: 'repeat(2,minmax(0,1fr))', gap: '14px' } },
      // 这张图画的是单条 span 的分位（metrics_1m），而页面顶部 KPI 是链路级
      // （trace_1m）。两者本来就不是一个口径，标题必须说清楚，否则演示时
      // “KPI 4.4s / 图例 420ms”看起来像 bug。
      card('Span 延迟分位', '单条 span 的 P50 / P95 / P99（ms）· 顶部 KPI 为链路级延迟',
        lineChart({
          series: [
            { name: 'P50', color: 'var(--chart-6)', points: pts(p => p.p50) },
            { name: 'P95', color: 'var(--chart-1)', points: pts(p => p.p95) },
            { name: 'P99', color: 'var(--red)', points: pts(p => p.p99) },
          ], yFmt: v => ms(v), unit: 'ms', onSelect: drill, onBrush: applyRange,
        })),
      card('Token 与成本', '输入+输出 token / USD',
        lineChart({
          series: [
            { name: 'token', color: 'var(--chart-1)', points: pts(p => p.tokens), area: true },
            { name: '成本', color: 'var(--chart-6)', points: pts(p => p.cost_usd) },
          ], unit: 'token（左）· USD（右）', onSelect: drill, onBrush: applyRange,
        })))));

  // ── Section 3: distribution & health ────────────────────────────────────
  wrap.appendChild(el('div', { class: 'section' },
    el('div', { class: 'section-head' }, el('h2', {}, '分布与健康'), el('span', { class: 'hint' }, '点击任意项下钻')),
    el('div', { class: 'grid3' },
      card('模型占比', '按 span 数 · 点击下钻', d.by_model?.length
        ? donut({ items: d.by_model.slice(0, 7).map(r => ({ label: r.key, value: r.count })), onClick: (it) => navigate('traces', { query: `model:${it.label}` }) })
        : stateNote('无模型数据')),
      card('SLO 与错误预算', slo ? `目标 ${slo.target}% · 窗口 ${rangeLabel()}` : '不可用', sloCard(slo)),
      card('工具健康度', '按调用次数 · 点击下钻', d.by_tool?.length
        ? barChart({
          horizontal: true, valueFmt: num,
          items: d.by_tool.slice(0, 8).map(r => ({
            label: r.key, value: r.count,
            color: r.errors / Math.max(1, r.count) > 0.2 ? 'var(--red)' : 'var(--accent)',
          })),
          onClick: (it) => navigate('traces', { query: `tool:${it.label}` }),
        }) : stateNote('无工具调用')))
    ));

  // ── Section 4: problems (only when present) ─────────────────────────────
  if ((d.problems || []).length) {
    wrap.appendChild(el('div', { class: 'section' },
      el('div', { class: 'section-head' },
        el('h2', {}, '活跃问题'), el('span', { class: 'hint' }, '自动诊断'),
        el('button', { class: 'btn ghost small right', onclick: () => navigate('problems') }, '全部 →')),
      problemsList(d.problems)));
  }
  return wrap;
}

// Platform home: capacity, cost allocation, storage, compliance.
export async function platformView() {
  const [pipe, storage, cost, ov, meta] = await Promise.all([
    get('/api/v1/platform/pipeline').catch(() => null),
    get('/api/v1/platform/storage').catch(() => null),
    get('/api/v1/platform/cost').catch(() => null),
    get('/api/v1/overview').catch(() => null),
    get('/api/v1/meta').catch(() => null),
  ]);
  const p = pipe?.pipeline || {};
  const c = pipe?.config || {};
  const totalRows = (storage?.tables || []).reduce((a, t) => a + (t.rows || 0), 0);
  const totalBytes = (storage?.tables || []).reduce((a, t) => a + (t.bytes || 0), 0);
  const s = ov?.series || [];

  const wrap = el('div');
  wrap.appendChild(PAGE('平台概览', `${rangeLabel()} · 容量、成本与合规`,
    el('button', { class: 'btn', onclick: () => navigate('pipeline') }, '接入管道'),
    el('button', { class: 'btn primary', onclick: () => navigate('cost') }, '成本分摊')));

  // hero: live ingest throughput + supporting pipeline stats
  wrap.appendChild(el('div', { class: 'section' },
    el('div', { class: 'hero-card' },
      el('div', { class: 'hero-main' },
        el('div', { class: 'lbl' }, '实时接入'),
        el('div', { class: 'big' }, num(p.ingest_qps), el('small', {}, 'span/s')),
        el('div', { class: 'delta' }, `已接收 ${num(p.accepted_spans)} · 丢弃 ${num(p.dropped_spans)} · 拒绝 ${num(p.rejected_spans)}`)),
      el('div', { class: 'stats' },
        el('div', { class: 'stat' }, el('div', { class: 'k' }, '队列深度'), el('div', { class: 'v' }, num(p.queue_depth)), el('div', { class: 'f' }, `容量 ${num((c.queue_size || 0) * (c.shards || 0))}`)),
        el('div', { class: 'stat' }, el('div', { class: 'k' }, 'Flush 延迟'), el('div', { class: 'v' }, ms(p.flush_latency_ms)), el('div', { class: 'f' }, `批量 ${num(c.batch_rows)} 行`)),
        el('div', { class: 'stat' }, el('div', { class: 'k' }, '存储行数'), el('div', { class: 'v' }, num(totalRows)), el('div', { class: 'f' }, `约 ${byteSize(totalBytes)}`)),
        el('div', { class: 'stat' }, el('div', { class: 'k' }, '窗口成本'), el('div', { class: 'v' }, money(cost?.total_cost_usd || 0)), el('div', { class: 'f' }, `${num(ov?.overview?.traces || 0)} 条链路`)))),
    card('吞吐与成本', '左：token / 分钟，右：USD / 分钟 · 拖拽框选可缩小时间范围',
      lineChart({
        series: [
          { name: 'token', color: 'var(--chart-1)', points: s.map(x => [x.ts_ms, x.tokens]), area: true },
          { name: '成本', color: 'var(--chart-3)', points: s.map(x => [x.ts_ms, x.cost_usd]), axis: 'right', area: false },
        ],
        height: 150, yFmt: v => num(v), onBrush: applyRange,
      }))));

  // cost allocation
  wrap.appendChild(el('div', { class: 'section' },
    el('div', { class: 'section-head' }, el('h2', {}, '成本分摊'), el('span', { class: 'hint' }, '按模型 / Agent / 租户')),
    el('div', { class: 'grid3' },
      card('按模型', 'USD', barChart({
        horizontal: true, valueFmt: money,
        items: (cost?.by_model || []).slice(0, 8).filter(r => r.cost_usd > 0).map(r => ({ label: r.key, value: r.cost_usd })),
        onClick: (it) => navigate('traces', { query: `model:${it.label}` }),
      })),
      card('按 Agent', 'USD', barChart({
        horizontal: true, valueFmt: money,
        items: (cost?.by_agent || []).filter(r => r.cost_usd > 0).map(r => ({ label: r.key, value: r.cost_usd })),
      })),
      card('按租户', 'USD', barChart({
        horizontal: true, valueFmt: money,
        items: (cost?.by_tenant || []).filter(r => r.cost_usd > 0).map(r => ({ label: r.key, value: r.cost_usd })),
      })))));

  // storage & compliance
  wrap.appendChild(el('div', { class: 'section' },
    el('div', { class: 'section-head' }, el('h2', {}, '存储与合规'), el('span', { class: 'hint' }, `元数据 ${meta?.retention?.metadata_days ?? '—'} 天 · 内容 ${meta?.retention?.content_days ?? '—'} 天`)),
    el('div', { class: 'grid3' },
      card('表统计', '行数与时间跨度', (storage?.tables || []).length
        ? table([
          { label: '表', render: r => el('b', {}, r.name) },
          { label: '行数', align: 'right', render: r => num(r.rows) },
          { label: '最新', render: r => r.newest_ms ? ago(r.newest_ms) : '—' },
        ], storage.tables) : stateNote('无存储信息')),
      card('运行时配置', '', el('div', { class: 'inset' }, el('dl', { class: 'kv' },
        ...[['角色', c.role], ['存储', c.storage], ['总线', c.bus], ['分片', c.shards],
        ['批大小', c.batch_rows], ['限流', c.rate_limit || '不限'], ['内容采样', (c.content_sampling || 0) + '%']]
          .map(([k, v]) => [el('dt', {}, k), el('dd', { class: 'mono' }, String(v))])))),
      card('合规', '', el('div', { class: 'sub', style: { lineHeight: '1.8' } },
        `元数据保留 ${meta?.retention?.metadata_days ?? '—'} 天，内容 ${meta?.retention?.content_days ?? '—'} 天`,
        el('br'), '采集端正则脱敏：邮箱 / 手机号 / 身份证 / 银行卡 / API Key / JWT',
        el('br'), '访问与导出写入审计日志')))));
  return wrap;
}

function sloCard(slo) {
  if (!slo) return stateNote('SLO 接口不可用');
  const left = Math.max(-100, Math.min(100, slo.budget_left_pct));
  const ok = slo.availability >= slo.target;
  const burn = slo.requests > 0 && slo.short_availability > 0 ? (slo.burn_rate || 0) : null;
  const avail = Math.max(0, Math.min(100, slo.availability || 0));
  return el('div', {},
    el('div', { class: 'row', style: { gap: '18px', marginBottom: '10px' } },
      el('div', {}, el('div', { class: 'sub' }, '可用性'),
        el('div', { class: 'slo-num ' + (ok ? 'ok' : 'bad') }, pct(slo.availability, 2),
          el('span', { class: 'slo-target' }, ` / 目标 ${slo.target}%`))),
      el('div', {}, el('div', { class: 'sub' }, '错误预算'),
        el('div', { class: 'slo-num ' + (left > 0 ? 'ok' : 'bad') },
          left > 0 ? `剩余 ${pct(left, 0)}` : `已耗尽 ${pct(Math.abs(left), 0)}`)),
      el('div', {}, el('div', { class: 'sub' }, '1h 燃尽率'),
        el('div', { class: 'slo-num ' + (burn != null && burn > 1 ? 'bad' : 'ok') },
          burn == null ? '—' : burn.toFixed(2) + 'x'))),
    // availability vs target: the tick marks where 99% sits, so "how far below"
    // is visible instead of being a number the reader has to compare in their head
    el('div', { class: 'slo-bar' },
      el('div', { class: 'slo-bar-fill ' + (ok ? '' : 'bad'), style: { width: avail + '%' } }),
      el('div', { class: 'slo-bar-target', style: { left: (slo.target || 99) + '%' }, title: `目标 ${slo.target}%` })),
    el('div', { class: 'sub', style: { marginTop: '8px' } },
      `${num(slo.requests)} 请求 · ${num(slo.errors)} 失败 · 预算允许 ${num(slo.allowed_bad)} 次失败`));
}

function problemsList(list) {
  if (!list || !list.length) return el('div', { class: 'empty' }, '当前没有检测到异常');
  return el('div', { style: { display: 'grid', gap: '8px' } }, ...list.map(p =>
    el('div', {
      class: 'pcard ' + p.severity, style: { padding: '9px 11px', cursor: 'pointer' },
      onclick: () => navigate('problems'),
    },
      el('div', { class: 't' }, badge(p.severity), p.title),
      el('div', { class: 'sub', style: { marginTop: '3px' } }, p.impact || p.root_cause),
    )));
}

// ---------------------------------------------------------------------------
// Traces explorer
// ---------------------------------------------------------------------------
// `refreshing` dims the table while a new page/filter loads. It used to be
// added here and removed only by render(), so pagination / LIVE / 分组分析
// (which call traces() directly) left #main grey and pointer-events:none
// forever. Now it is always cleared by swap() and has a safety timeout.
let refreshingTimer = null;
function markRefreshing() {
  const mainEl = document.getElementById('main');
  if (!mainEl || !mainEl.querySelector('.tbl')) return;
  mainEl.classList.add('refreshing');
  clearTimeout(refreshingTimer);
  refreshingTimer = setTimeout(clearRefreshing, 20000);
}
function clearRefreshing() {
  clearTimeout(refreshingTimer);
  document.getElementById('main')?.classList.remove('refreshing');
}

export async function traces() {
  ensureEx();
  markRefreshing();
  const params = new URLSearchParams((location.hash.split('?')[1] || ''));
  // Topic drill-down: the traces table has no prompt text, so "话题" navigates
  // with the exact trace ids of the cluster instead of a free-text search.
  const ids = (params.get('ids') || '').split(',').filter(Boolean);
  const topic = params.get('topic') || '';
  // Three sub-views share this route. Before, they were hidden toggles: the
  // menu never showed which one was active and the only way back was clicking
  // the same item again. Now the active item is marked and a visible "返回列表"
  // button appears.
  const errView = params.get('errors') === '1';
  const hotView = params.get('hotspots') === '1';
  const analyzeView = ex.mode === 'analyze';
  const subView = analyzeView ? '分组分析' : errView ? '错误聚类' : hotView ? '热点' : '';
  const backToList = () => {
    ex.mode = 'list'; saveEx();
    navigate('traces', { errors: '', hotspots: '' });
  };
  const wrap = el('div');
  wrap.appendChild(PAGE('链路', `${rangeLabel()}${state.env ? ' · ' + state.env : ''}${state.query ? ' · ' + state.query : ''}${topic ? ' · 话题：' + topic : ''}${subView ? ' · ' + subView : ''}`,
    subView ? el('button', { class: 'btn primary', onclick: backToList }, '← 返回列表') : null,
    liveButton(),
    menuButton('分析', [
      {
        label: analyzeView ? '分组分析（当前）' : '分组分析', hint: '窗口 vs 基线归因', on: analyzeView,
        onClick: () => {
          if (analyzeView) { backToList(); return; }
          ex.mode = 'analyze'; saveEx();
          navigate('traces', { errors: '', hotspots: '' });
        },
      },
      {
        label: errView ? '错误聚类（当前）' : '错误聚类', hint: '按类型聚合失败', on: errView,
        onClick: () => {
          if (errView) { backToList(); return; }
          ex.mode = 'list'; saveEx();
          navigate('traces', { errors: '1', hotspots: '' });
        },
      },
      {
        label: hotView ? '热点（当前）' : '热点', hint: 'self-time 排名', on: hotView,
        onClick: () => {
          if (hotView) { backToList(); return; }
          ex.mode = 'list'; saveEx();
          navigate('traces', { hotspots: '1', errors: '' });
        },
      },
    ], { title: '分析工具' }),
    menuButton('视图', [
      { label: '列设置', hint: '选择显示的列', onClick: () => columnsButton().click() },
      { label: '保存的视图', hint: '保存/加载筛选组合', onClick: () => savedViewsButton().click() },
    ], { title: '显示与视图' }),
    el('a', { class: 'btn', href: `/api/v1/export/traces.csv?${new URLSearchParams({ ...state, limit: 5000 }).toString()}`, onclick: () => toast('导出中（已记审计）') }, '导出 CSV'),
  ));
  wrap.appendChild(queryBar());
  if (ids.length) {
    wrap.appendChild(el('div', { class: 'filter-bar' },
      el('span', { class: 'sub' }, '来自话题聚类'),
      el('span', { class: 'filter-chip' }, `话题：${topic || '未命名'} · ${ids.length} 条链路`,
        el('button', { class: 'x', title: '清除', onclick: () => navigate('traces') }, '×'))));
  }
  const fb = filterBar();
  if (fb) wrap.appendChild(fb);
  wrap.appendChild(el('div', { class: 'filter-bar' },
    el('span', { class: 'sub' }, '快捷'),
    ...[['错误', 'status:error'], ['慢请求 >3s', 'duration:>3000'],
      ['工具错误', 'kind:tool status:error'], ['高成本', '@cost:>=0.01']].map(([label, q]) =>
      el('button', { class: 'btn ghost small', title: q, onclick: () => { state.query = q; navigate('traces'); } }, label))));

  if (ex.mode === 'analyze') {
    wrap.appendChild(await analyzePanel());
    return wrap;
  }
  if ((await isFreshInstall())) {
    wrap.appendChild(emptyDataCard('链路列表、延迟分布与维度筛选'));
    return wrap;
  }

  // The table is the page: fetch it first and never block on the side panels.
  const list = await get('/api/v1/traces', {
    limit: ex.limit, offset: exPage.offset, order: exPage.order, desc: exPage.desc ? 1 : 0,
    // Topic drill-down: the id set *is* the filter, so a leftover query from a
    // previous visit must not narrow it to nothing.
    ...(ids.length
      ? { trace_ids: ids.slice(0, 200).join(',') }
      : (state.query ? { query: state.query } : {})),
  });
  // Side panels are best-effort: a slow facet query must not block the table.
  const withTimeout = (p, ms) => Promise.race([p, new Promise(r => setTimeout(() => r(null), ms))]);
  // Empty result: show one clear state instead of an empty chart + empty table
  // + a second "no data" row (three messages for one situation).
  if (!(list.traces || []).length) {
    const q = state.query.trim();
    wrap.appendChild(el('div', { class: 'card trace-empty-card' },
      el('div', { class: 'te-icon' }, '∅'),
      el('div', { class: 'te-title' }, q ? '没有匹配的链路' : '当前时间窗没有链路'),
      q ? el('div', { class: 'te-q mono' }, q) : null,
      el('div', { class: 'te-hint' }, q
        ? '可能的原因：条件太严、时间窗太短、或字段值写错了'
        : '试着扩大时间范围，或确认数据是否已接入'),
      el('div', { class: 'te-actions' },
        q ? el('button', {
          class: 'btn primary small',
          onclick: () => { state.query = ''; navigate('traces'); },
        }, '清空筛选') : null,
        el('button', {
          class: 'btn small',
          onclick: () => { state.from = '24h'; state.to = ''; navigate('traces'); },
        }, '扩大到 24 小时'),
        el('button', {
          class: 'btn small',
          onclick: () => { state.query = ''; state.from = '3h'; state.to = ''; navigate('traces'); },
        }, '查看全部'))));
    return wrap;
  }

  // The histogram must describe the same rows as the table: a topic drill-down
  // used to show 107 results but a histogram computed over everything.
  const dist = await withTimeout(
    get('/api/v1/traces/distribution', {
      ...(state.query && !ids.length ? { query: state.query } : {}),
      ...(ids.length ? { trace_ids: ids.slice(0, 200).join(',') } : {}),
    }).catch(() => null), 3000);

  // The sidebar is filled asynchronously: waiting for /facets (up to 3s for
  // duration/cost filters) made every filter change feel stuck.
  const facetHost = el('div', { class: 'facets', id: 'facet-host' },
    el('div', { class: 'sub', style: { padding: '10px' } }, '维度加载中…'));
  const facetPanel = facetHost;
  get('/api/v1/facets', { query: state.query, level: 'traces' })
    .then(f => facetHost.replaceChildren(...facetsPanel((f && f.facets) || []).childNodes))
    .catch(() => facetHost.replaceChildren(el('div', { class: 'sub', style: { padding: '10px' } }, '维度加载失败')));
  const main = el('div');

  // Latency distribution: brush to narrow by duration (Datadog trace explorer).
  // Skip the card entirely when the distribution is missing/empty: it used to
  // render as a blank box above the table.
  const distBuckets = (dist && dist.buckets) || [];
  if (distBuckets.some(b => (b.count || 0) > 0)) main.appendChild(el('div', { class: 'card', style: { padding: '8px 12px 4px', marginBottom: '10px' } },
    durationHistogram({
      buckets: distBuckets,
      onSelect: (fromMs, toMs) => {
        const q = `duration:>=${Math.round(fromMs)} duration:<${Math.round(toMs)}`;
        state.query = state.query ? `${state.query} ${q}` : q;
        navigate('traces');
      },
    })));
  if (params.get('analyze') === '1') {
    main.appendChild(analyzePanel(state.from, state.to));
  }
  if (params.get('errors') === '1') {
    main.appendChild(errorGroupsCard());
  }
  if (params.get('hotspots') === '1') {
    main.appendChild(hotspotsPanel());
  }
  if (/^\d+$/.test(state.from)) {
    main.appendChild(el('div', { class: 'sub', style: { margin: '4px 0 8px' } },
      el('button', { class: 'btn ghost small', onclick: () => navigate('traces', { from: '3h', to: '' }) }, '↺ 退出时间缩放')));
  }

  const total = list.total || 0;
  const pageNo = Math.floor(exPage.offset / Math.max(1, ex.limit)) + 1;
  const pages = Math.max(1, Math.ceil(total / Math.max(1, ex.limit)));
  const gotoPage = (n) => {
    exPage.offset = Math.max(0, Math.min(pages - 1, n - 1)) * ex.limit;
    reloadTraces();
  };
  main.appendChild(el('div', { class: 'toolbar' },
    el('span', { class: 'sub' }, `${num(total)} 条结果${ex.live ? ' · LIVE' : ''}`),
    el('div', { class: 'right row' },
      // Paging was keyboard-only: 86k results but no visible way to move.
      el('div', { class: 'pager' },
        el('button', { class: 'btn ghost small', disabled: pageNo <= 1, onclick: () => gotoPage(pageNo - 1) }, '← 上一页'),
        el('span', { class: 'sub mono' }, `${pageNo} / ${pages}`),
        el('button', { class: 'btn ghost small', disabled: pageNo >= pages, onclick: () => gotoPage(pageNo + 1) }, '下一页 →')),
      el('select', {
        onchange: (e) => { ex.limit = +e.target.value; exPage.offset = 0; saveEx(); reloadTraces(); },
      }, ...[25, 50, 100, 200].map(n => el('option', { value: n, selected: ex.limit === n }, `${n} 行/页`))),
      el('button', { class: 'btn', onclick: () => { exPage.offset = 0; reloadTraces(); } }, '刷新'))));

  const COLW = {
    time: '96px', service: '230px', session: '150px', model: '130px',
    duration: '90px', spans: '70px', tokens: '90px', cost: '90px', status: '90px', user: '110px',
  };
  // Responsive column set: at 1280 the 9 default columns overflowed the card and
  // the last ones were simply clipped (unreachable). Drop low-priority columns
  // until the rest fits; the user can still pin them via 视图 → 列设置.
  const OPTIONAL = ['cost', 'tokens', 'model', 'session', 'user'];
  const availW = () => {
    const main = document.getElementById('main');
    const w = (main && main.clientWidth) || window.innerWidth;
    return w - (main && main.querySelector('.facets') ? 236 : 0) - 24;
  };
  const widthOf = (keys) => keys.reduce((a, k) => a + (parseInt(COLW[k]) || 140) + 20, 0);
  let shownCols = ex.cols.slice();
  for (const drop of OPTIONAL) {
    if (widthOf(shownCols) <= availW()) break;
    const i = shownCols.indexOf(drop);
    if (i >= 0) shownCols.splice(i, 1);
  }
  const cols = shownCols.map(k => ({ ...COLS[k], key: k, width: COLW[k] }));
  const rows = list.traces || [];
  const selected = new Set();
  let focusIdx = -1; // nothing highlighted until the user moves or clicks a row

  const bulk = el('div', { class: 'toolbar', style: { display: 'none' } },
    el('span', { class: 'chip', id: 'selcount' }, '已选 0'),
    el('button', { class: 'btn ghost small', onclick: () => { copy([...selected].join('\n'), '已复制 trace id'); } }, '复制 ID'),
    el('button', {
      class: 'btn ghost small', onclick: () => {
        const head = 'trace_id,start_ms,service,agent,name,duration_ms,tokens,cost_usd,status\n';
        const body = rows.filter(r => selected.has(r.trace_id)).map(r =>
          [r.trace_id, r.start_ms, r.service, r.agent, r.name, r.duration_ms,
           (r.input_tokens || 0) + (r.output_tokens || 0), r.cost_usd.toFixed(6), r.status].join(',')).join('\n');
        download('selected-traces.csv', head + body);
      },
    }, '导出所选'),
    el('button', { class: 'btn ghost small', onclick: () => { selected.clear(); syncSel(); } }, '清除'));

  const tableCard = el('div', { class: 'card tight', tabindex: '0' });
  // No per-row action buttons: the row click opens the preview and the service
  // cell filters (50 rows x 3 buttons was pure noise).
  const colsWithActions = cols;

  tableCard.appendChild(table(colsWithActions, rows, (r) => openTracePeek(r.trace_id), {
    sort: {
      by: exPage.order, dir: exPage.desc || exPage.order === 'start_ms' ? 'desc' : 'asc',
      onSort: (k) => {
        const key = COLS[k]?.sortKey || 'start_ms';
        if (exPage.order === key) exPage.desc = !exPage.desc;
        else { exPage.order = key; exPage.desc = true; }
        exPage.offset = 0;
        reloadTraces();
      },
    },
  }));

  // Delegated selection: independent of the row's own click handler, so the
  // highlighted row is always the one the user opened.
  tableCard.addEventListener('click', (e) => {
    const tr = e.target.closest && e.target.closest('tbody tr');
    if (!tr || !tableCard.contains(tr)) return;
    const trs = [...tableCard.querySelectorAll('tbody tr')];
    const idx = trs.indexOf(tr);
    if (idx < 0) return;
    focusIdx = idx;
    trs.forEach((x, i) => x.classList.toggle('kb-focus', i === idx));
  });

  const syncSel = () => {
    const trs = tableCard.querySelectorAll('tbody tr');
    trs.forEach((tr, i) => {
      const r = rows[i];
      tr.classList.toggle('kb-focus', i === focusIdx);
      tr.classList.toggle('selected', r && selected.has(r.trace_id));
    });
    const n = selected.size;
    bulk.style.display = n ? 'flex' : 'none';
    const c = document.getElementById('selcount');
    if (c) c.textContent = `已选 ${n}`;
  };
  const focusRow = (i) => {
    if (!rows.length) return;
    focusIdx = Math.max(0, Math.min(rows.length - 1, i));
    syncSel();
    tableCard.querySelectorAll('tbody tr')[focusIdx]?.scrollIntoView({ block: 'nearest' });
  };

  tableCard.addEventListener('keydown', (e) => {
    if (e.target.tagName === 'INPUT') return;
    if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); focusRow(focusIdx + 1); }
    else if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); focusRow(focusIdx - 1); }
    else if (e.key === 'Enter') { const r = rows[focusIdx]; if (r) openTracePeek(r.trace_id); }
    else if (e.key === 'x') {
      const r = rows[focusIdx];
      if (r) { if (selected.has(r.trace_id)) selected.delete(r.trace_id); else selected.add(r.trace_id); syncSel(); }
    } else if (e.key === 'a') { rows.forEach(r => selected.add(r.trace_id)); syncSel(); }
    else if (e.key === 'Escape') { selected.clear(); syncSel(); }
  });
  tableCard.addEventListener('click', () => tableCard.focus());
  setTimeout(syncSel, 0);

  main.appendChild(bulk);
  main.appendChild(tableCard);

  main.appendChild(el('div', { class: 'sub', style: { marginTop: '6px' } },
    '快捷键：j/k 移动 · Enter 打开 · x 选择 · a 全选 · Esc 清除'));  // Below ~1180px the facet column would stack above the table and push it off
  // the first screen; collapse it into a drawer instead.
  if (window.innerWidth < 1180) {
    wrap.appendChild(el('div', { class: 'filter-bar' },
      el('button', {
        class: 'btn small',
        onclick: () => { drawerOpen('筛选维度', facetPanel); facetPanel.classList.add('in-drawer'); },
      }, '筛选'),
      el('span', { class: 'sub' }, '按服务 / 模型 / 工具 / 状态过滤')));
    wrap.appendChild(main);
  } else {
    wrap.appendChild(el('div', { class: 'explorer' }, facetPanel, main));
  }
  if (ex.live) startLive(main, cols);
  return wrap;
}

function swap(node) {
  const main = document.getElementById('main');
  main.innerHTML = '';
  main.appendChild(node);
  clearRefreshing();
}

// Re-render the explorer in place (pagination / LIVE / mode switch). A failed
// request must never leave the page dimmed: clear the state and tell the user.
function reloadTraces() {
  return traces().then(swap).catch((e) => {
    clearRefreshing();
    toast('加载失败：' + (e && e.message ? e.message : e));
  });
}

let liveTimer = null;
function startLive(main, cols) {
  clearInterval(liveTimer);
  const tbody = main.querySelector('tbody');
  if (!tbody) return;
  liveTimer = setInterval(async () => {
    if (document.hidden || !ex.live) return;
    try {
      const d = await get('/api/v1/traces', { from: '5m', limit: ex.limit, order: 'start_ms', desc: 1 });
      const rows = d.traces || [];
      tbody.innerHTML = '';
      const fresh = table(cols, rows, (r) => openTracePeek(r.trace_id));
      const freshBody = fresh.querySelector('tbody');
      if (freshBody) tbody.innerHTML = freshBody.innerHTML;
      tbody.querySelectorAll('tr').forEach((tr, i) => tr.addEventListener('click', () => rows[i] && openTracePeek(rows[i].trace_id)));
    } catch { /* keep last state */ }
  }, 3000);
}


// Dropdown menu button: keeps toolbars to a few controls instead of a row of
// equally-weighted buttons (Datadog-style "Analysis ▾").
function menuButton(label, items, { title = '' } = {}) {
  const wrap = el('div', { class: 'menu-wrap' });
  const panel = el('div', { class: 'menu-pop' });
  let open = false;
  const close = () => { open = false; wrap.classList.remove('open'); };
  const toggle = () => {
    open = !open;
    wrap.classList.toggle('open', open);
    if (open) {
      panel.innerHTML = '';
      for (const it of items) {
        panel.appendChild(el('button', {
          class: 'menu-item' + (it.on ? ' on' : ''),
          onclick: () => { close(); it.onClick(); },
        }, el('span', {}, it.label), it.hint ? el('span', { class: 'sub' }, it.hint) : null));
      }
    }
  };
  wrap.appendChild(el('button', { class: 'btn', title, onclick: toggle }, label + ' ▾'));
  wrap.appendChild(panel);
  document.addEventListener('click', (e) => { if (open && !wrap.contains(e.target)) close(); });
  return wrap;
}

function liveButton() {
  return el('button', {
    class: 'btn' + (ex.live ? ' primary' : ''), title: '每 3 秒拉取最近 5 分钟的链路',
    onclick: () => { ex.live = !ex.live; saveEx(); reloadTraces(); },
  }, ex.live ? '● LIVE' : '○ LIVE');
}

function modeButton() {
  return el('button', {
    class: 'btn', title: '列表 / 分组分析 (Top List)',
    onclick: () => { ex.mode = ex.mode === 'list' ? 'analyze' : 'list'; saveEx(); reloadTraces(); },
  }, ex.mode === 'list' ? '分组分析' : '返回列表');
}

function columnsButton() {
  return el('button', {
    class: 'btn', title: '选择要显示的列',
    onclick: () => {
      const box = el('div', { class: 'col-picker' }, ...ALL_COLS.map(k =>
        el('label', {},
          el('input', {
            type: 'checkbox', checked: ex.cols.includes(k),
            onchange: (e) => {
              if (e.target.checked) ex.cols.push(k);
              else if (ex.cols.length > 2) ex.cols = ex.cols.filter(x => x !== k);
              saveEx();
              reloadTraces();
            },
          }), COLS[k].label)));
      drawerOpen('显示列', el('div', { class: 'sub', style: { marginBottom: '8px' } }, '选择后自动保存到本机。'), box);
    },
  }, '列');
}

function savedViewsButton() {
  const views = store('views', []);
  return el('button', {
    class: 'btn', title: '保存/加载视图',
    onclick: () => {
      const list = el('div', {});
      if (!views.length) list.appendChild(stateNote('还没有保存的视图。设置好筛选和时间范围后点「保存当前视图」。'));
      for (const v of views) {
        list.appendChild(el('div', { class: 'row', style: { padding: '6px 0', borderBottom: '1px solid var(--border-soft)' } },
          el('button', {
            class: 'btn ghost', onclick: () => {
              state.query = v.query || ''; state.from = v.from || '3h'; state.to = v.to || '';
              drawerCloseWidget(); navigate('traces');
            },
          }, v.name),
          el('span', { class: 'sub right' }, `${v.from || ''} ${v.query || ''}`),
          el('button', {
            class: 'btn ghost small', onclick: (e) => {
              e.stopPropagation();
              saveStore('views', views.filter(x => x.name !== v.name));
              drawerCloseWidget(); toast('已删除');
            },
          }, '✕')));
      }
      drawerOpen('保存的视图',
        el('div', { class: 'row', style: { marginBottom: '10px' } },
          el('input', { id: 'view-name', class: 'search', placeholder: '视图名称，例如「退款失败」' }),
          el('button', {
            class: 'btn primary', onclick: () => {
              const name = document.getElementById('view-name').value.trim();
              if (!name) return toast('请输入名称');
              const next = [...views.filter(v => v.name !== name), { name, query: state.query, from: state.from, to: state.to }];
              saveStore('views', next);
              refreshDrawerViews(); toast('已保存');
            },
          }, '保存当前视图')),
        list);
    },
  }, '视图');
}
function drawerCloseWidget() { import('./ui.js').then(m => m.drawerClose()); }
function refreshDrawerViews() { document.getElementById('drawer').classList.add('hidden'); }

function facetsPanel(facets) {
  const panel = el('div', { class: 'card facets tight', style: { padding: '4px 12px' } });
  const search = el('input', { class: 'search', style: { width: '100%', margin: '8px 0' }, placeholder: '搜索维度值…' });
  panel.appendChild(search);

  const body = el('div', {});
  const render = (q) => {
    body.innerHTML = '';
    for (const f of facets) {
      const items = f.items.filter(it => it.value !== '(none)' && it.value !== '(unknown)'
        && (!q || it.value.toLowerCase().includes(q)));
      if (!items.length) continue;
      const box = el('div', { class: 'facet' },
        el('h4', {}, facetLabel(f.field),
          el('span', { class: 'facet-unit', title: f.level === 'spans' ? '按 span 计数（点击后按链路过滤）' : '按链路计数' },
            f.level === 'spans' ? 'span' : '链路')));
      const outliers = items.filter(i => i.outlier);
      if (outliers.length) {
        const sec = el('div', { class: 'facet-outliers' },
          el('div', { class: 'oh', title: '错误率显著高于其他取值的维度值（可能是根因所在）' },
            'OUTLIERS', el('span', { class: 'oh-hint' }, '错误率偏高')));
        outliers.slice(0, 3).forEach(it => sec.appendChild(facetItem(f.field, it)));
        box.appendChild(sec);
      }
      const rest = items.filter(i => !i.outlier).slice(0, 8);
      rest.forEach(it => box.appendChild(facetItem(f.field, it)));
      if (items.length > rest.length + outliers.length) {
        box.appendChild(el('div', {
          class: 'item more', onclick: () => {
            rest.forEach(r => r._shown = true);
            box.innerHTML = '';
            box.appendChild(el('h4', {}, facetLabel(f.field)));
            items.forEach(it => box.appendChild(facetItem(f.field, it)));
          },
        }, `+${items.length - rest.length - outliers.length} 更多`));
      }
      body.appendChild(box);
    }
  };
  search.addEventListener('input', () => render(search.value.trim().toLowerCase()));
  panel.appendChild(body);
  render('');
  return panel;
}

function facetItem(field, it) {
  const term = `${field}:${it.value}`;
  const on = state.query.includes(term);
  const item = el('div', {
    class: 'item' + (on ? ' on' : '') + (it.outlier ? ' outlier' : ''),
    title: `${term} · 点击包含 / Alt+点击排除`,
  },
    el('span', { class: 'clip' }, it.value),
    (it.rate >= 1 && it.rate < 99.5) ? el('span', { class: 'rate', title: `错误率 ${pct(it.rate)}` }, pct(it.rate, 0)) : null,
    el('span', { class: 'cnt' }, num(it.count)));
  item.addEventListener('click', (e) => addTerm(term, e.altKey || e.shiftKey));
  return item;
}

const facetLabel = (f) => ({
  status: '状态', kind: 'span 类型', model: '模型', tool: '工具', service: '服务',
  env: '环境', agent: 'Agent', provider: '模型供应商',
}[f] || f);

// "Analyze this window": compares against the previous window and ranks the
// dimensions that explain the change (Datadog Analyze / Dynatrace MDA).
function analyzePanel(fromStr, toStr) {
  const box = el('div', { class: 'card', style: { marginBottom: '12px' } },
    el('div', { class: 'card-head' },
      el('div', {}, el('h2', {}, '归因分析'), el('div', { class: 'sub' }, '当前窗口 vs 上一等长窗口')),
      el('button', { class: 'btn ghost small', onclick: () => navigate('traces', { analyze: '' }) }, '收起')));
  const body = el('div', {}, skeleton('rows', 4));
  box.appendChild(body);

  get('/api/v1/analyze', { from: fromStr, to: toStr }).then((d) => {
    body.innerHTML = '';
    const cur = d.current || {}, prev = d.previous || {};
    const baseOk = (prev.traces || 0) >= 5; // too few baseline samples = no signal
    const dErr = (cur.error_rate || 0) - (prev.error_rate || 0);
    const dP95 = (cur.p95 || 0) - (prev.p95 || 0);
    const dCost = (cur.cost_usd || 0) - (prev.cost_usd || 0);
    const foot = (txt) => baseOk ? txt : '上一周期样本不足';
    body.appendChild(el('div', { class: 'kpi-row', style: { marginBottom: '12px' } },
      kpi({ label: '错误率', value: pct(cur.error_rate || 0), foot: foot(`${dErr >= 0 ? '+' : ''}${dErr.toFixed(1)}pp vs 上周期`), tone: baseOk && dErr > 0 ? 'warn' : '' }),
      kpi({ label: 'P95 延迟', value: ms(cur.p95 || 0), foot: foot(`${dP95 >= 0 ? '+' : ''}${ms(Math.abs(dP95))} vs 上周期`), tone: baseOk && dP95 > 0 ? 'warn' : '' }),
      kpi({ label: '成本', value: money(cur.cost_usd || 0), foot: foot(`${dCost >= 0 ? '+' : ''}${money(Math.abs(dCost))} vs 上周期`) }),
      kpi({ label: '请求', value: num(cur.traces || 0), foot: baseOk ? `${((cur.traces / prev.traces - 1) * 100).toFixed(0)}% vs 上周期` : '上一周期样本不足' })));

    const sugg = d.suggestions || [];
    if (sugg.length) {
      body.appendChild(el('div', { class: 'filter-bar' },
        el('span', { class: 'sub' }, '建议下钻'),
        ...sugg.slice(0, 5).map(x => el('button', {
          class: 'btn small', title: x.reason,
          onclick: () => navigate('traces', { query: (state.query ? state.query + ' ' : '') + x.filter }),
        }, `只看 ${x.filter}`))));
    }

    for (const dim of d.dims || []) {
      const rows = (dim.rows || []).filter(r => r.count > 0 || r.base_count > 0).slice(0, 5);
      if (!rows.length) continue;
      const maxImpact = Math.max(...rows.map(r => r.impact), 1);
      body.appendChild(el('div', { style: { marginTop: '10px' } },
        el('div', { class: 'sub', style: { marginBottom: '4px' } }, `按 ${facetLabel(dim.field)} 归因`),
        table([
          { label: '取值', render: r => el('b', {}, r.key) },
          {
            label: '影响', render: r => el('div', { class: 'track', style: { height: '8px', width: '150px' } },
              el('div', { class: 'fill', style: { width: (r.impact / maxImpact * 100) + '%', background: r.impact > 4 ? 'var(--red)' : 'var(--amber)' } })),
          },
          { label: '错误率', align: 'right', render: r => el('span', { class: 'mono', style: { color: r.err_delta > 0 ? 'var(--red)' : 'var(--green)' } }, `${pct(r.error_rate)} (${r.err_delta >= 0 ? '+' : ''}${r.err_delta.toFixed(1)})`) },
          { label: 'P95', align: 'right', render: r => el('span', { class: 'mono' }, `${ms(r.p95)} (${r.p95_delta >= 0 ? '+' : ''}${ms(Math.abs(r.p95_delta))})`) },
          { label: '请求', align: 'right', render: r => num(r.count) },
          {
            label: '', render: r => el('button', {
              class: 'btn ghost small',
              onclick: (e) => { e.stopPropagation(); navigate('traces', { query: (state.query ? state.query + ' ' : '') + `${dim.field}:${r.key}` }); },
            }, '只看这个'),
          },
        ], rows)));
    }
    if (!(d.dims || []).length) body.appendChild(stateNote('该窗口没有可用于归因的维度数据'));
  }).catch(e => { body.innerHTML = ''; body.appendChild(stateNote('归因失败: ' + e.message)); });
  return box;
}

// Hotspots: where exclusive time actually goes (Dynatrace "Hotspots").

// Error clusters (Datadog error tracking): group failures by type + message
// prefix. This card was lost during the source recovery; 错误聚类 rendered a
// blank "errorGroupsCard is not defined" page.
function errorGroupsCard() {
  const box = el('div', { class: 'card', style: { marginBottom: '12px' } },
    el('div', { class: 'card-head' },
      el('div', {}, el('h2', {}, '错误聚类'),
        el('div', { class: 'sub' }, '按错误类型 + 消息前缀聚合，点「样例」看具体链路')),
      el('button', { class: 'btn ghost small', onclick: () => navigate('traces', { errors: '' }) }, '收起')));
  const body = el('div', {}, skeleton('rows', 4));
  box.appendChild(body);

  get('/api/v1/errors/top', { limit: 10 }).then((d) => {
    body.innerHTML = '';
    const groups = d.errors || [];
    if (!groups.length) {
      body.appendChild(stateNote('窗口内没有失败链路'));
      return;
    }
    const total = groups.reduce((a, g) => a + (g.count || 0), 0);
    const max = groups[0]?.count || 1;
    body.appendChild(el('div', { class: 'sub', style: { marginBottom: '8px' } },
      `${groups.length} 个错误族 · 合计 ${num(total)} 次失败 span`));
    body.appendChild(table([
      { label: '类型', render: g => el('b', {}, g.type || '(unknown)') },
      { label: '消息', render: g => el('span', { class: 'clip', style: { color: 'var(--text-dim)' }, title: g.message }, g.message || '—') },
      {
        label: '次数', render: g => el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          el('div', { class: 'track', style: { width: '90px', height: '7px' } },
            el('div', { class: 'fill', style: { width: Math.max(3, (g.count / max) * 100) + '%', background: 'var(--red)' } })),
          el('span', { class: 'mono', style: { fontSize: '11.5px' } }, num(g.count))),
      },
      { label: '服务', render: g => el('span', { class: 'mono dim' }, g.service || '—') },
      { label: '工具', render: g => g.tool ? el('span', { class: 'chip' }, g.tool) : el('span', { class: 'dim' }, '—') },
      { label: '最近', render: g => el('span', { class: 'mono dim' }, timeShort(g.last_ms)) },
      {
        label: '', render: g => el('div', { class: 'row', style: { gap: '4px' } },
          g.trace_id ? el('button', {
            class: 'btn ghost small',
            onclick: (e) => { e.stopPropagation(); navigate('trace/' + g.trace_id); },
          }, '样例') : null,
          g.service ? el('button', {
            class: 'btn ghost small',
            onclick: (e) => { e.stopPropagation(); navigate('traces', { query: `service:${g.service} status:error` }); },
          }, '只看服务') : null),
      },
    ], groups, (g) => { if (g.trace_id) navigate('trace/' + g.trace_id); }));
  }).catch((e) => {
    body.innerHTML = '';
    body.appendChild(stateNote('加载失败：' + e.message));
  });
  return box;
}

function hotspotsPanel() {
  const box = el('div', { class: 'card', style: { marginBottom: '12px' } },
    el('div', { class: 'card-head' },
      el('div', {}, el('h2', {}, '热点分析'),
        el('div', { class: 'sub' }, '按自身耗时（self time）聚合，采样最慢的 120 条链路')),
      el('button', { class: 'btn ghost small', onclick: () => navigate('traces', { hotspots: '' }) }, '收起')));
  const body = el('div', {}, skeleton('rows', 4));
  box.appendChild(body);

  get('/api/v1/hotspots').then((d) => {
    body.innerHTML = '';
    const ops = d.hotspots?.operation || [];
    const tools = d.hotspots?.tool || [];
    const models = d.hotspots?.model || [];
    if (!ops.length) { body.appendChild(stateNote('窗口内没有可分析的链路')); return; }
    const max = ops[0]?.self_ms || 1;
    body.appendChild(el('div', { class: 'sub', style: { marginBottom: '8px' } },
      `总自身耗时 ${ms(d.total_self_ms)} · 共 ${num(d.traces)} 条链路`));
    const opsTable = table([
      { label: '操作', render: r => el('div', {}, el('b', {}, r.key), el('div', { class: 'sub', style: { fontSize: '11px' } }, r.service)) },
      {
        label: '自身耗时', render: r => el('div', { class: 'track', style: { width: '180px', height: '8px' } },
          el('div', { class: 'fill', style: { width: (r.self_ms / max * 100) + '%', background: (r.count && r.errors / r.count > 0.2) ? 'var(--red)' : 'var(--purple)' } })),
      },
      { label: '占比', align: 'right', render: r => pct(r.share) },
      { label: '总耗时', align: 'right', render: r => ms(r.self_ms) },
      { label: '次数', align: 'right', render: r => num(r.count) },
      { label: '错误', align: 'right', render: r => num(r.errors) },
      { label: '', render: r => el('button', { class: 'btn ghost small', onclick: () => navigate('traces', { query: (state.query ? state.query + ' ' : '') + `service:${r.service}` }) }, '只看服务') },
    ], ops.slice(0, 10));
    body.appendChild(el('div', { class: 'grid', style: { gridTemplateColumns: 'minmax(0,1.6fr) minmax(0,1fr)' } },
      el('div', {}, el('div', { class: 'sub', style: { margin: '4px 0' } }, '按操作（服务 · span）'), opsTable),
      el('div', {},
        el('div', { class: 'sub', style: { margin: '4px 0' } }, '按工具'),
        table([
          { label: '工具', render: r => el('b', {}, r.key) },
          { label: '自身耗时', align: 'right', render: r => ms(r.self_ms) },
          { label: '次数', align: 'right', render: r => num(r.count) },
          { label: '', render: r => el('button', { class: 'btn ghost small', onclick: () => navigate('traces', { query: (state.query ? state.query + ' ' : '') + `tool:${r.key}` }) }, '只看') },
        ], tools.slice(0, 6)),
        el('div', { class: 'sub', style: { margin: '10px 0 4px' } }, '按模型'),
        table([
          { label: '模型', render: r => el('b', {}, r.key) },
          { label: '自身耗时', align: 'right', render: r => ms(r.self_ms) },
          { label: '次数', align: 'right', render: r => num(r.count) },
          { label: '', render: r => el('button', { class: 'btn ghost small', onclick: () => navigate('traces', { query: (state.query ? state.query + ' ' : '') + `model:${r.key}` }) }, '只看') },
        ], models.slice(0, 6)))));
  }).catch(e => { body.innerHTML = ''; body.appendChild(stateNote('加载失败: ' + e.message)); });
  return box;
}

// Service → tool/model topology (Smartscape-lite).
// `degraded` lives at module scope so toggling "只看异常" survives the redraw.
let degraded = { on: false };

export async function topology() {
  // Progressive: the shell renders immediately, the map fills in when the
  // (relatively expensive) aggregate arrives. A slow backend must not freeze
  // the page.
  const wrap0 = el('div');
  const body = el('div', {}, el('div', { class: 'topo-host', style: { minHeight: '180px' } },
    el('div', { class: 'empty' }, '加载服务图…')));
  wrap0.appendChild(body);
  // The map is an aggregate: while the rollup rebuilds the API answers 503.
  // Retry instead of showing a false "no services" page.
  let d = null;
  for (let i = 0; i < 3 && !d; i++) {
    try { d = await get('/api/v1/servicemap'); }
    catch (e) { if (i === 2) throw e; await new Promise(r => setTimeout(r, 1200)); }
  }
  const probs = await get('/api/v1/problems').catch(() => null);
  const nodes = d.nodes || [];
  const edges = d.edges || [];
  if (!nodes.length && (await isFreshInstall())) {
    const wrap1 = el('div');
    wrap1.appendChild(PAGE('服务拓扑', '还没有服务数据'));
    wrap1.appendChild(emptyDataCard('服务之间的调用关系'));
    return wrap1;
  }
  const services = nodes.filter(n => n.kind === 'service' && n.requests >= 20).sort((a, b) => b.requests - a.requests);
  const svcEdges = edges.filter(e => e.kind === 'call');
  const wrap = wrap0;
  body.innerHTML = '';

  const worst = [...services].sort((a, b) => b.error_rate - a.error_rate)[0];
  let sel = worst || services[0] || null;
  // Module-level so the state survives the re-render the button triggers.
  degraded = { on: false, ...(degraded || {}) };

  const graphHost = el('div', { class: 'topo-graph' });
  const depsHost = el('div', {});
  const side = el('div', { class: 'topo-side' });

  const rateColor = (v) => (v >= 20 ? 'var(--red)' : v >= 5 ? 'var(--chart-3)' : 'var(--chart-4)');

  const drawGraph = () => {
    graphHost.innerHTML = '';
    const shown = degraded.on ? services.filter(n => n.error_rate >= 5) : services;
    if (!shown.length) {
      graphHost.appendChild(stateNote('没有服务（试试关闭「只看异常」或扩大时间范围）'));
      return;
    }
    const W = 980, H = 330, padX = 90;
    const pos = {};
    shown.forEach((n, i) => {
      pos[n.id] = {
        x: shown.length === 1 ? W / 2 : padX + (i * (W - padX * 2)) / (shown.length - 1),
        y: H * 0.68 + (i % 2 ? 24 : -24),
        node: n,
      };
    });
    // height:auto keeps the 980x330 viewBox proportional to the container width
    // instead of leaving a dead band under a fixed-height host.
    const root = svg('svg', { class: 'chart topo-svg', viewBox: `0 0 ${W} ${H}`, style: 'width:100%;height:auto' });
    // service→service arcs
    svcEdges.forEach((e) => {
      const a = pos[e.from], b = pos[e.to];
      if (!a || !b) return;
      const lift = 46 + Math.abs(a.x - b.x) * 0.12;
      const midX = (a.x + b.x) / 2, midY = Math.min(a.y, b.y) - lift;
      const p = svg('path', {
        d: `M${a.x},${a.y - 22} Q${midX},${midY} ${b.x},${b.y - 22}`,
        fill: 'none', stroke: rateColor(e.error_rate),
        'stroke-width': Math.max(1.2, Math.min(5, Math.log10(e.count + 1))),
        'stroke-opacity': .5,
        markerEnd: 'url(#arrow)',
      });
      p.appendChild(svg('title', {}, `${e.from.split(':')[1]} → ${e.to.split(':')[1]}\n${e.count} 次 · 错误 ${e.error_rate}%`));
      root.appendChild(p);
    });
    const defs = svg('defs', {});
    const marker = svg('marker', { id: 'arrow', viewBox: '0 0 10 10', refX: '9', refY: '5',
      markerWidth: '6', markerHeight: '6', orient: 'auto-start-reverse' });
    marker.appendChild(svg('path', { d: 'M 0 0 L 10 5 L 0 10 z', fill: 'var(--muted)' }));
    defs.appendChild(marker);
    root.insertBefore(defs, root.firstChild);

    shown.forEach((n) => {
      const p = pos[n.id];
      const r = Math.max(18, Math.min(34, 18 + Math.sqrt(n.requests) / 40));
      const g = svg('g', { class: 'topo-node' + (sel && sel.id === n.id ? ' on' : ''), style: 'cursor:pointer' });
      g.appendChild(svg('circle', { cx: p.x, cy: p.y, r: r + 7, fill: rateColor(n.error_rate), opacity: '0.10' }));
      g.appendChild(svg('circle', { cx: p.x, cy: p.y, r, fill: 'var(--panel)', stroke: rateColor(n.error_rate), 'stroke-width': 2.6 }));
      // Long service names were clipped by the circle: keep the label short
      // and expose the full name in the tooltip.
      g.appendChild(svg('title', {}, `${n.name}\n${n.requests} 次 · 错误率 ${n.error_rate}%`));
      // Only the error rate fits inside the circle; the name goes below it so
      // long service names stop being clipped.
      g.appendChild(svg('text', { x: p.x, y: p.y + 4, 'text-anchor': 'middle', class: 'topo-pct' }, `${n.error_rate}%`));
      g.appendChild(svg('text', { x: p.x, y: p.y + r + 15, 'text-anchor': 'middle', class: 'topo-label' }, n.name));
      g.appendChild(svg('text', { x: p.x, y: p.y + r + 29, 'text-anchor': 'middle', class: 'topo-meta' },
        `${num(n.requests)} 链路 · P95 ${ms(n.p95_ms)}`));
      g.addEventListener('click', () => { sel = n; drawGraph(); drawDeps(); drawSide(n); });
      root.appendChild(g);
    });
    graphHost.appendChild(root);
  };

  // Dependencies of the selected service: the tools/models it actually calls.
  const drawDeps = () => {
    depsHost.innerHTML = '';
    if (!sel) return;
    const deps = edges
      .filter(e => e.from === sel.id && e.kind !== 'call')
      .map(e => ({ edge: e, node: nodes.find(n => n.id === e.to) }))
      .filter(x => x.node && x.edge.count >= 10)
      .sort((a, b) => b.edge.count - a.edge.count);
    const callers = edges.filter(e => e.to === sel.id && e.kind === 'call')
      .map(e => nodes.find(n => n.id === e.from)).filter(Boolean);
    depsHost.appendChild(el('div', { class: 'card', style: { marginTop: '12px' } },
      el('div', { class: 'row', style: { justifyContent: 'space-between', marginBottom: '8px' } },
        el('div', {}, el('b', {}, `${sel.name} 的直接依赖`),
          el('span', { class: 'sub', style: { marginLeft: '8px' } }, `${deps.length} 个工具/模型`)),
        el('button', {
          class: 'btn small',
          onclick: () => navigate('traces', { from: String(d.from_ms || ''), to: String(d.to_ms || ''), query: `service:${sel.name}` }),
        }, '看该服务的链路 →')),
      deps.length ? barChart({
        horizontal: true, height: 200, valueFmt: (v, it) => `${it && it.rate != null ? it.rate + '% · ' : ''}${num(v)}`,
        items: deps.slice(0, 10).map(({ edge, node }) => ({
          label: node.name,
          value: edge.count,
          color: rateColor(edge.error_rate),
          kind: node.kind,
          rate: edge.error_rate,
        })),
        onClick: (it) => navigate('traces', {
          from: String(d.from_ms || ''), to: String(d.to_ms || ''),
          query: `service:${sel.name} ${it.kind}:${it.label}`,
        }),
      }) : stateNote('该服务没有工具/模型调用'),
      callers.length ? el('div', { class: 'sub', style: { marginTop: '8px' } },
        `上游服务：${callers.map(c => c.name).join(' / ')}`) : null));
  };

  const drawSide = (n) => {
    side.innerHTML = '';
    if (!n) return;
    const rel = probs;
    const related = ((rel && rel.problems) || []).filter(x =>
      (x.root_entity || '').includes(n.name) || (x.root_cause || '').includes(n.name)).slice(0, 3);
    side.appendChild(el('div', { class: 'topo-card' },
      el('div', { class: 'row', style: { gap: '8px', alignItems: 'center' } },
        el('span', { class: 'chip' }, 'service'),
        el('b', { style: { fontSize: '14px' } }, n.name),
        el('span', { class: 'sev ' + (n.error_rate >= 20 ? 'sev-critical' : n.error_rate >= 5 ? 'sev-warning' : 'sev-info') }, n.error_rate + '%')),
      el('div', { class: 'kv', style: { marginTop: '10px' } },
        el('div', { class: 'kv-row' }, el('span', { class: 'k' }, '链路数'), el('span', { class: 'v mono' }, num(n.requests))),
        n.spans ? el('div', { class: 'kv-row' }, el('span', { class: 'k' }, 'Spans'), el('span', { class: 'v mono' }, num(n.spans))) : null,
        el('div', { class: 'kv-row' }, el('span', { class: 'k' }, '失败链路'), el('span', { class: 'v mono' }, num(n.errors))),
        n.span_errors ? el('div', { class: 'kv-row' }, el('span', { class: 'k' }, '失败 span'), el('span', { class: 'v mono' }, num(n.span_errors))) : null,
        el('div', { class: 'kv-row' }, el('span', { class: 'k' }, 'P95'), el('span', { class: 'v mono' }, ms(n.p95_ms))),
        el('div', { class: 'kv-row' }, el('span', { class: 'k' }, '成本'), el('span', { class: 'v mono' }, money(n.cost_usd)))),
      el('div', { class: 'row', style: { gap: '6px', marginTop: '12px', flexWrap: 'wrap' } },
        el('button', {
          class: 'btn small primary',
          onclick: () => navigate('traces', { from: String(d.from_ms || ''), to: String(d.to_ms || ''), query: `service:${n.name}` }),
        }, '查看链路 →'),
        el('button', {
          class: 'btn small',
          onclick: () => navigate('traces', { from: String(d.from_ms || ''), to: String(d.to_ms || ''), query: `service:${n.name} status:error` }),
        }, '只看错误'))));
    if (related.length) {
      side.appendChild(el('div', { class: 'topo-card' },
        el('div', { class: 'sub', style: { marginBottom: '6px' } }, '相关问题'),
        ...related.map(x => el('div', { class: 'hyp-row' },
          el('span', { class: 'sev sev-' + x.severity }, x.severity.slice(0, 4).toUpperCase()),
          el('b', { style: { fontSize: '12px' } }, x.title.slice(0, 30)),
          el('button', { class: 'btn small', onclick: () => navigate('problem/' + x.id) }, '根因 →')))));
    }
  };

  wrap.appendChild(PAGE('服务拓扑', `${rangeLabel()} · ${services.length} 个服务 · ${svcEdges.length} 条服务间调用 · 环 = 错误率`,
    // Only offer the filter when it actually filters: if every service is
    // unhealthy the button hides nothing and reads as a dead control.
    (() => {
      const bad = services.filter(n => (n.error_rate || 0) >= 5).length;
      if (bad === 0 || bad === services.length) return null;
      return el('button', {
        class: 'btn' + (degraded.on ? ' primary' : ''),
        title: degraded.on ? '显示全部服务' : '只保留错误率高于基线的服务',
        onclick: (e) => {
          degraded.on = !degraded.on;
          e.currentTarget.classList.toggle('primary', degraded.on);
          e.currentTarget.title = degraded.on ? '显示全部服务' : '只保留错误率高于基线的服务';
          drawGraph();
        },
      }, `只看异常（${bad}/${services.length}）`);
    })(),
    el('button', { class: 'btn', onclick: () => navigate('topology') }, '刷新')));
  wrap.appendChild(el('div', { class: 'topo-grid' },
    el('div', {}, el('div', { class: 'topo-host' }, graphHost), depsHost),
    side));
  drawGraph();
  drawDeps();
  drawSide(sel);
  return wrap;
}

export async function traceDetail(id) {
  const params = new URLSearchParams((location.hash.split('?')[1] || ''));
  const focusSpan = params.get('span') || '';
  const d = await get(`/api/v1/traces/${id}`, { from: '30d', to: '' });
  const s = d.summary;
  let collapsed = new Set();
  let zoom = null;
  let search = '';
  let onlyErrors = false;
  let onlyCritical = false;
  let flat = false;
  let selected = focusSpan || '';
  const detail = el('div');
  // open the culprit span by default when the trace failed
  if (!selected && d.spans.length) {
    const errs = d.spans.filter(x => x.status === 'error');
    if (errs.length) selected = errs.sort((a, b) => a.start_ms - b.start_ms)[0].span_id;
  }
  const wfHost = el('div', { tabindex: '0' });

  // Critical path: follow the highest (self + descendants) chain from the root.
  const kids = new Map();
  for (const sp of d.spans) {
    const a = kids.get(sp.parent_span_id) || [];
    a.push(sp);
    kids.set(sp.parent_span_id, a);
  }
  const score = new Map();
  const calc = (sp) => {
    let best = 0;
    for (const c of kids.get(sp.span_id) || []) best = Math.max(best, calc(c));
    const v = (d.self_time_ms[sp.span_id] || 0) + best;
    score.set(sp.span_id, v);
    return v;
  };
  d.spans.filter(x => !x.parent_span_id).forEach(calc);
  // Root-cause candidates: failing leaves (no failing child) — the symptom's
  // origin inside this trace.
  const rootSet = new Set();
  for (const sp of d.spans) {
    if (sp.status !== 'error') continue;
    if (!d.spans.some(c => c.parent_span_id === sp.span_id && c.status === 'error')) rootSet.add(sp.span_id);
  }
  const rootOrder = d.spans.filter(x => rootSet.has(x.span_id)).sort((a, b) => a.start_ms - b.start_ms);
  const criticalSet = new Set();
  let cur = d.spans.filter(x => !x.parent_span_id).sort((a, b) => (score.get(b.span_id) || 0) - (score.get(a.span_id) || 0))[0];
  while (cur) {
    criticalSet.add(cur.span_id);
    cur = (kids.get(cur.span_id) || []).sort((a, b) => (score.get(b.span_id) || 0) - (score.get(a.span_id) || 0))[0];
  }

  const visibleSpans = () => {
    let list = d.spans;
    if (onlyCritical) list = list.filter(x => criticalSet.has(x.span_id));
    if (onlyErrors) {
      const keep = new Set(d.spans.filter(x => x.status === 'error').map(x => x.span_id));
      let grew = true;
      while (grew) {
        grew = false;
        for (const x of d.spans) {
          if (!keep.has(x.span_id) && keep.has(x.span_id)) continue;
          if (keep.has(x.parent_span_id)) continue;
          if (d.spans.some(c => c.parent_span_id === x.span_id && keep.has(c.span_id))) { keep.add(x.span_id); grew = true; }
        }
      }
      for (const x of d.spans) if (x.status === 'error' && x.parent_span_id) keep.add(x.parent_span_id);
      list = list.filter(x => keep.has(x.span_id));
    }
    return list;
  };

  const redraw = () => {
    const spans = visibleSpans();
    wfHost.innerHTML = '';
    wfHost.appendChild(waterfall({
      spans, selfTime: d.self_time_ms,
      criticalPathMs: d.critical_path_ms, bottleneck: d.bottleneck,
      collapsed, zoom, search, selectedId: selected, rootCause: rootSet, flat,
      onToggle: (sid) => { if (collapsed.has(sid)) collapsed.delete(sid); else collapsed.add(sid); redraw(); },
      onSelect: (sp) => { selected = sp.span_id; updateHash(); redraw(); showSpan(sp); },
      onZoom: (factor, ratio) => zoomAround(factor, ratio),
      onRange: (a, b) => { if (b - a < 30) return; zoom = [Math.round(a), Math.round(b)]; redraw(); },
    }));
    if (!spans.length) wfHost.appendChild(el('div', { class: 'empty' }, '当前过滤条件下没有 span'));
    updateMatchCount();
  };
  const updateHash = () => {
    const p = new URLSearchParams((location.hash.split('?')[1] || ''));
    if (selected) p.set('span', selected); else p.delete('span');
    history.replaceState(null, '', `#/trace/${id}?${p.toString()}`);
  };
  const showSpan = (sp) => {
    detail.innerHTML = '';
    if (rootSet.has(sp.span_id)) {
      detail.appendChild(el('div', { class: 'rc-banner' },
        el('div', { class: 'rc-tag' }, '根因候选'),
        el('div', { class: 'rc-body' },
          el('b', {}, sp.error_type || '失败 span'),
          el('div', { class: 'sub' },
            `${sp.error_msg || '该 span 失败，且其下游没有更深的失败 span，通常是问题源头'} · 自耗时 ${ms(d.self_time_ms[sp.span_id] || sp.duration_ms)}`)),
        el('button', {
          class: 'btn small', onclick: () => navigate('traces', {
            from: String(Math.max(0, s.start_ms - 3600000)), to: String(s.start_ms + 3600000),
            query: sp.service ? `service:${sp.service} status:error` : 'status:error',
          }),
        }, '看该服务的错误 →')));
    }
    detail.appendChild(spanTabs(sp, d));
  };
  const spanBounds = () => [Math.min(...d.spans.map(x => x.start_ms)), Math.max(...d.spans.map(x => x.end_ms))];
  const zoomBy = (factor) => {
    const t0 = Math.min(...d.spans.map(x => x.start_ms)), t1 = Math.max(...d.spans.map(x => x.end_ms));
    const [a, b] = zoom || [t0, t1];
    const mid = (a + b) / 2, half = Math.max(200, ((b - a) / 2) * factor);
    zoom = [Math.max(t0, mid - half), Math.min(t1, mid + half)];
    redraw();
  };
  // Zoom around the cursor (Ctrl/⌘+wheel): the point under the pointer stays put.
  const zoomAround = (factor, ratio) => {
    const [b0, b1] = spanBounds();
    const [a, b] = zoom || [b0, b1];
    const span = b - a;
    const anchor = a + span * ratio;
    const next = Math.max(60, Math.min(b1 - b0, span * factor));
    let na = anchor - next * ratio, nb = na + next;
    if (na < b0) { na = b0; nb = b0 + next; }
    if (nb > b1) { nb = b1; na = Math.max(b0, b1 - next); }
    zoom = next >= (b1 - b0) * 0.99 ? null : [Math.round(na), Math.round(nb)];
    redraw();
  };

  const searchBox = el('input', {
    class: 'search', placeholder: '在链路内搜索 span / 工具 / 模型…', value: search,
    oninput: (e) => { search = e.target.value.trim(); redraw(); },
  });
  // Toggle buttons must reflect state after clicking, not only at build time.
  const toggleBtn = (label, get, set) => {
    const b = el('button', { class: 'btn small' + (get() ? ' primary' : ''), title: label }, label);
    b.onclick = () => { set(!get()); b.classList.toggle('primary', get()); redraw(); };
    return b;
  };

  const wrap = el('div');
  wrap.appendChild(PAGE(`Trace ${shortId(id, 12)}`,
    `${dateTime(s.start_ms)} · ${s.service} / ${s.agent} · ${s.span_count} spans`,
    el('button', { class: 'btn', onclick: () => navigate('traces') }, '← 返回链路'),
    el('button', { class: 'btn', onclick: () => navigate('topology') }, '服务拓扑'),
    el('button', { class: 'btn', onclick: () => openCopilot('这条链路为什么慢？瓶颈在哪个 span？') }, '问 Copilot'),
    el('button', {
      class: 'btn',
      onclick: () => navigate('traces', {
        from: String(s.start_ms - 1800_000), to: String(s.start_ms + 1800_000),
        query: `service:${s.service} status:error`,
      }),
    }, '同服务错误'),
    el('button', { class: 'btn', onclick: () => copy(id, '已复制 trace id') }, '复制 ID'),
    el('button', { class: 'btn', onclick: () => copy(JSON.stringify(d.spans, null, 2), '已复制 span JSON') }, '复制 JSON')));

  wrap.appendChild(el('div', { class: 'kpi-row', style: { marginBottom: '12px' } },
    kpi({ label: '总耗时', value: ms(s.duration_ms) }),
    kpi({ label: '关键路径', value: ms(d.critical_path_ms), foot: '决定端到端耗时' }),
    kpi({ label: 'Token', value: num((s.input_tokens || 0) + (s.output_tokens || 0)), foot: `in ${num(s.input_tokens)} / out ${num(s.output_tokens)}` }),
    kpi({ label: '成本', value: money(s.cost_usd) }),
    kpi({ label: '状态', value: s.error_count ? 'ERR' : 'OK', tone: s.error_count ? 'err' : 'ok', foot: `${s.error_count} 个错误 span` })));

  // Healthy-peer comparison: answers "why is this trace slow" beyond the waterfall.
  const baselineHost = el('div', { style: { marginBottom: '14px' } });
  const loadBaseline = async () => {
    baselineHost.innerHTML = '';
    baselineHost.appendChild(el('div', { class: 'card' }, el('div', { class: 'sub' }, '正在对比同服务的健康链路…')));
    try {
      const b = await get(`/api/v1/traces/${id}/baseline`);
      baselineHost.innerHTML = '';
      if (!b.healthy) {
        baselineHost.appendChild(card('与健康链路对比', null, stateNote(b.note || '没有可对照的健康链路')));
        return;
      }
      const rows = (b.spans || []).filter(x => Math.abs(x.delta_ms) >= 1).slice(0, 8);
      baselineHost.appendChild(card('与健康链路对比',
        `${b.note} · 本链路 ${ms(s.duration_ms)} vs 对照 ${ms(b.healthy.duration_ms)}（${b.delta_pct >= 0 ? '+' : ''}${b.delta_pct}%）`,
        rows.length ? table([
          { label: '操作', render: x => el('div', { class: 'row', style: { gap: '7px' } },
            el('span', { class: 'chip kind-' + x.kind }, x.kind), el('span', { class: 'clip' }, x.name)) },
          { label: '本链路', align: 'right', render: x => el('span', { class: 'mono' }, ms(x.cur_ms)) },
          { label: '健康链路', align: 'right', render: x => el('span', { class: 'mono dim' }, ms(x.base_ms)) },
          {
            label: '差值', align: 'right', render: x => {
              // "base 0 / cur 0" means the operation is absent on one side: a
              // percentage would read as -99.9% and mislead.
              let text, tone;
              if (x.base_ms === 0 && x.cur_ms > 0) { text = `新增 +${ms(x.cur_ms)}`; tone = 'var(--red)'; }
              else if (x.cur_ms === 0 && x.base_ms > 0) { text = `本链路未出现`; tone = 'var(--green)'; }
              else { text = `${x.delta_ms > 0 ? '+' : ''}${ms(x.delta_ms)} (${x.delta_pct > 0 ? '+' : ''}${x.delta_pct}%)`; tone = x.delta_ms > 0 ? 'var(--red)' : 'var(--green)'; }
              return el('span', { class: 'mono', style: { color: tone } }, text);
            },
          },
          { label: '', align: 'right', render: x => el('button', {
            class: 'btn ghost small',
            onclick: () => navigate('trace/' + b.healthy.trace_id),
          }, '看对照链路') },
        ], rows) : stateNote('两条链路的 span 耗时基本一致')));
    } catch (e) {
      baselineHost.innerHTML = '';
      baselineHost.appendChild(card('与健康链路对比', null, stateNote('对比失败：' + (e.message || e))));
    }
  };
  loadBaseline();

  wrap.appendChild(baselineHost);
  const wfCard = card('执行瀑布图', 'j/k 移动 · Enter 展开/折叠 · 点击 span 查看详情',
    el('div', { class: 'toolbar' },
      searchBox,
      toggleBtn('仅错误', () => onlyErrors, (v) => { onlyErrors = v; }),
      toggleBtn('仅关键路径', () => onlyCritical, (v) => { onlyCritical = v; }),
      toggleBtn('时间线', () => flat, (v) => { flat = v; }),
      el('span', { style: { width: '8px' } }),
      el('button', { class: 'btn small', onclick: () => zoomBy(0.5) }, '放大'),
      el('button', { class: 'btn small', onclick: () => zoomBy(2) }, '缩小'),
      el('button', { class: 'btn small', onclick: () => { zoom = null; redraw(); } }, '适应'),
      el('button', { class: 'btn small', onclick: () => { collapsed = new Set(); redraw(); } }, '展开全部'),
      el('button', { class: 'btn small', onclick: () => { collapsed = new Set(d.spans.map(x => x.span_id)); redraw(); } }, '折叠全部'),
      el('span', { id: 'wf-matches', class: 'sub' }),
      el('button', { class: 'btn small', onclick: () => jumpMatch(-1) }, '上一处'),
      el('button', { class: 'btn small', onclick: () => jumpMatch(1) }, '下一处')),
    wfHost);

  const matches = () => {
    if (!search) return [];
    const q = search.toLowerCase();
    return visibleSpans().filter(x =>
      (x.name || '').toLowerCase().includes(q) ||
      (x.tool_name || '').toLowerCase().includes(q) ||
      (x.model || '').toLowerCase().includes(q));
  };
  const jumpMatch = (dir) => {
    const ms = matches();
    if (!ms.length) return;
    const idx = ms.findIndex(x => x.span_id === selected);
    const next = ms[(idx + dir + ms.length) % ms.length] || ms[0];
    selected = next.span_id;
    showSpan(next);
    redraw();
    wfHost.querySelector(`[data-span="${next.span_id}"]`)?.scrollIntoView({ block: 'nearest' });
  };
  const updateMatchCount = () => {
    const elc = document.getElementById('wf-matches');
    if (!elc) return;
    const ms = matches();
    elc.textContent = search ? `${ms.length} 处匹配` : '';
  };

  wfHost.addEventListener('keydown', (e) => {
    const list = visibleSpans();
    const idx = list.findIndex(x => x.span_id === selected);
    if (e.key === 'j' || e.key === 'ArrowDown') {
      e.preventDefault();
      const next = list[Math.min(list.length - 1, idx + 1)];
      if (next) { selected = next.span_id; showSpan(next); redraw(); }
    } else if (e.key === 'k' || e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = list[Math.max(0, idx - 1)];
      if (prev) { selected = prev.span_id; showSpan(prev); redraw(); }
    } else if (e.key === 'Enter' && idx >= 0) {
      e.preventDefault();
      const sid = list[idx].span_id;
      if (collapsed.has(sid)) collapsed.delete(sid); else collapsed.add(sid);
      redraw();
    }
  });

  wrap.appendChild(el('div', { class: 'split' },
    el('div', { class: 'pane-left' }, wfCard),
    el('div', { class: 'pane-right' }, detail)));

  redraw();
  const initial = d.spans.find(x => x.span_id === selected)
    || d.spans.find(x => !x.parent_span_id)
    || d.spans[0];
  if (initial) { selected = initial.span_id; showSpan(initial); redraw(); }
  return wrap;
}

function openTracePeek(traceId) {
  get(`/api/v1/traces/${traceId}`, { from: '30d', to: '' }).then((d) => {
    const s = d.summary;
    const goFull = el('div', { class: 'row', style: { gap: '6px' } },
      el('button', {
        class: 'btn ghost',
        onclick: () => openCopilot('这条链路为什么慢？瓶颈在哪个 span？', { kind: 'trace', id: traceId }),
      }, '问 Copilot'),
      el('button', { class: 'btn', onclick: () => navigate('trace/' + traceId) }, '打开完整瀑布图'),
      el('a', { class: 'btn ghost', href: `#/trace/${traceId}`, target: '_blank', title: '新标签打开' }, '↗'));
    drawerOpen(`Trace ${shortId(traceId, 12)}`, el('div', { class: 'row', style: { marginBottom: '10px' } },
      badge(s.error_count ? 'error' : 'ok'),
      el('span', { class: 'sub' }, `${s.service} / ${s.agent} · ${ms(s.duration_ms)} · ${money(s.cost_usd)}`),
      el('div', { class: 'right' }, goFull)),
      tabs([
        {
          label: 'Overview', render: () => el('div', {},
            el('dl', { class: 'kv' },
              ...[['服务', s.service], ['Agent', s.agent], ['环境', s.env],
              ['会话', s.session_id || '—'], ['用户', s.user_id || '—'],
              ['开始', dateTime(s.start_ms)], ['耗时', ms(s.duration_ms)],
              ['关键路径', ms(d.critical_path_ms)], ['Spans', String(s.span_count)],
              ['模型', (s.models || []).join(', ') || '—'], ['工具', (s.tools || []).join(', ') || '—'],
              ['输入 token', num(s.input_tokens)], ['输出 token', num(s.output_tokens)], ['成本', money(s.cost_usd)]]
                .map(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])),
            el('div', { style: { marginTop: '14px' } },
              waterfall({ spans: d.spans, selfTime: d.self_time_ms, criticalPathMs: d.critical_path_ms, bottleneck: d.bottleneck })))
        },
        { label: 'Input / Output', count: d.spans.length, render: () => messagesTab(d) },
        { label: 'Errors', count: d.spans.filter(x => x.status === 'error').length, render: () => errorsTab(d) },
        { label: 'Evaluations', render: () => evalsTab(traceId) },
        { label: 'Attributes', render: () => attrsTab(d) },
      ]));
  }).catch(e => toast('加载失败: ' + e.message));
}

function messagesTab(d) {
  const box = el('div');
  const llm = d.spans.filter(x => x.kind === 'llm' || x.kind === 'agent');
  if (!llm.length) return stateNote('该链路没有 LLM 调用');
  for (const sp of llm) {
    box.appendChild(el('div', { class: 'sub', style: { margin: '10px 0 6px' } },
      `${sp.name} · ${sp.model || ''} · ${ms(sp.duration_ms)}`));
    if (sp.input_preview) box.appendChild(el('div', { class: 'msg user' }, el('div', { class: 'role' }, 'user / prompt'), el('div', { class: 'body' }, sp.input_preview)));
    if (sp.output_preview) box.appendChild(el('div', { class: 'msg assistant' }, el('div', { class: 'role' }, 'assistant / completion'), el('div', { class: 'body' }, sp.output_preview)));
    if (sp.tool_name) box.appendChild(el('div', { class: 'msg tool' }, el('div', { class: 'role' }, 'tool'), el('div', { class: 'body' }, sp.tool_name + ' → ' + (sp.output_preview || 'ok'))));
  }
  return box;
}

function errorsTab(d) {
  const errs = d.spans.filter(x => x.status === 'error' || x.error_msg);
  if (!errs.length) return stateNote('该链路没有错误 — 这是好事。');
  return el('div', {}, ...errs.map(sp => el('div', { class: 'card', style: { marginBottom: '10px' } },
    el('div', { class: 'row' }, el('span', { class: 'chip kind-' + sp.kind }, sp.kind), el('b', {}, sp.name), badge('error')),
    el('dl', { class: 'kv', style: { marginTop: '8px' } },
      el('dt', {}, '错误类型'), el('dd', {}, sp.error_type || '—'),
      el('dt', {}, 'finish_reason'), el('dd', {}, sp.finish_reason || '—'),
      el('dt', {}, '重试次数'), el('dd', {}, String(sp.retry_count || 0)),
      el('dt', {}, '耗时'), el('dd', {}, ms(sp.duration_ms))),
    sp.error_msg ? el('pre', { class: 'block', style: { marginTop: '8px' } }, sp.error_msg) : null,
  )));
}

function evalsTab(traceId) {
  const box = el('div', {});
  const list = el('div', {});
  box.appendChild(el('div', { class: 'row', style: { marginBottom: '10px' } },
    el('button', {
      class: 'btn primary', onclick: async (e) => {
        e.target.disabled = true;
        try { await post('/api/v1/evaluations/run?limit=5', {}); } catch (err) { toast(err.message); }
        load();
        e.target.disabled = false;
      },
    }, '运行评估'),
    el('span', { class: 'sub' }, '在线评估结果（规则 + LLM judge）')));
  box.appendChild(list);

  const load = async () => {
    list.innerHTML = '';
    let scores = [];
    try { scores = (await get(`/api/v1/traces/${traceId}/evaluations`)).scores || []; } catch (e) { /* ignore */ }
    if (!scores.length) {
      list.appendChild(stateNote('这条链路还没有评估结果。点击「运行评估」或等待采样 worker。'));
      return;
    }
    list.appendChild(table([
      { label: '评估器', render: x => el('span', { class: 'chip' }, x.evaluator) },
      { label: '分数', align: 'right', render: x => el('b', { style: { color: x.score >= 0.7 ? 'var(--green)' : 'var(--red)' } }, x.score.toFixed(2)) },
      { label: '标签', render: x => el('span', { class: 'dim mono', style: { fontSize: '11px' } }, x.label || '—') },
      { label: '来源', render: x => el('span', { class: 'chip' }, x.source) },
      { label: '理由', render: x => el('span', { style: { color: 'var(--text-dim)' } }, x.reasoning || '—') },
    ], scores));
  };
  load();
  return box;
}

const ATTR_FILTERS = {
  'service.name': 'service', 'agent.name': 'agent', 'gen_ai.system': 'provider',
  'gen_ai.request.model': 'model', 'gen_ai.response.model': 'model',
  'gen_ai.tool.name': 'tool', 'tool.name': 'tool', 'user.id': 'user',
  'enduser.id': 'user', 'session.id': 'session', 'gen_ai.prompt.name': 'prompt',
};

function attrsTab(d) {
  const sp = d.spans[0];
  const attrs = sp.attrs || {};
  const box = el('div', {});
  const rows = Object.entries(attrs).map(([k, v]) => {
    const text = typeof v === 'string' ? v : JSON.stringify(v);
    const field = ATTR_FILTERS[k] || ATTR_FILTERS[k.replace(/^resource\./, '')];
    const valEl = el('span', { class: 'mono', style: { fontSize: '11.5px', wordBreak: 'break-all' } }, text);
    if (field && text && text.length <= 80) {
      valEl.appendChild(el('button', {
        class: 'icon-btn', style: { marginLeft: '8px' }, title: `按 ${field}:${text} 过滤`,
        onclick: () => navigate('traces', { query: (state.query ? state.query + ' ' : '') + `${field}:${text}` }),
      }, '+ 筛选'));
    }
    return el('div', { style: { display: 'grid', gridTemplateColumns: '220px 1fr', gap: '8px', padding: '3px 0', borderBottom: '1px solid var(--border-soft)' } },
      el('span', { class: 'dim mono', style: { fontSize: '11.5px' } }, k), valEl);
  });
  if (rows.length) box.appendChild(el('div', {}, ...rows));
  box.appendChild(el('div', { style: { marginTop: '10px' } },
    jsonView(attrs, { label: '原始 JSON（可折叠）', height: '320px', collapsedDepth: 1 })));
  return box;
}

function spanTabs(sp, d) {
  return el('div', { class: 'card' },
    el('div', { class: 'row', style: { marginBottom: '8px' } },
      kindChip(sp.kind), el('h2', {}, sp.name), badge(sp.status),
      el('span', { class: 'sub right' }, `${ms(sp.duration_ms)} · self ${ms(d.self_time_ms[sp.span_id] || 0)}`),
      el('button', { class: 'btn ghost small', onclick: () => copy(sp.span_id, '已复制 span_id') }, '复制 ID')),
    tabs([
      {
        label: 'Overview', render: () => el('dl', { class: 'kv' },
          ...[['span_id', sp.span_id], ['parent', sp.parent_span_id || '—'], ['服务', sp.service], ['Agent', sp.agent],
          ['模型', sp.model || '—'], ['供应商', sp.gen_ai_system || '—'],
          ['输入 token', num(sp.input_tokens)], ['输出 token', num(sp.output_tokens)],
          ['成本', money(sp.cost_usd)], ['finish_reason', sp.finish_reason || '—'],
          ['工具', sp.tool_name || '—'], ['重试', String(sp.retry_count || 0)],
          ['开始', dateTime(sp.start_ms)]].map(([k, v]) => [el('dt', {}, k), el('dd', {}, v)])),
      },
      {
        label: 'Input / Output', render: () => el('div', {},
          jsonView(sp.input_preview || '', { label: 'input', height: '200px' }),
          el('div', { style: { height: '10px' } }),
          jsonView(sp.output_preview || '', { label: 'output', height: '200px' })),
      },
      {
        label: 'Events', count: (sp.events || []).length, render: () => (sp.events || []).length
          ? el('div', {}, ...sp.events.map(e => el('div', { style: { marginBottom: '10px' } },
            el('div', { class: 'sub', style: { marginBottom: '4px' } }, `${e.name} · ${timeShort(e.time_ms)}`),
            jsonView(e.attributes || {}, { height: '160px', collapsedDepth: 1 }))))
          : stateNote('无事件'),
      },
      { label: 'Attributes', count: Object.keys(sp.attrs || {}).length, render: () => jsonView(sp.attrs || {}, { label: 'span attributes', height: '340px' }) },
      { label: 'Evaluations', render: () => evalsTab(d.summary.trace_id) },
    ]));
}

// ---------------------------------------------------------------------------
// Sessions
// ---------------------------------------------------------------------------
export async function sessions() {
  const d = await get('/api/v1/sessions', { limit: 100 });
  const wrap = el('div');
  if (!(d.sessions || []).length && (await isFreshInstall())) {
    wrap.appendChild(PAGE('会话', '多轮任务视图'));
    wrap.appendChild(emptyDataCard('会话（同一个用户的多次交互）'));
    return wrap;
  }
  wrap.appendChild(PAGE('会话', `${rangeLabel()} · ${num(d.total)} 个会话 · 多轮任务视图`));
  wrap.appendChild(card('会话列表', '点击查看该会话的全部链路',
    table([
      { label: '开始', render: r => el('span', { class: 'mono dim' }, timeShort(r.start_ms)) },
      { label: '会话', render: r => el('span', { class: 'mono' }, shortId(r.session_id, 22)) },
      { label: '用户', cls: 'opt-col', key: 'user_id' },
      { label: 'Agent', key: 'agent' },
      { label: '轮次', cls: 'opt-col', align: 'right', render: r => num(r.turns) },
      { label: '链路数', align: 'right', render: r => num(r.traces) },
      { label: '错误', align: 'right', render: r => r.error_count ? el('span', { style: { color: 'var(--red)' } }, num(r.error_count)) : '0' },
      { label: 'Token', cls: 'opt-col', align: 'right', render: r => num((r.input_tokens || 0) + (r.output_tokens || 0)) },
      { label: '成本', cls: 'opt-col', align: 'right', render: r => money(r.cost_usd) },
      { label: '时长', align: 'right', render: r => ms(r.end_ms - r.start_ms) },
      {
        label: '', render: r => el('button', {
          class: 'btn ghost small',
          onclick: (e) => { e.stopPropagation(); navigate('session/' + encodeURIComponent(r.session_id)); },
        }, '打开'),
      },
    ], d.sessions || [], async (r) => {
      const t = await get(`/api/v1/sessions/${encodeURIComponent(r.session_id)}`, { from: '30d', to: '' });
      drawerOpen(`会话 ${shortId(r.session_id, 20)}`,
        el('div', { class: 'sub', style: { marginBottom: '10px' } }, `${r.user_id} · ${r.agent} · ${t.traces.length} 条链路 · ${money(r.cost_usd)}`),
        table([
          { label: '时间', render: x => el('span', { class: 'mono dim' }, timeShort(x.start_ms)) },
          { label: 'Trace', render: x => el('span', { class: 'mono' }, shortId(x.trace_id, 12)) },
          { label: '根 Span', render: x => el('div', { class: 'clip' }, x.name) },
          { label: '耗时', align: 'right', render: x => ms(x.duration_ms) },
          { label: '成本', align: 'right', render: x => money(x.cost_usd) },
          { label: '状态', render: x => x.error_count ? badge('error') : badge('ok') },
        ], t.traces || [], (x) => { navigate('trace/' + x.trace_id); }));
    })));
  return wrap;
}

// ---------------------------------------------------------------------------
// Session detail (#/session/<id>): the multi-turn unit of an agent task.
// ---------------------------------------------------------------------------
export async function sessionDetail(sessionId) {
  const id = decodeURIComponent(sessionId || '');
  if (!id) return el('div', { class: 'empty' }, '缺少会话 ID');
  const [t, list] = await Promise.all([
    get(`/api/v1/sessions/${encodeURIComponent(id)}`, { from: '30d', to: '' }),
    get('/api/v1/sessions', { limit: 1, session: id }).catch(() => null),
  ]);
  const traces = t.traces || [];
  const meta = (list && (list.sessions || [])[0]) || {};
  const errors = traces.filter(x => x.error_count > 0).length;
  const cost = traces.reduce((a, b) => a + (b.cost_usd || 0), 0);
  const turns = traces.length;
  const wrap = el('div');
  wrap.appendChild(PAGE(`会话 ${shortId(id, 18)}`,
    `${meta.user_id || '—'} · ${meta.agent || '—'} · ${turns} 轮 · ${errors} 轮失败`,
    el('button', { class: 'btn', onclick: () => navigate('sessions') }, '← 返回会话'),
    el('button', {
      class: 'btn',
      onclick: () => openCopilot('这个会话为什么会失败？哪一轮最值得先看？', { kind: 'session', id }),
    }, '问 Copilot'),
    el('a', {
      class: 'btn ghost',
      href: `#/traces?query=${encodeURIComponent(`session:${id}`)}`,
    }, '在链路中筛选')));

  wrap.appendChild(el('div', { class: 'kpis', style: { marginBottom: '12px' } },
    kpi({ label: '轮次 / 链路', value: num(turns) }),
    kpi({ label: '失败轮次', value: num(errors), tone: errors ? 'bad' : '' }),
    kpi({ label: '总成本', value: money(cost) }),
    kpi({ label: 'Token', value: num(traces.reduce((a, b) => a + (b.input_tokens || 0) + (b.output_tokens || 0), 0)) })));

  wrap.appendChild(card('时间线', '每一轮 = 一条链路，点击进入瀑布图',
    traces.length ? table([
      { label: '时间', render: x => el('span', { class: 'mono dim' }, timeShort(x.start_ms)) },
      { label: '操作', render: x => el('div', { class: 'clip' }, x.name) },
      { label: '服务', render: x => el('span', { class: 'mono' }, x.service) },
      { label: '耗时', align: 'right', render: x => ms(x.duration_ms) },
      { label: 'Spans', align: 'right', render: x => num(x.span_count) },
      { label: '成本', align: 'right', render: x => money(x.cost_usd) },
      { label: '状态', render: x => x.error_count ? badge('error') : badge('ok') },
      { label: '', render: x => el('button', { class: 'btn ghost small', onclick: () => navigate('trace/' + x.trace_id) }, '打开') },
    ], traces, (x) => navigate('trace/' + x.trace_id))
      : stateNote('该会话在当前留存期内没有链路')));

  if (errors) {
    const failed = traces.filter(x => x.error_count > 0);
    wrap.appendChild(card('失败轮次', '按时间排序，先看最早失败的这一轮',
      table([
        { label: '时间', render: x => el('span', { class: 'mono dim' }, timeShort(x.start_ms)) },
        { label: '操作', render: x => el('div', { class: 'clip' }, x.name) },
        { label: '错误 span', align: 'right', render: x => num(x.error_count) },
        { label: '', render: x => el('button', { class: 'btn small', onclick: () => navigate('trace/' + x.trace_id) }, '看首个异常 →') },
      ], failed.slice(0, 20), (x) => navigate('trace/' + x.trace_id))));
  }
  return wrap;
}

// ---------------------------------------------------------------------------
// Patterns
// ---------------------------------------------------------------------------
export async function patterns() {
  const d = await get('/api/v1/patterns');
  if (!(d.patterns || []).length && (await isFreshInstall())) {
    const wrap0 = el('div');
    wrap0.appendChild(PAGE('话题聚类', '从交互中还原用户意图分布'));
    wrap0.appendChild(emptyDataCard('用户意图聚类'));
    return wrap0;
  }
  const topics = {};
  for (const p of d.patterns || []) (topics[p.topic] ||= []).push(p);
  const top = Object.entries(topics).sort((a, b) => sum(b[1]) - sum(a[1]));

  const wrap = el('div');
  const win = d.to_ms && d.from_ms
    ? `最近 ${Math.max(1, Math.round((d.to_ms - d.from_ms) / 60000))} 分钟采样`
    : rangeLabel();
  wrap.appendChild(PAGE('话题聚类', `${win} · 从交互中还原用户意图分布`));
  wrap.appendChild(el('div', { class: 'kpis', style: { marginBottom: '12px' } },
    kpi({ label: '聚类交互数', value: num(d.total), foot: '纳入聚类的 LLM/Agent span' }),
    kpi({ label: '识别话题', value: String(top.length) }),
    kpi({ label: '未分类占比', value: pct(pctOf(d.patterns, '其他')), foot: '可补充分类规则提升覆盖' }),
    kpi({ label: '失败最多的意图', value: worstTopic(d.patterns) }),
  ));

  const tree = el('div', { class: 'tree' },
    el('div', { class: 'tree-head' }, el('span', {}, '意图 / 样例'), el('span', {}, '次数'),
      el('span', {}, '占比'), el('span', {}, '成本'), el('span', {}, '错误 / 耗时')));
  for (const [topic, subs] of top) {
    const total = sum(subs);
    const topicErrors = subs.reduce((a, b) => a + (b.errors || 0), 0);
    tree.appendChild(el('div', { class: 'node head' },
      el('b', {}, topic), el('span', { class: 'mono dim' }, num(total) + ' 次'),
      el('span', { class: 'mono dim' }, pct(pctOf(d.patterns, topic))),
      el('span', { class: 'mono dim' }, money(subs.reduce((a, b) => a + b.cost_usd, 0))),
      el('span', { class: 'mono dim' }, topicErrors ? `${topicErrors} 错误` : '—')));
    const child = el('div', { class: 'child' });
    for (const p of subs.sort((a, b) => b.count - a.count)) {
      child.appendChild(el('div', {
        class: 'node clickable',
        title: (p.trace_ids || []).length ? `打开这 ${p.trace_ids.length} 条链路` : '该聚类暂无可下钻的链路',
        onclick: () => (p.trace_ids || []).length
          ? navigate('traces', { ids: p.trace_ids.join(','), topic: p.subtopic })
          : navigate('traces', { query: `"${(p.sample || '').slice(0, 20)}"` }),
      },
        el('span', { class: 'clip', title: p.sample }, `${p.subtopic}${p.sample ? ' · ' + p.sample : ''}`),
        el('span', { class: 'mono dim' }, num(p.count)),
        el('span', { class: 'mono dim' }, pct(p.share)),
        el('span', { class: 'mono dim' }, money(p.cost_usd)),
        el('span', { class: 'mono', style: { color: p.errors ? 'var(--red)' : 'var(--muted)' } },
          p.errors ? `${p.errors} 错误` : ms(p.avg_ms))));
    }
    tree.appendChild(child);
  }
  wrap.appendChild(card('意图树', '父节点 = 话题，子节点 = 细分意图（点击下钻）', tree));
  return wrap;
}

const sum = (arr) => arr.reduce((a, b) => a + b.count, 0);
const pctOf = (list, topic) => {
  const all = (list || []).reduce((a, b) => a + b.count, 0) || 1;
  const v = (list || []).filter(p => p.topic === topic).reduce((a, b) => a + b.count, 0);
  return v / all * 100;
};
const worstTopic = (list) => {
  const m = {};
  for (const p of list || []) m[p.topic] = (m[p.topic] || 0) + p.errors;
  const e = Object.entries(m).sort((a, b) => b[1] - a[1])[0];
  return e ? e[0] : '—';
};

// ---------------------------------------------------------------------------
// Problems
// ---------------------------------------------------------------------------
export async function problems() {
  const d = await get('/api/v1/problems');
  const all = d.problems || [];
  const st = store('probFilters', { status: 'active', category: '', severity: '', q: '' });

  const wrap = el('div');
  wrap.appendChild(PAGE('问题', '自动诊断：检测 → 影响 → 根因 → 证据（每分钟扫描；恢复后自动关闭）',
    el('button', { class: 'btn', onclick: () => navigate('problems') }, '刷新'),
    el('button', {
      class: 'btn', onclick: () => {
        const rows = [['id', 'title', 'category', 'severity', 'status', 'root_entity', 'first_ms', 'last_ms', 'count']]
          .concat(filtered().map(p => [p.id, p.title, p.category, p.severity, p.status, p.root_entity, p.first_ms, p.last_ms, p.count]));
        download('problems.csv', rows.map(r => r.map(x => `"${String(x ?? '').replace(/"/g, '""')}"`).join(',')).join('\n'));
      },
    }, '导出 CSV')));

  const filtered = () => all.filter(p => {
    if (st.status === 'active' && p.status === 'closed') return false;
    if (st.status === 'closed' && p.status !== 'closed') return false;
    if (st.category && (p.category || '') !== st.category) return false;
    if (st.severity && p.severity !== st.severity) return false;
    if (st.q && !(p.title + ' ' + (p.root_cause || '')).toLowerCase().includes(st.q.toLowerCase())) return false;
    return true;
  });

  // Problem timeline: each problem as an interval (first seen → last seen /
  // recovery). Far more useful than a sparse "count per hour" chart when only a
  // couple of problems are active.
  const withTime = filtered().filter(p => p.first_ms && p.last_ms >= p.first_ms);
  if (withTime.length) {
    const t0 = Math.min(...withTime.map(p => p.first_ms), ...withTime.map(p => p.first_ms));
    const t1 = Math.max(...withTime.map(p => Math.max(p.last_ms, p.closed_ms || 0)), Date.now());
    const span = Math.max(60000, t1 - t0);
    const tone = { critical: 'var(--red)', warning: 'var(--chart-3)', info: 'var(--chart-6)' };
    wrap.appendChild(card('问题时间线', '每个问题从首次出现到恢复的区间；红色为进行中',
      el('div', { class: 'ptl' },
        ...withTime.slice(0, 8).map(p => {
          const left = ((p.first_ms - t0) / span) * 100;
          const endMs = p.closed_ms || p.last_ms;
          const width = Math.max(0.8, ((Math.max(endMs, p.first_ms + 60000) - p.first_ms) / span) * 100);
          const open = p.status !== 'closed';
          return el('div', { class: 'ptl-row' },
            el('div', { class: 'ptl-label', title: p.title }, p.title),
            el('div', { class: 'ptl-track' },
              el('div', {
                class: 'ptl-bar', title: `${dateTime(p.first_ms)} → ${open ? '进行中' : dateTime(endMs)}`,
                style: { left: left + '%', width: width + '%', background: tone[p.severity] || 'var(--chart-6)' },
              }, open ? el('span', { class: 'ptl-open' }) : null),
              el('div', { class: 'ptl-grid' }, ...[0, 25, 50, 75, 100].map(x => el('i', { style: { left: x + '%' } })))),
            el('div', { class: 'ptl-dur mono' }, open ? '进行中' : ms(endMs - p.first_ms)));
        }),
        el('div', { class: 'ptl-axis' },
          el('span', {}, dateTime(t0)),
          el('span', { class: 'sub' }, '点击下方问题查看根因'),
          el('span', {}, dateTime(t1))))));
  }

  const chipRow = (label, key, opts) => el('div', { class: 'row', style: { gap: '6px', alignItems: 'center' } },
    el('span', { class: 'sub', style: { minWidth: '34px' } }, label),
    ...opts.map(([v, t]) => el('button', {
      class: 'chip' + (st[key] === v ? ' on' : ''),
      onclick: () => { st[key] = v; saveStore('probFilters', st); navigate('problems'); },
    }, t)));

  wrap.appendChild(el('div', { class: 'filter-bar', style: { flexWrap: 'wrap', gap: '10px' } },
    chipRow('状态', 'status', [['active', '活跃'], ['closed', '已关闭'], ['', '全部']]),
    chipRow('类别', 'category', [['', '全部'], ['errors', '错误'], ['slowdowns', '变慢'], ['resource', '资源'], ['quality', '质量']]),
    chipRow('严重度', 'severity', [['', '全部'], ['critical', 'Critical'], ['warning', 'Warning']]),
    el('input', {
      class: 'search', placeholder: '搜索标题 / 根因…', value: st.q,
      oninput: (e) => { st.q = e.target.value; saveStore('probFilters', st); renderRows(); },
    }),
    (st.status !== 'active' || st.category || st.severity || st.q)
      ? el('button', {
        class: 'btn small',
        onclick: () => { saveStore('probFilters', { status: 'active', category: '', severity: '', q: '' }); navigate('problems'); },
      }, '重置过滤器')
      : null));

  const host = el('div', {});
  const picked = new Set();
  wrap.appendChild(host);

  const sevBadge = (sev) => el('span', { class: 'sev sev-' + sev }, (sev || '').toUpperCase());
  const catLabel = { errors: '错误', slowdowns: '变慢', resource: '资源', quality: '质量' };

  function renderRows() {
    host.innerHTML = '';
    const list = filtered().sort((a, b) => {
      // Open problems stay pinned on top regardless of age (Dynatrace behaviour).
      if ((a.status === 'closed') !== (b.status === 'closed')) return a.status === 'closed' ? 1 : -1;
      const sevRank = { critical: 0, warning: 1, info: 2 };
      if ((sevRank[a.severity] ?? 9) !== (sevRank[b.severity] ?? 9)) return (sevRank[a.severity] ?? 9) - (sevRank[b.severity] ?? 9);
      return b.last_ms - a.last_ms;
    });
    if (!list.length) {
      const hidden = all.length - list.length;
      if (hidden > 0) {
        host.appendChild(card(`当前过滤器隐藏了 ${hidden} 个问题`, '数据没有被删除，只是不在当前筛选范围内',
          el('div', { style: { padding: '2px 0 4px' } },
            el('div', { class: 'sub' },
              `状态=${st.status || '全部'}${st.category ? ' · 类别=' + st.category : ''}${st.severity ? ' · 严重度=' + st.severity : ''}${st.q ? ' · 搜索=' + st.q : ''}`),
            el('div', { class: 'row', style: { marginTop: '10px', gap: '8px' } },
              el('button', {
                class: 'btn primary small',
                onclick: () => { saveStore('probFilters', { status: 'active', category: '', severity: '', q: '' }); navigate('problems'); },
              }, '重置过滤器'),
              st.status !== 'active' ? el('button', {
                class: 'btn small',
                onclick: () => { st.status = 'active'; saveStore('probFilters', st); navigate('problems'); },
              }, '只看活跃问题') : null))));
      } else {
        host.appendChild(card('还没有检测到问题', '规则引擎每 60 秒扫描一次；确认有流量且错误率/延迟越过了阈值',
          el('div', { class: 'empty' }, '可以先去「告警」看阈值是否触发，或到「链路」按 status:error 查看失败请求。'),
          // A hint with no action leaves the operator to hunt the menu; give
          // them the two destinations the text just mentioned.
          el('div', { class: 'row', style: { gap: '8px', justifyContent: 'center', marginTop: '10px' } },
            el('button', { class: 'btn small', onclick: () => navigate('alerts') }, '去看告警阈值'),
            el('button', { class: 'btn small', onclick: () => navigate('traces', { query: 'status:error' }) }, '看错误链路'))));
      }
      return;
    }
    let impacted = 0;
    try { impacted = list.reduce((n, p) => n + (JSON.parse(p.impacted || '[]').length), 0); } catch { }
    host.appendChild(el('div', { class: 'row', style: { margin: '4px 0 8px', gap: '10px' } },
      el('span', { class: 'sub' }, `${list.length} 个问题 · ${list.filter(p => p.status !== 'closed').length} 个活跃 · 根因实体 ${list.filter(p => p.root_entity).length}`),
      picked.size ? el('button', {
        class: 'btn small primary',
        onclick: () => navigate('compare/' + [...picked].join(',')),
      }, `对比所选 (${picked.size})`) : null));
    host.appendChild(card(null, null, table([
      {
        label: '', width: '36px', cls: 'cb-col', render: p => el('input', {
          type: 'checkbox', title: '选择以对比',
          // The row opens the detail page on click: keep the checkbox local.
          onclick: (e) => e.stopPropagation(),
          onchange: (e) => { if (e.target.checked) picked.add(p.id); else picked.delete(p.id); renderRows(); },
        }),
      },
      { label: '严重度', width: '96px', render: p => sevBadge(p.severity) },
      {
        label: '问题', render: p => el('div', {},
          el('div', { class: 'p-title' }, p.title),
          el('div', { class: 'sub', style: { marginTop: '2px' } }, (p.root_cause || '').slice(0, 90)),
          el('div', { class: 'sub', style: { marginTop: '2px', fontSize: '10.5px', color: 'var(--muted)' } },
            `检测窗口 10 分钟 · 累计命中 ${num(p.count || 0)} 次`)),
      },
      { label: '类别', width: '88px', cls: 'opt-col', render: p => el('span', { class: 'chip', style: { whiteSpace: 'nowrap' } }, catLabel[p.category] || p.category || '—') },
      { label: '根因实体', width: '150px', cls: 'opt-col', render: p => el('span', { class: 'mono', style: { fontSize: '11.5px' } }, p.root_entity || '—') },
      {
        label: '状态', render: p => {
          const map = { open: ['进行中', 'error'], ack: ['已确认', 'warn'], closed: ['已关闭', 'ok'] };
          const [txt, tone] = map[p.status] || [p.status, 'unset'];
          return el('span', { class: 'badge ' + tone }, txt);
        },
      },
      { label: '开始', render: p => el('span', { class: 'dim nowrap' }, ago(p.first_ms)) },
      { label: '持续', align: 'right', render: p => el('span', { class: 'mono dim nowrap' }, ms(p.duration_ms || (p.last_ms - p.first_ms))) },
      { label: '', align: 'right', render: p => el('button', { class: 'btn small' }, '详情 →') },
    ], list, (p) => navigate('problem/' + p.id))));
  }
  renderRows();
  return wrap;
}

// ---------------------------------------------------------------------------
// Evaluations / experiments / prompts
// ---------------------------------------------------------------------------
export async function evaluations() {
  const d = await get('/api/v1/evaluations');
  const judge = d.judge || {};
  const stats = d.stats || [];
  const totalScored = stats.reduce((a, x) => a + x.count, 0);
  const totalPassed = stats.reduce((a, x) => a + x.passed, 0);
  const avg = totalScored ? stats.reduce((a, x) => a + x.avg_score * x.count, 0) / totalScored : 0;

  const wrap = el('div');
  wrap.appendChild(PAGE('评估', `在线评估 · ${totalScored} 个结果 · 判定标准 score ≥ 0.7 为通过`,
    el('button', { class: 'btn primary', onclick: () => runEval(20) }, '立即评估 20 条'),
    el('button', { class: 'btn', onclick: () => navigate('evaluations') }, '刷新')));

  wrap.appendChild(el('div', { class: 'filter-bar' },
    el('span', { class: 'chip ' + (judge.mode === 'llm' ? 'ok-chip' : judge.mode === 'mock' ? 'warn-chip' : '') },
      judge.mode === 'llm' ? `LLM judge: ${judge.model || '—'}` : judge.mode === 'mock' ? 'Mock judge（本地验证）' : '仅规则评估器'),
    judge.base_url ? el('span', { class: 'sub' }, judge.base_url) : null,
    el('span', { class: 'sub' }, '规则型：截断 / 空回答 / 工具失败 / 参数非法 / PII / 慢链路')));

  wrap.appendChild(el('div', { class: 'kpi-row', style: { marginBottom: '14px' } },
    kpi({ label: '已评估结果', value: num(totalScored), foot: `${stats.length} 个评估器` }),
    kpi({ label: '通过率', value: pct(totalScored ? totalPassed / totalScored * 100 : 0), tone: totalPassed >= totalScored * 0.8 ? 'ok' : 'warn', foot: `${num(totalPassed)} 通过` }),
    kpi({ label: '平均分', value: avg.toFixed(2), foot: '0–1' }),
    kpi({ label: '最近一次', value: (d.runs?.[0] ? ago(d.runs[0].started_ms) : '—'), foot: d.runs?.[0]?.evaluator || '' })));

  // pass-rate trend across runs (Datadog-style evaluation monitoring)
  const runs = (d.runs || []).filter(r => r.total > 0).slice().sort((a, b) => a.started_ms - b.started_ms);
  if ((d.series || []).length > 1) {
    // Plot the bucketed series over the page window. The old version plotted the
    // last 30 *runs*, and 7 evaluators per minute meant ~4 minutes of data.
    const pts = (d.series || []).filter(p => p.count > 0);
    wrap.appendChild(card('通过率趋势', `${rangeLabel()} · 每 5 分钟聚合（左：通过率，右：样本数）`, lineChart({
      series: [
        // Green = pass rate (the headline); the sample count is context behind it.
        { name: '通过率 %', color: 'var(--chart-4)', points: pts.map(p => [p.ts_ms, p.count ? p.passed / p.count * 100 : 0]), area: false },
        { name: '样本数', color: 'var(--chart-6)', points: pts.map(p => [p.ts_ms, p.count]), axis: 'right', area: true },
      ], height: 140, yFmt: v => num(v), yCap: 100, onBrush: applyRange,
    })));
    wrap.appendChild(el('div', { style: { height: '12px' } }));
  }

  wrap.appendChild(card('评估器表现', '通过率与均分（按结果数排序）', stats.length
    ? table([
      { label: '评估器', render: x => el('b', {}, x.evaluator) },
      {
        label: '通过率', render: x => el('div', { style: { display: 'flex', alignItems: 'center', gap: '8px' } },
          el('div', { class: 'track', style: { width: '140px', height: '8px' } },
            el('div', { class: 'fill', style: { width: (x.count ? x.passed / x.count * 100 : 0) + '%', background: x.passed >= x.count * 0.8 ? 'var(--green)' : 'var(--amber)' } })),
          el('span', { class: 'mono', style: { fontSize: '11.5px' } }, pct(x.count ? x.passed / x.count * 100 : 0))),
      },
      { label: '结果数', align: 'right', render: x => num(x.count) },
      { label: '均分', align: 'right', render: x => x.avg_score.toFixed(2) },
      { label: '最近', render: x => el('span', { class: 'dim' }, ago(x.last_ms)) },
      {
        label: '', render: x => el('button', {
          class: 'btn ghost small',
          onclick: (e) => { e.stopPropagation(); openEvalFailures(x.evaluator); },
        }, '看失败样本'),
      },
    ], stats, (x) => openEvalFailures(x.evaluator))
    : el('div', { class: 'empty-cta' },
      el('div', {}, '还没有评估结果。点「立即评估」跑一批最近链路，或等采样 worker（每 60s）。'),
      el('button', { class: 'btn primary small', onclick: () => runEval(20) }, '立即评估 20 条'))));

  wrap.appendChild(el('div', { style: { height: '12px' } }));
  wrap.appendChild(card('最近结果', '点开链路查看上下文', (d.recent || []).length
    ? table([
      { label: '时间', render: x => el('span', { class: 'mono dim' }, timeShort(x.ts_ms)) },
      { label: '评估器', render: x => el('span', { class: 'chip' }, x.evaluator) },
      { label: '分数', align: 'right', render: x => el('b', { style: { color: x.score >= 0.7 ? 'var(--green)' : 'var(--red)' } }, x.score.toFixed(2)) },
      { label: '结论', render: x => badge(x.score >= 0.7 ? 'ok' : 'error') },
      { label: '理由', render: x => el('span', { class: 'clip', style: { color: 'var(--text-dim)' } }, x.reasoning || '—') },
      { label: 'Trace', render: x => el('span', { class: 'mono dim' }, shortId(x.trace_id, 10)) },
    ], d.recent, (x) => navigate('trace/' + x.trace_id)) : stateNote('暂无结果')));

  return wrap;
}

// Failing samples for one evaluator: the page had percentages with no way to
// see the traces behind them.
async function openEvalFailures(evaluator) {
  drawerOpen(`评估器 ${evaluator}`, skeleton('rows', 4));
  try {
    const [bad, all] = await Promise.all([
      get('/api/v1/evaluations/scores', { evaluator, failed: 1, limit: 100 }),
      get('/api/v1/evaluations/scores', { evaluator, limit: 200 }),
    ]);
    const fails = bad.scores || [];
    const total = (all.scores || []).length;
    drawerOpen(`评估器 ${evaluator}`, el('div', {},
      el('div', { class: 'filter-bar' },
        el('span', { class: 'chip' }, `${total} 条结果`),
        el('span', { class: 'chip' }, `${fails.length} 条未通过`),
        el('button', {
          class: 'btn ghost small right',
          onclick: () => navigate('traces', { query: 'status:error' }),
        }, '看错误链路')),
      fails.length ? table([
        { label: '时间', render: x => el('span', { class: 'mono dim' }, timeShort(x.ts_ms)) },
        { label: '分数', align: 'right', render: x => el('b', { style: { color: 'var(--red)' } }, x.score.toFixed(2)) },
        { label: '结论', render: x => el('span', { class: 'chip' }, x.label || '—') },
        { label: '理由', render: x => el('span', { class: 'clip', style: { color: 'var(--text-dim)' } }, x.reasoning || '—') },
        { label: '', render: x => el('button', { class: 'btn ghost small', onclick: () => navigate('trace/' + x.trace_id) }, '打开链路') },
      ], fails, (x) => navigate('trace/' + x.trace_id))
        : stateNote('这个评估器没有失败样本')));
  } catch (e) {
    drawerOpen(`评估器 ${evaluator}`, el('div', { class: 'empty' }, e.message));
  }
}

async function runEval(limit) {
  try {
    toast('评估中…');
    const r = await post('/api/v1/evaluations/run?limit=' + limit, {});
    toast(`完成：${r.scored} 条结果`);
    navigate('evaluations');
  } catch (e) { toast('评估失败: ' + e.message); }
}

// ---------------------------------------------------------------------------
// Quality: prompts → datasets → offline experiments (a real closed loop).
// ---------------------------------------------------------------------------
export async function experiments() {
  const [ex, ds] = await Promise.all([
    get('/api/v1/experiments'),
    get('/api/v1/datasets'),
  ]);
  const wrap = el('div');
  wrap.appendChild(PAGE('离线实验', `${rangeLabel()} · 数据集 → 评估器回放 → 通过率对比`,
    el('button', { class: 'btn', onclick: () => openExperimentCompare(experiments) }, '对比实验'),
    el('button', { class: 'btn', onclick: () => newDatasetForm() }, '+ 新建数据集'),
    el('button', { class: 'btn primary', onclick: () => newExperimentForm() }, '+ 新建实验')));

  const experiments = ex.experiments || [];
  const datasets = ds.datasets || [];
  wrap.appendChild(el('div', { class: 'kpis', style: { marginBottom: '12px' } },
    kpi({ label: '实验数', value: num(experiments.length) }),
    kpi({ label: '数据集', value: num(datasets.length) }),
    kpi({ label: '最近通过率', value: experiments.length ? lastPassRate(experiments[0]) : '—',
      foot: experiments.length ? experiments[0].name : '还没有实验' }),
    kpi({ label: '样本总量', value: num(datasets.reduce((a, d) => a + (d.size || 0), 0)) })));

  wrap.appendChild(card('实验列表', '点一行看评估器明细与失败样本',
    experiments.length ? table([
      { label: '创建', render: x => el('span', { class: 'mono dim' }, timeShort(x.created_ms)) },
      { label: '实验', render: x => el('b', {}, x.name) },
      { label: '数据集', render: x => el('span', { class: 'chip' }, x.dataset || x.dataset_id || '—') },
      { label: 'Prompt', render: x => el('span', { class: 'mono dim' }, x.prompt_name ? `${x.prompt_name}@${x.prompt_version}` : '—') },
      { label: '模型', render: x => el('span', { class: 'mono dim' }, x.model || '—') },
      { label: '样本', align: 'right', render: x => num((x.results && x.results.items) || 0) },
      { label: '最低通过率', align: 'right', render: x => passRateCell(x) },
      { label: '状态', render: x => x.status === 'done' ? badge('ok') : x.status === 'failed' ? badge('error') : el('span', { class: 'chip' }, x.status) },
    ], experiments, (x) => openExperiment(x)) : el('div', { class: 'empty-cta' },
      el('div', {}, '还没有实验。三步走：① 新建数据集（从当前链路筛选里冻结一批样本）② 选评估器 ③ 跑回放看通过率。'),
      el('div', { class: 'row', style: { gap: '8px' } },
        el('button', { class: 'btn primary small', onclick: () => newDatasetForm() }, '① 新建数据集'),
        el('button', { class: 'btn small', onclick: () => newExperimentForm() }, '② 新建实验')))));

  wrap.appendChild(card('数据集', '从链路筛选结果冻结的样本，实验的输入',
    datasets.length ? table([
      { label: '创建', render: x => el('span', { class: 'mono dim' }, timeShort(x.created_ms)) },
      { label: '名称', render: x => el('b', {}, x.name) },
      { label: '筛选', render: x => el('span', { class: 'mono dim' }, x.query || '（全部）') },
      { label: '样本数', align: 'right', render: x => num(x.size) },
      { label: '窗口', render: x => el('span', { class: 'mono dim' }, `${timeShort(x.from_ms)} → ${timeShort(x.to_ms)}`) },
      {
        label: '', render: x => el('div', { class: 'row', style: { gap: '4px' } },
          el('button', {
            class: 'btn ghost small',
            onclick: (e) => { e.stopPropagation(); newExperimentForm(x.id); },
          }, '用这个跑实验'),
          el('button', {
            class: 'btn ghost small',
            onclick: (e) => {
              e.stopPropagation();
              if (!confirm(`删除数据集「${x.name}」？`)) return;
              fetch(`/api/v1/datasets/${x.id}`, { method: 'DELETE' }).then(() => refreshOn('experiments'));
            },
          }, '删除')),
      },
    ], datasets) : el('div', { class: 'empty-cta' },
      el('div', {}, '没有数据集。数据集 = 当前时间窗 + 筛选条件下的一批链路快照。'),
      el('button', { class: 'btn primary small', onclick: () => newDatasetForm() }, '+ 新建数据集'))));
  return wrap;
}

// Langfuse's signature eval workflow: put two runs of the same dataset next to
// each other and read the per-evaluator delta. Without this an experiment list
// is just a pile of percentages.
function openExperimentCompare(exps) {
  const done = (exps || []).filter(e => e.status === 'done');
  if (done.length < 2) { toast('至少需要两次已完成的实验'); return; }
  const same = done.filter(e => e.dataset_id === done[0].dataset_id);
  const pool = same.length >= 2 ? same : done;
  let a = pool[0], b = pool[1];
  const body = el('div');
  const pick = (cur, onPick) => el('select', {
    class: 'select',
    onchange: (e) => { onPick(pool.find(x => x.id === e.target.value) || pool[0]); },
  }, ...pool.map(x => el('option', { value: x.id, selected: x.id === cur.id }, `${x.name} · ${timeShort(x.created_ms)}`)));

  const evMap = (x) => new Map((((x.results || {}).evaluators) || []).map(v => [v.name, v]));
  const render = () => {
    body.innerHTML = '';
    const ma = evMap(a), mb = evMap(b);
    const names = [...new Set([...ma.keys(), ...mb.keys()])];
    const items = (x) => num(((x.results || {}).items) || 0);
    const drift = a.dataset_id !== b.dataset_id;
    body.appendChild(el('div', { class: 'filter-bar' },
      el('span', { class: 'sub' }, 'A'), pick(a, (x) => { a = x; render(); }),
      el('span', { class: 'sub' }, 'B'), pick(b, (x) => { b = x; render(); }),
      el('span', { class: 'chip' }, a.prompt_name ? `${a.prompt_name}@${a.prompt_version}` : '—'),
      el('span', { class: 'chip' }, b.prompt_name ? `${b.prompt_name}@${b.prompt_version}` : '—'),
      drift ? el('span', { class: 'chip', style: { borderColor: 'var(--amber)', color: 'var(--amber)' } }, '数据集不同，仅供参考') : null));
    body.appendChild(el('div', { class: 'kpis', style: { margin: '10px 0' } },
      kpi({ label: '样本 A', value: items(a), foot: a.model || '—' }),
      kpi({ label: '样本 B', value: items(b), foot: b.model || '—' }),
      (() => {
        // Neutral tone when nothing changed — green "+0.0pp" reads as an
        // improvement that did not happen.
        const ds = names.map(n => ((mb.get(n) || {}).pass_rate || 0) - ((ma.get(n) || {}).pass_rate || 0));
        const avg = ds.length ? ds.reduce((x, y) => x + y, 0) / ds.length : 0;
        const tone = !ds.length || Math.abs(avg) < 0.05 ? 'muted' : avg > 0 ? 'ok' : 'err';
        return kpi({
          label: '通过率变化',
          value: ds.length ? (avg >= 0 ? '+' : '') + avg.toFixed(1) + 'pp' : '—',
          tone,
          foot: `${ds.length} 个评估器${!ds.length || Math.abs(avg) < 0.05 ? ' · 无差异' : ''}`,
        });
      })()));
    body.appendChild(table([
      { label: '评估器', render: n => el('b', {}, n) },
      {
        label: 'A 通过率', align: 'right',
        render: n => el('span', { class: 'mono' }, ma.has(n) ? pct(ma.get(n).pass_rate, 1) : '—'),
      },
      {
        label: 'B 通过率', align: 'right',
        render: n => el('span', { class: 'mono' }, mb.has(n) ? pct(mb.get(n).pass_rate, 1) : '—'),
      },
      {
        label: 'Δ', align: 'right', render: (n) => {
          if (!ma.has(n) || !mb.has(n)) return el('span', { class: 'dim' }, '仅一侧有');
          const d = mb.get(n).pass_rate - ma.get(n).pass_rate;
          const tone = Math.abs(d) < 0.05 ? 'var(--muted)' : d > 0 ? 'var(--green)' : 'var(--red)';
          return el('span', { class: 'mono', style: { color: tone } },
            `${d >= 0 ? '+' : ''}${d.toFixed(1)}pp`);
        },
      },
      {
        label: '判定', render: (n) => {
          if (!ma.has(n) || !mb.has(n)) return el('span', { class: 'chip' }, '不可比');
          const d = mb.get(n).pass_rate - ma.get(n).pass_rate;
          if (Math.abs(d) < 0.05) return el('span', { class: 'chip' }, '持平');
          return d > 0
            ? el('span', { class: 'badge ok', style: { padding: '0 6px' } }, 'B 更好')
            : el('span', { class: 'badge error', style: { padding: '0 6px' } }, 'B 更差');
        },
      },
    ], names));
    body.appendChild(el('div', { class: 'sub', style: { marginTop: '10px' } },
      '注：实验是离线回放（用历史链路的真实输出跑规则评估器，不重新调用模型），所以同一数据集上两次实验通常持平；通过率差异只应来自数据集快照或评估器集合的变化。'));
  };
  render();
  drawerOpen('对比实验', body);
}

function lastPassRate(e) {
  const evs = (e.results && e.results.evaluators) || [];
  if (!evs.length) return '—';
  const worst = evs.reduce((a, b) => (a.pass_rate <= b.pass_rate ? a : b));
  return pct(worst.pass_rate, 1);
}

function passRateCell(x) {
  const evs = (x.results && x.results.evaluators) || [];
  if (!evs.length) return el('span', { class: 'dim' }, '—');
  const worst = evs.reduce((a, b) => (a.pass_rate <= b.pass_rate ? a : b));
  const color = worst.pass_rate >= 90 ? 'var(--green)' : worst.pass_rate >= 70 ? 'var(--amber)' : 'var(--red)';
  return el('span', { class: 'mono', style: { color } }, pct(worst.pass_rate, 1),
    el('span', { class: 'dim', style: { fontSize: '10px' } }, ` ${worst.name}`));
}

function openExperiment(x) {
  const r = x.results || {};
  const evs = r.evaluators || [];
  drawerOpen(`实验 ${x.name}`, el('div', {},
    el('div', { class: 'filter-bar' },
      el('span', { class: 'chip' }, x.dataset || x.dataset_id),
      el('span', { class: 'chip' }, `${num(r.items || 0)} 条链路`),
      x.model ? el('span', { class: 'chip' }, x.model) : null,
      el('span', { class: 'sub right' }, r.note || '')),
    evs.length ? table([
      { label: '评估器', render: e => el('b', {}, e.name) },
      { label: '样本', align: 'right', render: e => num(e.count) },
      { label: '通过', align: 'right', render: e => num(e.passed) },
      { label: '通过率', align: 'right', render: e => {
        const color = e.pass_rate >= 90 ? 'var(--green)' : e.pass_rate >= 70 ? 'var(--amber)' : 'var(--red)';
        return el('span', { class: 'mono', style: { color } }, pct(e.pass_rate, 1));
      } },
      { label: '平均分', align: 'right', render: e => el('span', { class: 'mono dim' }, String(e.mean)) },
      { label: '主要失败原因', render: e => el('span', { class: 'dim' }, (e.top_fail || []).map(t => `${t.label}×${t.count}`).join(' · ') || '—') },
    ], evs) : stateNote('实验还没跑完'),
    el('div', { style: { marginTop: '12px' } },
      (r.rows || []).length ? table([
        { label: '链路', render: t => el('span', { class: 'mono' }, shortId(t.trace_id, 12)) },
        { label: '服务', render: t => el('span', {}, t.service) },
        { label: '状态', render: t => t.status === 'error' ? badge('error') : badge('ok') },
        { label: '得分', render: t => el('span', { class: 'mono dim' },
          Object.entries(t.scores || {}).map(([k, v]) => `${k}:${v}`).join(' ')) },
        { label: '', render: t => el('button', { class: 'btn ghost small', onclick: () => navigate('trace/' + t.trace_id) }, '打开') },
      ], (r.rows || []).slice(0, 30), (t) => navigate('trace/' + t.trace_id)) : null)));
}

function newDatasetForm() {
  const name = el('input', { placeholder: '例如：退款失败样本 3h', value: `数据集 ${new Date().toLocaleString('zh-CN', { hour12: false }).slice(5, 16)}` });
  const query = el('input', { placeholder: '筛选（可空），例如 status:error service:cs-agent', value: state.query || '' });
  const limit = el('input', { type: 'number', value: '50', min: '1', max: '200' });
  const errorsOnly = el('input', { type: 'checkbox' });
  drawerOpen('新建数据集', el('div', {},
    formRow('名称', name), formRow('筛选', query), formRow('样本上限', limit),
    el('label', { class: 'form-row' }, el('span', {}, '只看失败'), el('div', {}, errorsOnly, el('span', { class: 'sub' }, ' 只取错误链路'))),
    el('div', { class: 'sub', style: { margin: '8px 0' } },
      `当前时间窗：${rangeLabel()}。数据集会冻结这批链路的 ID，后续实验不受时间窗影响。`),
    el('div', { class: 'row', style: { justifyContent: 'flex-end', gap: '8px' } },
      el('button', {
        class: 'btn primary',
        onclick: async () => {
          try {
            const d = await post('/api/v1/datasets', {
              name: name.value, query: query.value, limit: Number(limit.value) || 50,
              errors_only: errorsOnly.checked,
            });
            drawerCloseWidget();
            toast(`已创建数据集：${d.dataset.size} 条链路`);
            navigate('experiments');
          } catch (e) { toast('创建失败: ' + e.message); }
        },
      }, '创建数据集'))));
}

function newExperimentForm(datasetId) {
  Promise.all([get('/api/v1/datasets'), get('/api/v1/evaluators'), get('/api/v1/prompts').catch(() => ({}))]).then(([ds, ev, pr]) => {
    const datasets = ds.datasets || [];
    if (!datasets.length) {
      toast('先创建一个数据集');
      newDatasetForm();
      return;
    }
    const name = el('input', { placeholder: '例如：工具失败修复验证', value: `实验 ${new Date().toLocaleString('zh-CN', { hour12: false }).slice(5, 16)}` });
    const dsSel = el('select', {}, ...datasets.map(d => el('option', { value: d.id, selected: d.id === datasetId }, `${d.name}（${d.size} 条）`)));
    const evs = (ev.evaluators || []).filter(e => e.kind !== 'llm_judge');
    const checks = evs.map(e => {
      const cb = el('input', { type: 'checkbox', checked: ['tool_failure', 'truncated', 'empty_answer', 'pii_leak', 'latency'].includes(e.name) });
      return { name: e.name, cb, el: el('label', { class: 'col-picker-row' }, cb, el('span', {}, e.name), el('span', { class: 'sub' }, e.description)) };
    });
    const model = el('input', { placeholder: '可选：只做记录，例如 gpt-4o', value: '' });
    drawerOpen('新建实验', el('div', {},
      formRow('名称', name),
      formRow('数据集', dsSel),
      formRow('模型（记录用）', model),
      el('div', { class: 'form-row' }, el('span', {}, '评估器'),
        el('div', { class: 'col-picker' }, ...checks.map(c => c.el))),
      el('div', { class: 'sub', style: { margin: '8px 0' } },
        '实验会把数据集里的历史链路逐条喂给规则评估器（真实输出、不调用模型），统计每个评估器的通过率。'),
      el('div', { class: 'row', style: { justifyContent: 'flex-end', gap: '8px' } },
        el('button', {
          class: 'btn primary',
          onclick: async () => {
            const chosen = checks.filter(c => c.cb.checked).map(c => c.name);
            try {
              await post('/api/v1/experiments', {
                name: name.value, dataset_id: dsSel.value, model: model.value, evaluators: chosen,
              });
              drawerCloseWidget();
              toast('实验已提交，正在回放…');
              navigate('experiments');
            } catch (e) { toast('提交失败: ' + e.message); }
          },
        }, '开始回放'))));
  });
}

export async function prompts() {
  const d = await get('/api/v1/prompts');
  const list = d.prompts || [];
  const wrap = el('div');
  wrap.appendChild(PAGE('Prompt 注册表', `${rangeLabel()} · 版本化 · 与链路调用量/错误率关联`,
    el('button', { class: 'btn primary', onclick: () => newPromptForm() }, '+ 注册 Prompt 版本')));
  wrap.appendChild(el('div', { class: 'kpis', style: { marginBottom: '12px' } },
    kpi({ label: 'Prompt 数', value: num(list.length) }),
    kpi({ label: '版本数', value: num(list.reduce((a, p) => a + (p.versions || []).length, 0)) }),
    kpi({ label: '调用量', value: num(list.reduce((a, p) => a + (p.count || 0), 0)), foot: '按 span 上的 prompt 标签统计' }),
    kpi({ label: '未被调用', value: num(list.filter(p => p.unused).length), foot: '注册了但链路里没出现' })));

  wrap.appendChild(card('Prompt 版本', '点一行看版本明细与调用链路',
    list.length ? table([
      { label: 'Prompt', render: p => el('b', {}, p.name) },
      {
        label: '版本', render: p => (p.versions || []).length
          ? el('div', { class: 'row', style: { gap: '4px', flexWrap: 'wrap' } },
            ...(p.versions || []).slice(0, 4).map(v => el('span', { class: 'chip mono' }, v.version)))
          : el('button', {
            class: 'chip warn-chip', title: '链路里有调用，但注册表里没有这个 Prompt',
            onclick: (e) => { e.stopPropagation(); newPromptForm(p.name); },
          }, '未注册 · 去注册'),
      },
      { label: '调用', align: 'right', render: p => num(p.count) },
      { label: '错误率', align: 'right', render: p => p.count ? el('span', { class: 'mono', style: { color: p.errors / p.count > 0.1 ? 'var(--red)' : 'var(--muted)' } }, pct(p.errors / p.count * 100, 1)) : '—' },
      { label: '平均耗时', align: 'right', render: p => p.count ? ms(p.avg_ms) : '—' },
      { label: '成本', align: 'right', render: p => money(p.cost_usd) },
      { label: '', render: p => el('button', {
        class: 'btn ghost small',
        onclick: (e) => { e.stopPropagation(); navigate('traces', { query: `prompt:${p.name}` }); },
      }, '看调用链路') },
    ], list, (p) => openPrompt(p)) : el('div', { class: 'empty-cta' },
      el('div', {}, '还没有注册 Prompt。注册后，链路里带 gen_ai.prompt.name/version 的调用会自动归到对应版本。'),
      el('button', { class: 'btn primary small', onclick: () => newPromptForm() }, '+ 注册 Prompt 版本'))));
  return wrap;
}

function openPrompt(p) {
  drawerOpen(`Prompt ${p.name}`, el('div', {},
    table([
      { label: '版本', render: v => el('b', { class: 'mono' }, v.version) },
      { label: '模型', render: v => el('span', { class: 'dim' }, v.model || '—') },
      { label: '创建', render: v => el('span', { class: 'mono dim' }, timeShort(v.created_ms)) },
      { label: '说明', render: v => el('span', { class: 'clip' }, v.notes || '—') },
      { label: '', render: v => el('div', { class: 'row', style: { gap: '4px' } },
        el('button', { class: 'btn ghost small', onclick: () => { drawerCloseWidget(); navigate('traces', { query: `prompt:${p.name}` }); } }, '调用链路'),
        el('button', {
          class: 'btn ghost small',
          onclick: () => {
            if (!confirm(`删除 ${p.name}@${v.version}？`)) return;
            fetch(`/api/v1/prompts/${encodeURIComponent(p.name)}/${encodeURIComponent(v.version)}`, { method: 'DELETE' })
              .then(() => { drawerCloseWidget(); refreshOn('prompts'); });
          },
        }, '删除')) },
    ], p.versions || []),
    (p.versions || []).map(v => el('div', { style: { marginTop: '10px' } },
      el('div', { class: 'sub' }, `${v.version} 正文`),
      el('pre', { class: 'block' }, v.body || '（未填写正文）')))));
}

function newPromptForm(prefillName) {
  const name = el('input', { placeholder: '例如 support-refund', value: prefillName || '' });
  const version = el('input', { placeholder: '例如 v3', value: 'v1' });
  const model = el('input', { placeholder: '例如 gpt-4o（可空）' });
  const notes = el('input', { placeholder: '这次改了什么（可空）' });
  const body = el('textarea', { rows: '8', placeholder: 'Prompt 正文…' });
  drawerOpen('注册 Prompt 版本', el('div', {},
    formRow('名称', name), formRow('版本', version), formRow('模型', model), formRow('说明', notes),
    el('label', { class: 'form-row' }, el('span', {}, '正文'), body),
    el('div', { class: 'row', style: { justifyContent: 'flex-end', gap: '8px' } },
      el('button', {
        class: 'btn primary',
        onclick: async () => {
          try {
            await post('/api/v1/prompts', { name: name.value, version: version.value, model: model.value, notes: notes.value, body: body.value });
            drawerCloseWidget();
            toast('已注册');
            navigate('prompts');
          } catch (e) { toast('注册失败: ' + e.message); }
        },
      }, '保存版本'))));
}

// The ingest self-check exercises the *real* OTLP paths (protobuf, gzip, gRPC)
// from the server side. The old button only posted the native JSON format, so a
// green toast proved nothing about whether an SDK could actually connect.
async function runIngestSelftest() {
  const body = el('div', {},
    el('div', { class: 'sub', style: { marginBottom: '10px' } }, '正在用真实 OTLP 报文探测本机三个入口…'));
  drawerOpen('OTLP 接入自检', body);
  try {
    const r = await fetch('/api/v1/ingest/selftest', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
    });
    const d = await r.json();
    body.innerHTML = '';
    body.appendChild(el('div', { class: 'sub', style: { marginBottom: '10px' } },
      `${d.ok}/${d.total} 条接入路径可用`));
    for (const it of d.results || []) {
      body.appendChild(el('div', {
        class: 'row',
        style: { alignItems: 'flex-start', gap: '10px', padding: '10px 0', borderBottom: '1px solid var(--border-soft)' },
      },
      el('span', { class: 'badge ' + (it.ok ? 'ok' : 'error') }, it.ok ? 'OK' : 'FAIL'),
      el('div', { style: { minWidth: '0', flex: '1' } },
        el('div', {}, el('b', {}, it.protocol)),
        el('div', { class: 'mono dim', style: { fontSize: '11px', wordBreak: 'break-all' } }, it.target || '—'),
        el('div', { class: 'sub', style: { marginTop: '2px' } }, it.detail || ''))));
    }
    toast(d.ok === d.total ? '全部 OTLP 接入路径可用' : `有 ${d.total - d.ok} 条路径不可用`);
    resetFreshCache();
  } catch (e) {
    body.appendChild(el('div', { class: 'sub' }, '自检失败：' + e.message));
  }
}

// Send one synthetic trace through the public ingest API: the fastest way for
// a new operator to confirm the pipeline is wired end to end.
async function sendTestTrace() {
  const now = Date.now();
  const tid = 'demo' + Math.random().toString(16).slice(2, 14);
  const mk = (i, name, kind, dur, status, extra = {}) => ({
    trace_id: tid, span_id: tid + i, parent_span_id: i ? tid + '0' : '',
    name, kind, service: 'demo-service', agent: 'DemoAgent',
    start_ms: now, end_ms: now + dur, duration_ms: dur, status,
    ...extra,
  });
  const spans = [
    mk(0, 'agent.run', 'agent', 1200, 'ok'),
    mk(1, 'llm.chat', 'llm', 900, 'ok', { model: 'gpt-4o', input_tokens: 320, output_tokens: 120, cost_usd: 0.0021, input_preview: '演示：帮我查一下订单状态', output_preview: '您的订单已发货，预计明天送达。' }),
    mk(2, 'tool.query_order', 'tool', 120, 'ok', { tool_name: 'query_order', input_preview: '{"order_id":"20241105001"}' }),
  ];
  try {
    const r = await fetch('/api/v1/ingest/spans', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ spans }),
    });
    if (!r.ok) throw new Error(await r.text());
    toast('已发送测试链路，2 秒后可在「链路」页看到');
    resetFreshCache();
    setTimeout(() => { resetFreshCache(); navigate('traces', { query: `trace:${tid}` }); }, 2200);
  } catch (e) {
    toast('发送失败: ' + e.message);
  }
}


// Refresh the current page only if the user is still on it: a late async
// callback used to yank the operator back (storage -> cost -> storage).
function refreshOn(route) {
  if ((location.hash || '').includes('/' + route)) navigate(route);
}


// ── first-run experience ───────────────────────────────────────────────────
// A brand-new install has no data at all; "没有匹配的数据" is a dead end for
// someone who has not wired ingestion yet. These helpers tell them what to do.
let _fresh = { at: 0, empty: false };
function resetFreshCache() { _fresh = { at: 0, empty: false }; }
async function isFreshInstall() {
  if (Date.now() - _fresh.at < 30_000) return _fresh.empty;
  try {
    const d = await get('/api/v1/overview', { from: '24h' });
    _fresh = { at: Date.now(), empty: (d.overview?.traces || 0) === 0 };
  } catch { _fresh = { at: Date.now(), empty: false }; }
  return _fresh.empty;
}

function emptyDataCard(what = '数据') {
  return el('div', { class: 'card first-run' },
    el('div', { class: 'fr-badge' }, '还没有任何数据'),
    el('div', { class: 'fr-title' }, `这个页面会显示${what}，但现在还没有收到任何链路。`),
    el('div', { class: 'fr-steps' },
      el('div', { class: 'fr-step' }, el('b', {}, '① 最快验证'), el('span', {}, '点下面的「发送测试链路」，2 秒后就能看到真实数据。')),
      el('div', { class: 'fr-step' }, el('b', {}, '② 接入自己的 Agent'), el('span', {}, '把 OTLP 指到 :4318（或 POST /api/v1/ingest/spans），见「接入管道」页。')),
      el('div', { class: 'fr-step' }, el('b', {}, '③ 回来看结果'), el('span', {}, '问题/告警会在数据进入后 1 分钟内自动产生。'))),
    el('div', { class: 'row', style: { gap: '8px', marginTop: '12px' } },
      el('button', { class: 'btn primary', onclick: () => sendTestTrace() }, '发送测试链路'),
      el('button', { class: 'btn', onclick: () => navigate('pipeline') }, '查看接入方式')));
}

// Query values with spaces / parens must be quoted or the parser rejects them.
function quoteVal(v) {
  const s = String(v == null ? '' : v);
  return /^[A-Za-z0-9_.:\-*@]+$/.test(s) ? s : '"' + s.replace(/"/g, '') + '"';
}

// ---------------------------------------------------------------------------
// Platform
// ---------------------------------------------------------------------------
export async function pipeline() {
  // The trend only needs the series endpoint: /overview recomputes the whole
  // landing page (overview + facets + freshness) and doubled the first paint.
  const [d, ser] = await Promise.all([
    get('/api/v1/platform/pipeline'),
    get('/api/v1/series', { step_ms: 300000 }).catch(() => null),
  ]);
  const p = d.pipeline, c = d.config;
  const series = (ser?.series || []).filter(x => x.count > 0);
  const wrap = el('div');
  wrap.appendChild(PAGE('接入管道', '平台视角：吞吐 · 队列 · 背压 · 丢弃 · 限流',
    el('button', { class: 'btn', onclick: () => copy('curl -X POST http://<host>:4318/v1/traces -H "Content-Type: application/json" -d @trace.json', '已复制 OTLP 接入命令') }, '复制接入命令'),
    el('button', { class: 'btn', onclick: () => runIngestSelftest() }, 'OTLP 接入自检'),
    el('button', { class: 'btn primary', onclick: () => sendTestTrace() }, '发送测试链路')));
  wrap.appendChild(el('div', { class: 'kpis', style: { marginBottom: '12px' } },
    kpi({ label: '实时 QPS', value: num(p.ingest_qps), foot: '最近 1 秒' }),
    kpi({ label: '已接收 span', value: num(p.accepted_spans) }),
    kpi({ label: '队列深度', value: num(p.queue_depth), tone: p.queue_depth > 1000 ? 'warn' : '', foot: `容量 ${num(c.queue_size * c.shards)}` }),
    kpi({ label: '丢弃 / 拒绝', value: num(p.dropped_spans), tone: p.dropped_spans > 0 ? 'warn' : 'ok', foot: `拒绝 ${num(p.rejected_spans)} · 限流 ${num(p.rate_limited)}` }),
    kpi({ label: 'Flush 延迟', value: ms(p.flush_latency_ms), foot: `批量 ${c.batch_rows} 行 / 1s` }),
    kpi({ label: 'Spool 积压', value: byteSize(p.spool_bytes), foot: `运行 ${Math.round(p.uptime_seconds / 60)} 分钟` })));
  wrap.appendChild(el('div', { class: 'grid', style: { gridTemplateColumns: 'repeat(auto-fit, minmax(360px, 1fr))' } },
    card('运行时配置', '本次进程生效的参数',
      el('dl', { class: 'kv' },
        ...[['角色', c.role], ['存储', c.storage], ['消息总线', c.bus], ['分片数', c.shards],
        ['队列/分片', c.queue_size], ['批大小', c.batch_rows], ['全局限流', c.rate_limit || '不限'],
        ['内容采样', c.content_sampling + '%']].map(([k, v]) => [el('dt', {}, k), el('dd', { class: 'mono' }, String(v))]))),
    card('接入方式', '任意 OTel SDK 只改 endpoint，30 秒内就能在「链路」里看到',
      el('dl', { class: 'kv' },
        [['OTLP/gRPC', 'host:4317 · Python / Java / .NET 默认'],
          ['OTLP/HTTP', 'POST http://<host>:4318/v1/traces · protobuf 或 JSON，支持 gzip'],
          ['原生批量', 'POST http://<host>:8686/api/v1/ingest/spans'],
          ['SDK', 'OpenTelemetry GenAI 语义约定（gen_ai.*）']].map(([k, v]) =>
          [el('dt', {}, k), el('dd', { class: 'mono', style: { fontSize: '11px', wordBreak: 'break-all' } }, v)]))),
    card('背压策略', '为什么不会拖垮 Agent',
      el('div', { class: 'sub', style: { lineHeight: '1.9' } },
        '① 队列满 → 落盘 spool，不阻塞请求；② spool 后台回放，可跨重启；',
        '③ 限流返回 429，客户端退避；④ 真丢弃计入 dropped_spans。',
        el('br'), el('b', {}, '生产建议：'), ' enqueue 永不阻塞是硬性设计。'))));

  // The page used to end here with ~60% of the viewport empty; the trend
  // answers "is the pipeline keeping up?" instead of a single instant sample.
  if (series.length > 1) {
    wrap.appendChild(el('div', { class: 'section' },
      card('吞吐与失败趋势', `${rangeLabel()} · 左：链路 / 分钟，右：失败数 / 分钟`,
        lineChart({
          series: [
            { name: '链路', color: 'var(--chart-1)', points: series.map(x => [x.ts_ms, x.count]), area: true },
            { name: '失败', color: 'var(--red)', points: series.map(x => [x.ts_ms, x.errors]), axis: 'right', area: false },
          ],
          height: 160, yFmt: v => num(v), onBrush: applyRange,
        }))));
  }
  return wrap;
}

export async function catalog() {
  const d = await get('/api/v1/platform/catalog');
  const wrap = el('div');
  if (!(d.service || []).length && (await isFreshInstall())) {
    wrap.appendChild(PAGE('资产目录', '服务 · Agent · 模型 · 工具 · Prompt 的实体清单'));
    wrap.appendChild(emptyDataCard('服务 / 模型 / 工具清单'));
    return wrap;
  }
  wrap.appendChild(PAGE('资产目录', '服务 · Agent · 模型 · 工具 · Prompt 的实体清单'));
  wrap.appendChild(card('实体', `${rangeLabel()}`,
    tabs([['service', '服务'], ['agent', 'Agent'], ['model', '模型'], ['tool', '工具'], ['prompt', 'Prompt']]
      .map(([k, label]) => ({
        label, count: (d[k] || []).length,
        render: () => table([
          { label: '名称', render: r => el('b', {}, r.key) },
          // Every tab counts spans (a tool call is a span too). Say so: the
          // drill-down opens the trace list, which counts fewer rows.
          { label: 'Span 数', align: 'right', render: r => num(r.count) },
          { label: '错误率', align: 'right', render: r => pct(r.count ? r.errors / r.count * 100 : 0) },
          { label: '平均耗时', align: 'right', render: r => ms(r.avg_ms) },
          { label: 'P95', align: 'right', render: r => ms(r.p95) },
          { label: 'Token', align: 'right', render: r => num(r.tokens) },
          { label: '成本', align: 'right', render: r => money(r.cost_usd) },
          { label: '占比', align: 'right', render: r => pct(r.share) },
          {
            label: '', render: r => el('div', { class: 'row', style: { gap: '4px' } },
              el('button', {
                class: 'btn ghost small',
                title: '打开包含该实体的链路列表（按链路计数，数量小于 Span 数）',
                onclick: (e) => { e.stopPropagation(); navigate('traces', { query: `${k}:${quoteVal(r.key)}` }); },
              }, '看链路 →'),
              el('button', {
                class: 'btn ghost small',
                onclick: (e) => { e.stopPropagation(); openCopilot(`${k} ${r.key} 最近为什么异常？错误率 ${pct(r.count ? r.errors / r.count * 100 : 0)}`); },
              }, '问 Copilot')),
          },
        ], (d[k] || []).filter(r => r.key && !/^\(unknown\)$|^\(none\)$/.test(r.key)),
          (r) => navigate('traces', { query: `${k}:${quoteVal(r.key)}` })),
      })))));
  return wrap;
}

export async function storage() {
  const [d, meta] = await Promise.all([
    get('/api/v1/platform/storage'),
    get('/api/v1/meta').catch(() => null),
  ]);
  const wrap = el('div');
  wrap.appendChild(PAGE('存储治理', `引擎 ${d.driver} · 元数据保留 ${d.retention.metadata_days} 天 · 内容保留 ${d.retention.content_days} 天`,
    el('button', { class: 'btn', onclick: () => navigate('platform') }, '容量与成本'),
    el('button', {
      class: 'btn primary',
      onclick: async () => {
        try {
          const r = await post('/api/v1/platform/rollup/verify', {});
          toast(r.repaired ? `已校验并修复 ${r.repaired} 分钟` : '聚合已是最新，无需修复');
          refreshOn('storage');
        }
        catch (e) { toast('校验失败: ' + e.message); }
      },
    }, '校验聚合')));
  if (meta) {
    const lagMin = Math.round((meta.rollup_lag_ms || 0) / 60000);
    const uncovered = meta.rollup_uncovered_minutes || 0;
    wrap.appendChild(el('div', { class: 'kpis', style: { marginBottom: '12px' } },
      kpi({ label: '聚合延迟', value: lagMin >= 1 ? `${lagMin}m` : '实时', tone: lagMin >= 5 ? 'warn' : 'ok',
        foot: 'rollup watermark 落后时长' }),
      kpi({ label: '未聚合分钟', value: num(uncovered), tone: uncovered ? 'bad' : 'ok',
        foot: uncovered ? '这些分钟的数字会偏小，点「校验聚合」' : '最近 3 小时全部已聚合' }),
      kpi({ label: '表数量', value: num((d.tables || []).length) }),
      kpi({ label: '总行数', value: num((d.tables || []).reduce((a, t) => a + (t.rows || 0), 0)) })));
  }
  // 26 tables now (rollups, control plane): sort by size, hide empty ones.
  const allTables = (d.tables || []).slice().sort((a, b) => (b.bytes - a.bytes) || (b.rows - a.rows));
  const used = allTables.filter(t => t.rows > 0);
  const empty = allTables.filter(t => !t.rows);
  wrap.appendChild(card('表统计',
    `行数 / 估算体积 / 时间跨度 · ${used.length} 张有数据的表${empty.length ? ` · ${empty.length} 张空表` : ''}`,
    table([
      { label: '表', render: r => el('b', {}, r.name) },
      { label: '行数', align: 'right', render: r => num(r.rows) },
      { label: '体积', align: 'right', render: r => (r.bytes ? byteSize(r.bytes) : el('span', { class: 'dim' }, '统计中')) },
      { label: '最早数据', render: r => r.oldest_ms ? dateTime(r.oldest_ms) : el('span', { class: 'dim' }, '—') },
      { label: '最新数据', render: r => r.newest_ms ? el('span', { title: dateTime(r.newest_ms) }, ago(r.newest_ms)) : el('span', { class: 'dim' }, '—') },
    ], used, null, { empty: stateNote('还没有写入任何数据') })));
  if (empty.length) {
    wrap.appendChild(el('div', { style: { height: '10px' } }));
    wrap.appendChild(card('空表', `${empty.map(t => t.name).join(' · ')}`,
      el('div', { class: 'sub' }, '尚未写入数据；表已按 schema 建好，首次写入后会自动出现在上表。')));
  }
  wrap.appendChild(el('div', { style: { height: '12px' } }));
  wrap.appendChild(card('留存与归档', null, stateNote(
    `元数据 ${d.retention.metadata_days} 天（ClickHouse 列级 TTL），内容 ${d.retention.content_days} 天，之后由 TTL 移动到对象存储${d.retention.archive ? '（已启用）' : '（当前未启用）'}。`)));
  return wrap;
}

export async function cost() {
  const [d, series] = await Promise.all([
    get('/api/v1/platform/cost'),
    get('/api/v1/series', { step_ms: 300000 }).catch(() => null),
  ]);
  const pts = (series?.series || []).map(x => [x.ts_ms, x.cost_usd]);
  const tokens = (series?.series || []).map(x => [x.ts_ms, x.tokens]);
  const wrap = el('div');
  wrap.appendChild(PAGE('成本分摊', `${rangeLabel()} · 总计 ${money(d.total_cost_usd)}`,
    el('button', { class: 'btn', onclick: () => navigate('cost') }, '刷新')));
  const peak = pts.reduce((m, p) => Math.max(m, p[1]), 0);
  const avg = pts.length ? pts.reduce((a, p) => a + p[1], 0) / pts.length : 0;
  wrap.appendChild(el('div', { class: 'kpi-row', style: { marginBottom: '14px' } },
    kpi({ label: '窗口总成本', value: money(d.total_cost_usd) }),
    kpi({ label: '峰值 / 桶', value: money(peak), foot: '按时间分桶' }),
    kpi({ label: '均值 / 桶', value: money(avg) }),
    kpi({ label: 'Token', value: num((series?.series || []).reduce((a, x) => a + x.tokens, 0)) })));
  wrap.appendChild(card('成本趋势', '拖拽框选可缩小时间范围', lineChart({
    series: [
      { name: '成本 USD', color: 'var(--chart-3)', points: pts, area: true },
      { name: 'token', color: 'var(--chart-1)', points: tokens, axis: 'right' },
    ],
    height: 170, onBrush: applyRange,
  })));
  wrap.appendChild(el('div', { style: { height: '12px' } }));
  wrap.appendChild(el('div', { class: 'grid', style: { gridTemplateColumns: 'repeat(auto-fit, minmax(380px, 1fr))' } },
    card('按模型', 'USD · 点击下钻', barChart({
      horizontal: true, valueFmt: money,
      items: (d.by_model || []).slice(0, 8).filter(r => r.cost_usd > 0).map(r => ({ label: r.key, value: r.cost_usd })),
      onClick: (it) => navigate('traces', { query: `model:${it.label}` }),
    })),
    card('按 Agent', 'USD', barChart({
      horizontal: true, valueFmt: money,
      items: (d.by_agent || []).filter(r => r.cost_usd > 0).map(r => ({ label: r.key, value: r.cost_usd })),
      onClick: (it) => navigate('traces', { query: `agent:${it.label}` }),
    })),
    card('按租户', 'USD', barChart({
      horizontal: true, valueFmt: money,
      items: (d.by_tenant || []).filter(r => r.cost_usd > 0).map(r => ({ label: r.key, value: r.cost_usd })),
    })),
    card('价目表', 'USD / 1M tokens',
      table([
        { label: '模型', key: 'model' },
        { label: '输入', align: 'right', render: r => '$' + r.in },
        { label: '输出', align: 'right', render: r => '$' + r.out },
      ], Object.entries(d.price_table || {}).filter(([k]) => k !== 'default').map(([k, v]) => ({ model: k, in: String(v[0]), out: String(v[1]) }))))));
  return wrap;
}

export async function audit() {
  const d = await get('/api/v1/platform/audit', { limit: 200 });
  const wrap = el('div');
  wrap.appendChild(PAGE('审计日志', '谁在什么时候查询/导出/修改了什么',
    el('button', {
      class: 'btn',
      onclick: () => {
        const head = 'ts,user,role,action,target,detail,ip';
        const body = (d.audit || []).map(r => [r.ts_ms, r.user, r.role, r.action, r.target, r.detail, r.ip]
          .map(v => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`).join(',')).join('\n');
        download('audit.csv', head + '\n' + body);
      },
    }, '导出 CSV')));
  const rows = d.audit || [];
  const q = el('input', { placeholder: '过滤：用户 / 动作 / 目标 / IP', style: { width: '280px' } });
  const host = el('div', { class: 'tbl-fixed' });
  const renderRows = () => {
    const term = q.value.trim().toLowerCase();
    const list = term ? rows.filter(r => [r.user, r.action, r.target, r.ip, r.detail].join(' ').toLowerCase().includes(term)) : rows;
    host.replaceChildren(table([
      { label: '时间', width: '150px', render: r => el('span', { class: 'mono dim' }, dateTime(r.ts_ms)) },
      { label: '用户', width: '90px', key: 'user' },
      { label: '角色', width: '70px', render: r => el('span', { class: 'chip' }, r.role) },
      { label: '动作', width: '130px', key: 'action' },
      { label: '目标', width: '180px', render: r => el('span', { class: 'mono clip' }, r.target) },
      { label: '详情', render: r => el('span', { class: 'clip dim', title: r.detail || '' }, r.detail) },
      { label: 'IP', width: '110px', render: r => el('span', { class: 'mono dim' }, r.ip) },
    ], list));
  };
  q.addEventListener('input', renderRows);
  renderRows();
  wrap.appendChild(card(el('div', { class: 'row', style: { gap: '10px', alignItems: 'center' } }, '最近 200 条', q),
    '按用户/动作/目标过滤', host));
  return wrap;
}

// Ranked root-cause hypotheses: every row is a concrete subject + evidence and
// two one-click actions (open the sample trace at the failing span / filter by it).
function rootCauseSection(rc) {
  if (!rc || !rc.hypotheses || !rc.hypotheses.length) {
    return stateNote('数据不足，无法自动定位根因（可扩大时间窗，或先看错误聚类）');
  }
  const box = el('div', {});
  box.appendChild(el('div', { class: 'sub', style: { marginBottom: '8px' } }, rc.summary || ''));
  for (const h of rc.hypotheses) {
    box.appendChild(el('div', { class: 'hyp' },
      el('div', { class: 'hyp-head' },
        el('span', { class: 'rank' }, `#${h.rank}`),
        el('span', { class: 'chip' }, h.kind),
        el('b', { class: 'hyp-title' }, h.title),
        el('span', { class: 'conf', title: '置信度' }, Math.round((h.confidence || 0) * 100) + '%'),
        el('div', { class: 'row', style: { gap: '6px', marginLeft: 'auto' } },
          h.trace_id ? el('button', {
            class: 'btn small primary',
            title: '打开样例链路并定位到失败 span',
            onclick: () => navigate('trace/' + h.trace_id, h.span_id ? { span: h.span_id } : {}),
          }, '打开样例') : null,
          el('button', {
            class: 'btn small',
            onclick: () => navigate('traces', { from: String(rc.from_ms), to: String(rc.to_ms), query: h.query || '' }),
          }, '只看这个'))),
      el('div', { class: 'hyp-detail' }, h.detail || ''),
      h.evidence ? el('div', { class: 'hyp-ev' }, JSON.stringify(h.evidence)) : null));
  }
  if (rc.first_bad) {
    const fb = rc.first_bad;
    box.appendChild(el('div', { class: 'row', style: { marginTop: '10px', gap: '8px' } },
      el('span', { class: 'sub' }, `首次出现：${dateTime(fb.start_ms)} · ${fb.error_type}${fb.service ? ' · ' + fb.service : ''}`),
      el('button', {
        class: 'btn small', onclick: () => navigate('trace/' + fb.trace_id, fb.span_id ? { span: fb.span_id } : {}),
      }, '看首个异常 →')));
  }
  return box;
}

// Problem drill-down: window, affected entities, error clusters, sample traces
// and pre-filtered jumps (Dynatrace Problems → evidence flow).
async function problemDrawer(id) {
  drawerOpen('加载中…', skeleton('rows', 5));
  let d;
  try { d = await get(`/api/v1/problems/${encodeURIComponent(id)}`); }
  catch (e) { toast('加载失败: ' + e.message); return; }
  const p = d.problem;
  const from = d.window.from_ms, to = d.window.to_ms;
  const goto = (patch) => navigate('traces', { from: String(from), to: String(to), ...patch });

  const body = el('div', {},
    el('div', { class: 'filter-bar' },
      badge(p.severity), el('span', { class: 'chip' }, p.status),
      el('span', { class: 'sub' }, `${dateTime(from)} → ${dateTime(to)}`),
      el('div', { class: 'right row', style: { gap: '6px' } },
        el('button', { class: 'btn small', onclick: () => goto({ query: d.queries.errors, analyze: '1' }) }, '错误链路'),
        el('button', { class: 'btn small', onclick: () => goto({ query: d.queries.slow }) }, '慢链路'),
        el('button', { class: 'btn small', onclick: () => goto({ errors: '1' }) }, '全部错误聚类'),
        el('button', {
          class: 'btn small', onclick: async () => {
            const now = Date.now();
            await post('/api/v1/silences', {
              matchers: { severity: p.severity, ...(p.service && p.service !== 'all' ? { service: p.service } : {}) },
              start_ms: now, end_ms: now + 3600_000, comment: '来自问题: ' + p.title,
            });
            toast('已静音 1 小时');
          },
        }, '静音 1h'))),
    card('根因（自动定位）', '按「超出上周期的增量」排序，每一行都能一键跳到失败 span',
      rootCauseSection(d.root_cause)),
    el('div', { class: 'grid', style: { gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))' } },
      el('div', {},
        el('div', { class: 'sub', style: { marginBottom: '6px' } }, '证据'),
        el('div', { class: 'pcard ' + p.severity, style: { border: '1px solid var(--border)' } },
          el('div', { class: 'sec' },
            el('b', {}, '根因'), el('span', {}, p.root_cause || '—'),
            el('b', {}, '影响'), el('span', {}, p.impact || '—'),
            el('b', {}, '建议'), el('span', {}, p.suggestion || '—')))),
      el('div', {},
        el('div', { class: 'sub', style: { marginBottom: '6px' } }, '该窗口的错误量'),
        lineChart({
          series: [{ name: 'errors', color: 'var(--red)', points: (d.series || []).map(x => [x.ts_ms, x.errors]), area: true }],
          height: 120, onSelect: (ts) => goto({ from: String(ts - 60000), to: String(ts + 60000) }),
        }))),
    card('受影响实体', '按服务 / 模型 / 工具拆分，点击下钻', (d.impact || []).length
      ? table([
        { label: '实体', render: x => el('b', {}, x.key) },
        { label: '请求', align: 'right', render: x => num(x.count) },
        { label: '错误', align: 'right', render: x => num(x.errors) },
        { label: '错误率', align: 'right', render: x => el('span', { class: 'mono', style: { color: x.count && x.errors / x.count > 0.2 ? 'var(--red)' : 'var(--text-dim)' } }, pct(x.count ? x.errors / x.count * 100 : 0)) },
        { label: 'P95', align: 'right', render: x => ms(x.p95) },
        { label: '', render: x => el('button', { class: 'btn ghost small', onclick: () => goto({ query: `service:${x.key}` }) }, '只看') },
      ], d.impact) : stateNote('无实体数据')),
    card('错误聚类', '点击查看同类错误或样例链路', (d.errors || []).length
      ? table([
        { label: '类型', render: x => el('b', {}, x.type) },
        { label: '消息', render: x => el('span', { class: 'clip', style: { color: 'var(--text-dim)' } }, x.message) },
        { label: '次数', align: 'right', render: x => num(x.count) },
        { label: '', render: x => el('div', { class: 'row', style: { gap: '4px' } },
          el('button', { class: 'btn ghost small', onclick: () => goto({ query: 'status:error' }) }, '同类'),
          x.trace_id ? el('button', { class: 'btn ghost small', onclick: () => navigate('trace/' + x.trace_id) }, '样例') : null) },
      ], d.errors) : stateNote('窗口内没有错误')),
    card('样例链路', '错误优先，其次是最慢的', (d.traces || []).length
      ? table([
        { label: '时间', render: x => el('span', { class: 'mono dim' }, timeShort(x.start_ms)) },
        { label: '服务', render: x => el('span', {}, x.service) },
        { label: '耗时', align: 'right', render: x => ms(x.duration_ms) },
        { label: '状态', render: x => x.error_count ? badge('error') : badge('ok') },
        { label: '', render: x => el('button', { class: 'btn ghost small', onclick: () => navigate('trace/' + x.trace_id) }, '打开') },
      ], d.traces) : stateNote('无样例')));
  drawerOpen(p.title, body);
}

async function alertDrawer(id) {
  drawerOpen('加载中…', skeleton('rows', 4));
  let d;
  try { d = await get(`/api/v1/alerts/${encodeURIComponent(id)}/context`); }
  catch (e) {
    // Never leave the drawer stuck on "加载中…"
    drawerOpen('告警上下文加载失败', el('div', { class: 'ai-error' },
      el('b', {}, '接口返回错误'), el('div', { class: 'sub' }, e.message || String(e)),
      el('div', { class: 'row', style: { marginTop: '8px', gap: '8px' } },
        el('button', { class: 'btn small primary', onclick: () => alertDrawer(id) }, '重试'),
        el('button', { class: 'btn small', onclick: () => navigate('alerts') }, '返回列表'))));
    return;
  }
  const a = d.alert;
  const from = d.window.from_ms, to = d.window.to_ms;
  const goto = (patch) => navigate('traces', { from: String(from), to: String(to), ...patch });
  const aiHost = el('div', { style: { marginBottom: '10px' } });
  drawerOpen(a.title, el('div', {},
    el('div', { class: 'filter-bar' },
      badge(a.severity), el('span', { class: 'chip' }, a.status),
      el('span', { class: 'sub' }, a.message || ''),
      el('div', { class: 'right' },
        el('button', { class: 'btn small', onclick: () => goto({ query: d.queries.errors, analyze: '1' }) }, '错误链路'),
        el('button', { class: 'btn small', onclick: () => goto({ analyze: '1' }) }, '归因分析'),
        el('button', {
          class: 'btn small primary',
          onclick: () => openCopilot('这条告警为什么触发？和哪个问题相关？', { kind: 'alert', id: a.id }),
        }, '问 Copilot'))),
    aiHost,
    (() => {
      // Plot the metric the rule actually evaluates, not a generic error count:
      // a ">15%" threshold drawn on an absolute-count axis explains nothing.
      const rule = d.rule || {};
      const metric = rule.metric || 'error_rate';
      const winMs = Math.max(60000, (rule.window_s || 300) * 1000);
      // Aggregate exactly like the rule does (sum over its window), so the line
      // and the threshold are on the same scale and the fire point is visible.
      const bucket = new Map();
      for (const x of (d.series || [])) {
        const k = Math.floor(x.ts_ms / winMs) * winMs;
        const b = bucket.get(k) || { ts: k, count: 0, errors: 0, cost: 0, p95: 0 };
        b.count += x.count; b.errors += x.errors; b.cost += x.cost_usd;
        b.p95 = Math.max(b.p95, x.p95);
        bucket.set(k, b);
      }
      const rows = [...bucket.values()].sort((a, b) => a.ts - b.ts);
      const pick = {
        error_rate: (x) => (x.count ? (x.errors / x.count) * 100 : 0),
        tool_error_rate: (x) => (x.count ? (x.errors / x.count) * 100 : 0),
        p95_latency: (x) => x.p95,
        cost: (x) => x.cost,
      }[metric] || ((x) => x.errors);
      const unit = metric === 'p95_latency' ? ' ms' : metric === 'cost' ? ' USD' : '%';
      return lineChart({
        series: [{ name: metric, color: 'var(--red)', points: rows.map(x => [x.ts, pick(x)]), area: true }],
        height: 140,
        yFmt: (v) => (metric === 'cost' ? '$' + v.toFixed(2) : metric === 'p95_latency' ? ms(v) : num(v)),
        hlines: [{ y: a.threshold, label: `阈值 ${a.threshold}${unit}`, color: 'var(--chart-3)' }],
        markers: [{ ts: a.started_ms, label: '触发' }],
      });
    })(),
    (d.related_problems || []).length ? card('相关问题', '同一范围、时间重叠的自动诊断问题',
      el('div', {}, ...d.related_problems.map(p => el('div', { class: 'hyp-row' },
        el('span', { class: 'sev sev-' + p.severity }, (p.severity || '').toUpperCase()),
        el('b', {}, p.title),
        el('span', { class: 'conf' }, p.status),
        el('button', { class: 'btn small primary', onclick: () => navigate('problem/' + p.id) }, '打开根因 →'))))) : null,
    card('根因（自动定位）', '置信度 = 超出基线的增量占比', rootCauseSection(d.root_cause)),
    card('受影响服务', '', (d.impact || []).length
      ? table([
        { label: '服务', render: x => el('b', {}, x.key) },
        { label: '请求', align: 'right', render: x => num(x.count) },
        { label: '错误', align: 'right', render: x => num(x.errors) },
        { label: '', render: x => el('button', { class: 'btn ghost small', onclick: () => goto({ query: `service:${x.key}` }) }, '只看') },
      ], d.impact) : stateNote('无数据')),
    card('错误聚类', '', (d.errors || []).length
      ? table([
        { label: '类型', render: x => el('b', {}, x.type) },
        { label: '消息', render: x => el('span', { class: 'clip dim' }, x.message) },
        { label: '次数', align: 'right', render: x => num(x.count) },
      ], d.errors) : stateNote('无错误')),
    card('样例链路', '', (d.traces || []).length
      ? table([
        { label: '时间', render: x => el('span', { class: 'mono dim' }, timeShort(x.start_ms)) },
        { label: '服务', key: 'service' },
        { label: '耗时', align: 'right', render: x => ms(x.duration_ms) },
        { label: '', render: x => el('button', { class: 'btn ghost small', onclick: () => navigate('trace/' + x.trace_id) }, '打开') },
      ], d.traces) : stateNote('无样例')),
  ));
}

// ---------------------------------------------------------------------------
// Alerts: events, rules, channels, silences (maintenance windows)
// ---------------------------------------------------------------------------
export async function alerts() {
  const af = store('alertFilters', { status: 'open' });
  const [a, r, c, si] = await Promise.all([
    get('/api/v1/alerts', { status: af.status === 'open' ? 'all' : 'all' }),
    get('/api/v1/alert-rules'),
    get('/api/v1/alert-channels'),
    get('/api/v1/silences'),
  ]);
  const allAlerts = a.alerts || [];
  const open = allAlerts.filter(x => x.status !== 'closed');
  const shown = af.status === 'open' ? open : allAlerts;
  const wrap = el('div');
  wrap.appendChild(PAGE('告警', `${open.length} 条未关闭 · ${(r.rules || []).length} 条规则 · ${(c.channels || []).length} 个通道`,
    el('button', { class: 'btn', onclick: () => post('/api/v1/alerts/eval', {}).then(() => { toast('已执行评估'); refreshOn('alerts'); }).catch(e => toast(e.message)) }, '立即评估'),
    menuButton('新建', [
      { label: '告警规则', hint: '指标 + 阈值 + 持续时长', onClick: () => newRuleForm() },
      { label: '通知通道', hint: 'webhook / 企微 / 钉钉', onClick: () => newChannelForm() },
      { label: '静默 / 维护窗', hint: '窗口内不发送通知', onClick: () => newSilenceForm() },
    ], { title: '新建' })));

  const statusSeg = el('div', { class: 'seg' },
    ...[['open', '未关闭'], ['all', '全部']].map(([v, t]) => el('button', {
      class: af.status === v ? 'on' : '',
      onclick: () => { af.status = v; saveStore('alertFilters', af); navigate('alerts'); },
    }, t)));
  wrap.appendChild(card(el('div', { class: 'row', style: { gap: '10px', alignItems: 'center' } },
    el('span', {}, '告警事件'), statusSeg),
    '点一行直接看上下文；「处理」里可认领 / 关闭', table([
    { label: '开始', render: x => el('span', { class: 'mono dim' }, dateTime(x.started_ms)) },
    { label: '级别', render: x => badge(x.severity) },
    { label: '标题', render: x => el('div', {}, el('b', {}, x.title), el('div', { class: 'sub', style: { fontSize: '11px' } }, x.message)) },
    { label: '当前值', align: 'right', render: x => el('span', { class: 'mono' }, String(Math.round(x.value * 100) / 100)) },
    { label: '状态', render: x => el('span', { class: 'badge ' + (x.status === 'open' ? 'error' : x.status === 'ack' ? 'warn' : 'ok') }, x.status.toUpperCase()) },
    { label: '通知', render: x => x.silenced ? el('span', { class: 'chip' }, '已静默') : (x.notified ? el('span', { class: 'chip' }, '已发送') : el('span', { class: 'dim' }, '—')) },
    {
      // One menu per row instead of three buttons (25 rows x 3 was 75 controls).
      label: '', render: x => el('div', { onclick: (e) => e.stopPropagation() },
        menuButton('处理', [
          { label: '查看上下文', hint: '与点击行相同', onClick: () => alertDrawer(x.id) },
          x.status === 'open' ? { label: '标记已认领 (Ack)', hint: '停止重复通知', onClick: () => post(`/api/v1/alerts/${x.id}/ack`, {}).then(() => refreshOn('alerts')) } : null,
          x.status !== 'closed' ? { label: '关闭告警', hint: '不再计入未关闭', onClick: () => post(`/api/v1/alerts/${x.id}/close`, {}).then(() => refreshOn('alerts')) } : null,
          { label: '复制 ID', hint: x.id, onClick: () => copy(x.id, '已复制告警 ID') },
        ].filter(Boolean))),
    },
  ], shown, (x) => alertDrawer(x.id), {
    // Filter-specific empty state instead of the generic "adjust your query".
    empty: el('div', { class: 'empty-cta' },
      el('div', {}, af.status === 'open' ? '当前没有未关闭的告警。' : '还没有产生任何告警。'),
      el('div', { class: 'sub' }, '规则会在指标超过阈值并持续 for_s 后触发。'),
      el('button', {
        class: 'btn small', onclick: () => post('/api/v1/alerts/eval', {}).then(() => refreshOn('alerts')),
      }, '立即评估一次')),
  })));

  wrap.appendChild(el('div', { style: { height: '12px' } }));
  wrap.appendChild(card('规则', '每 30 秒评估一次；for_s 为持续时间，避免抖动', table([
    { label: '名称', render: x => el('b', {}, x.name) },
    { label: '指标', render: x => el('span', { class: 'chip' }, x.metric) },
    { label: '条件', render: x => el('span', { class: 'mono' }, `${x.comparator} ${x.threshold} / ${x.window_s}s`) },
    { label: '持续', align: 'right', render: x => (x.for_s ? x.for_s + 's' : '立即') },
    { label: '级别', render: x => badge(x.severity) },
    {
      label: '范围',
      render: x => {
        const sc = x.scope || {};
        const parts = Object.entries(sc).filter(([, v]) => v).map(([k, v]) => `${k}:${v}`);
        return el('span', { class: parts.length ? 'mono dim' : 'dim', style: { fontSize: '11.5px' } },
          parts.length ? parts.join(' · ') : '全部');
      },
    },
    { label: '通道', render: x => (x.channels || []).length ? String((x.channels || []).length) + ' 个' : el('span', { class: 'dim' }, '未配置') },
    { label: '状态', render: x => x.enabled ? badge('ok') : badge('unset') },
    {
      label: '', render: x => el('button', {
        class: 'btn ghost small',
        onclick: (e) => {
          e.stopPropagation();
          if (!confirm(`删除规则「${x.name}」？删除后不再产生新告警。`)) return;
          fetch(`/api/v1/alert-rules/${x.id}`, { method: 'DELETE' })
            .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); toast('已删除'); refreshOn('alerts'); })
            .catch((err) => toast('删除失败: ' + err.message));
        },
      }, '删除'),
    },
  ], r.rules || [])));

  wrap.appendChild(el('div', { style: { height: '12px' } }));
  wrap.appendChild(el('div', { class: 'grid', style: { gridTemplateColumns: 'repeat(auto-fit, minmax(420px, 1fr))' } },
    card('通知通道', 'webhook / 企业微信 / 钉钉', table([
      { label: '名称', render: x => el('b', {}, x.name) },
      { label: '类型', render: x => el('span', { class: 'chip' }, x.type) },
      { label: '地址', render: x => el('span', { class: 'clip mono dim', style: { fontSize: '11px' } }, x.config?.url || '—') },
      { label: '最近发送', render: x => x.last_sent_ms ? ago(x.last_sent_ms) : '—' },
      { label: '错误', render: x => x.last_error ? el('span', { style: { color: 'var(--red)', fontSize: '11px' } }, x.last_error) : '—' },
      {
        label: '', render: x => el('div', { class: 'row', style: { gap: '4px' } },
          el('button', {
            class: 'btn ghost small',
            onclick: (e) => {
              e.stopPropagation();
              post(`/api/v1/alert-channels/${x.id}/test`, {})
                .then(r => toast(r && r.ok === false ? '发送失败: ' + (r.error || '未知错误') : '测试已发送'))
                .catch(err => toast('发送失败: ' + err.message));
            },
          }, '测试'),
          el('button', {
            class: 'btn ghost small',
            onclick: (e) => { e.stopPropagation(); fetch(`/api/v1/alert-channels/${x.id}`, { method: 'DELETE' }).then(() => refreshOn('alerts')); },
          }, '删除')),
      },
    ], c.channels || [], null, {
      empty: el('div', { class: 'empty-cta' },
        el('div', {}, '还没有通知通道：告警会照常产生，但不会发到群/工单系统。'),
        el('button', { class: 'btn primary small', onclick: () => newChannelForm() }, '+ 新建通知通道')),
    })),
    card('静默 / 维护窗口', '窗口内不发送通知，告警仍会记录（标记为已静默）', table([
      { label: '匹配', render: x => el('span', { class: 'mono', style: { fontSize: '11px' } }, JSON.stringify(x.matchers || {})) },
      { label: '开始', render: x => el('span', { class: 'dim' }, dateTime(x.start_ms)) },
      { label: '结束', render: x => el('span', { class: 'dim' }, dateTime(x.end_ms)) },
      { label: '说明', render: x => el('span', { class: 'clip' }, x.comment) },
      {
        label: '', render: x => el('button', {
          class: 'btn ghost small',
          onclick: (e) => { e.stopPropagation(); fetch(`/api/v1/silences/${x.id}`, { method: 'DELETE' }).then(() => navigate('alerts')); },
        }, '解除'),
      },
    ], si.silences || [], null, {
      empty: el('div', { class: 'empty-cta' },
        el('div', {}, '没有静默窗口：发版/演练期间建议先静默，避免通知风暴。'),
        el('button', { class: 'btn primary small', onclick: () => newSilenceForm() }, '+ 新建静默窗口')),
    }))));
  return wrap;
}

function formRow(label, input) {
  return el('label', { class: 'form-row' }, el('span', {}, label), input);
}

function newRuleForm() {
  const METRICS = [
    ['error_rate', '错误率', '%', 15],
    ['p95_latency', 'P95 延迟', 'ms', 6000],
    ['cost', '成本', 'USD', 60],
    ['tool_error_rate', '工具失败率', '%', 20],
    ['requests', '请求量', '次/窗口', 1000],
  ];
  const name = el('input', { placeholder: '例如：退款链路错误率' });
  const metric = el('select', {}, ...METRICS.map(([v, label, unit]) =>
    el('option', { value: v }, `${label}（${unit}）`)));
  const cmp = el('select', {}, ...['>', '>=', '<', '<='].map(m => el('option', { value: m }, m)));
  const threshold = el('input', { type: 'number', step: 'any', value: '15' });
  const unitHint = el('span', { class: 'sub' }, '%');
  const windowMin = el('input', { type: 'number', min: '1', value: '5' });
  const forMin = el('input', { type: 'number', min: '0', value: '1' });
  const severity = el('select', {}, ...[['warning', 'warning（提醒）'], ['critical', 'critical（值班处理）'], ['info', 'info（记录）']]
    .map(([v, l]) => el('option', { value: v }, l)));
  const service = el('input', { placeholder: '可选，例如 cs-agent（留空=全部服务）' });
  const channels = el('input', { placeholder: '通道 id，逗号分隔（可留空=只记录不通知）' });
  const preview = el('div', { class: 'rule-preview' });
  const sync = () => {
    const m = METRICS.find(x => x[0] === metric.value) || METRICS[0];
    unitHint.textContent = m[2];
    if (!threshold.value || Number(threshold.value) === 15 || Number(threshold.value) === 6000) threshold.value = String(m[3]);
    preview.textContent = `当「${m[1]}」${cmp.value} ${threshold.value}${m[2]} 持续 ${forMin.value || 0} 分钟时，产生 ${severity.value} 告警（窗口 ${windowMin.value} 分钟）。`;
  };
  [metric, cmp, threshold, windowMin, forMin, severity].forEach(x => x.addEventListener('input', sync));
  sync();
  drawerOpen('新建告警规则', el('div', {},
    formRow('名称', name),
    formRow('指标', el('div', { class: 'row', style: { gap: '6px', whiteSpace: 'nowrap' } }, metric, cmp, threshold, unitHint)),
    formRow('窗口 / 持续', el('div', { class: 'row', style: { gap: '6px', whiteSpace: 'nowrap' } },
      el('span', { class: 'sub' }, '每'), windowMin, el('span', { class: 'sub' }, '分钟统计一次，'),
      el('span', { class: 'sub' }, '持续'), forMin, el('span', { class: 'sub' }, '分钟后触发'))),
    formRow('级别', severity),
    formRow('服务范围', service),
    formRow('通知通道', channels),
    preview,
    el('div', { class: 'row', style: { marginTop: '12px', justifyContent: 'flex-end', gap: '8px' } },
      el('button', {
        class: 'btn primary',
        onclick: () => {
          const body = {
            name: name.value || '未命名规则', metric: metric.value, comparator: cmp.value,
            threshold: parseFloat(threshold.value) || 0,
            window_s: (parseInt(windowMin.value) || 5) * 60,
            for_s: (parseInt(forMin.value) || 0) * 60, severity: severity.value,
            scope: service.value ? { service: service.value } : {},
            channels: channels.value.split(',').map(s => s.trim()).filter(Boolean), enabled: true,
          };
          post('/api/v1/alert-rules', body)
            .then(() => { toast(`已创建：${body.name}`); refreshOn('alerts'); })
            .catch(e => toast('创建失败: ' + e.message));
        },
      }, '创建规则'),
      el('button', { class: 'btn ghost', onclick: () => navigate('alerts') }, '取消'))));
}

function newChannelForm() {
  const TYPES = [['webhook', '通用 Webhook'], ['wecom', '企业微信机器人'], ['dingtalk', '钉钉机器人']];
  const name = el('input', { placeholder: '例如：值班群' });
  const type = el('select', {}, ...TYPES.map(([v, l]) => el('option', { value: v }, l)));
  const url = el('input', { placeholder: 'https://…' });
  const hint = el('div', { class: 'sub', style: { marginTop: '8px' } }, '');
  const syncHint = () => {
    hint.textContent = {
      webhook: '任意 HTTP 端点，POST 一个 JSON（title/message/severity/labels）。',
      wecom: '企业微信群机器人 webhook：https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=…',
      dingtalk: '钉钉群机器人 webhook：https://oapi.dingtalk.com/robot/send?access_token=…（可加签名）',
    }[type.value];
  };
  type.addEventListener('input', syncHint);
  syncHint();
  drawerOpen('新建通知通道', el('div', {},
    formRow('名称', name), formRow('类型', type), formRow('地址', url), hint,
    el('div', { class: 'row', style: { marginTop: '12px', justifyContent: 'flex-end', gap: '8px' } },
      el('button', {
        class: 'btn primary',
        onclick: () => {
          if (!url.value.trim()) { toast('请填写 webhook 地址'); return; }
          post('/api/v1/alert-channels', { name: name.value || '未命名通道', type: type.value, config: { url: url.value.trim() } })
            .then(() => { toast('已创建，可在列表里点「测试」验证'); refreshOn('alerts'); })
            .catch(e => toast('创建失败: ' + e.message));
        },
      }, '创建并测试'),
      el('button', { class: 'btn ghost', onclick: () => navigate('alerts') }, '取消'))));
}

function newSilenceForm() {
  const severity = el('select', {}, el('option', { value: '' }, '全部级别'), ...['critical', 'warning', 'info'].map(s => el('option', { value: s }, s)));
  const service = el('input', { placeholder: '可选：仅匹配某服务' });
  const hours = el('input', { type: 'number', min: '1', value: '2' });
  const comment = el('input', { placeholder: '例如：发布窗口' });
  const preview = el('div', { class: 'rule-preview' });
  const sync = () => {
    const until = new Date(Date.now() + (parseInt(hours.value) || 2) * 3600_000)
      .toLocaleString('zh-CN', { hour12: false });
    preview.textContent = `从现在起静默 ${hours.value || 2} 小时（至 ${until}）：` +
      `${severity.value || '全部级别'} · ${service.value || '全部服务'} 的告警仍会记录，但不再发送通知。`;
  };
  [severity, service, hours].forEach(x => x.addEventListener('input', sync));
  sync();
  drawerOpen('新建静默 / 维护窗口', el('div', {},
    formRow('级别', severity), formRow('服务', service), formRow('时长(小时)', hours), formRow('说明', comment),
    preview,
    el('div', { class: 'row', style: { marginTop: '12px', justifyContent: 'flex-end', gap: '8px' } },
      el('button', {
        class: 'btn primary',
        onclick: () => {
          const matchers = {};
          if (severity.value) matchers.severity = severity.value;
          if (service.value) matchers.service = service.value;
          const now = Date.now();
          post('/api/v1/silences', {
            matchers, start_ms: now, end_ms: now + (parseInt(hours.value) || 2) * 3600_000,
            comment: comment.value || '维护窗口',
          }).then(() => { toast('已静默'); refreshOn('alerts'); }).catch(e => toast('创建失败: ' + e.message));
        },
      }, '开始静默'),
      el('button', { class: 'btn ghost', onclick: () => navigate('alerts') }, '取消'))));
}


// ---------------------------------------------------------------------------
// Problem detail (Dynatrace Problems app parity)
// Overview: impact table, causal path, evidence with baseline, timeline.
// ---------------------------------------------------------------------------
// Dynatrace puts "supporting evidence" next to the root cause — a confidence
// number alone is not actionable. The analyzer already computes detail +
// evidence per hypothesis; render them instead of hiding them.
function hypCard(h, rc) {
  const ev = h.evidence || {};
  const chips = [];
  const delta = (ev.count != null && ev.baseline_count != null) ? ev.count - ev.baseline_count : null;
  if (delta != null) {
    chips.push(el('span', { class: 'hyp-chip ' + (delta > 0 ? 'bad' : 'good') },
      `${delta >= 0 ? '↑' : '↓'} ${num(Math.abs(delta))} vs 上周期`));
  }
  if (ev.share_pct != null) chips.push(el('span', { class: 'hyp-chip' }, `占失败 ${num(ev.share_pct)}%`));
  if (ev.service) chips.push(el('span', { class: 'hyp-chip' }, `服务 ${ev.service}`));
  if (ev.tool) chips.push(el('span', { class: 'hyp-chip' }, `工具 ${ev.tool}`));
  if (ev.cost_usd > 0) chips.push(el('span', { class: 'hyp-chip' }, `烧掉 $${ev.cost_usd.toFixed(2)}`));
  const conf = Math.round((h.confidence || 0) * 100);
  const body = el('div', { class: 'hyp-body' },
    el('div', { class: 'hyp-detail' }, h.detail || '—'),
    chips.length ? el('div', { class: 'hyp-chips' }, ...chips) : null,
    el('div', { class: 'row', style: { gap: '8px', marginTop: '8px' } },
      h.trace_id ? el('button', {
        class: 'btn small',
        onclick: () => navigate('trace/' + h.trace_id, h.span_id ? { span: h.span_id } : {}),
      }, '打开样例链路') : null,
      el('button', {
        class: 'btn ghost small',
        onclick: () => navigate('traces', { query: h.query || '', from: String(rc.from_ms || ''), to: String(rc.to_ms || '') }),
      }, '只看这个')));
  // The top-ranked candidate is the one people act on: show its evidence.
  const openByDefault = h.rank === 1;
  body.style.display = openByDefault ? '' : 'none';
  const row = el('div', { class: 'hyp-row2' },
    el('div', { class: 'hyp-head2' },
      el('span', { class: 'rank' }, '#' + h.rank),
      el('b', { class: 'clip' }, h.title),
      el('div', { class: 'hyp-conf' },
        el('div', { class: 'hyp-conf-track' }, el('div', { class: 'hyp-conf-fill', style: { width: conf + '%' } })),
        el('span', { class: 'mono', style: { fontSize: '11px' } }, conf + '%')),
      el('span', { class: 'hyp-caret' }, openByDefault ? '▾' : '▸')),
    body);
  row.onclick = (e) => {
    if (e.target.closest('button')) return;
    const open = body.style.display === 'none';
    body.style.display = open ? '' : 'none';
    row.querySelector('.hyp-caret').textContent = open ? '▾' : '▸';
  };
  return row;
}

export async function problemDetail(id) {
  const d = await get(`/api/v1/problems/${encodeURIComponent(id)}`, { from: '30d', to: '' });
  const p = d.problem || {};
  const rc = d.root_cause || {};
  const impact = rc.impact || [];
  const path = rc.path || [];
  const events = (() => { try { return JSON.parse(p.events || '[]'); } catch { return []; } })();
  let ev = {};
  try { ev = JSON.parse(p.evidence || '{}'); } catch { }
  const sevTone = { critical: 'err', warning: 'warn', info: 'muted' }[p.severity] || 'warn';
  const dur = p.duration_ms || (p.last_ms && p.first_ms ? p.last_ms - p.first_ms : 0);

  const wrap = el('div');
  wrap.appendChild(PAGE(p.title || '问题',
    `${p.category || rc.category || '—'} · 开始于 ${dateTime(p.first_ms)} · 持续 ${ms(dur)} · 状态 ${p.status || '—'}`,
    el('button', { class: 'btn', onclick: () => navigate('problems') }, '← 返回问题'),
    // Hidden once acknowledged: re-rendering used to leave the button in place,
    // so the operator clicked it again with no visible effect.
    p.status === 'ack'
      ? el('span', { class: 'chip', title: '已确认，不再重复通知' }, '✓ 已确认')
      : el('button', {
        class: 'btn', onclick: (e) => {
          e.currentTarget.disabled = true;
          fetch(`/api/v1/problems/${encodeURIComponent(id)}/ack`, { method: 'POST' })
            .then((r) => { if (!r.ok) throw new Error('HTTP ' + r.status); toast('已标记确认'); navigate('problem/' + id); })
            .catch((err) => { e.currentTarget.disabled = false; toast('标记失败: ' + err.message); });
        },
      }, '标记已确认'),
    el('button', {
      class: 'btn primary small',
      onclick: () => openCopilot('分析这个问题：根因、影响面、下一步先做什么'),
    }, '问 Copilot'),
    menuButton('更多', [
      { label: '服务拓扑', onClick: () => navigate('topology') },
      { label: '相关告警', onClick: () => navigate('alerts') },
      { label: '复制链接', onClick: () => copy(location.href, '已复制链接') },
    ])));

  wrap.appendChild(el('div', { class: 'kpi-row', style: { marginBottom: '14px' } },
    kpi({ label: '受影响链路', value: num(rc.requests || 0), foot: `问题窗口 ${ms((rc.to_ms || 0) - (rc.from_ms || 0))}` }),
    kpi({
      label: '失败链路', value: num(rc.errors || 0), tone: 'err',
      foot: rc.requests ? `${((rc.errors / rc.requests) * 100).toFixed(1)}% 链路失败` : '',
    }),
    kpi({ label: '受影响实体', value: num(impact.length), foot: `${impact.filter(x => x.is_root).length} 个根因` }),
    kpi({ label: '严重度', value: (p.severity || '').toUpperCase(), tone: sevTone,
      foot: p.frequent > 1 ? `重复出现 ${p.frequent} 次` : `首次出现 ${ago(p.first_ms)}` })));

  // ── impact table ────────────────────────────────────────────────────────
  const typeLabel = { service: '服务', tool: '工具', model: '模型', agent: 'Agent', frontend: '入口' };
  const impactCard = card('影响范围', '红色为根因实体；份额 = 该实体出现在多少条失败链路中',
    impact.length ? table([
      {
        label: '实体', render: x => el('div', { class: 'row', style: { gap: '7px' } },
          el('span', { class: 'chip' }, typeLabel[x.type] || x.type),
          el('b', { style: x.is_root ? { color: '#ff8a90' } : {} }, x.name),
          x.is_root ? el('span', { class: 'badge error', style: { padding: '0 5px', fontSize: '10px' } }, '根因') : null),
      },
      {
        label: '问题', render: x => {
          // The analyzer writes "持续错误: 8.7% 失败"; the table already shows
          // the rate in its own column, so keep only the part that adds信息.
          const t = String(x.issue || '—').replace(/^持续错误[:：]\s*/, '');
          return el('span', { class: 'clip', style: { color: 'var(--text-dim)' } }, t);
        },
      },
      { label: '错误率', align: 'right', render: x => el('span', { class: 'mono', style: { color: x.error_rate > 5 ? 'var(--red)' : 'var(--text-dim)' } }, x.error_rate.toFixed(1) + '%') },
      { label: 'P95', align: 'right', render: x => el('span', { class: 'mono dim' }, ms(x.p95_ms)) },
      { label: 'Spans', align: 'right', render: x => el('span', { class: 'mono dim' }, num(x.requests)) },
      {
        label: '份额', align: 'right', render: x => el('div', { class: 'row', style: { gap: '6px', justifyContent: 'flex-end' } },
          el('div', { class: 'track', style: { width: '56px', height: '6px' } },
            el('div', { class: 'fill', style: { width: Math.min(100, x.share) + '%', background: x.is_root ? 'var(--red)' : 'var(--violet)' } })),
          el('span', { class: 'mono', style: { fontSize: '11px' } }, x.share.toFixed(0) + '%')),
      },
    ], impact, (x) => {
      const q = x.type === 'service' ? `service:${x.name}` : `${x.type}:${x.name}`;
      navigate('traces', { query: q, from: String(rc.from_ms || ''), to: String(rc.to_ms || '') });
    }) : stateNote('没有检测到受影响实体'));

  // ── causal path ─────────────────────────────────────────────────────────
  const chain = el('div', { class: 'chain' });
  path.forEach((n, i) => {
    if (i) chain.appendChild(el('div', { class: 'chain-arrow' }, '→'));
    chain.appendChild(el('div', { class: 'chain-node ' + n.state },
      el('div', { class: 'cn-type' }, typeLabel[n.type] || n.type),
      el('div', { class: 'cn-name' }, n.name),
      el('div', { class: 'cn-meta' }, `${n.requests} 次 · 错误 ${n.error_rate}%`),
      n.state === 'root' ? el('div', { class: 'cn-badge' }, '根因') : null));
  });
  const rootCard = card('根因与解析路径', '从入口到根因的传播链（灰=相关但未受影响）', el('div', {},
    chain,
    el('div', { class: 'rc-summary' },
      el('b', {}, rc.summary || p.root_cause || '—'),
      rc.root_entity ? el('div', { class: 'sub', style: { marginTop: '4px' } },
        `根因实体：${typeLabel[rc.root_entity.type] || rc.root_entity.type} ${rc.root_entity.name}`) : null,
      (rc.hypotheses || []).length ? el('div', { class: 'hyp-list' },
        el('div', { class: 'sub', style: { marginBottom: '6px' } },
          '根因候选（按证据强度排序，点一行展开支持证据与样例链路）'),
        ...rc.hypotheses.slice(0, 4).map(h => hypCard(h, rc))) : null)));

  // ── evidence chart with baseline ────────────────────────────────────────
  let evCard = stateNote('没有可用的证据序列');
  if (rc.baseline && (rc.baseline.current || []).length) {
    const b = rc.baseline;
    const baseMax = Math.max(0, ...(b.baseline || []).map(x => x.v));
    const hasBaseline = baseMax > 0;
    const band = hasBaseline
      ? (b.current || []).map((pt, i) => [pt.ts_ms, (b.band_low[i] || {}).v || 0, (b.band_high[i] || {}).v || 0])
      : null;
    evCard = el('div', {},
      lineChart({
        markers: [
          { ts: p.first_ms, label: '开始' },
          p.closed_ms ? { ts: p.closed_ms, label: '恢复' } : null,
        ].filter(Boolean),
        onBrush: (t0, t1) => navigate('traces', { from: String(t0), to: String(t1), query: 'status:error' }),
        series: hasBaseline ? [
          { name: '错误数', color: 'var(--red)', points: (b.current || []).map(x => [x.ts_ms, x.v]) },
          { name: '基线', color: '#7c8ba1', points: (b.baseline || []).map(x => [x.ts_ms, x.v]) },
        ] : [{ name: '错误数', color: 'var(--red)', points: (b.current || []).map(x => [x.ts_ms, x.v]), area: true }],
        band, height: 170,
      }),
      el('div', { class: 'row', style: { gap: '14px', marginTop: '8px' } },
        el('span', { class: 'sub' }, hasBaseline
          ? '紫色带 = 学习到的正常范围（基线 ±50%），超出即异常'
          : '同期无数据，暂无法计算基线（有历史流量后自动出现 → 正常范围带）'),
        (d.errors || []).length ? el('span', { class: 'sub' }, `错误族：${d.errors[0].type} × ${num(d.errors[0].count)}`) : null,
        ev.sample_trace_id ? el('button', {
          class: 'btn small', onclick: () => navigate('trace/' + ev.sample_trace_id),
        }, '看首个异常链路 →') : null));
  }

  // ── timeline ────────────────────────────────────────────────────────────
  const timeline = events.length ? el('div', { class: 'timeline' }, ...events.map(e => el('div', { class: 'tl-item' },
    el('div', { class: 'tl-dot ' + (e.kind || '') }),
    el('div', {},
      el('div', { class: 'tl-msg' }, e.message || e.kind),
      el('div', { class: 'tl-meta' }, `${dateTime(e.ts_ms)} · ${e.kind}${e.actor ? ' · ' + e.actor : ''}`)))))
    : stateNote('暂无事件');

  // ── sample traces ───────────────────────────────────────────────────────
  const traceRows = (d.traces || []).slice(0, 8);
  const tracesCard = traceRows.length ? table([
    { label: '时间', render: x => el('span', { class: 'mono dim' }, timeShort(x.start_ms)) },
    { label: '服务', render: x => el('span', {}, x.service) },
    { label: '耗时', align: 'right', render: x => el('span', { class: 'mono' }, ms(x.duration_ms)) },
    { label: '状态', render: x => badge(x.error_count ? 'error' : 'ok') },
    { label: 'Trace', render: x => el('span', { class: 'mono dim' }, shortId(x.trace_id, 12)) },
  ], traceRows, (x) => navigate('trace/' + x.trace_id)) : stateNote('没有样例链路');

  // ── tabs (Dynatrace: Overview / Logs / Events) ──────────────────────────
  let tab = 'overview';
  const body = el('div', {});
  const tabDefs = [
    ['overview', '概览'],
    ['exceptions', `异常 ${(d.exceptions || []).length || ''}`.trim()],
    ['events', `事件 ${events.length}`],
  ];
  const tabBar = el('div', { class: 'tabs problem-tabs' });
  const renderTab = () => {
    body.innerHTML = '';
    tabBar.querySelectorAll('button').forEach(b => b.classList.toggle('on', b.dataset.tab === tab));
    if (tab === 'overview') {
      body.appendChild(el('div', { class: 'detail-grid' },
        el('div', { class: 'col-main' },
          impactCard,
          rootCard,
          card('证据（含自动基线）', '当前窗口 vs 上一等长窗口', evCard),
          card('样例链路', '按错误优先、耗时次之排序', tracesCard)),
        el('div', { class: 'col-side' },
          card('建议动作', '按根因实体类型给出的处置建议',
            el('div', { class: 'advice' }, p.suggestion || '—'),
            el('div', { class: 'row', style: { marginTop: '10px', gap: '8px' } },
              el('button', { class: 'btn small', onclick: () => navigate('topology') }, '看拓扑'),
              el('button', { class: 'btn small', onclick: () => navigate('alerts') }, '看告警'),
              el('button', {
          class: 'btn small',
          onclick: () => navigate('traces', { from: String(rc.from_ms || ''), to: String(rc.to_ms || ''), query: 'status:error' }),
        }, '全部错误链路'))))));
    } else if (tab === 'exceptions') {
      body.appendChild(exceptionsView(d.exceptions || []));
    } else {
      body.appendChild(el('div', { class: 'detail-grid' },
        el('div', { class: 'col-main' }, card('事件时间线', '检测 / 更新 / 恢复 / 注释', timelineHost)),
        el('div', { class: 'col-side' },
          card('添加注释', '与时间线合并展示，可直接贴工单号', commentComposer()),
          card('关闭问题', '关闭会记录时间与原因（可填）', closeCard()))));
    }
  };
  for (const [k, label] of tabDefs) {
    tabBar.appendChild(el('button', { class: 'tab' + (k === tab ? ' on' : ''), dataset: { tab: k }, onclick: () => { tab = k; renderTab(); } }, label));
  }
  wrap.appendChild(tabBar);
  wrap.appendChild(body);

  // reusable hosts so tab switches keep state
  const timelineHost = el('div', {}, timeline);
  function commentComposer() {
    const input = el('textarea', { class: 'comment-input', rows: '3', placeholder: '记录排查进展 / 关联工单号 / 结论…' });
    return el('div', {},
      input,
      el('div', { class: 'row', style: { marginTop: '8px', gap: '8px' } },
        el('button', {
          class: 'btn primary small', onclick: async () => {
            const text = input.value.trim();
            if (!text) return toast('请输入内容');
            const r = await fetch(`/api/v1/problems/${encodeURIComponent(id)}/comments`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text }),
            });
            if (!r.ok) return toast('提交失败');
            toast('已添加注释');
            navigate('problem/' + id);
          },
        }, '提交注释'),
        el('button', { class: 'btn small', onclick: () => navigate('problem/' + id) }, '刷新')));
  }
  function closeCard() {
    const input = el('input', { class: 'search', placeholder: '关闭原因（可选）' });
    return el('div', {},
      input,
      el('div', { class: 'row', style: { marginTop: '8px', gap: '8px' } },
        el('button', {
          class: 'btn small', onclick: async () => {
            const r = await fetch(`/api/v1/problems/${encodeURIComponent(id)}/close`, {
              method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ comment: input.value.trim() }),
            });
            if (!r.ok) return toast('关闭失败');
            toast('已关闭'); navigate('problem/' + id);
          },
        }, '关闭问题'),
        el('button', {
          class: 'btn small', onclick: async () => {
            await fetch(`/api/v1/problems/${encodeURIComponent(id)}/ack`, { method: 'POST' });
            toast('已确认'); navigate('problem/' + id);
          },
        }, '标记已确认')));
  }
  renderTab();
  return wrap;
}

// Exception analysis tab: one row per signature, expandable detail with the
// failing span attributes and stack (Dynatrace exception analysis).
function exceptionsView(clusters) {
  if (!clusters.length) return card('没有异常', null, el('div', { class: 'empty' }, '窗口内没有失败 span。'));
  const selected = { i: 0 };
  const tableHost = el('div');
  const detailHost = el('div');
  const renderDetail = () => {
    const c = clusters[selected.i] || clusters[0];
    detailHost.innerHTML = '';
    detailHost.appendChild(el('div', {},
      el('div', { class: 'row', style: { gap: '8px', flexWrap: 'wrap' } },
        el('span', { class: 'chip' }, c.type || '—'),
        el('span', { class: 'sub' }, `${c.service || '—'}${c.tool ? ' · 工具 ' + c.tool : ''}${c.model ? ' · 模型 ' + c.model : ''}`),
        el('span', { class: 'sub' }, `首次 ${dateTime(c.first_ms)} · 最近 ${dateTime(c.last_ms)}`),
        c.trace_id ? el('button', {
          class: 'btn small primary',
          onclick: () => navigate('trace/' + c.trace_id, c.span_id ? { span: c.span_id } : {}),
        }, '打开失败 span →') : null),
      el('div', { class: 'exc-msg' }, c.message || '—'),
      c.attributes ? el('div', { class: 'kv' }, ...Object.entries(c.attributes).map(([k, v]) =>
        el('div', { class: 'kv-row' }, el('span', { class: 'k' }, k), el('span', { class: 'v mono' }, v)))) : null,
      c.stack_trace ? el('pre', { class: 'stack' }, c.stack_trace) : el('div', { class: 'sub' }, '该 span 未携带堆栈（error.stack / exception.stacktrace）；可在 instrumentation 里补齐 05-instrumentation 文档的属性。')));
  };
  const renderTable = () => {
    tableHost.innerHTML = '';
    tableHost.appendChild(table([
      { label: '异常类型', render: x => el('div', { class: 'row', style: { gap: '7px' } },
        el('b', { style: clusters[selected.i] === x ? { color: '#ff9ea3' } : {} }, x.type || '(unknown)'),
        el('span', { class: 'sub' }, x.tool || x.model || '')) },
      { label: '消息', render: x => el('span', { class: 'clip', style: { color: 'var(--text-dim)' } }, x.message || '—') },
      { label: '次数', align: 'right', render: x => el('b', {}, num(x.count)) },
      { label: '服务', render: x => el('span', {}, x.service || '—') },
      { label: '首次', render: x => el('span', { class: 'dim' }, ago(x.first_ms)) },
    ], clusters, (x) => { selected.i = clusters.indexOf(x); renderTable(); renderDetail(); }));
  };
  renderTable();
  renderDetail();
  const wrap = el('div', { class: 'detail-grid' },
    el('div', { class: 'col-main' }, card('异常聚类', '按类型 + 消息前缀聚合，点选查看失败 span 的上下文', tableHost)),
    el('div', { class: 'col-side' }, card('异常详情', '失败 span 的属性与堆栈', detailHost)));
  return wrap;
}


// ---------------------------------------------------------------------------
// ---------------------------------------------------------------------------
// Problem comparison (Dynatrace "Show details" for multiple problems)
// ---------------------------------------------------------------------------
export async function problemCompare(arg) {
  const ids = String(arg || '').split(',').filter(Boolean).slice(0, 3);
  const wrap = el('div');
  wrap.appendChild(PAGE('问题对比', `${ids.length} 个问题并排：根因、影响与错误族`,
    el('button', { class: 'btn', onclick: () => navigate('problems') }, '← 返回问题')));
  if (!ids.length) { wrap.appendChild(stateNote('没有选择问题')); return wrap; }
  const data = await Promise.all(ids.map(id => get(`/api/v1/problems/${encodeURIComponent(id)}`, { from: '30d', to: '' }).catch(() => null)));
  const cols = el('div', { class: 'cmp-grid', style: { gridTemplateColumns: `repeat(${ids.length}, minmax(0,1fr))` } });
  data.forEach((d, i) => {
    if (!d) { cols.appendChild(card(ids[i], null, el('div', { class: 'empty' }, '加载失败'))); return; }
    const p = d.problem || {};
    const rc = d.root_cause || {};
    const impact = (rc.impact || []).slice(0, 5);
    cols.appendChild(card(p.title || ids[i], `${p.category || '—'} · ${p.severity || '—'} · ${p.status || '—'}`,
      el('div', {},
        el('div', { class: 'kv' },
          el('div', { class: 'kv-row' }, el('span', { class: 'k' }, '根因实体'), el('span', { class: 'v' }, rc.root_entity ? `${rc.root_entity.type} ${rc.root_entity.name}` : '—')),
          el('div', { class: 'kv-row' }, el('span', { class: 'k' }, '错误率'), el('span', { class: 'v mono' }, (rc.summary || '—'))),
          el('div', { class: 'kv-row' }, el('span', { class: 'k' }, '请求/失败'), el('span', { class: 'v mono' }, `${num(rc.requests || 0)} / ${num(rc.errors || 0)}`)),
          el('div', { class: 'kv-row' }, el('span', { class: 'k' }, '持续'), el('span', { class: 'v mono' }, ms(p.duration_ms || (p.last_ms - p.first_ms))))),
        el('div', { class: 'sub', style: { margin: '10px 0 4px' } }, '影响 Top5'),
        table([
          { label: '实体', render: x => el('span', { style: x.is_root ? { color: '#ff9ea3', fontWeight: 600 } : {} }, `${x.type} ${x.name}`) },
          { label: '份额', align: 'right', render: x => el('span', { class: 'mono' }, Math.round(x.share) + '%') },
        ], impact),
        el('div', { class: 'row', style: { gap: '8px', marginTop: '10px' } },
          el('button', { class: 'btn small', onclick: () => navigate('problem/' + p.id) }, '打开详情 →')))));
  });
  wrap.appendChild(cols);
  return wrap;
}
