// 链路浏览：查询语言 + facet 面板 + 直方图 + 可展开表格 + 保存视图（对标 Datadog Trace Explorer）
//
// 这里是 **profile='llm'（AI 可观测 → LLM 链路）** 的实现，保持原样。
// profile='apm' 走 src/components/traces/ApmTraceExplorer（对齐 SigNoz 的四视图 + 统一查询
// POST /api/v1/query {signal:'traces'}）；两边只共用路由入口，不共用渲染代码。
import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { AskAI } from './AskAI';
import { setCopilotFacts } from '../data/copilot';
import { SavedViews, type SavedView, SAVED_KEY } from './SavedViews';
import StructuredFilter from './StructuredFilter';
import { agentApi, winParams, type AScore, type ATrace, type SeriesPoint } from '../data/agentApi';
import { Card, Chart, ColumnChooser, Empty, exportCsv, Facets, Field, Modal, ms, nf, PageWrap, Pill, Select, SkeletonRows, Table, TimeRange, TitleRow, toast, ts, usd, winMs, winToRange } from '../ui';
import type { FacetGroup } from '../ui';
import { useAutoRefresh, useGlobalWin, useUrlState } from '../hooks';
import { sysName } from '../data/systems';
import ApmTraceExplorer from './traces/ApmTraceExplorer';

// system 由顶栏全局作用域控制，不再作为分面（避免“点了另一个系统却是空列表”）
const FACET_FIELDS = new Set(['service', 'kind', 'model', 'agent', 'status', 'tool', 'prompt', 'provider', 'env', 'tenant']);
interface HotItem { key: string; self_ms: number; count: number }
const ALL_COLS = [
  { key: 'trace_id', label: '链路 ID' }, { key: 'service', label: '服务' }, { key: 'agent', label: 'Agent' }, { key: 'app', label: '应用' },
  { key: 'name', label: '入口' }, { key: 'session_id', label: '会话' }, { key: 'models', label: '模型' },
  { key: 'tokens', label: 'Token' }, { key: 'tools', label: '工具' },
  { key: 'duration_ms', label: '耗时' }, { key: 'span_count', label: 'Span' },
  { key: 'error_count', label: '错误' }, { key: 'cost_usd', label: '成本' }, { key: 'eval', label: '评估' },
  { key: 'start_ms', label: '开始' },
];
// 两种视角的默认可见列（其余可在「列」里打开）
const DEFAULT_HIDDEN: Record<'apm' | 'llm', string[]> = {
  apm: ['app', 'session_id', 'models', 'tokens', 'tools', 'eval'],
  llm: ['name', 'span_count', 'start_ms'],
};
const ALL_COL_KEYS = ALL_COLS.map(c => c.key);
const PAGE_SIZES = [25, 50, 100, 200];
// 排序走后端：order 只认后端白名单（store.go 的 validate: start_ms/duration_ms/span_count/cost_usd），
// 其它列点列头时退回 start_ms。URL 里写成 `key:dir`，如 `duration_ms:asc`。
const SORT_KEYS = new Set(['start_ms', 'duration_ms', 'span_count', 'cost_usd']);
const DEFAULT_SORT = 'start_ms:desc';
const SORT_LABEL: Record<string, string> = { start_ms: '开始', duration_ms: '耗时', span_count: 'Span', cost_usd: '成本' };
function parseSort(raw: string): { key: string; dir: 'asc' | 'desc' } {
  const [k, d] = raw.split(':');
  return { key: SORT_KEYS.has(k) ? k : 'start_ms', dir: d === 'asc' ? 'asc' : 'desc' };
}


export default function TraceExplorer({ profile = 'apm' }: { profile?: 'apm' | 'llm' }) {
  // profile 分流：两个视图的渲染代码完全分开，LLM 链路页的行为/样式/快捷键保持原样。
  return profile === 'llm' ? <LlmTraceExplorer profile="llm" /> : <ApmTraceExplorer />;
}

