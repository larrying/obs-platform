// Persistent right-side assistant panel. Session-only (no server-side chat
// history yet); context is taken from the current route + filters.
import { el, badge, num, ms } from './ui.js';
import { state, navigate } from './api.js';

const W = 396;
let root = null;      // panel element
let bodyEl = null;    // message list
let inputEl = null;
let sendBtn = null;
let ctxHost = null;
let open = false;
let busy = false;
let messages = [];    // {role, text, answer?, steps?, refs?, followups?, meta?}
let det = null;       // deterministic verdict for the current object
let last = null;      // previous analysis (server-side, latest per object)
let es = null;
let pinned = null;    // {kind,id} pinned by a drawer-launched question

// ── context ────────────────────────────────────────────────────────────────
function currentContext() {
  const hash = location.hash || '#/overview';
  const [path, qs] = hash.replace(/^#\//, '').split('?');
  const p = new URLSearchParams(qs || '');
  const route = (path || 'overview').split('/')[0];
  const kind = ['problem', 'alert', 'trace'].includes(route) ? route : '';
  const id = kind ? (path.split('/')[1] || '') : '';
  const now = Date.now();
  let from = state.from, to = state.to;
  let fromMs = 0, toMs = 0;
  if (/^\d+$/.test(from)) fromMs = +from; else {
    const m = { '15m': 15, '1h': 60, '3h': 180, '6h': 360, '24h': 1440, '7d': 10080, '30d': 43200 }[from] || 180;
    fromMs = now - m * 60000;
  }
  toMs = /^\d+$/.test(to) ? +to : now;
  return {
    route, kind: pinned?.kind || kind, id: pinned?.id || id,
    filter: p.get('query') || state.query || '',
    fromMs, toMs, env: state.env, team: state.team,
  };
}

function ctxChips() {
  const c = currentContext();
  const out = [];
  const label = { overview: '概览', traces: '链路', problems: '问题', problem: '问题详情', alerts: '告警', alert: '告警详情', topology: '拓扑', trace: '链路详情', evals: '评估', cost: '成本', platform: '平台' }[c.route] || c.route;
  out.push(el('span', { class: 'cp-chip' }, label));
  if (c.kind && c.id) out.push(el('span', { class: 'cp-chip mono' }, c.id.slice(0, 26)));
  if (c.filter) out.push(el('span', { class: 'cp-chip mono' }, c.filter.length > 28 ? c.filter.slice(0, 28) + '…' : c.filter));
  const span = c.toMs - c.fromMs;
  out.push(el('span', { class: 'cp-chip' }, span >= 3600000 ? `最近 ${Math.round(span / 3600000)}h` : `最近 ${Math.round(span / 60000)}m`));
  if (c.env) out.push(el('span', { class: 'cp-chip' }, c.env));
  return out;
}


// ── deterministic first screen (0s, no model) ──────────────────────────────
async function loadDeterministic(ctx) {
  if (!ctx.kind || !ctx.id) return null;
  try {
    if (ctx.kind === 'problem') {
      const d = await (await fetch(`/api/v1/problems/${encodeURIComponent(ctx.id)}`)).json();
      const rc = d.root_cause || {};
      return {
        kind: 'problem',
        verdict: rc.severity === 'critical' ? 'critical' : 'warning',
        root: rc.root_entity ? `${rc.root_entity.type} · ${rc.root_entity.name}` : '',
        summary: rc.summary || d.problem?.root_cause || '',
        path: (rc.path || []).map(x => x.name).join(' → '),
        impact: (rc.impact || []).length,
        requests: rc.requests, errors: rc.errors,
      };
    }
    if (ctx.kind === 'alert') {
      const d = await (await fetch(`/api/v1/alerts/${encodeURIComponent(ctx.id)}/context`)).json();
      const rc = d.root_cause || {};
      return {
        kind: 'alert',
        verdict: d.alert?.severity || 'warning',
        root: rc.root_entity ? `${rc.root_entity.type} · ${rc.root_entity.name}` : '',
        summary: rc.summary || d.alert?.message || '',
        impact: (rc.impact || []).length,
      };
    }
    if (ctx.kind === 'trace') {
      const d = await (await fetch(`/api/v1/traces/${encodeURIComponent(ctx.id)}?from=30d`)).json();
      const s = d.summary || {};
      return {
        kind: 'trace', verdict: s.error_count ? 'critical' : 'ok',
        root: `${s.service} / ${s.agent}`,
        summary: `总耗时 ${ms(s.duration_ms)} · 关键路径 ${ms(d.critical_path_ms)} · ${s.span_count} spans · ${s.error_count} 个错误 span`,
        impact: 0,
      };
    }
  } catch { /* the panel still works without it */ }
  return null;
}

function deterministicBlock(det) {
  const tone = det.verdict === 'critical' ? 'err' : det.verdict === 'ok' ? 'ok' : 'warn';
  const box = el('div', { class: 'cp-det' },
    el('div', { class: 'cp-det-head' },
      el('span', { class: 'cp-det-tag ' + tone }, det.kind === 'trace' ? '链路事实' : '引擎结论'),
      el('span', { class: 'cp-det-sub' }, '确定性引擎 · 0 秒 · 不经过模型')),
    det.root ? el('div', { class: 'cp-det-root' }, det.root) : null,
    det.summary ? el('div', { class: 'cp-det-sum' }, det.summary) : null,
    det.path ? el('div', { class: 'cp-det-path mono' }, det.path) : null,
    el('div', { class: 'cp-det-meta' },
      det.requests != null ? `${num(det.requests)} 请求 · ${num(det.errors)} 失败` : '',
      det.impact ? ` · 影响 ${det.impact} 个实体` : ''),
    el('div', { class: 'cp-det-actions' },
      det.kind === 'problem' ? el('button', { class: 'cp-det-btn', onclick: () => jumpTo('影响范围') }, '跳到影响范围 ↓') : null,
      det.kind === 'problem' ? el('button', { class: 'cp-det-btn', onclick: () => jumpTo('根因与解析路径') }, '跳到解析路径 ↓') : null,
      det.kind === 'trace' ? el('button', { class: 'cp-det-btn', onclick: () => jumpTo('执行瀑布图') }, '跳到瀑布图 ↓') : null));
  return box;
}

// Scroll the page to a card by its title and flash it.
function jumpTo(label) {
  const cards = [...document.querySelectorAll('#main .card, #main section.card')];
  const target = cards.find(c => (c.querySelector('h2')?.textContent || '').includes(label));
  if (!target) return;
  target.scrollIntoView({ behavior: 'smooth', block: 'center' });
  target.classList.add('cp-flash');
  setTimeout(() => target.classList.remove('cp-flash'), 1400);
}

// ── last analysis (server-side, one row per object) ─────────────────────────
async function loadLast(ctx) {
  if (!ctx.kind || !ctx.id) return null;
  try {
    const target = `${ctx.kind}:${ctx.id}`;
    const d = await (await fetch(`/api/v1/ai/investigations?target=${encodeURIComponent(target)}&limit=1`)).json();
    const inv = (d.investigations || [])[0];
    if (!inv || !inv.output_json) return null;
    const out = JSON.parse(inv.output_json);
    const ans = out.answer || out.verdict;
    if (!ans) return null;
    return { at: inv.created_ms, model: inv.model, answer: ans, steps: out.steps || [] };
  } catch { return null; }
}

// ── rendering ──────────────────────────────────────────────────────────────
function refChip(ref) {
  const i = ref.indexOf(':');
  const kind = i < 0 ? ref : ref.slice(0, i);
  const rest = i < 0 ? '' : ref.slice(i + 1);
  const names = { trace: '链路', span: 'Span', query: '查询', problem: '问题', alert: '告警', service: '服务', tool: '工具', model: '模型', error: '错误' };
  return el('button', {
    class: 'cp-ref', title: ref,
    onclick: () => {
      if (kind === 'trace') navigate('trace/' + rest);
      else if (kind === 'span') { const [t, sp] = rest.split(':'); navigate('trace/' + t, { span: sp }); }
      else if (kind === 'query') navigate('traces', { query: rest });
      else if (kind === 'problem') navigate('problem/' + rest);
      else if (kind === 'alert') navigate('alerts');
      else navigate('traces', { query: `${kind}:${rest}` });
    },
  }, `${names[kind] || kind} ${rest.split(':')[0].slice(0, 16)}`);
}

function renderText(text) {
  const div = el('div', { class: 'cp-text' });
  for (const raw of String(text || '').split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) { div.appendChild(el('div', { style: { height: '6px' } })); continue; }
    const bullet = /^[-*]\s+/.test(line);
    const content = line.replace(/^[-*]\s+/, '');
    const parts = content.split(/(\*\*[^*]+\*\*)/g);
    const lineEl = el('div', { class: bullet ? 'cp-li' : '' });
    if (bullet) lineEl.appendChild(el('span', { class: 'cp-bullet' }, '•'));
    for (const p of parts) {
      if (/^\*\*[^*]+\*\*$/.test(p)) lineEl.appendChild(el('b', {}, p.slice(2, -2)));
      else lineEl.appendChild(document.createTextNode(p));
    }
    div.appendChild(lineEl);
  }
  return div;
}

