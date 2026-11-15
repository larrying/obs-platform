// Query input with field/value autocomplete + history.
// Extracted so both the page-level query bar and other inputs can reuse it.
import { el } from './ui.js';
import { get } from './api.js';

const FIELDS = [
  ['service', '服务名'], ['agent', 'Agent 名'], ['kind', 'span 类型'],
  ['model', '模型'], ['tool', '工具名'], ['status', 'ok / error'],
  ['env', '环境'], ['user', '用户'], ['session', '会话 id'],
  ['trace', 'trace id'], ['duration', '耗时 ms（支持 > <）'],
  ['cost', '成本 USD'], ['tokens', 'token 数'], ['prompt', 'Prompt 名'],
];

let facetCache = null;
let facetAt = 0;
async function ensureFacets(from, to) {
  if (facetCache && Date.now() - facetAt < 60_000) return facetCache;
  try {
    const d = await get('/api/v1/facets', { from: from || '3h', to: to || '' });
    facetCache = {};
    for (const f of d.facets || []) {
      facetCache[f.field] = (f.items || [])
        .filter(i => i.value && i.value !== '(none)' && i.value !== '(unknown)')
        .map(i => ({ value: i.value, count: i.count || 0 }));
    }
    facetAt = Date.now();
  } catch { facetCache = {}; facetAt = Date.now(); }
  return facetCache;
}

export function attachQueryAssist(input, opts = {}) {
  // The caller wraps the input in .querywrap (position: relative) so the menu
  // anchors to the field; fall back to the parent for ad-hoc inputs.
  let menu = null;
  let items = [];
  let active = 0;

  const hide = () => { if (menu) { menu.remove(); menu = null; } };
  const close = () => { hide(); items = []; };
  const currentToken = () => {
    const upto = input.value.slice(0, input.selectionStart ?? input.value.length);
    const parts = upto.split(/\s+/);
    return parts[parts.length - 1] || '';
  };
  const replaceToken = (token) => {
    const upto = input.value.slice(0, input.selectionStart ?? input.value.length);
    const rest = input.value.slice(upto.length);
    const head = upto.replace(/[^\s]*$/, '');
    // Picking a field keeps the caret right after "field:" so the menu can
    // immediately list that field's values (Datadog behaviour).
    const sep = token.endsWith(':') ? '' : ' ';
    input.value = head + token + sep + rest.replace(/^\s+/, '');
    input.focus();
    const pos = (head + token + sep).length;
    input.setSelectionRange(pos, pos);
  };

  const render = () => {
    hide();
    if (!items.length) return;
    const box = input.parentElement;
    if (!box) return;
    document.querySelectorAll('.autocomplete').forEach(x => x.remove());
    menu = el('div', { class: 'autocomplete' });
    let lastGroup = '';
    items.forEach((it, i) => {
      if (it.group !== lastGroup) {
        menu.appendChild(el('div', { class: 'ac-group' }, it.group));
        lastGroup = it.group;
      }
      menu.appendChild(el('div', {
        class: 'ac-item' + (i === active ? ' on' : ''),
        onmousedown: (e) => { e.preventDefault(); pick(it); },
      }, el('span', { class: 'ac-kind' }, it.kind || ''), el('span', {}, it.label),
        it.hint ? el('span', { class: 'ac-hint' }, it.hint) : null));
    });
    menu.appendChild(el('div', { class: 'ac-foot' },
      el('span', {}, '↑↓ 选择'), el('span', {}, 'Tab 补全'), el('span', {}, 'Enter 执行'), el('span', {}, 'Esc 关闭')));
    box.appendChild(menu);
  };

  const pick = (it) => {
    replaceToken(it.value);
    hide();
    input.dispatchEvent(new Event('input'));
    // Field token → keep suggesting its values; value token → done (Enter runs).
    if (it.value.endsWith(':')) update(); else close();
  };

  const update = async () => {
    // Selecting text is not typing: don't cover the table with suggestions.
    if (input.selectionStart !== input.selectionEnd) { close(); return; }
    const tok = currentToken();
    const neg = tok.startsWith('-') ? '-' : '';
    const body = neg ? tok.slice(1) : tok;
    const colon = body.indexOf(':');
    items = [];
    active = 0;
    if (!body) {
      // Only help at the very start. With an existing query and the caret after
      // a space (e.g. the user selected a word), the full field list covered the
      // table for no reason.
      if (!input.value.trim()) {
        for (const [f, d] of FIELDS.slice(0, 8)) items.push({ group: '字段', kind: 'field', label: f + ':', hint: d, value: f + ':' });
      }
      render();
      return;
    }
    if (colon < 0) {
      const q = body.toLowerCase();
      for (const [f, d] of FIELDS.filter(([f]) => f.startsWith(q))) {
        items.push({ group: '字段', kind: 'field', label: f + ':', hint: d, value: neg + f + ':' });
      }
      render();
      return;
    }
    const field = body.slice(0, colon).toLowerCase();
    const prefix = body.slice(colon + 1).toLowerCase();
    items = [{ group: `${field} 的值`, kind: '…', label: '加载中…', value: '' }];
    render();
    const facets = await ensureFacets(opts.from, opts.to);
    items = [];
    const all = facets[field] || [];
    const values = all.filter(v => v.value.toLowerCase().includes(prefix)).slice(0, 12);
    for (const v of values) {
      items.push({
        group: `${field} 的值`, kind: field,
        label: `${field}:${v.value}`,
        hint: v.count ? v.count.toLocaleString() : '',
        value: `${neg}${field}:${v.value}`,
      });
    }
    if (!values.length) items.push({ group: '提示', kind: '?', label: `${field}:…（支持通配符 *）`, value: `${neg}${field}:` });
    render();
  };

  input.addEventListener('focus', update);
  input.addEventListener('input', update);
  input.addEventListener('keydown', (e) => {
    const open = !!menu && items.length > 0;
    if (open) {
      if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(items.length - 1, active + 1); render(); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); render(); return; }
      // Tab completes the highlighted suggestion; Enter runs the query. Enter
      // used to *complete* while the menu was open, so a typed condition never
      // ran and the panel stayed on top of the table.
      if (e.key === 'Tab') {
        const it = items[active];
        // Skip the "loading" placeholder: it has no value to insert.
        if (it && it.value) { e.preventDefault(); pick(it); return; }
      }
      if (e.key === 'Escape') { e.preventDefault(); close(); return; }
    }
    if (e.key === 'Enter' && !(e.metaKey || e.ctrlKey) && typeof opts.onRun === 'function') {
      e.preventDefault();
      close();
      opts.onRun();
    }
  });
  input.addEventListener('blur', () => setTimeout(close, 120));
}