function LlmTraceExplorer({ profile = 'llm' }: { profile?: 'apm' | 'llm' }) {
  const isLlm = profile === 'llm';
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  // 顶栏「系统」作用域：URL 带 system= 且查询里没有 system: 时自动补上，
  // 保证从应用清单/成本页点过来仍作用于同一个系统。
  const sysParam = sp.get('system') ?? '';
  // 时间窗是全局偏好：URL 显式 ?win= 优先，其次沿用上一次选择
  const [win, setWin] = useGlobalWin('6h');
  const [q, setQ] = useState(sp.get('query') ?? (profile === 'llm' ? 'ml_app:*' : ''));
  const [tick, setTick] = useState(0);
  const [rows, setRows] = useState<ATrace[]>([]);
  // 分页 / 排序 / 可见列 / 冻结窗口都写在 URL 上（刷新、分享、后退都能还原），
  // 页面状态只是它的投影；默认值不写进 URL，链接保持短。
  const [urlView, setUrlView] = useUrlState({ page: '0', size: '50', sort: DEFAULT_SORT, columns: '', pin: '' });
  const pageSize = PAGE_SIZES.includes(Number(urlView.size)) ? Number(urlView.size) : 50;
  const pageIndex = Math.max(0, Number(urlView.page) || 0);
  // 冻结窗口：翻页时把列表的右边界钉住（见 goPage），0 = 未冻结
  const pinMs = Number(urlView.pin) > 0 ? Number(urlView.pin) : 0;
  const parsedSort = parseSort(urlView.sort);
  const sortKey = parsedSort.key, sortDir = parsedSort.dir;
  const sort = useMemo(() => ({ key: sortKey, dir: sortDir }), [sortKey, sortDir]);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const picked = useRef<Map<string, ATrace>>(new Map());
  const [cursor, setCursor] = useState(-1);
  const [total, setTotal] = useState(0);
  const [pts, setPts] = useState<SeriesPoint[]>([]);
  const [facets, setFacets] = useState<FacetGroup[]>([]);
  // 没有任何 LLM 调用的窗口（纯 SkyWalking / 普通 OTel）：Agent / 模型 / 成本列全空，
  // 显示出来只会让人以为"数据丢了"，直接按数据裁剪列与分面。
  const [hasLlm, setHasLlm] = useState(true);
  const worst = (id: string) => {
    const list = scores[id];
    if (!list?.length) return null;
    return list.reduce((a, b) => (b.score < a.score ? b : a));
  };

  // LLM 视角每 10s 自动刷新（新调用要自己出现）；后台/忙碌/全局关闭时不刷
  const autoTick = useAutoRefresh(10_000, isLlm);
  useEffect(() => { if (autoTick) setTick(v => v + 1); }, [autoTick]);

  // LLM 视角：拉当前窗口的评分，表格里显示「通过 X/Y」（与评估中心同源）
  useEffect(() => {
    if (!isLlm) return;
    let alive = true;
    agentApi.scores(win).then(s => {
      if (!alive) return;
      const m: Record<string, AScore[]> = {};
      for (const sc of s.scores ?? []) (m[sc.trace_id] ??= []).push(sc);
      setScores(m);
    }).catch(() => {});
    return () => { alive = false; };
  }, [win, tick, isLlm]);

  // 把当前视图的事实发布给 AI 助手（面板顶部会显示，问题也带着这些上下文）
  useEffect(() => {
    setCopilotFacts({ chips: [`${nf(total)} 条链路`, `${nf(rows.filter(r => r.error_count > 0).length)} 条失败`, `${win} 窗口`] });
  }, [total, rows, win]);
  // 分组视图（Datadog Trace Groups）：按一个维度聚合，看 requests/errors/p95
  // group 放进 URL：从 LLM 链路跳“按模型分组”时能直接带上，链接也可分享
  const [groupBy, setGroupBy] = useState<string>(() => new URLSearchParams(window.location.hash.split('?')[1] ?? '').get('group') || '');
  const [groups, setGroups] = useState<{ key: string; count: number; errors: number; p95: number; cost_usd: number; share: number }[]>([]);
  const [groupErr, setGroupErr] = useState('');
  // 分面的分母是 span 数，表格是链路数；两者都要显示，避免“共 N”被误读
  // 分面已经是 trace 口径（scope=trace），分母就是链路总数；
  // 之前用"各组求和 / 组数"冒充 span 数，数字没有意义。
  const facetTotal = total;
  const [loading, setLoading] = useState(true);
  const [qErr, setQErr] = useState('');
  // active 只是 UI 写入历史的镜像；真值是 q（selFromQ）。刷新/分享后两者一致。
  const [active, setActive] = useState<string[]>(() => {
    const m = [...(q.matchAll(/(-?)([a-z_]+):([^\s()]+)/g) ?? [])];
    return m.map(x => `${x[2]}:${x[3]}`);
  });
  const [range, setRange] = useState<{ from: number; to: number } | null>(() => {
    const f = sp.get('from'), t = sp.get('to');
    return f && t ? { from: Number(f), to: Number(t) } : null;
  });
  const [live, setLive] = useState(false);
  const [panel, setPanel] = useState<'' | 'hotspots' | 'exceptions' | 'latency'>('');
  const [scores, setScores] = useState<Record<string, AScore[]>>({});
  const [queueFor, setQueueFor] = useState<ATrace | null>(null);
  const [queueName, setQueueName] = useState('q_refund');
  // 批量入队（A12）：勾选多条后一次性提交 /annotations/batch
  const [batchOpen, setBatchOpen] = useState(false);
  const [batchQueue, setBatchQueue] = useState('人工复核');
  const [batchReason, setBatchReason] = useState('链路列表批量挑选');
  const [batchBusy, setBatchBusy] = useState(false);
  // 结构化筛选器：只负责拼出与手输等价的 DSL，写回同一个 q
  const [structOpen, setStructOpen] = useState(false);
  const [dist, setDist] = useState<{ from_ms: number; to_ms: number; count: number }[]>([]);
  const [brush, setBrush] = useState<{ x0: number; x1: number } | null>(null);
  const [hot, setHot] = useState<{ operation?: HotItem[]; tool?: HotItem[]; model?: HotItem[]; service?: HotItem[] } | null>(null);
  const [hotTotal, setHotTotal] = useState(0);
  const [exc, setExc] = useState<{ type: string; message: string; count: number }[]>([]);
  const colKey = `obs:traceCols:${profile}`;
  // 可见列：URL ?columns= 优先（链接可分享到「看到同样的列」）；URL 没带时
  // 沿用 localStorage 的上次选择，再退回视角默认。切换列时两边都写，
  // 这样不带 columns 的旧链接打开后也不会跳回默认列。
  const visibleCols = useMemo<Set<string>>(() => {
    if (urlView.columns) {
      const known = new Set(ALL_COL_KEYS);
      return new Set(urlView.columns.split(',').map(x => x.trim()).filter(x => known.has(x)));
    }
    try {
      const stored = localStorage.getItem(colKey) ?? localStorage.getItem('obs:traceCols');
      const hiddenKeys = stored ? (JSON.parse(stored) as string[]) : DEFAULT_HIDDEN[profile];
      return new Set(ALL_COL_KEYS.filter(k => !hiddenKeys.includes(k)));
    } catch { return new Set(ALL_COL_KEYS.filter(k => !DEFAULT_HIDDEN[profile].includes(k))); }
  }, [urlView.columns, colKey, profile]);
  const hidden = useMemo(() => new Set(ALL_COL_KEYS.filter(k => !visibleCols.has(k))), [visibleCols]);
  const toggleCol = (k: string) => {
    const next = new Set(visibleCols);
    if (next.has(k)) next.delete(k); else next.add(k);
    const shown = ALL_COL_KEYS.filter(x => next.has(x)); // 保持 ALL_COLS 的列顺序
    setUrlView({ columns: shown.join(',') });
    try { localStorage.setItem(colKey, JSON.stringify(ALL_COL_KEYS.filter(x => !next.has(x)))); } catch { /* 隐私模式下不可写 */ }
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.closest('input,textarea,select');
      if (e.key === '/' && !typing) {
        e.preventDefault();
        document.querySelector<HTMLInputElement>('.qbox input')?.focus();
        return;
      }
      if (typing) return;
      if (e.key === 'j' || e.key === 'ArrowDown') { e.preventDefault(); setCursor(c => Math.min(rows.length - 1, c + 1)); }
      if (e.key === 'k' || e.key === 'ArrowUp') { e.preventDefault(); setCursor(c => Math.max(0, c - 1)); }
      if (e.key === 'x' && cursor >= 0 && rows[cursor]) { e.preventDefault(); const id = rows[cursor].trace_id; setSelected(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; }); }
      if (e.key === 'a' && !(e.metaKey || e.ctrlKey)) { e.preventDefault(); setSelected(new Set(rows.map(r => r.trace_id))); }
      if (e.key === 'Escape') { setSelected(new Set()); setCursor(-1); (document.activeElement as HTMLElement)?.blur(); }
      if (e.key === 'Enter' && cursor >= 0 && rows[cursor]) { e.preventDefault(); nav('/trace/' + rows[cursor].trace_id + (isLlm ? '?type=llm' : '')); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [rows, cursor, nav]);
  const [saved, setSaved] = useState<SavedView[]>(() => {
    try { return JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]'); } catch { return []; }
  });

  // URL → 状态：后退/前进/粘贴链接时把查询与窗口还原（不触发再次写 URL）
  // 写 URL 和读 URL 是两条异步链：用户连续输入时，旧的 search params 会晚到，
  // 把刚组合好的条件覆盖回去（表现为「facet 合并后手输条件丢了」）。
  // 记下自己写过的参数串，回声到达时直接忽略。
  const writtenRef = useRef<string[]>([]);
  useEffect(() => {
    const raw = sp.toString();
    if (writtenRef.current.includes(raw)) {
      writtenRef.current = writtenRef.current.filter(x => x !== raw);
      return;
    }
    const spq = sp.get('query') ?? '';
    const spw = sp.get('win'); // URL 没带 win 时不要写入默认值，否则会覆盖全局偏好
    const f = Number(sp.get('from')), t = Number(sp.get('to'));
    if (spq !== q) setQ(spq);
    if (spw && spw !== win) setWin(spw);
    const nextRange = f > 0 && t > f ? { from: f, to: t } : null;
    if (JSON.stringify(nextRange) !== JSON.stringify(range)) setRange(nextRange);
  }, [sp]); // eslint-disable-line react-hooks/exhaustive-deps

  // 默认视图：进页面先套用（URL 里已有 query 时以 URL 为准）
  useEffect(() => {
    const star = saved.find(v => v.star);
    if (!star) return;
    const hasUrl = new URLSearchParams(location.hash.split('?')[1] ?? '').get('query');
    if (hasUrl) return;
    setQ(star.query); setWin(star.win);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // URL 是唯一真源：刷新/分享都能还原
  useEffect(() => {
    // 只改自己管的三个参数，其它（from/to/列/分页）不能抹掉
    const next = new URLSearchParams(sp);
    if (win === '6h') next.delete('win'); else next.set('win', win);
    if (q) next.set('query', q); else next.delete('query');
    if (range) { next.set('from', String(range.from)); next.set('to', String(range.to)); }
    else { next.delete('from'); next.delete('to'); }
    if (groupBy) next.set('group', groupBy); else next.delete('group');
    const sig = next.toString();
    if (sig !== sp.toString()) {
      writtenRef.current = [...writtenRef.current.slice(-4), sig];
    }
    setSp(next, { replace: true });
  }, [win, q, range, groupBy, setSp]);

  // 冻结窗口：pin 存在时列表右边界固定，翻页/排序都用同一个 to，
  // 持续写入的新行不会把 offset 分页挤位（之前会重复/漏行）。
  const queryRange = range ?? (pinMs ? { from: pinMs - winMs(win), to: pinMs } : null);
  // 三段数据各自成败：查询出错只影响表格，曲线/分面坏了不连坐（Datadog 也是各自降级）
  useEffect(() => {
    let alive = true;
    setLoading(true);
    agentApi.tracesQuery(win, q, pageSize, pageIndex * pageSize, queryRange, sort, false, sysParam || undefined)
      .then(t => {
        if (!alive) return;
        setQErr('');
        setRows(t.traces ?? []); setTotal(t.total ?? 0);
        setHasLlm((t.traces ?? []).some(x => (x.models ?? []).length > 0));
        (t.traces ?? []).forEach(x => picked.current.set(x.trace_id, x));
      })
      .catch(e => { if (alive) setQErr(String((e as Error).message ?? e).replace(/^400\s*/, '')); })
      .finally(() => alive && setLoading(false));
    agentApi.series(win, { ...(q ? { query: q } : {}), ...(range ? { to: range.to } : {}) })
      .then(sv => { if (alive) setPts(sv.series ?? []); })
      .catch(() => { if (alive) setPts([]); });
    agentApi.facets(range ? `${Math.max(1, Math.round((range.to - range.from) / 3600_000))}h` : win, q, 'trace')
      .then(f => {
        if (!alive) return;
        setFacets((f.facets ?? []).filter(g => FACET_FIELDS.has(g.field)).map(g => ({
          title: g.field,
          items: g.items.slice(0, 60).map(i => ({
            label: i.value, count: i.count, rate: i.rate, outlier: i.outlier,
            on: selFromQ.on.has(`${g.field}:${i.value}`),
            excluded: selFromQ.off.has(`${g.field}:${i.value}`),
          })),
        })));
      })
      .catch(() => { if (alive) setFacets([]); });
    return () => { alive = false; };
  }, [win, q, range, pinMs, tick, pageIndex, pageSize, sort]); // eslint-disable-line react-hooks/exhaustive-deps

  // 勾选态从查询串反解（刷新/分享链接后侧栏仍然是对的）
  const selFromQ = useMemo(() => {
    const on = new Set<string>(), off = new Set<string>();
    for (const m of q.matchAll(/(-?)([a-z_]+):([^\s()]+)/g)) {
      const [, neg, field, value] = m;
      if (!FACET_FIELDS.has(field)) continue;
      (neg ? off : on).add(`${field}:${value}`);
    }
    return { on, off };
  }, [q]);

  // 分组视图数据：只在选中维度时拉，和表格共用同一个查询/窗口
  useEffect(() => {
    if (!groupBy) { setGroups([]); return; }
    let alive = true;
    agentApi.analytics(win, groupBy, q)
      .then(r => { if (alive) { setGroups((r.rows ?? []) as never); setGroupErr(''); } })
      .catch(e => { if (alive) { setGroups([]); setGroupErr(String((e as Error).message ?? e).replace(/^\d{3}\s*/, '')); } });
    return () => { alive = false; };
  }, [groupBy, win, q, tick]);

  // LIVE：每 3s 重新拉取（保持查询/窗口不变）
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => setTick(v => v + 1), 3000);
    return () => clearInterval(t);
  }, [live]);

  useEffect(() => {
    if (panel === 'hotspots' && !hot) {
      fetch('/api/v1/hotspots?from=30m').then(r => r.json()).then(j => { setHot(j.hotspots ?? {}); setHotTotal(j.total_self_ms ?? 0); }).catch(() => {});
    }
    if (panel === 'latency' && dist.length === 0) {
      agentApi.tracesDistribution(win).then(j => setDist(j.buckets ?? [])).catch(() => {});
    }
    if (panel === 'exceptions' && exc.length === 0) {
      fetch('/api/v1/exceptions?' + new URLSearchParams(winParams(win) as Record<string, string>)).then(r => r.json()).then(j => setExc(j.clusters ?? [])).catch(() => {});
    }
  }, [panel]); // eslint-disable-line react-hooks/exhaustive-deps

  // 视图条件（查询/窗口/时段/页大小）变了 → 回第一页并解除冻结；
  // 翻页本身不清空选择（选择按 trace_id 存）。排序变化只回第 1 页、保留 pin
  // （同一个冻结窗口内换序，不应该把数据窗口也换掉）。
  // 首帧不动：分享链接里的 page/pin 要能原样还原（否则刚打开就被抹掉）。
  const viewSig = JSON.stringify([win, q, range, pageSize]);
  const prevSig = useRef(viewSig);
  // 首帧的 q/win 可能由多个来源（URL 同步、默认查询、收藏视图）依次写入，
  // 这些“挂载期”的变化不是用户操作，不能把分享链接里的 page/pin 抹掉。
  const mountedAt = useRef(Date.now());
  useEffect(() => {
    if (prevSig.current === viewSig) return;
    prevSig.current = viewSig;
    if (Date.now() - mountedAt.current < 1500) return; // 挂载期收敛，保持 URL 原样
    setUrlView({ page: '0', pin: '' });
    setCursor(-1);
  }, [viewSig]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setCursor(-1); }, [pageIndex]);

  // 回第一页（换条件时）：page 从 URL 里删掉，同时解除冻结
  const resetPaging = () => setUrlView({ page: '0', pin: '' });
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  // 翻页：第一次离开第 1 页时把右边界冻住（显式时段用 range.to，否则用 now），
  // 后续翻页/排序都带着这个 pin；回到第 1 页时清除（恢复实时窗口）。
  const goPage = (n: number) => {
    const nextPage = Math.max(0, Math.min(totalPages - 1, n));
    if (nextPage === 0) { setUrlView({ page: '0', pin: '' }); return; }
    setUrlView({ page: String(nextPage), pin: String(pinMs || range?.to || Date.now()) });
  };
  // 点列头：同一列再一次点击翻方向，换列则从降序开始（方向由我们决定，
  // 因为 Table 的受控 sort 传了 null，它只负责告诉我们「点了哪一列」）。
  const applySort = (key: string) => {
    const dir: 'asc' | 'desc' = key === sortKey && sortDir === 'desc' ? 'asc' : 'desc';
    setUrlView({ sort: `${key}:${dir}`, page: '0' });
  };
  const chips = useMemo(() => {
    const out: string[] = [];
    let depth = 0, cur = '';
    for (const ch of q) {
      if (ch === '(') depth++;
      if (ch === ')') depth = Math.max(0, depth - 1);
      if (/\s/.test(ch) && depth === 0) { if (cur) { out.push(cur); cur = ''; } }
      else cur += ch;
    }
    if (cur) out.push(cur);
    return out.map(t => ({ term: t }));
  }, [q]);
  const hist = useMemo(() => pts.map(p => ({ ts: p.ts_ms, value: p.count })), [pts]);
  const errs = useMemo(() => pts.map(p => ({ ts: p.ts_ms, value: p.errors })), [pts]);

  const toggle = (field: string, value: string) => {
    const term = `${field}:${value}`;
    // 以查询串为准（selFromQ 已按 q 反解）：刷新后点已勾选行就是「取消」
    const cur = selFromQ.on.has(term);
    const next = cur ? active.filter(x => x !== term) : [...active, term];
    setActive(next);
    // 同字段多值用 OR 表达，跨字段用空格（后端 DSL 支持 OR/括号）
    const byField = new Map<string, string[]>();
    // 从 cur=false 的角度重算：要写入的是“取消后仍保留”的项
    const keep = [...selFromQ.on].filter(t => t !== term);
    const nextAll = cur ? keep : [...keep, term];
    setActive(nextAll);
    nextAll.forEach(t => { const [f, v] = t.split(':'); byField.set(f, [...(byField.get(f) ?? []), v]); });
    const parts = [...byField.entries()].map(([f, vs]) => (vs.length > 1 ? `(${vs.map(v => `${f}:${v}`).join(' OR ')})` : `${f}:${vs[0]}`));
    // 只替换“由 facet 生成”的部分，保留用户手输的其它条件
    const manual = chips.filter(c => !/^[(]?\w+[:=]/.test(c.term) || !active.includes(c.term)).map(c => c.term)
      .filter(t => !t.startsWith('(') && !parts.includes(t));
    const merged = [...parts, ...manual.filter(t => !parts.some(p => p.startsWith(t.split(':')[0] + ':')))];
    setQ(merged.join(' ').trim());
  };

  // 顶部原来 5 个 KPI 卡片占了 83px，把分面/列表挤到只剩 4 行：
  // 压成一行紧凑统计，信息不丢但换回一屏空间。
  const llmStats = {
    calls: rows.length,
    tokens: rows.reduce((a, r) => a + (r.input_tokens ?? 0) + (r.output_tokens ?? 0), 0),
    cost: rows.reduce((a, r) => a + (r.cost_usd ?? 0), 0),
    lat: rows.length ? rows.reduce((a, r) => a + r.duration_ms, 0) / rows.length : 0,
    bad: rows.filter(r => (r.error_count ?? 0) > 0 || (worst(r.trace_id)?.score ?? 1) < 0.7).length,
  };

  return (
    <PageWrap>
      <TitleRow title={isLlm ? 'LLM 链路' : '链路'} actions={<>
        <ColumnChooser all={ALL_COLS} hidden={hidden} onToggle={toggleCol} storageKey="obs:traceCols" />
        <SavedViews views={saved} current={{ query: q, win }}
          onApply={v => { setQ(v.query); setWin(v.win); }}
          onChange={next => { setSaved(next); localStorage.setItem(SAVED_KEY, JSON.stringify(next)); }} />
        <button className={'btn' + (live ? ' btn-primary' : '')} onClick={() => setLive(v => !v)} title="每 3 秒自动刷新">{live ? '● LIVE' : '○ LIVE'}</button>
        <a className="btn" href={`/api/v1/export/traces.csv?from=${win}${q ? '&query=' + encodeURIComponent(q) : ''}`} download>导出 CSV</a>
        <span className="dim" style={{ fontSize: 12, marginLeft: 8 }}>{nf(total)} 条链路</span>
      </>} />

      {isLlm && (
        <div className="queryrow" style={{ gap: 6 }}>
          <div className="seg">
            {[['ml_app:*', '全部 LLM 调用'], ['ml_app:* status:error', '失败的 LLM 调用'], ['ml_app:* kind:tool', '工具调用'], ['ml_app:* finish_reason:length', '被截断的输出']].map(([k, label]) => (
              <button key={k} className={q === k ? 'on' : ''} onClick={() => { setQ(k); resetPaging(); }}>{label}</button>
            ))}
          </div>
          <span className="spacer" />
          {rows.length > 0 ? (
            <span className="llm-stats" title="按当前列表样本统计（Token/成本为输入+输出合计；异常=有错误链路 或 评估低分）">
              <b>{nf(total)}</b> 条 · 均 <b>{ms(llmStats.lat)}</b> · <b>{nf(llmStats.tokens)}</b> Token · <b>{usd(llmStats.cost)}</b>
              <button className={'chip' + (llmStats.bad ? ' chip-warn' : '')} style={{ marginLeft: 6, cursor: 'pointer' }}
                title={`只看错误或低分：点一下套用 status:error 筛选（当前列表 ${nf(llmStats.bad)} 条失败或评估低分）；「评估低分」没有对应的 DSL 条件，进链路看「评估」tab 逐条核对`}
                onClick={() => setQ(q.includes('status:error') ? 'ml_app:*' : 'ml_app:* status:error')}>
                异常/低分 {nf(llmStats.bad)}
              </button>
            </span>
          ) : <span className="dim" style={{ fontSize: 11.5 }}>默认只看 LLM 调用；切到「链路」视角看全部 span</span>}
        </div>
      )}
      <div className="queryrow">
        <div className="qbox">
          <span className="q-label dim">查询</span>
          <QueryInput value={q} facets={facets} onCommit={(next) => {
            setQ(next); resetPaging();
            const hist = JSON.parse(localStorage.getItem('obs:queryHistory') ?? '[]') as string[];
            localStorage.setItem('obs:queryHistory', JSON.stringify([next, ...hist.filter(x => x !== next)].slice(0, 10)));
          }} />
          {!q && (
            <button className="btn btn-ghost q-hint" style={{ height: 24, fontSize: 11, color: 'var(--primary)' }}
              onClick={() => setQ('status:error')}>示例：只看错误</button>
          )}
          {q && <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => { setQ(''); setActive([]); }}>清空</button>}
          <button className="btn" style={{ height: 24 }} onClick={() => {
            setTick(v => v + 1);
            const hist = JSON.parse(localStorage.getItem('obs:queryHistory') ?? '[]') as string[];
            localStorage.setItem('obs:queryHistory', JSON.stringify([q, ...hist.filter(x => x !== q)].slice(0, 10)));
          }}>运行</button>
          <select className="btn q-history" style={{ height: 24 }} defaultValue="" onChange={e => { if (e.target.value) setQ(e.target.value); }}>
            <option value="">历史</option>
            {(JSON.parse(localStorage.getItem('obs:queryHistory') ?? '[]') as string[]).map(h => <option key={h} value={h}>{h}</option>)}
          </select>
          <button className="btn" style={{ height: 24 }} title="用「字段 / 运算符 / 值」三段式拼查询，生成等价的 DSL 后写回查询框"
            onClick={() => setStructOpen(true)}>结构化</button>
        </div>
        <TimeRange value={win} onChange={setWin} />
      </div>
      {q && (
        <div className="qhl">
          {chips.map(c => {
            const neg = c.term.startsWith('-');
            const body = neg ? c.term.slice(1) : c.term;
            const isField = /^\w+[:=]/.test(body);
            const field = isField ? body.split(/[:=]/)[0] : '';
            return (
              <span key={c.term} className={'qhl-tok' + (neg ? ' neg' : '') + (isField ? ' field' : '')}>
                {neg && <b>−</b>}
                {isField ? <><i>{field}</i>{body.slice(field.length)}</> : body}
              </span>
            );
          })}
          <span className="spacer" />
          <span className="dim" style={{ fontSize: 11 }}>语法：field:value · 短语用引号 · 减号排除 · 比较大于/小于 · 星号通配 · 括号 OR</span>
        </div>
      )}
      {qErr && (
        <div className="viewsbar banner-warn">
          <span style={{ color: 'var(--bad)', fontSize: 12 }}>查询未执行：{qErr}</span>
          <span className="spacer" />
          <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => { setQ(''); setQErr(''); }}>清空查询</button>
        </div>
      )}
      {chips.length > 0 && (
        <div className="viewsbar" style={{ gap: 6 }}>
          <span className="dim" style={{ fontSize: 11 }}>筛选</span>
          {chips.map(c => (
            <span key={c.term} className="chip">
              <span className="mono">{c.term}</span>
              <button onClick={() => {
                setQ(chips.filter(x => x.term !== c.term).map(x => x.term).join(' '));
                setActive(a => a.filter(t => !c.term.includes(t)));
              }}>✕</button>
            </span>
          ))}
          <span className="spacer" />
          <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => { setQ(''); setActive([]); }}>清空</button>
        </div>
      )}
      {selected.size > 0 && (
        <div className="viewsbar sel">
          <span style={{ fontSize: 12 }}>已选 {selected.size} 条</span>
          <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => {
            const ids = [...selected];
            navigator.clipboard?.writeText(ids.join('\n'));
            toast(`已复制 ${ids.length} 个链路 ID`);
          }}>复制 ID</button>
          {isLlm && <button className="btn btn-ghost" style={{ height: 24 }} title="把勾选的链路一次性加入标注队列（POST /api/v1/annotations/batch）"
            onClick={() => setBatchOpen(true)}>加入标注队列</button>}
          <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => {
            const ids = [...new Set([...selected].map(id => picked.current.get(id)).filter(Boolean) as ATrace[])];
            exportCsv('traces-selected.csv',
              ['trace_id', 'service', 'agent', 'duration_ms', 'span_count', 'error_count', 'cost_usd', 'start_ms'],
              ids.map(t => [t.trace_id, t.service, t.agent, t.duration_ms, t.span_count, t.error_count, t.cost_usd ?? 0, t.start_ms]));
            toast(`已导出 ${ids.length} 条（跨页共 ${selected.size} 条）`);
          }}>导出所选</button>
          <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => setSelected(new Set())}>取消选择</button>
          <span className="spacer" />
          <span className="dim" style={{ fontSize: 11 }}>键盘：j/k 移动 · x 选中 · a 全选 · Enter 打开 · Esc 取消</span>
        </div>
      )}
      <div className="split" style={{ flex: 1, minHeight: 0 }}>
        <Facets groups={facets} total={facetTotal} unit="条链路" onToggle={toggle}
          onExclude={(g, v) => { setActive(a => a.filter(t => t !== `${g}:${v}`)); setQ(qs => `${qs} -${g}:${v}`.trim()); }} />
        <div className="maincol">
        <div className="viewsbar">
          <button className={'btn' + (panel === 'hotspots' ? ' btn-primary' : ' btn-ghost')} style={{ height: 26 }} onClick={() => setPanel(p => p === 'hotspots' ? '' : 'hotspots')}>热点</button>
          <button className={'btn' + (panel === 'exceptions' ? ' btn-primary' : ' btn-ghost')} style={{ height: 26 }} onClick={() => setPanel(p => p === 'exceptions' ? '' : 'exceptions')}>异常聚类</button>
          <button className={'btn' + (panel === 'latency' ? ' btn-primary' : ' btn-ghost')} style={{ height: 26 }} onClick={() => setPanel(p => p === 'latency' ? '' : 'latency')}>延迟分布</button>
          <span className="spacer" />
          {live && <span className="dim" style={{ fontSize: 11 }}>LIVE · 每 3 秒刷新</span>}
        </div>
        {panel === 'latency' && (
          <div className="pad panelbox" style={{ paddingTop: 8 }}>
            <Card title="延迟分布" sub="点柱形把时长范围写入查询（对齐旧版 duration 刷选）">
              {dist.length === 0 ? <Empty main="没有延迟分布" why="窗口内没有链路" /> : (
                <div className="hbars">
                  {dist.map(b => {
                    const max = Math.max(1, ...dist.map(x => x.count));
                    return (
                      <div key={b.from_ms} className="hbar" style={{ cursor: 'pointer' }} title={`${b.from_ms}–${b.to_ms}ms · ${b.count} 条`}
                        onClick={() => setQ(`duration:>=${b.from_ms} duration:<${b.to_ms}`)}>
                        <span className="hbar-label">{b.from_ms}ms</span>
                        <span className="hbar-track"><i className="hbar-fill" style={{ width: `${(b.count / max) * 100}%` }} /></span>
                        <span className="hbar-val">{nf(b.count)}</span>
                      </div>
                    );
                  })}
                </div>
              )}
            </Card>
          </div>
        )}
        {panel === 'hotspots' && (
          <div className="pad panelbox" style={{ paddingTop: 8 }}>
            <Card title="热点（按自身耗时）" sub={`最近 30 分钟 · 采样 120 条慢链路 · 合计 ${hotTotal} ms`}>
              {!hot ? <SkeletonRows n={3} /> : (
                <div className="grid2">
                  {([['operation', '操作'], ['tool', '工具'], ['model', '模型'], ['service', '服务']] as const).map(([k, label]) => (
                    <div key={k}>
                      <div className="dim" style={{ fontSize: 11, marginBottom: 4 }}>{label}</div>
                      {(hot[k] ?? []).slice(0, 8).map(x => (
                        <div key={x.key} className="row" style={{ justifyContent: 'space-between', fontSize: 12, padding: '3px 0' }}>
                          <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: '70%' }}>{x.key || '(空)'}</span>
                          <span className="tnum">{Math.round(x.self_ms)} ms · {x.count} 次</span>
                        </div>
                      ))}
                      {(hot[k] ?? []).length === 0 && <div className="dim" style={{ fontSize: 12 }}>暂无</div>}
                    </div>
                  ))}
                </div>
              )}
            </Card>
          </div>
        )}
        {panel === 'exceptions' && (
          <div className="pad panelbox" style={{ paddingTop: 8 }}>
            <Card title="异常聚类" sub={`${exc.length} 类 · 窗口 ${win}`}>
              {exc.length === 0 ? <Empty main="没有异常" why="窗口内没有错误 span" /> : (
                <Table dense cols={[
                  { key: 'type', label: '类型' },
                  { key: 'message', label: '消息' },
                  { key: 'service', label: '服务', render: r => String(r.service ?? '—') },
                  { key: 'tool', label: '工具', render: r => String(r.tool ?? '—') },
                  { key: 'count', label: '次数', right: true, sortable: true, render: r => nf(Number(r.count)) },
                  { key: 'last_ms', label: '最近', render: r => (Number(r.last_ms) ? new Date(Number(r.last_ms)).toLocaleTimeString('zh-CN', { hour12: false }) : '—') },
                  { key: 'trace_id', label: '样例链路', render: r => (r.trace_id ? <a className="mono" onClick={e => { e.stopPropagation(); nav('/trace/' + r.trace_id + (isLlm ? '?type=llm' : '')); }}>{String(r.trace_id).slice(0, 12)}</a> : '—') },
                ]} rows={exc as unknown as Record<string, unknown>[]} />
              )}
            </Card>
          </div>
        )}


        {!panel && <div className="exchart">
          {range && (
            <div className="row" style={{ gap: 8, marginBottom: 4 }}>
              <span className="pill plain">已选时段 {new Date(range.from).toLocaleTimeString('zh-CN', { hour12: false })}–{new Date(range.to).toLocaleTimeString('zh-CN', { hour12: false })}</span>
              <button className="btn btn-ghost" style={{ height: 22 }} onClick={() => setRange(null)}>清除时段</button>
            </div>
          )}
          <div className="dim" style={{ fontSize: 11, marginBottom: 2, paddingLeft: 2 }}>
            曲线：{pts.length > 1 ? `${new Date(pts[0].ts_ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}–${new Date(pts[pts.length - 1].ts_ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}` : '—'} · 分面计数按链路
          </div>
          <div style={{ position: 'relative', cursor: 'crosshair', width: '100%' }} title="拖拽框选时间窗，点击选单桶"
            onMouseDown={e => {
              const box = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
              setBrush({ x0: (e.clientX - box.left) / box.width, x1: (e.clientX - box.left) / box.width });
            }}
            onMouseMove={e => {
              if (!brush) return;
              const box = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
              setBrush({ ...brush, x1: (e.clientX - box.left) / box.width });
            }}
            onMouseUp={() => {
              if (!brush || pts.length < 2) { setBrush(null); return; }
              const a = Math.min(brush.x0, brush.x1), b = Math.max(brush.x0, brush.x1);
              const t0 = pts[0].ts_ms, t1 = pts[pts.length - 1].ts_ms;
              if (Math.abs(b - a) < 0.01) {
                const ts = t0 + (t1 - t0) * ((a + b) / 2);
                setRange({ from: Math.round(ts - 150000), to: Math.round(ts + 150000) });
              } else {
                setRange({ from: Math.round(t0 + (t1 - t0) * a), to: Math.round(t0 + (t1 - t0) * b) });
              }
              setBrush(null);
            }}
            onMouseLeave={() => setBrush(null)}>
            {brush && <div style={{ position: 'absolute', top: 0, bottom: 0, left: `${Math.min(brush.x0, brush.x1) * 100}%`, width: `${Math.abs(brush.x1 - brush.x0) * 100}%`, background: 'rgba(0,108,194,.12)', borderLeft: '1px solid var(--primary)', borderRight: '1px solid var(--primary)', pointerEvents: 'none', zIndex: 2 }} />}
            <Chart height={160} range={range ?? (pts.length > 1
              // 图的时间轴跟数据走：6h 窗口里只有最近 15 分钟有数据时，
              // 按整窗口画会把柱子全挤到最右边、刻度与柱错位。
              ? { from: pts[0].ts_ms - 60_000, to: pts[pts.length - 1].ts_ms + 60_000 }
              : winToRange(win))} series={[
              { name: 'span', points: hist.map(p => ({ ts: p.ts, value: p.value })), chart: 'bar', color: '#a78bd8' },
              { name: '错误', points: errs.map(p => ({ ts: p.ts, value: p.value })), chart: 'bar', color: '#ec354b' },
            ]} />
          </div>
        </div>}
          <div className="groupbar">
            <span className="dim" style={{ fontSize: 11.5 }}>分组</span>
            <div className="seg">
              {([['', '不分组'], ['service', 'service'], ['model', 'model'], ['agent', 'agent'], ['kind', 'kind'], ['status', 'status']] as const).map(([k, l]) => (
                <button key={k} className={groupBy === k ? 'on' : ''} onClick={() => setGroupBy(k)}>{l}</button>
              ))}
            </div>
            {groupBy && <span className="dim" style={{ fontSize: 11 }}>点一行把该值加进查询 · * span 口径</span>}
            <span className="spacer" />
            {groupBy && <span className="dim" style={{ fontSize: 11 }}>{groups.length} 组</span>}
          </div>
          {groupBy && (
            <div className="grouptbl">
              {/* REQUESTS 是 span 口径（/analytics 走 metrics_1m），与上面表格的“N 条链路”口径不同，必须写明 */}
              {groups.length === 0 ? <div className="pad dim" style={{ fontSize: 12 }}>
                {groupErr ? `分组视图不支持当前过滤条件：${groupErr}（@属性/范围条件请去掉后使用）` : '没有分组数据（可能该维度为空或查询太窄）'}
              </div> : (
                <table className="tbl dense">
                  <thead><tr><th>{groupBy}</th><th className="num" title="REQUESTS 按 span 计数（/analytics 走 metrics_1m），与上面表格的链路口径不同">REQUESTS<span className="dim">*</span></th><th className="num">ERRORS</th><th className="num">ERR %</th><th className="num">P95</th><th className="num">COST</th><th className="num">占比</th></tr></thead>
                  <tbody>
                    {groups.slice(0, 30).map(g => {
                      const errPct = g.count ? (g.errors / g.count) * 100 : 0;
                      // 含空格/括号/引号的值直接拼进查询会变成非法语法，这种行不给点
                      const clickable = /^[\w.\-]+$/.test(g.key);
                      return (
                        <tr key={g.key} className={(errPct > 5 ? 'bad' : '') + (clickable ? '' : ' noclick')}
                          title={clickable ? `加入查询 ${groupBy}:${g.key}` : '该取值不是合法 token（空值/含特殊字符），不能直接加进查询'}
                          onClick={() => clickable && setQ(`${q} ${groupBy}:${g.key}`.trim())}>
                          <td className="mono">{g.key}</td>
                          <td className="num">{nf(g.count)}</td>
                          <td className="num" style={{ color: g.errors ? 'var(--bad)' : undefined }}>{nf(g.errors)}</td>
                          <td className="num">{errPct.toFixed(1)}%</td>
                          <td className="num">{ms(g.p95)}</td>
                          <td className="num">{g.cost_usd ? `${usd(g.cost_usd)}` : '—'}</td>
                          <td className="num">{g.share.toFixed(1)}%</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              )}
            </div>
          )}
          {loading && <div className="pad"><SkeletonRows n={8} /></div>}
          {!loading && !groupBy && rows.length === 0 && <Empty main="没有匹配的链路" why="清空查询条件或换一个时间范围" action={<button className="btn" onClick={() => { setQ(''); setActive([]); }}>清空筛选</button>} />}
          {/* 分组视图 / 异常聚类面板打开时隐藏明细列表：它们已经表达了列表内容，
              三块同时纵向堆叠会把彼此挤到只剩几十 px（实测列表曾只剩 72px）。 */}
          {!loading && !groupBy && rows.length > 0 && (
            <Table<ATrace>
              dense
              // 明细已由服务端排序（sort 直接传给 /traces 的 order/desc）：
              // Table 再排一次只会排当前页，所以受控 sort 固定传 null，列头只用来发请求。
              sort={null}
              selectable
              selected={new Set(rows.map((r, i) => (selected.has(r.trace_id) ? i : -1)).filter(i => i >= 0))}
              activeIndex={cursor}
              onSelect={(i, on) => {
                const row = rows[i];
                if (!row) return;
                if (on) picked.current.set(row.trace_id, row); else picked.current.delete(row.trace_id);
                setSelected(prev => { const n = new Set(prev); on ? n.add(row.trace_id) : n.delete(row.trace_id); return n; });
              }}
              onSort={s => applySort(s.key)}
              rowTone={r => (r.error_count ? 'bad' : 'ok')}
              // 点行直达瀑布详情（对齐 Datadog/Jaeger/Langfuse；行内按钮已 stopPropagation）
              onRow={r => nav('/trace/' + r.trace_id + (isLlm ? '?type=llm' : ''))}
              cols={([
                { key: 'trace_id', label: '链路 ID', render: (r: ATrace) => <span className="mono" title={r.trace_id}>…{r.trace_id.slice(-12)}</span> },
                { key: 'service', label: '服务' },
                ...(hasLlm ? [{ key: 'agent', label: 'Agent' }] : []),
                ...(isLlm ? [
                  { key: 'system', label: '系统', render: (r: ATrace) => <span className="dim">{sysName(r.system)}</span> },
                  { key: 'app', label: '应用', render: (r: ATrace) => <span className="mono">{r.app || r.service}</span> },
                  { key: 'models', label: '模型', render: (r: ATrace) => <span className="mono dim">{(r.models ?? []).slice(0, 2).join(', ') || '—'}</span> },
                  { key: 'session_id', label: '会话', render: (r: ATrace) => (r.session_id ? <a className="mono">{r.session_id.slice(-8)}</a> : <span className="dim">—</span>) },
                  { key: 'tokens', label: 'Token', right: true, render: (r: ATrace) => `${nf(r.input_tokens)} / ${nf(r.output_tokens)}` },
                  { key: 'tools', label: '工具', render: (r: ATrace) => <span className="dim">{(r.tools ?? []).slice(0, 2).join(', ') || '—'}</span> },
                  { key: 'eval', label: '评估', render: (r: ATrace) => {
                    const list = scores[r.trace_id] ?? [];
                    if (!list.length) return <span className="dim">未评估</span>;
                    const passed = list.filter(x => x.score >= (x.threshold ?? 0.7)).length;
                    const allPass = passed === list.length;
                    const w = worst(r.trace_id)!;
                    return <span title={list.map(x => `${x.evaluator}=${x.score.toFixed(2)}`).join(' ')}>
                      <Pill state={allPass ? 'ok' : 'bad'}>{passed}/{list.length}{allPass ? '' : ' · ' + w.evaluator}</Pill>
                    </span>;
                  } },
                ] : []),
                { key: 'name', label: '入口' },
                { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: (r: ATrace) => ms(r.duration_ms) },
                { key: 'span_count', label: 'Span', right: true, sortable: true },
                { key: 'error_count', label: '错误', right: true, render: (r: ATrace) => (r.error_count ? <span style={{ color: 'var(--bad)', fontWeight: 700 }}>{r.error_count}</span> : '0') },
                ...(hasLlm ? [{ key: 'cost_usd', label: '成本', right: true, sortable: true, render: (r: ATrace) => (r.cost_usd ? `${usd(r.cost_usd)}` : '—') }] : []),
                { key: 'start_ms', label: '开始', sortable: true, render: (r: ATrace) => ts(r.start_ms) },
              ] as Parameters<typeof Table<ATrace>>[0]['cols']).filter(c => !hidden.has(c.key))}
              rows={rows}
              // 点行开摘要抽屉（上面 onRow= setExpanded）；行内「打开」进全屏瀑布
              rowActions={r => (
                <span className="row" style={{ gap: 6 }}>
                  <AskAI compact
                    entity={{ kind: '链路', label: r.service + ' · ' + Math.round(r.duration_ms) + 'ms', to: '/trace/' + r.trace_id + '?type=llm' }}
                    prompt={isLlm
                      ? `这次 LLM 调用 ${r.trace_id}（Agent ${r.agent}，模型 ${(r.models ?? []).join(',') || '—'}，${Math.round(r.duration_ms)}ms，${r.error_count} 个错误）为什么${r.error_count ? '失败' : '慢'}？先优化哪里？`
                      : `分析链路 ${r.trace_id}（${r.service} ${r.name}，${Math.round(r.duration_ms)}ms，${r.error_count} 个错误）为什么${r.error_count ? '出错' : '慢'}`}
                    facts={{ chips: [`${nf(total)} 条链路`, `${rows.filter(x => x.error_count > 0).length} 条失败`] }} />
                  {isLlm && <button onClick={e => { e.stopPropagation(); setQueueFor(r); }}>加入标注队列</button>}
                  <button onClick={() => nav('/trace/' + r.trace_id + (isLlm ? '?type=llm' : ''))}>打开</button>
                </span>
              )}
            />
          )}
          {!loading && !groupBy && total > 0 && (
            <div className="pager">
              <span className="dim">第 {pageIndex + 1} / {totalPages} 页 · 共 {nf(total)} 条 · 按{SORT_LABEL[sortKey] ?? sortKey}{sortDir === 'desc' ? '降序' : '升序'}</span>
              <span className="spacer" />
              {pinMs > 0 && (
                <button className="btn btn-ghost" style={{ height: 24 }}
                  title="翻页冻结窗口的右边界：翻页/排序都沿用这个时间点，新写入的行不会把分页挤错位；点一下解除并回到实时窗口"
                  onClick={() => setUrlView({ pin: '', page: '0' })}>⏸ 冻结至 {new Date(pinMs).toLocaleTimeString('zh-CN', { hour12: false })} · 解除</button>
              )}
              <select className="btn" value={pageSize} onChange={e => setUrlView({ size: e.target.value, page: '0', pin: '' })}>
                {PAGE_SIZES.map(n => <option key={n} value={n}>{n} 条/页</option>)}
              </select>
              <button className="btn" disabled={pageIndex === 0} title={pageIndex === 0 ? '已经是第一页' : '上一页'} onClick={() => goPage(pageIndex - 1)}>上一页</button>
              <button className="btn" disabled={pageIndex + 1 >= totalPages} title={pageIndex + 1 >= totalPages ? '已经是最后一页' : '下一页'} onClick={() => goPage(pageIndex + 1)}>下一页</button>
            </div>
          )}
        </div>
      </div>
      {structOpen && (
        <Modal title="结构化筛选" wide onClose={() => setStructOpen(false)}>
          <StructuredFilter
            onCancel={() => setStructOpen(false)}
            onApply={expr => {
              // 拼出来的是普通 DSL 字符串，直接写回查询框（与手输完全等价，可继续手改）
              setQ(expr); resetPaging(); setStructOpen(false);
            }} />
        </Modal>
      )}
      {queueFor && (
        <Modal title="加入标注队列" onClose={() => setQueueFor(null)} footer={<>
          <button className="btn" onClick={() => setQueueFor(null)}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            try {
              await agentApi.enqueueAnnotation({ queue: queueName, trace_id: queueFor.trace_id, service: queueFor.service, reason: '人工挑选（来自链路）' });
              toast('已加入标注队列');
              setQueueFor(null);
            } catch (e) { toast('加入失败：' + String((e as Error).message ?? e)); }
          }}>加入</button>
        </>}>
          <Field label="链路"><span className="mono">{queueFor.trace_id}</span></Field>
          <Field label="队列">
            <Select value={queueName} onChange={setQueueName}
              options={[['q_refund', '退款回答复核'], ['q_pii', 'PII 泄漏复核'], ['q_toolerr', '工具失败归因']]} />
          </Field>
          <div className="dim" style={{ fontSize: 12 }}>加入后可在「AI 可观测 → 标注队列」逐条复核。</div>
        </Modal>
      )}
      {batchOpen && (
        <Modal title="批量加入标注队列" onClose={() => setBatchOpen(false)} footer={<>
          <button className="btn" onClick={() => setBatchOpen(false)}>取消</button>
          <button className="btn btn-primary" disabled={batchBusy || selected.size === 0 || selected.size > 500} onClick={async () => {
            setBatchBusy(true);
            try {
              const r = await agentApi.enqueueAnnotationsBatch({
                trace_ids: [...selected], queue: batchQueue.trim() || '人工复核', reason: batchReason.trim(),
              });
              toast(`已加入 ${r.enqueued} 条${r.skipped ? `，跳过 ${r.skipped} 条（已在队列中）` : ''}`);
              setBatchOpen(false);
              setSelected(new Set());
            } catch (e) { toast('批量加入失败：' + String((e as Error).message ?? e)); }
            finally { setBatchBusy(false); }
          }}>加入 {selected.size} 条</button>
        </>}>
          <Field label="链路数">
            <span>{selected.size} 条（当前勾选，跨页保留）
              {selected.size > 500 && <b style={{ color: 'var(--warn)', marginLeft: 6 }}>一次最多 500 条，请分批提交</b>}
            </span>
          </Field>
          <Field label="队列" hint="默认固定队列「人工复核」，也可以选已有的专用队列">
            <Select value={batchQueue} onChange={setBatchQueue}
              options={[['人工复核', '人工复核'], ['q_refund', '退款回答复核'], ['q_pii', 'PII 泄漏复核'], ['q_toolerr', '工具失败归因']]} />
          </Field>
          <Field label="入队原因">
            <input className="input" value={batchReason} onChange={e => setBatchReason(e.target.value)} placeholder="为什么挑这批样本" />
          </Field>
          <div className="dim" style={{ fontSize: 12 }}>已在队列里的链路会被跳过（按 trace_id 去重）。</div>
        </Modal>
      )}
    </PageWrap>
  );
}

