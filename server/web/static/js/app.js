import { el, drawerClose, drawerIsOpen, toast, store, saveStore } from './ui.js';
import { state, get } from './api.js';
import { openPalette } from './palette.js';
import { initCopilot, toggleCopilot, openCopilot } from './copilot.js';
import { NAV_GROUPS, ROUTE_TITLES, ROLE_DEFAULTS, ALL_ROUTES } from './nav.js';
import * as views from './views.js';

const ICONS = {
  overview: 'M3 13h4v8H3zM10 3h4v18h-4zM17 9h4v12h-4z',
  platform: 'M4 6h16M4 12h7M4 18h7M16 10l3 2-3 2',
  traces: 'M4 6h16M4 12h10M4 18h16M18 10l3 2-3 2',
  sessions: 'M4 5h16v10H8l-4 4z',
  patterns: 'M4 4h7v7H4zM13 4h7v7h-7zM4 13h7v7H4zM13 13h7v7h-7z',
  problems: 'M12 3l9 16H3zM12 9v5M12 16.5v.5',
  alerts: 'M6 8a6 6 0 1112 0c0 5 2 6 2 6H4s2-1 2-6zM10 20a2 2 0 004 0',
  topology: 'M6 6a2 2 0 100-4 2 2 0 000 4zM18 6a2 2 0 100-4 2 2 0 000 4zM12 22a2 2 0 100-4 2 2 0 000 4zM7 6l4 10M17 6l-4 10',
  evals: 'M4 18l5-6 4 3 7-9M17 6h3v3',
  experiments: 'M9 3h6l-1 7 5 9a2 2 0 01-2 3H7a2 2 0 01-2-3l5-9z',
  prompts: 'M4 6h16M4 11h16M4 16h9',
  pipeline: 'M3 12h5l2-6 3 12 2-6h6',
  catalog: 'M4 7l8-4 8 4-8 4zM4 12l8 4 8-4M4 17l8 4 8-4',
  storage: 'M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3zM4 6v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6',
  cost: 'M12 3v18M17 7H9.5a3.5 3.5 0 000 7h5a3.5 3.5 0 010 7H6',
  audit: 'M6 3h9l4 4v14H6zM9 12h7M9 16h7M9 8h3',
  settings: 'M12 15a3 3 0 100-6 3 3 0 000 6zM19 12a7 7 0 00-.1-1l2-1.5-2-3.4-2.3.9a7 7 0 00-1.7-1L14.5 3h-4l-.4 2.5a7 7 0 00-1.7 1l-2.3-.9-2 3.4L6 12a7 7 0 000 2l-2 1.5 2 3.4 2.3-.9a7 7 0 001.7 1l.4 2.5h4l.4-2.5a7 7 0 001.7-1l2.3.9 2-3.4-2-1.5a7 7 0 00.1-1z',
};
const GROUP_ICONS = { '观测': 'overview', '排查': 'problems', '质量': 'evals', '平台': 'pipeline' };
const groupOf = (route) => NAV_GROUPS.find(g => g.items.some(([k]) => k === route)) || NAV_GROUPS[0];
const icon = (name) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="${ICONS[name] || ICONS.overview}"/></svg>`;

const RANGES = [['15m', '最近 15 分钟'], ['1h', '最近 1 小时'], ['3h', '最近 3 小时'], ['6h', '最近 6 小时'], ['24h', '最近 24 小时'], ['7d', '最近 7 天'], ['30d', '最近 30 天']];

// ---------------------------------------------------------------------------
// preferences (landing page + default window). Roles only seed these once.
// ---------------------------------------------------------------------------
const PREF_KEY = 'prefs';
let prefs = store(PREF_KEY, null);

function applyRoleDefaults(role) {
  const d = ROLE_DEFAULTS[role] || ROLE_DEFAULTS.ops;
  return { landing: d.landing, from: d.from, role };
}
function getPrefs() {
  if (!prefs) prefs = applyRoleDefaults('ops');
  return prefs;
}
function savePrefs(next) {
  prefs = { ...getPrefs(), ...next };
  saveStore(PREF_KEY, prefs);
}

function parseHash() {
  const raw = location.hash.replace(/^#/, '');
  const [path, qs] = raw.split('?');
  const p = new URLSearchParams(qs || '');
  for (const k of ['from', 'to', 'query', 'env', 'team', 'tenant']) {
    if (p.has(k)) state[k] = p.get(k);
  }
  const parts = (path || '').split('/').filter(Boolean);
  const route = parts[0] || '';
  // `query` is a traces-only filter. It used to leak into problems / alerts /
  // topology, where it silently forced a raw scan (and showed wrong counts).
  if (!QUERY_ROUTES.has(route) && !p.has('query')) state.query = '';
  return { route, arg: parts[1] || '', params: p };
}

// Only the trace explorer understands `query`; carrying it into problems /
// alerts / topology produced meaningless URLs (#/problems?query=duration:>3000).
const QUERY_ROUTES = new Set(['traces', 'trace']);

function setHash(route, patch = {}) {
  const p = new URLSearchParams();
  const keepQuery = QUERY_ROUTES.has(route);
  const merged = {
    from: state.from, to: state.to, query: keepQuery ? state.query : '', env: state.env,
    team: state.team, tenant: state.tenant, ...patch,
  };
  for (const [k, v] of Object.entries(merged)) if (v) p.set(k, v);
  location.hash = `#/${route}${p.toString() ? '?' + p.toString() : ''}`;
}

