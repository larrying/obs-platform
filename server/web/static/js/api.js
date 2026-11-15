// API client + shared view state (kept in the URL so every view is shareable).
export const state = {
  from: '3h',
  to: '',
  query: '',
  env: '',
  team: '',
  tenant: '',
  autoRefresh: false,
};

export function toQuery(extra = {}) {
  const p = new URLSearchParams();
  if (state.from) p.set('from', state.from);
  if (state.to) p.set('to', state.to);
  if (state.query) p.set('query', state.query);
  if (state.env) p.set('env', state.env);
  if (state.team) p.set('team', state.team);
  if (state.tenant) p.set('tenant', state.tenant);
  for (const [k, v] of Object.entries(extra)) {
    if (v != null && v !== '') p.set(k, v);
  }
  return p.toString();
}

// ---- global progress indicator (thin bar, Datadog-style) ----
let inflight = 0;
function progress(delta) {
  inflight = Math.max(0, inflight + delta);
  const bar = document.getElementById('progress');
  if (!bar) return;
  if (inflight > 0) {
    bar.classList.add('on');
    bar.style.width = Math.min(92, 18 + inflight * 14) + '%';
  } else {
    bar.style.width = '100%';
    setTimeout(() => { bar.classList.remove('on'); bar.style.width = '0'; }, 180);
  }
}

// ---- search history (per browser) ----
export function addHistory(q) {
  if (!q || !q.trim()) return;
  try {
    const list = JSON.parse(localStorage.getItem('agentobs:history') || '[]').filter(x => x !== q);
    list.unshift(q);
    localStorage.setItem('agentobs:history', JSON.stringify(list.slice(0, 20)));
  } catch { /* ignore */ }
}
export function getHistory() {
  try { return JSON.parse(localStorage.getItem('agentobs:history') || '[]'); } catch { return []; }
}

export async function get(path, extra = {}) {
  window.__gets = window.__gets || [];
  const rec = { url: path, at: Date.now(), stage: 'start' };
  window.__gets.push(rec);
  progress(1);
  try {
    const url = path + (path.includes('?') ? '&' : '?') + toQuery(extra);
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 25000);
    let res;
    rec.stage = 'fetching';
    try {
      res = await fetch(url, { headers: { 'X-Perspective': state.perspective }, signal: ctl.signal });
    } catch (e) {
      throw new Error(e.name === 'AbortError' ? '请求超时（25s），请缩小时间范围' : '网络错误: ' + e.message);
    } finally {
      clearTimeout(timer);
    }
    rec.stage = 'headers';
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`${res.status} ${text.slice(0, 200)}`);
    }
    const out = await res.json();
    rec.stage = 'done';
    return out;
  } finally {
    progress(-1);
  }
}

export async function post(path, body = {}) {
  progress(1);
  try {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 200)}`);
    return res.json();
  } finally {
    progress(-1);
  }
}

// Navigation helper shared by views (keeps the URL in sync with state).
// Only the trace explorer filters by query; carrying a query into problems /
// alerts / topology produced URLs like #/problems?query=duration:>3000 that
// mean nothing there.
const QUERY_ROUTES = new Set(['traces', 'trace']);

export function navigate(route, patch = {}) {
  const p = new URLSearchParams();
  const keepQuery = QUERY_ROUTES.has(route);
  const merged = {
    from: state.from, to: state.to, query: keepQuery ? state.query : '', env: state.env,
    team: state.team, tenant: state.tenant, ...patch,
  };
  for (const [k, v] of Object.entries(merged)) if (v) p.set(k, v);
  const next = `#/${route}${p.toString() ? '?' + p.toString() : ''}`;
  if (location.hash === next) {
    // Clicking the menu item of the page you are already on must still
    // re-render (a stuck view used to look like "no data").
    window.dispatchEvent(new HashChangeEvent('hashchange'));
    return;
  }
  location.hash = next;
}

export function addFilter(term) {
  const q = state.query.trim();
  const parts = q ? q.split(/\s+/) : [];
  const idx = parts.indexOf(term);
  if (idx >= 0) parts.splice(idx, 1); else parts.push(term);
  state.query = parts.join(' ');
  navigate(location.hash.replace(/^#\//, '').split('?')[0] || 'overview');
}

export function traceLink(traceId) {
  const p = new URLSearchParams(toQuery({ trace: traceId }));
  return `#/trace/${traceId}?${p.toString()}`;
}