function stepList(steps) {
  if (!steps || !steps.length) return null;
  const box = el('div', { class: 'cp-steps' });
  for (const st of steps) {
    box.appendChild(el('div', { class: 'cp-step' + (st.error ? ' failed' : '') },
      el('span', { class: 'cp-step-n' }, String(st.index)),
      el('span', { class: 'cp-step-tool' }, st.tool),
      el('span', { class: 'cp-step-sum' }, st.error || st.summary || ''),
      el('span', { class: 'cp-step-ms' }, st.duration_ms != null ? st.duration_ms + 'ms' : '')));
  }
  return el('details', { class: 'cp-details' },
    el('summary', {}, `调查步骤 ${steps.length}`), box);
}

function renderMessages() {
  bodyEl.innerHTML = '';
  if (det) bodyEl.appendChild(deterministicBlock(det));
  if (last) {
    const stale = Date.now() - last.at > 15 * 60_000;
    bodyEl.appendChild(el('div', { class: 'cp-last' },
      el('span', {}, `上次分析 · ${new Date(last.at).toLocaleTimeString('zh-CN', { hour12: false })}${stale ? '（可能已过期）' : ''}`),
      el('button', {
        class: 'cp-last-btn',
        onclick: () => { last = null; renderMessages(); send('重新分析这个对象，用最新数据'); },
      }, '重新分析'),
      el('button', {
        class: 'cp-last-btn',
        onclick: () => {
          messages.push({ role: 'user', text: '（查看上次分析）' });
          messages.push({ role: 'assistant', answer: last.answer, steps: last.steps,
            meta: { model: last.model, latency_ms: 0 } });
          last = null;
          renderMessages();
        },
      }, '查看')));
  }
  if (!messages.length) {
    bodyEl.appendChild(el('div', { class: 'cp-empty' },
      el('div', { class: 'cp-empty-title' }, '问点什么？'),
      el('div', { class: 'cp-empty-sub' }, '我会用当前页面的筛选和时间窗去查数据，并给出可点的证据。'),
      el('div', { class: 'cp-suggest' },
        ...suggestions().map(q => el('button', { class: 'cp-sug', onclick: () => send(q) }, q)))));
    return;
  }
  for (const m of messages) {
    if (m.role === 'user') {
      bodyEl.appendChild(el('div', { class: 'cp-msg user' }, el('div', { class: 'cp-bubble' }, m.text)));
      continue;
    }
    const box = el('div', { class: 'cp-msg bot' });
    if (m.loading) {
      box.appendChild(el('div', { class: 'cp-bubble cp-loading' },
        el('span', { class: 'spinner' }), el('span', {}, m.text || '正在查询数据…')));
      bodyEl.appendChild(box);
      continue;
    }
    const b = el('div', { class: 'cp-bubble' });
    if (m.error) b.appendChild(el('div', { class: 'cp-error' }, m.error));
    if (m.answer) {
      b.appendChild(renderText(m.answer.answer));
      if (m.answer.refs && m.answer.refs.length) {
        b.appendChild(el('div', { class: 'cp-refs' }, ...m.answer.refs.slice(0, 6).map(refChip)));
      }
      if (m.answer.followups && m.answer.followups.length) {
        b.appendChild(el('div', { class: 'cp-follow' },
          ...m.answer.followups.slice(0, 3).map(q => el('button', { class: 'cp-follow-btn', onclick: () => send(q) }, q))));
      }
    }
    if (m.steps && m.steps.length) b.appendChild(stepList(m.steps));
    if (m.meta) {
      b.appendChild(el('div', { class: 'cp-meta' },
        `${m.meta.model || ''} · ${((m.meta.latency_ms || 0) / 1000).toFixed(1)}s · ${num(m.meta.output_tokens || 0)} tok`));
    }
    box.appendChild(b);
    bodyEl.appendChild(box);
  }
  bodyEl.scrollTop = bodyEl.scrollHeight;
}