let badges = {};
let badgeSig = '';

async function refreshBadges() {
  try {
    const [pr, al] = await Promise.all([
      get('/api/v1/problems?status=open').catch(() => null),
      get('/api/v1/alerts?status=open').catch(() => null),
    ]);
    const dayAgo = Date.now() - 86400000;
    const openProblems = (pr?.problems || []).length;
    const openAlerts = (al?.alerts || []).filter(a => (a.started_ms || 0) >= dayAgo).length;
    const fmt = (n) => (n > 99 ? '99+' : String(n));
    const next = {};
    if (openProblems) next.problems = { text: fmt(openProblems), tone: 'danger' };
    if (openAlerts) next.alerts = { text: fmt(openAlerts), tone: 'warn' };
    const sig = JSON.stringify(next);
    badges = next;
    if (sig !== badgeSig) {
      badgeSig = sig;
      renderSide();
    }
  } catch { /* ignore */ }
}

let freshness = { lag: 0 };
async function refreshFreshness() {
  try {
    const d = await get('/api/v1/meta');
    freshness = { lag: d.rollup_lag_ms || 0, retention: d.retention, role: d.role };
    const badge = document.getElementById('freshness');
    if (badge) {
      const lagMin = Math.round(freshness.lag / 60000);
      // An empty instance has watermark=0, which rendered as "延迟 29903239m".
      if (!Number.isFinite(lagMin) || lagMin > 24 * 60) {
        badge.textContent = '等待数据';
        badge.className = 'chip';
      } else {
        badge.textContent = lagMin >= 1 ? `聚合延迟 ${lagMin}m` : '数据实时';
        badge.className = 'chip ' + (lagMin >= 2 ? 'warn-chip' : 'ok-chip');
      }
    }
  } catch { /* ignore */ }
}

function applyChrome() {
  const p = new URLSearchParams(location.hash.split('?')[1] || '');
  const theme = p.get('theme') || store('theme', 'dark');
  const density = p.get('density') || store('density', 'comfortable');
  document.documentElement.dataset.theme = theme;
  document.documentElement.dataset.density = density;
}
function toggleTheme() {
  const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
  document.documentElement.dataset.theme = next;
  saveStore('theme', next);
}
function toggleDensity() {
  const next = document.documentElement.dataset.density === 'compact' ? 'comfortable' : 'compact';
  document.documentElement.dataset.density = next;
  saveStore('density', next);
}

