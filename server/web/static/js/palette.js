// Global command palette (⌘K) — jump anywhere, apply filters, jump to traces.
import { el, num, ms, money, shortId, timeShort } from './ui.js';
import { get, state, navigate } from './api.js';

const PAGES = [
  ['overview', '概览', '运维视角首页：KPI、图表、SLO'],
  ['traces', '链路', '搜索与下钻 trace'],
  ['sessions', '会话', '多轮任务视图'],
  ['patterns', '话题', '用户意图聚类'],
  ['problems', '问题', '自动诊断结果'],
  ['evals', '评估', '评估器与运行'],
  ['experiments', '实验', '离线实验对比'],
  ['prompts', 'Prompt', '版本注册表'],
  ['pipeline', '管道', '接入吞吐与背压'],
  ['catalog', '资产目录', '服务 / Agent / 模型 / 工具'],
  ['storage', '存储', '表统计与留存'],
  ['cost', '成本', '按模型/Agent/租户分摊'],
  ['audit', '审计', '访问审计日志'],
];

export function openPalette() {
  if (document.getElementById('palette')) return;
  const input = el('input', { class: 'palette-input', placeholder: '搜索页面、筛选条件（service:cs-agent）、trace id…' });
  const list = el('div', { class: 'palette-list' });
  const overlay = el('div', { class: 'palette-overlay', id: 'palette' },
    el('div', { class: 'palette' }, input, list,
      el('div', { class: 'palette-foot' },
        el('span', {}, '↑↓ 选择'), el('span', {}, '↵ 打开'), el('span', {}, 'Esc 关闭'),
        el('span', { class: 'right' }, '⌘K 随时呼出'))));
  document.body.appendChild(overlay);

  let rows = [];
  let active = 0;

  const close = () => overlay.remove();
  const render = () => {
    list.innerHTML = '';
    rows.forEach((r, i) => {
      const item = el('div', { class: 'palette-item' + (i === active ? ' on' : ''), onclick: () => pick(r) },
        el('span', { class: 'pi-icon' }, r.icon || '›'),
        el('span', { class: 'pi-main' }, r.label),
        el('span', { class: 'pi-hint' }, r.hint || ''));
      list.appendChild(item);
    });
    if (!rows.length) list.appendChild(el('div', { class: 'palette-empty' }, '没有匹配项'));
    const on = list.querySelector('.palette-item.on');
    if (on) on.scrollIntoView({ block: 'nearest' });
  };

  const baseRows = () => PAGES.map(([route, label, hint]) => ({
    icon: '▸', label, hint, run: () => navigate(route),
  }));

  const savedViews = () => {
    try {
      return (JSON.parse(localStorage.getItem('agentobs:views') || '[]')).map(v => ({
        icon: '★', label: v.name, hint: `${v.from || ''} ${v.query || ''}`,
        run: () => { state.query = v.query || ''; state.from = v.from || '3h'; state.to = v.to || ''; navigate('traces'); },
      }));
    } catch { return []; }
  };

  let facetsCache = null;
  const facetRows = (q) => {
    if (!facetsCache) return [];
    const out = [];
    for (const f of facetsCache) {
      for (const it of f.items) {
        const term = `${f.field}:${it.value}`;
        if (!q || term.toLowerCase().includes(q)) {
          out.push({
            icon: '+', label: term, hint: `${num(it.count)} 条`,
            run: () => { state.query = (state.query ? state.query + ' ' : '') + term; navigate('traces'); },
          });
        }
      }
    }
    return out.slice(0, 8);
  };

  let searchSeq = 0;
  const update = async () => {
    const q = input.value.trim();
    const ql = q.toLowerCase();
    rows = [];
    if (!q) {
      rows = [
        ...baseRows(),
        ...savedViews(),
      ];
    } else {
      rows.push(...baseRows().filter(r => r.label.toLowerCase().includes(ql) || r.hint.includes(ql)));
      rows.push(...savedViews().filter(r => r.label.toLowerCase().includes(ql)));
      if (q.includes(':') || q.length >= 2) {
        rows.push({ icon: '⌕', label: `在链路中搜索：${q}`, hint: 'Enter', run: () => { state.query = q; navigate('traces'); } });
      }
      rows.push(...facetRows(ql));
      // trace search
      const seq = ++searchSeq;
      try {
        const d = await get('/api/v1/traces', { query: q, from: '24h', limit: 5 });
        if (seq === searchSeq) {
          for (const t of d.traces || []) {
            rows.push({
              icon: '⇢',
              label: `${t.service} · ${t.name} · ${shortId(t.trace_id, 10)}`,
              hint: `${timeShort(t.start_ms)} · ${ms(t.duration_ms)} · ${money(t.cost_usd)}`,
              run: () => navigate('trace/' + t.trace_id),
            });
          }
        }
      } catch { /* ignore */ }
    }
    active = 0;
    render();
  };

  const pick = (r) => { close(); r.run && r.run(); };

  input.addEventListener('input', update);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); active = Math.min(rows.length - 1, active + 1); render(); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); active = Math.max(0, active - 1); render(); }
    else if (e.key === 'Enter') { e.preventDefault(); rows[active] && pick(rows[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); close(); }
  });
  overlay.addEventListener('click', (e) => { if (e.target === overlay) close(); });
  setTimeout(() => input.focus(), 0);

  get('/api/v1/facets', { from: '3h' }).then(d => {
    facetsCache = d.facets || [];
    if (input.value.trim()) update();
  }).catch(() => { });

  update();
}