function suggestions() {
  const c = currentContext();
  if (c.kind === 'problem') return ['这个问题的根因是什么？', '影响面有多大？', '下一步先做什么？'];
  if (c.kind === 'alert') return ['这条告警为什么触发？', '和哪个问题相关？', '该先看哪条链路？'];
  if (c.kind === 'trace') return ['这条链路为什么慢？', '哪个 span 是瓶颈？', '和健康链路差在哪？'];
  if (c.route === 'traces') return ['当前筛选下最慢的链路是什么？', '错误主要集中在哪个服务？', '有没有异常的工具调用？'];
  if (c.route === 'topology') return ['哪个服务最该先看？', '服务之间的错误是怎么传播的？'];
  return ['当前成功率怎么样？最该先看什么？', '错误主要集中在哪里？', '成本有没有异常？'];
}

// aiStatus caches /api/v1/ai/status for a minute: the panel opens often and the
// answer only changes on restart.
let aiStatusCache = null;
async function aiStatus() {
  if (aiStatusCache && Date.now() - aiStatusCache.at < 60000) return aiStatusCache.val;
  try {
    const v = await (await fetch('/api/v1/ai/status')).json();
    aiStatusCache = { val: v, at: Date.now() };
    return v;
  } catch {
    return { enabled: false };
  }
}