// Preferences popover: landing page + default time window (no mode switch).
function openPrefs() {
  document.querySelectorAll('.prefs-pop').forEach(x => x.remove());
  const p = getPrefs();
  const landing = el('select', {},
    ...NAV_GROUPS.flatMap(g => g.items).map(([k, label]) =>
      el('option', { value: k, selected: p.landing === k }, `${g => g}${label}`.replace(/^undefined/, ''))));
  // rebuild options with group prefixes
  landing.innerHTML = '';
  for (const g of NAV_GROUPS) {
    for (const [k, label] of g.items) {
      landing.appendChild(el('option', { value: k, selected: p.landing === k }, `${g.title} / ${label}`));
    }
  }
  const from = el('select', {}, ...RANGES.map(([v, label]) =>
    el('option', { value: v, selected: p.from === v }, label)));
  const pop = el('div', { class: 'prefs-pop' },
    el('div', { class: 'pp-title' }, '我的偏好'),
    el('div', { class: 'pp-row' }, el('span', {}, '打开系统先看'), landing),
    el('div', { class: 'pp-row' }, el('span', {}, '默认时间范围'), from),
    el('div', { class: 'pp-note' }, '只影响"打开时先看到什么"，不影响菜单和权限。'),
    el('div', { class: 'pp-actions' },
      el('button', {
        class: 'btn primary small',
        onclick: () => {
          savePrefs({ landing: landing.value, from: from.value });
          state.from = from.value;
          state.to = '';
          pop.remove();
          toast('偏好已保存');
          setHash(landing.value, { from: from.value });
        },
      }, '保存'),
      el('button', { class: 'btn ghost small', onclick: () => pop.remove() }, '取消')));
  document.body.appendChild(pop);
  const anchor = document.querySelector('#topbar .more > button');
  if (anchor) {
    const r = anchor.getBoundingClientRect();
    pop.style.top = Math.round(r.bottom + 8) + 'px';
    pop.style.right = Math.round(window.innerWidth - r.right) + 'px';
  }
  setTimeout(() => {
    const close = (e) => {
      if (!pop.contains(e.target)) { pop.remove(); document.removeEventListener('click', close); }
    };
    document.addEventListener('click', close);
  }, 0);
}

