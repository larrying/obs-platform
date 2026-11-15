// Small DOM + formatting toolkit. No dependencies, no build step.
export function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') n.className = v;
    else if (k === 'html') n.innerHTML = v;
    else if (k === 'text') n.textContent = v;
    else if (k === 'style' && typeof v === 'object') Object.assign(n.style, v);
    else if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'dataset') Object.assign(n.dataset, v);
    else n.setAttribute(k, v === true ? '' : v);
  }
  append(n, children);
  return n;
}

function append(n, children) {
  for (const c of children.flat(4)) {
    if (c == null || c === false) continue;
    n.appendChild(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export const svg = (tag, props = {}, ...children) => {
  const n = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k.startsWith('on') && typeof v === 'function') n.addEventListener(k.slice(2).toLowerCase(), v);
    else n.setAttribute(k, v);
  }
  append(n, children);
  return n;
};

// ---------- formatting ----------
export const nf = new Intl.NumberFormat('en-US');
export function num(v) {
  if (v == null || isNaN(v)) return '—';
  const a = Math.abs(v);
  if (a >= 1e9) return (v / 1e9).toFixed(1).replace(/\.0$/, '') + 'B';
  if (a >= 1e6) return (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M';
  if (a >= 1e4) return (v / 1e3).toFixed(1).replace(/\.0$/, '') + 'k';
  return nf.format(Math.round(v));
}
export function ms(v) {
  if (v == null || isNaN(v)) return '—';
  if (v === 0) return '0';
  if (v < 1) return v.toFixed(2) + 'ms';
  if (v < 1000) return Math.round(v) + 'ms';
  if (v < 60000) return (v / 1000).toFixed(2) + 's';
  return (v / 60000).toFixed(1) + 'm';
}
export function money(v) {
  if (v == null || isNaN(v)) return '—';
  if (v >= 1000) return '$' + num(v);
  if (v >= 1) return '$' + v.toFixed(2);
  if (v === 0) return '$0';
  return '$' + v.toFixed(4);
}
export function pct(v, digits = 1) {
  if (v == null || isNaN(v)) return '—';
  return v.toFixed(digits) + '%';
}
export function shortId(id, n = 8) { return id ? id.slice(0, n) : '—'; }

// Middle-truncate: `sess_u_0087_` used to render as "sess_u_0087_" which looks
// like a broken id. Keep both ends so the value stays recognisable.
export function midId(id, n = 16) {
  if (!id) return '—';
  if (id.length <= n) return id;
  const head = Math.ceil((n - 1) / 2);
  const tail = Math.floor((n - 1) / 2);
  return id.slice(0, head) + '…' + id.slice(-tail);
}
export function timeShort(msEpoch) {
  if (!msEpoch) return '—';
  return new Date(msEpoch).toLocaleTimeString('zh-CN', { hour12: false });
}
export function dateTime(msEpoch) {
  if (!msEpoch) return '—';
  return new Date(msEpoch).toLocaleString('zh-CN', { hour12: false });
}
export function ago(msEpoch) {
  const d = Date.now() - msEpoch;
  if (d < 60000) return Math.max(1, Math.round(d / 1000)) + 's 前';
  if (d < 3600000) return Math.round(d / 60000) + 'm 前';
  if (d < 86400000) return Math.round(d / 3600000) + 'h 前';
  return Math.round(d / 86400000) + 'd 前';
}
export function byteSize(n) {
  if (!n) return '0 B';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return v.toFixed(v > 10 ? 0 : 1) + ' ' + u[i];
}

// ---------- components ----------
export function badge(status) {
  const s = (status || 'unset').toLowerCase();
  const label = { ok: 'OK', error: 'ERROR', unset: '—', warning: 'WARN', critical: 'CRIT', open: 'OPEN', ack: 'ACK', closed: 'CLOSED' }[s] || status;
  return el('span', { class: 'badge ' + s }, label);
}

export function kindChip(kind) {
  return el('span', { class: 'chip kind-' + (kind || 'other') }, kind || 'other');
}

export function card(title, sub, ...body) {
  return el('section', { class: 'card' },
    (title || sub) ? el('div', { class: 'card-head' },
      el('div', {}, el('h2', {}, title || ''), sub ? el('div', { class: 'sub' }, sub) : null)
    ) : null,
    ...body
  );
}

export function kpi({ label, value, foot, tone, onclick }) {
  const n = el('div', { class: 'kpi ' + (tone || '') + (onclick ? ' clickable' : '') },
    el('div', { class: 'label' }, label),
    el('div', { class: 'value' }, value),
    foot ? el('div', { class: 'foot' }, foot) : null);
  if (onclick) n.addEventListener('click', onclick);
  return n;
}

// Table with optional sortable headers.
export function table(cols, rows, onRow, opts = {}) {
  const sort = opts.sort;
  const thead = el('thead', {}, el('tr', {}, ...cols.map(c => {
    const th = el('th', {
      style: c.width ? { width: c.width } : null,
      class: [c.cls, c.sortable ? 'sortable' : '', c.align === 'right' ? 'num' : ''].filter(Boolean).join(' '),
    });
    th.textContent = c.label;
    if (c.sortable && sort) {
      th.appendChild(el('span', { class: 'sort-ind' }, sort.by === c.key ? (sort.dir === 'desc' ? ' ↓' : ' ↑') : ' ↕'));
      th.addEventListener('click', () => sort.onSort(c.key));
    }
    return th;
  })));
  const tbody = el('tbody', {});
  if (!rows.length) {
    tbody.appendChild(el('tr', {}, el('td', { colspan: cols.length }, opts.empty || el('div', { class: 'empty' }, '没有匹配的数据 · 调整查询条件或时间范围'))));
  }
  rows.forEach((r, i) => {
    const tr = el('tr', { dataset: { idx: String(i) } });
    for (const c of cols) {
      const td = el('td', {
        class: [c.cls, c.align === 'right' ? 'num' : '', c.clip ? 'clip' : ''].filter(Boolean).join(' '),
      });
      const v = c.render ? c.render(r) : r[c.key];
      if (v instanceof Node) td.appendChild(v); else td.textContent = v ?? '—';
      tr.appendChild(td);
    }
    if (onRow) tr.addEventListener('click', () => onRow(r, i));
    tbody.appendChild(tr);
  });
  return el('div', { class: 'tbl-wrap' }, el('table', { class: 'tbl' }, thead, tbody));
}

export function skeleton(kind = 'rows', n = 6) {
  if (kind === 'chart') return el('div', { class: 'skel skel-chart' });
  const box = el('div', { class: 'skel-rows' });
  for (let i = 0; i < n; i++) box.appendChild(el('div', { class: 'skel skel-row' }));
  return box;
}

export function chip(text, { onRemove, onToggle, excluded = false, title } = {}) {
  const c = el('span', { class: 'filter-chip' + (excluded ? ' excluded' : ''), title: title || text },
    el('span', { class: 'k' }, text));
  if (onToggle) {
    c.classList.add('clickable');
    c.addEventListener('click', (e) => { e.stopPropagation(); onToggle(); });
  }
  if (onRemove) {
    c.appendChild(el('button', { class: 'x', title: '移除', onclick: (e) => { e.stopPropagation(); onRemove(); } }, '✕'));
  }
  return c;
}

export function drawerOpen(title, ...body) {
  const d = document.getElementById('drawer');
  d.innerHTML = '';
  // Drag the left edge to resize (width persisted).
  const savedW = parseInt(localStorage.getItem('agentobs:drawerWidth') || '0', 10);
  if (savedW > 360) d.style.width = savedW + 'px';
  const resizer = el('div', { class: 'drawer-resizer', title: '拖动调整宽度' });
  const head = el('div', { class: 'drawer-head' },
    resizer,
    el('div', { style: { flex: '1', minWidth: 0 } }, el('h2', {}, title)),
    el('button', { class: 'btn ghost', title: '关闭 (Esc)', onclick: drawerClose }, '✕'),
  );
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX, startW = d.getBoundingClientRect().width;
    const move = (ev) => {
      const w = Math.max(360, Math.min(window.innerWidth - 120, startW + (startX - ev.clientX)));
      d.style.width = w + 'px';
      localStorage.setItem('agentobs:drawerWidth', String(w));
    };
    const up = () => { document.removeEventListener('mousemove', move); document.removeEventListener('mouseup', up); };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
  d.appendChild(head);
  const b = el('div', { class: 'drawer-body' });
  body.forEach(x => x && b.appendChild(x));
  d.appendChild(b);
  d.classList.remove('hidden');
  d.dataset.open = '1';
  return d;
}
export function drawerClose() {
  const d = document.getElementById('drawer');
  d.classList.add('hidden');
  delete d.dataset.open;
}
export function drawerIsOpen() { return document.getElementById('drawer').dataset.open === '1'; }

export function tabs(items, initial = 0) {
  const bar = el('div', { class: 'tabs' });
  const body = el('div', {});
  const activate = (i) => {
    [...bar.children].forEach((b, ix) => b.classList.toggle('on', ix === i));
    body.innerHTML = '';
    const out = items[i].render();
    if (out) body.appendChild(out);
  };
  items.forEach((it, i) => bar.appendChild(
    el('button', { onclick: () => activate(i), class: i === initial ? 'on' : '' },
      it.label, it.count != null ? el('span', { class: 'n' }, String(it.count)) : null)));
  setTimeout(() => activate(initial));
  return el('div', {}, bar, body);
}

export function toast(msg, ms = 2200) {
  const t = document.getElementById('toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), ms);
}

export function stateNote(text) {
  return el('div', { class: 'state-note', text });
}

export function download(filename, text, mime = 'text/csv;charset=utf-8') {
  const blob = new Blob([text], { type: mime });
  const a = el('a', { href: URL.createObjectURL(blob), download: filename });
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 0);
}

// Copy-to-clipboard with a toast; used by trace/span detail.
export function copy(text, label = '已复制') {
  navigator.clipboard?.writeText(text).then(() => toast(label)).catch(() => toast('复制失败'));
}

// ---------------------------------------------------------------------------
// JSON viewer: collapsible tree with type colours (the Langfuse/OTel habit of
// reading an observation as {"input":…, "output":…}). Falls back to a plain
// text block when the payload is not valid JSON, so nothing is silently lost.
// ---------------------------------------------------------------------------
const jvColor = (v) => v === null ? 'var(--muted)'
  : typeof v === 'number' ? '#7aa2f7'
    : typeof v === 'boolean' ? '#bb9af7' : '#9ece6a';

function jvScalar(v) {
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v.length > 500 ? v.slice(0, 500) + '…' : v);
  return String(v);
}

function jvNode(key, val, depth, collapsedDepth) {
  const isArr = Array.isArray(val);
  const pad = depth * 13;
  const keyEl = key != null
    ? el('span', { class: 'jv-key' }, key, el('span', { class: 'jv-colon' }, ': ')) : null;
  if (val === null || typeof val !== 'object') {
    return el('div', { class: 'jv-row', style: { paddingLeft: pad + 'px' } },
      el('span', { class: 'jv-sp' }), keyEl,
      el('span', { class: 'jv-val', style: { color: jvColor(val) } }, jvScalar(val)));
  }
  const entries = isArr ? val.map((v, i) => [String(i), v]) : Object.entries(val);
  if (!entries.length) {
    return el('div', { class: 'jv-row', style: { paddingLeft: pad + 'px' } },
      el('span', { class: 'jv-sp' }), keyEl,
      el('span', { class: 'jv-brace' }, isArr ? '[]' : '{}'));
  }
  const kids = el('div', { class: 'jv-kids' },
    ...entries.slice(0, 300).map(([k, v]) => jvNode(k, v, depth + 1, collapsedDepth)),
    entries.length > 300
      ? el('div', { class: 'jv-row', style: { paddingLeft: (pad + 13) + 'px' } },
        el('span', { class: 'jv-sp' }),
        el('span', { class: 'jv-dim' }, `… 其余 ${entries.length - 300} 项`))
      : null);
  const caret = el('button', { class: 'jv-caret', type: 'button' }, '▾');
  const summary = el('span', { class: 'jv-brace' },
    `${isArr ? '[' : '{'} ${entries.length} ${isArr ? '项' : '字段'} ${isArr ? ']' : '}'}`);
  const row = el('div', { class: 'jv-row jv-branch', style: { paddingLeft: pad + 'px' } },
    caret, keyEl, summary);
  let open = depth < collapsedDepth;
  const paint = () => {
    caret.textContent = open ? '▾' : '▸';
    kids.style.display = open ? '' : 'none';
    summary.style.display = open ? 'none' : '';
  };
  caret.onclick = (e) => { e.stopPropagation(); open = !open; paint(); };
  row.onclick = () => { open = !open; paint(); };
  paint();
  return el('div', {}, row, kids);
}

export function jsonView(value, { collapsedDepth = 2, height = '300px', label = '' } = {}) {
  let obj = value, raw = null;
  if (typeof value === 'string') {
    const t = value.trim();
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      try { obj = JSON.parse(t); } catch { raw = value; }
    } else { raw = value; }
  } else if (value == null) {
    raw = '';
  }
  const body = el('div', { class: 'jv-body', style: { maxHeight: height } });
  if (raw !== null) {
    body.appendChild(raw ? el('pre', { class: 'block jv-raw' }, raw) : el('div', { class: 'sub' }, '（空）'));
  } else {
    body.appendChild(jvNode(null, obj, 0, collapsedDepth));
  }
  const pretty = () => (raw === null ? JSON.stringify(obj, null, 2) : raw);
  const size = raw === null ? `${(pretty().length / 1024).toFixed(1)} KB` : `${raw.length} 字符`;
  return el('div', { class: 'jv' },
    el('div', { class: 'jv-toolbar' },
      el('span', { class: 'sub' }, label || ''),
      el('div', { class: 'right', style: { display: 'flex', gap: '8px', alignItems: 'center' } },
        el('span', { class: 'sub' }, size),
        el('button', { class: 'btn ghost small', onclick: () => copy(pretty(), '已复制 JSON') }, '复制 JSON'))),
    body);
}

// Red/green heat for error rates.
export function heat(rate) {
  if (rate == null) return 'transparent';
  const a = Math.min(0.85, rate / 40);
  return `rgba(242,84,91,${a.toFixed(2)})`;
}

export function store(key, fallback) {
  try {
    const v = localStorage.getItem('agentobs:' + key);
    return v == null ? fallback : JSON.parse(v);
  } catch { return fallback; }
}
export function saveStore(key, value) {
  try { localStorage.setItem('agentobs:' + key, JSON.stringify(value)); } catch { /* ignore */ }
}