// ── send ───────────────────────────────────────────────────────────────────
async function send(text) {
  const q = String(text || inputEl.value || '').trim();
  if (!q || busy) return;
  inputEl.value = '';
  autoGrow(inputEl);
  const ctx = currentContext();
  messages.push({ role: 'user', text: q });
  const bot = { role: 'assistant', loading: true, text: '正在查询数据…', steps: [] };
  messages.push(bot);
  busy = true;
  sendBtn.disabled = true;
  renderMessages();

  const payload = {
    q, route: ctx.route, filter: ctx.filter, from_ms: ctx.fromMs, to_ms: ctx.toMs,
    kind: ctx.kind, id: ctx.id,
    history: messages.slice(0, -2).filter(m => m.role === 'user' || m.answer).slice(-6).map(m => ({
      role: m.role, content: m.role === 'user' ? m.text : (m.answer ? m.answer.answer : ''),
    })),
  };
  if (es) { es.close(); es = null; }
  let done = false;
  const finish = () => { done = true; if (es) { es.close(); es = null; } busy = false; sendBtn.disabled = false; };

  // With AI disabled the server answers 503 and EventSource reports it as a bare
  // console error. Ask the cheap status endpoint instead of running a full
  // completion just to find out.
  const st = await aiStatus();
  if (!st.enabled) {
    bot.loading = false;
    bot.text = '';
    bot.error = 'Copilot 未配置：在 .env 里设置 AGENTOBS_AI_ENABLED=1 以及 AGENTOBS_AI_BASE_URL / _MODEL / _KEY，重启容器后可用。';
    finish();
    renderMessages();
    return;
  }
  es = new EventSource('/api/v1/ai/chat?payload=' + encodeURIComponent(JSON.stringify(payload)));
  es.addEventListener('step_start', (ev) => {
    const st = JSON.parse(ev.data);
    bot.steps.push(st);
    bot.text = `正在查询：${st.tool}…`;
    renderMessages();
  });
  es.addEventListener('step_end', (ev) => {
    const st = JSON.parse(ev.data);
    const i = bot.steps.findIndex(x => x.index === st.index);
    if (i >= 0) bot.steps[i] = st; else bot.steps.push(st);
    renderMessages();
  });
  es.addEventListener('answer', (ev) => {
    const d = JSON.parse(ev.data);
    bot.loading = false; bot.answer = d.answer; bot.steps = d.steps || bot.steps; bot.meta = d.meta;
    finish(); renderMessages();
  });
  es.addEventListener('error', (ev) => {
    let msg = '回答失败';
    try { msg = JSON.parse(ev.data).message || msg; } catch { }
    bot.loading = false; bot.error = msg;
    finish(); renderMessages();
  });
  es.onerror = () => {
    if (done) return;
    bot.loading = false;
    bot.error = bot.error || '连接中断（可能超时），可以重试';
    finish(); renderMessages();
  };
}