// QueryInput：字段/取值补全 + 历史 + ↑↓/Tab/Enter 键盘操作。
// 比 datalist 强的地方：补全项带“这是字段 / 这是取值”的说明，Tab 会补全到 `field:` 再停住等你选值。
const FIELDS: [string, string][] = [
  ['service', '服务名'], ['status', 'ok / error'], ['kind', 'llm / tool / agent / chain'],
  ['model', '模型名'], ['tool', '工具名'], ['agent', 'Agent 名'], ['env', '环境'],
  ['duration', '耗时 ms，支持 >N'], ['cost', '成本 USD'], ['tokens', 'Token 数'],
  ['prompt', 'Prompt 名'], ['name', 'span 名（文本匹配）'],
];

function QueryInput({ value, onCommit, facets }: {
  value: string; onCommit: (v: string) => void;
  facets: { title: string; items: { label: string; count: number }[] }[];
}) {
  const [open, setOpen] = useState(false);
  const [idx, setIdx] = useState(0);
  // draft：输入过程中不改查询（否则打 duration:> 这种半句会立刻报语法错）
  const [draft, setDraft] = useState(value);
  const boxRef = useRef<HTMLDivElement>(null);
  useEffect(() => { setDraft(value); }, [value]);

  const toks = draft.trim().split(/\s+/).filter(Boolean);
  const token = toks.length ? toks[toks.length - 1] : '';
  const colon = token.indexOf(':');

  type Sugg = { label: string; kind: '最近' | '字段' | '取值'; hint: string };
  const sugg = useMemo<Sugg[]>(() => {
    const hist = (JSON.parse(localStorage.getItem('obs:queryHistory') ?? '[]') as string[]).slice(0, 5)
      .map(h => ({ label: h, kind: '最近' as const, hint: '' }));
    if (!token) {
      return [...hist, ...FIELDS.slice(0, 6).map(([f, hint]): Sugg => ({ label: f + ':', kind: '字段', hint }))];
    }
    if (colon < 0) {
      return FIELDS.filter(([f]) => f.startsWith(token))
        .map(([f, hint]): Sugg => ({ label: f + ':', kind: '字段', hint }))
        .concat(hist.filter(h => h.label.includes(token)));
    }
    const field = token.slice(0, colon);
    const prefix = token.slice(colon + 1).replace(/^-/, '');
    const vals = (facets.find(g => g.title === field)?.items ?? [])
      .filter(i => !prefix || String(i.label).toLowerCase().includes(prefix.toLowerCase()))
      .slice(0, 8)
      .map((i): Sugg => ({ label: `${field}:${i.label}`, kind: '取值', hint: `${i.count} 条` }));
    return vals.length ? vals : hist;
  }, [token, facets]);

  useEffect(() => { setIdx(0); }, [token]);

  const apply = (label: string) => {
    const parts = draft.trim().split(/\s+/).filter(Boolean);
    parts[parts.length - 1] = label;
    // 补完字段后：补一个空格，并保持下拉打开，紧接着列出该字段的可选值
    if (label.endsWith(':')) {
      setDraft(parts.join(' ') + ' ');
      setIdx(0);
      setOpen(true);
      return;
    }
    setDraft(parts.join(' '));
    setOpen(false);
  };

  return (
    <div className="q-input" ref={boxRef}>
      <input className="input" value={draft} placeholder="输入查询，如 service:cs-agent status:error（Enter 运行，Tab 补全）"
        onFocus={() => setOpen(true)}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onChange={e => { setDraft(e.target.value); setOpen(true); }}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); onCommit(draft.trim()); setOpen(false); return; }
          if (e.key === 'Tab' && open && sugg[idx]) { e.preventDefault(); apply(sugg[idx].label); return; }
          if (e.key === 'ArrowDown' && open) { e.preventDefault(); setIdx(i => Math.min(sugg.length - 1, i + 1)); return; }
          if (e.key === 'ArrowUp' && open) { e.preventDefault(); setIdx(i => Math.max(0, i - 1)); return; }
          if (e.key === 'Escape') setOpen(false);
        }} />
      {open && sugg.length > 0 && (
        <div className="q-sugg">
          {sugg.map((x, i) => (
            <div key={x.kind + x.label} className={'q-sugg-item' + (i === idx ? ' on' : '')}
              onMouseDown={e => { e.preventDefault(); apply(x.label); }}
              onMouseEnter={() => setIdx(i)}>
              <span className="q-sugg-kind">{x.kind}</span>
              <span className="mono">{x.label}</span>
              <span className="q-sugg-hint">{x.hint}</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