function renderTopbar() {
  const bar = document.getElementById('topbar');
  bar.innerHTML = '';
  const envSel = el('select', { onchange: (e) => { state.env = e.target.value; setHash(currentRoute()); } },
    el('option', { value: '' }, '环境: 全部'),
    ...['prod', 'staging', 'dev'].map(v => el('option', { value: v, selected: state.env === v }, v)));
  const teamSel = el('select', { onchange: (e) => { state.team = e.target.value; setHash(currentRoute()); } },
    el('option', { value: '' }, '团队: 全部'),
    ...['cs', 'sales', 'dev', 'platform'].map(v => el('option', { value: v, selected: state.team === v }, v)));
  const isCustom = /^\d+$/.test(state.from);
  const rangeSel = el('select', {
    onchange: (e) => { state.from = e.target.value; state.to = ''; setHash(currentRoute()); },
  },
    isCustom ? el('option', { value: state.from, selected: true }, '自定义时间段') : null,
    ...RANGES.map(([v, label]) => el('option', { value: v, selected: !isCustom && state.from === v }, label)));
  bar.append(
    el('div', { class: 'brand', onclick: () => setHash(getPrefs().landing), style: { cursor: 'pointer' } },
      el('span', { html: `<svg viewBox="0 0 32 32"><rect width="32" height="32" rx="8" fill="#7b5cff"/><path d="M8 20l4-8 4 6 4-10 4 12" stroke="white" stroke-width="2.5" fill="none" stroke-linecap="round" stroke-linejoin="round"/></svg>` }),
      el('span', {}, 'AgentObs', el('br'), el('small', {}, 'Agent 可观测'))),
    el('button', { class: 'global-search', title: '搜索实体 / trace / 页面（⌘K）', onclick: () => openPalette() },
      el('span', { class: 'gs-icon', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>' }),
      el('span', { class: 'gs-text' }, '搜索'),
      el('kbd', {}, '⌘K')),
    el('button', {
      class: 'cp-trigger', title: 'AI 助手（⌘J）',
      onclick: () => toggleCopilot(),
    }, el('span', { class: 'cp-spark', html: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 3l1.9 4.6L18.5 9.5 13.9 11.4 12 16l-1.9-4.6L5.5 9.5l4.6-1.9z"/><path d="M18 15l.9 2.1L21 18l-2.1.9L18 21l-.9-2.1L15 18l2.1-.9z"/></svg>' }),
      el('span', {}, 'Ask')),
    el('kbd', { class: 'cp-kbd', title: 'AI 助手' }, '⌘J'),
    el('div', { class: 'topbar-spacer' }),
    el('div', { class: 'scope' }, envSel, teamSel, rangeSel),
    el('span', { id: 'freshness', class: 'chip ok-chip' }, '数据实时'),
    el('div', { class: 'more' },
      el('button', { class: 'btn ghost small', title: '更多', onclick: (e) => { e.stopPropagation(); toggleMore(); } }, '⋯'),
      el('div', { class: 'more-menu hidden', id: 'more-menu' },
        el('div', { class: 'more-item', onclick: () => { closeMore(); openPrefs(); } }, '偏好设置', el('kbd', {}, '⚙')),
        el('div', { class: 'more-item', onclick: () => { toggleTheme(); } }, '切换主题', el('kbd', {}, '◐')),
        el('div', { class: 'more-item', onclick: () => { toggleDensity(); } }, '切换密度', el('kbd', {}, '≡')),
        el('div', { class: 'more-item', onclick: () => {
          state.autoRefresh = !state.autoRefresh;
          saveStore('autoRefresh', state.autoRefresh);
          toast(state.autoRefresh ? '自动刷新已开启（30s）' : '自动刷新已关闭');
        } }, '自动刷新 30s', el('kbd', {}, state.autoRefresh ? '开' : '关')),
        el('div', { class: 'more-item', onclick: () => { closeMore(); render(); } }, '刷新数据', el('kbd', {}, 'r')),
        el('div', { class: 'more-item', onclick: () => { closeMore(); showHelp(); } }, '快捷键与语法', el('kbd', {}, '?')))),
  );
  refreshFreshness();
  refreshBadges();
  initCopilot();
}

function toggleMore() {
  const m = document.getElementById('more-menu');
  if (!m) return;
  const show = m.classList.contains('hidden');
  if (show) {
    // Anchor with fixed positioning: the topbar's stacking context used to clip
    // the menu behind the page content.
    const btn = m.previousElementSibling;
    const r = btn.getBoundingClientRect();
    m.style.position = 'fixed';
    m.style.top = Math.round(r.bottom + 6) + 'px';
    m.style.right = Math.round(window.innerWidth - r.right) + 'px';
    m.style.zIndex = '300';
  }
  m.classList.toggle('hidden', !show);
  if (show) setTimeout(() => document.addEventListener('click', closeMore, { once: true }), 0);
}
function closeMore() {
  document.getElementById('more-menu')?.classList.add('hidden');
}

const SIDE_KEY = 'sideCollapsed';
const GROUPS_KEY = 'sideGroups';

function renderSide() {
  const side = document.getElementById('side');
  side.innerHTML = '';
  const route = currentRoute();
  const active = groupOf(route);
  // Narrow viewports use the icon-rail layout too: the accordion needs width.
  const collapsed = store(SIDE_KEY, false) || window.innerWidth <= 1180;

  if (collapsed) {
    side.classList.add('mini');
    for (const g of NAV_GROUPS) {
      side.appendChild(el('div', {
        class: 'g' + (g === active ? ' on' : ''),
        title: g.title,
        onclick: () => {
          saveStore(SIDE_KEY, false);
          // Same route → no hashchange; re-render explicitly so the panel expands.
          if (currentRoute() === g.items[0][0]) render(); else setHash(g.items[0][0]);
        },
        html: icon(GROUP_ICONS[g.title] || 'overview') + `<span>${g.title}</span>`,
      }));
    }
    side.appendChild(el('div', { class: 'g api', title: 'API 地址', style: { marginTop: 'auto' },
      onclick: () => { navigator.clipboard?.writeText(location.origin); toast('已复制 API 地址'); },
      html: icon('settings') }));
    return;
  }

  side.classList.remove('mini');
  const expanded = new Set(store(GROUPS_KEY, [active.title]));
  if (!expanded.has(active.title)) expanded.add(active.title);

  for (const g of NAV_GROUPS) {
    const isOpen = expanded.has(g.title);
    const head = el('button', { class: 'grp-head' + (isOpen ? ' open' : '') + (g === active ? ' active' : '') },
      el('span', { class: 'gic', html: icon(GROUP_ICONS[g.title] || 'overview') }),
      el('span', { class: 'gname' }, g.title),
      el('span', { class: 'chev' }, isOpen ? '▾' : '▸'));
    head.addEventListener('click', () => {
      if (isOpen) expanded.delete(g.title); else expanded.add(g.title);
      saveStore(GROUPS_KEY, [...expanded]);
      renderSide();
    });
    side.appendChild(head);

    if (!isOpen) continue;
    const items = el('div', { class: 'grp-items' });
    for (const [key, label] of g.items) {
      const badge = badges[key];
      const a = el('a', {
        class: 'item' + (route === key || (key === 'traces' && route === 'trace') ? ' on' : ''),
        'data-route': key,
        title: label,
        onclick: () => setHash(key),
      },
        el('span', { class: 'ic', html: icon(key) }),
        el('span', { class: 'lbl' }, label),
        badge ? el('span', { class: 'cnt ' + (badge.tone || '') }, badge.text) : null);
      items.appendChild(a);
    }
    side.appendChild(items);
  }

  side.appendChild(el('div', { class: 'side-foot' },
    el('button', {
      class: 'collapse-btn', title: '收起为图标轨',
      onclick: () => {
        saveStore(SIDE_KEY, true);
        saveStore(GROUPS_KEY, [...expanded]);
        renderSide();
      },
    }, '« 收起')));
}

function renderBreadcrumb(route, arg) {
  const bar = document.getElementById('crumbs');
  bar.innerHTML = '';
  const parts = [el('span', { class: 'crumb link', onclick: () => setHash(getPrefs().landing) }, 'AgentObs')];
  parts.push(el('span', { class: 'sep' }, '/'));
  parts.push(el('span', { class: 'crumb' }, ROUTE_TITLES[route] || route));
  if (route === 'problem' && arg) {
    parts.push(el('span', { class: 'sep' }, '/'));
    parts.push(el('span', { class: 'crumb mono' }, String(arg).split(':')[0]));
  }
  if (route === 'trace' && arg) {
    parts.push(el('span', { class: 'sep' }, '/'));
    parts.push(el('span', { class: 'crumb mono' }, arg.slice(0, 12)));
  }
  if (state.env) parts.push(el('span', { class: 'pill' }, state.env));
  if (state.query) parts.push(el('span', { class: 'pill' }, state.query.length > 60 ? state.query.slice(0, 60) + '…' : state.query));
  bar.append(...parts);
}

let _route = 'overview';
const currentRoute = () => _route;

const ROUTES = {
  overview: views.overview, platform: views.platformView,
  traces: views.traces, trace: views.traceDetail,
  sessions: views.sessions, session: views.sessionDetail, patterns: views.patterns, problems: views.problems,
  alerts: views.alerts, topology: views.topology,
  problem: views.problemDetail, compare: views.problemCompare,
  evals: views.evaluations, experiments: views.experiments, prompts: views.prompts,
  pipeline: views.pipeline, catalog: views.catalog, storage: views.storage,
  cost: views.cost, audit: views.audit,
};

let renderSeq = 0;
window.__renders = [];

async function render() {
  const seq = ++renderSeq;
  window.__renders.push({ seq, at: Date.now(), route: (location.hash || '').slice(2, 20) });
  const { route, arg } = parseHash();
  // Same route + new filters (facet click) keeps the reader's position; a real
  // route change starts at the top.
  const sameRoute = _route === route;
  const keepY = window.scrollY;
  _route = route;
  renderTopbar();
  renderSide();
  drawerClose();
  const main = document.getElementById('main');
  const keepDom = sameRoute && main.querySelector('.tbl');
  if (keepDom) {
    main.classList.add('refreshing');
    // Safety: a view that never resolves (or a stale render) must not leave the
    // page dimmed forever.
    clearTimeout(window.__refreshTimer);
    window.__refreshTimer = setTimeout(() => main.classList.remove('refreshing'), 20000);
  } else {
    // Leaving the route: the previous view's dim state must not carry over.
    main.classList.remove('refreshing');
    clearTimeout(window.__refreshTimer);
    main.innerHTML = '';
  }
  // Skeleton appears only if the view is not instant (avoids a flash on fast pages).
  const skeleton = el('div', { class: 'page-loading' },
    el('div', { class: 'skel skel-title' }),
    el('div', { class: 'skel-row-wrap' },
      el('div', { class: 'skel skel-card' }), el('div', { class: 'skel skel-card' }), el('div', { class: 'skel skel-card' })),
    el('div', { class: 'skel skel-chart' }));
  const skeletonTimer = setTimeout(() => {
    if (!keepDom && seq === renderSeq && !main.firstChild) main.appendChild(skeleton);
  }, 260);
  if (!keepDom) main.appendChild(skeleton);
  try {
    const view = ROUTES[route] || views.overview;
    // A single hung request must not leave the page on a skeleton forever.
    const node = await Promise.race([
      view(arg),
      new Promise((_, rej) => setTimeout(() => rej(new Error('加载超时（20s），请重试')), 20000)),
    ]);
    // A slower previous view must never overwrite the page the user switched to.
    if (seq !== renderSeq) return;
    clearTimeout(skeletonTimer);
    main.classList.remove('refreshing');
    main.innerHTML = '';
    const g = groupOf(route);
    main.appendChild(el('div', { class: 'eyebrow' },
      `${g.title} / ${ROUTE_TITLES[route] || route}${route === 'trace' && arg ? ' / ' + arg.slice(0, 12) : ''}`));
    window.__renders[window.__renders.length - 1].done = Date.now();
    if (node) main.appendChild(node);
    if (sameRoute && keepY > 0) requestAnimationFrame(() => window.scrollTo({ top: keepY }));
    // deep link for demos/screenshots: #/traces?cmd=1 opens the palette
    if (new URLSearchParams(location.hash.split('?')[1] || '').get('cmd') === '1') openPalette();
  } catch (err) {
    if (seq !== renderSeq) return;
    clearTimeout(skeletonTimer);
    main.classList.remove('refreshing');
    main.innerHTML = '';
    const gone = /404/.test(err.message);
    const objName = { problem: '问题', alert: '告警', trace: '链路', session: '会话' }[route] || '对象';
    main.appendChild(el('div', { class: 'state-note' },
      gone
        ? `这个${objName}已经不存在了：多半是已恢复/已关闭，或者被合并到了新的${objName}（ID 会随检测周期变化）。`
        : '加载失败：' + err.message,
      el('div', { style: { marginTop: '10px', display: 'flex', gap: '8px' } },
        gone && route === 'problem' ? el('button', { class: 'btn primary', onclick: () => navigate('problems') }, '看当前问题') : null,
        gone && route === 'alert' ? el('button', { class: 'btn primary', onclick: () => navigate('alerts') }, '看当前告警') : null,
        gone && route === 'session' ? el('button', { class: 'btn primary', onclick: () => navigate('sessions') }, '看会话列表') : null,
        gone && route === 'trace' ? el('button', { class: 'btn primary', onclick: () => navigate('traces') }, '看链路列表') : null,
        el('button', { class: 'btn', onclick: () => render() }, '重试'),
        !gone ? el('button', { class: 'btn', onclick: () => { state.from = '15m'; setHash(route); } }, '改看最近 15 分钟') : null)));
  }
}

// ---------------- keyboard ----------------
let gPressed = false;
window.addEventListener('keydown', (e) => {
  const typing = ['INPUT', 'TEXTAREA', 'SELECT'].includes(document.activeElement?.tagName);
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); openPalette(); return; }
  if (e.key === 'Escape') { drawerClose(); document.getElementById('palette')?.remove(); document.querySelectorAll('.prefs-pop').forEach(x => x.remove()); return; }
  if (typing) return;
  if (e.key === '/') {
    e.preventDefault();
    const q = document.getElementById('query-input');
    if (q) q.focus(); else openPalette();
    return;
  }
  if (e.key === '?') { e.preventDefault(); showHelp(); return; }
  if (e.key === 'r') { render(); return; }
  if (e.key === 'g') { gPressed = true; setTimeout(() => { gPressed = false; }, 800); return; }
  if (gPressed) {
    const map = { o: 'overview', t: 'traces', p: 'problems', s: 'sessions', c: 'cost', a: 'alerts' };
    if (map[e.key]) { setHash(map[e.key]); gPressed = false; }
  }
});

function showHelp() {
  const k = (s) => el('kbd', {}, s);
  import('./ui.js').then(({ drawerOpen }) => drawerOpen('快捷键与查询语法',
    el('div', { class: 'help-grid' },
      el('div', {}, el('h3', {}, '快捷键')),
      el('div', {}, k('⌘K'), ' 搜索实体 / trace / 页面 ', k('/'), ' 聚焦页面查询栏 ', k('g o'), ' 概览 ', k('g t'), ' 链路 ', k('g p'), ' 问题'),
      el('div', {}, k('r'), ' 刷新 ', k('Esc'), ' 关闭抽屉 ', k('?'), ' 本帮助'),
      el('div', {}, el('h3', {}, '查询语法')),
      el('div', {}, el('code', {}, 'service:cs-agent status:error'),
        el('div', { class: 'sub' }, '字段精确匹配，空格分隔，隐式 AND')),
      el('div', {}, el('code', {}, '-status:ok  -"test"'),
        el('div', { class: 'sub' }, '- 表示排除；支持排除字段或整段文本')),
      el('div', {}, el('code', {}, 'duration:>3000 @cost:>=0.01 tokens:>1000'),
        el('div', { class: 'sub' }, '数值比较：> >= < <=')),
      el('div', {}, el('code', {}, '(service:a OR service:b) status:error'),
        el('div', { class: 'sub' }, 'OR 与括号；同字段 OR 自动转 IN 并保持快速')),
      el('div', {}, el('code', {}, 'service:cs-*  model:gpt-4*'),
        el('div', { class: 'sub' }, '通配符 * 可用于任意字段值')),
      el('div', {}, el('h3', {}, 'Facet')),
      el('div', {}, '点击包含，', k('Alt'), ' / ', k('Shift'), ' + 点击排除；OUTLIERS 为错误率显著偏高的维度值。'),
    )));
}

window.addEventListener('hashchange', render);

// Re-render the sidebar when crossing the narrow-viewport breakpoint.
let lastNarrow = window.innerWidth <= 1180;
window.addEventListener('resize', () => {
  const narrow = window.innerWidth <= 1180;
  if (narrow !== lastNarrow) { lastNarrow = narrow; renderSide(); }
});
setInterval(() => {
  if (document.visibilityState === 'visible' && state.autoRefresh && !drawerIsOpen()) render();
  if (document.visibilityState === 'visible') refreshFreshness();
}, 30000);

// boot: seed role defaults once, then honor the stored/preferred landing page.
applyChrome();
state.autoRefresh = !!store('autoRefresh', false);
(async () => {
  if (!prefs) {
    let role = 'ops';
    try { role = (await get('/api/v1/meta')).role || 'ops'; } catch { /* ignore */ }
    prefs = applyRoleDefaults(role);
    saveStore(PREF_KEY, prefs);
    state.from = prefs.from;
  }
  const p = parseHash();
  state.from = p.params.get('from') || getPrefs().from;
  const route = p.route || getPrefs().landing;
  if (!p.route) {
    location.replace(`#/${route}?from=${encodeURIComponent(state.from)}`);
    return;
  }
  render();
})();