// autoGrow keeps the composer at one line until the text needs more, capped by
// the CSS max-height (after which it scrolls).
function autoGrow(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 132) + 'px';
}

// ── panel ──────────────────────────────────────────────────────────────────
function build() {
  if (root) return;
  bodyEl = el('div', { class: 'cp-body' });
  inputEl = el('textarea', {
    class: 'cp-input', rows: '1', placeholder: '问点什么…（Enter 发送，Shift+Enter 换行）',
    oninput: () => autoGrow(inputEl),
    onkeydown: (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
      if (e.key === 'Escape') { e.stopPropagation(); close(); }
    },
  });
  sendBtn = el('button', { class: 'btn primary small cp-send', onclick: () => send() }, '发送');
  ctxHost = el('div', { class: 'cp-ctx' }, ...ctxChips());
  root = el('aside', { class: 'cp-panel' },
    el('div', { class: 'cp-head' },
      el('span', { class: 'cp-title' }, 'Copilot'),
      el('span', { class: 'cp-sub' }, '只读'),
      el('div', { class: 'right row', style: { gap: '6px' } },
        el('button', { class: 'cp-icon', title: '清空对话', onclick: () => { messages = []; renderMessages(); } }, '⟲'),
        el('button', { class: 'cp-icon', title: '关闭（Esc）', onclick: () => close() }, '✕'))),
    ctxHost,
    bodyEl,
    el('div', { class: 'cp-foot' }, inputEl, sendBtn));
  document.body.appendChild(root);
  renderMessages();
}

function refreshCtx() {
  if (!ctxHost) return;
  ctxHost.replaceChildren(...ctxChips());
}

export async function openCopilot(seed, pin) {
  if (pin && pin.kind) pinned = { kind: pin.kind, id: pin.id };
  build();
  open = true;
  root.classList.add('on');
  document.body.classList.add('cp-open');
  refreshCtx();
  const ctx = currentContext();
  // Deterministic verdict appears immediately; the model narration follows.
  det = await loadDeterministic(ctx);
  last = await loadLast(ctx);
  renderMessages();
  // An explicit "问 Copilot" click always runs: the operator asked a question
  // now, and a cached conclusion may not answer it. The banner still offers
  // the previous run (查看) without paying for it again.
  if (seed) {
    send(seed);
  } else {
    inputEl.focus();
  }
}

export function close() {
  if (!root) return;
  open = false;
  root.classList.remove('on');
  document.body.classList.remove('cp-open');
}

export function toggleCopilot() {
  if (open) close(); else openCopilot();
}

export function isCopilotOpen() { return open; }

// Keep the context chips in sync with navigation.
window.addEventListener('hashchange', () => { pinned = null; });

export function initCopilot() {
  build();
  window.addEventListener('hashchange', refreshCtx);
  document.addEventListener('keydown', (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'j') {
      e.preventDefault();
      toggleCopilot();
    }
  });
}
