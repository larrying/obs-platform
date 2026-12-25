// APM 链路页（profile='apm'）：对齐 SigNoz Traces Explorer 的四个视图。
//
// 四个视图共用一条查询条与同一个时间窗，切换视图只换结果区的画法，不动 filter/from/to
// （状态全在 URL 上：?panel= &filter= &from/to= &cols= &sort/dir= &group= &step= &trace= &facets=）。
//
// 取数只有一条路：POST /api/v1/query {signal:'traces'}，三种形状
//   rows   → List / Table / Flame 的链路（total 就是命中数）
//   series → Timeseries 的曲线（各桶之和就是命中数）
//   scalar → Timeseries 的对账单值（与分桶之和必须相等）
// 页面里任何一处「命中 N 条」都直接来自这三个字段，前端不做求和之外的计算。
//
// AI 区（profile='llm'）不走这里：TraceExplorer.tsx 按 profile 分流，LLM 链路页保持原样。
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Badge } from '@obs/ui';
import { useGlobalWin, useUrlState } from '../../hooks';
import { absLabel, winLabel, winToRange } from '../../ui';
import { FacetsSidePanel } from '../logs/FacetsSidePanel';
import { Link } from 'react-router-dom';
import { persistFacetsCollapsed, readFacetsCollapsed } from '../../data/facets';
import { namespaceName, useNamespaces } from '../../data/namespaces';
import { agentApi, currentNamespace, type AScore, type ATraceDetail } from '../../data/agentApi';
import { errText } from '../../hooks';
import { toast } from '../../ui';
import { enqueueFeedback } from '../../lib/annotations';
import { ensureLlmTraceFilter, traceDetailPath, type SurfaceProfile } from '../../lib/surfaceRoutes';
import { TRACE_PANELS, TraceQueryBar, type TracePanel } from './TraceQueryBar';
import { TraceAggPanel, TRACE_AGG_GROUP } from './TraceAggregate';
import { TraceListView } from './TraceListView';
import { TraceTableView, DEFAULT_TRACE_COLS, TRACE_COL_KEYS } from './TraceTableView';
import { TraceTimeseriesView, type TraceGroup, LLM_TRACE_GROUPS, TRACE_GROUPS } from './TraceTimeseriesView';
import { TraceTraceView } from './TraceTraceView';
import { TracePeek } from './TracePeek';
import PaginationBar, { DEFAULT_PAGE_SIZE, paginate } from '../PaginationBar';
import { useLiveTail } from './useLiveTail';
import { TraceEmpty, TraceErrorBanner, TraceErrorBlock, TraceHitCount, TraceSkeleton } from './TraceStates';
import { BatchTools } from '../batch/BatchTools';
import { chipsToTraceDsl, isTraceChipField, parseTraceDsl, type TraceChip, type TraceChipField } from './traceFilter';
import { applySearchScope, type TraceSearchScope } from './traceSearchScope';
import {
  TRACE_ROWS_MAX,
  parseTraceHaving,
  singleBucketStep,
  stepFor,
  traceSeriesSum,
  useTraceQuery,
  withNamespaceScope,
  type TraceQueryParams,
  type TraceRow,
  type TraceSeries,
  type TraceSortKey,
} from './traceQuery';

/** 链路页的 facets 字段：只放后端 traces filter 真支持的（operation/peer.service 会 400）。 */
// 与后端 store.TracesFacets 的维度同名；计数是「链路条数」（不是 span 数）
const TRACE_FACET_FIELDS = ['service', 'status', 'namespace', 'agent', 'model', 'tool', 'env'] as const;
const TRACE_FACET_LABEL: Record<(typeof TRACE_FACET_FIELDS)[number], string> = {
  service: '服务',
  status: '状态',
  namespace: '命名空间',
  agent: '智能体',
  model: '模型',
  tool: '工具',
  env: '环境',
};

function asScope(v: string): TraceSearchScope {
  return v === 'id' || v === 'name' || v === 'service' ? v : 'all';
}

function asPanel(v: string): TracePanel {
  return v === 'table' || v === 'timeseries' || v === 'trace' ? v : 'list';
}

function asGroup(v: string, llm: boolean): TraceGroup {
  const groups = llm ? LLM_TRACE_GROUPS : TRACE_GROUPS;
  return (groups as readonly string[]).includes(v) ? (v as TraceGroup) : 'service';
}

function asSort(v: string): TraceSortKey {
  return v === 'duration_ms' || v === 'cost_usd' || v === 'span_count' ? v : 'start_ms';
}

function asDir(v: string): 'asc' | 'desc' {
  return v === 'asc' ? 'asc' : 'desc';
}

function readPinned(from: string, to: string): { from: number; to: number } | null {
  if (!from || !to) return null;
  const f = Number(from);
  const t = Number(to);
  if (!Number.isFinite(f) || !Number.isFinite(t) || t <= f) return null;
  return { from: f, to: t };
}

export default function ApmTraceExplorer({ profile = 'apm' }: { profile?: SurfaceProfile }) {
  const nav = useNavigate();
  const [sp] = useSearchParams();
  const [gwin, setGwin] = useGlobalWin('6h');
  const [u, setU] = useUrlState({
    // 默认表格：Langfuse 的 Tracing 页只有表格（行高可切 compact），SigNoz 的 Traces 默认也是 Table。
    // 卡片列表（列表视图）信息密度低、同屏条数少，保留为可选视图而不是默认。
    panel: 'table',
    // 搜索范围（Langfuse 的 searchType 等价物）：全部 / 链路 ID / 名称 / 服务，进 URL 可分享
    scope: 'all',
    // ?query= 是合并前 LLM 链路页的参数名：旧书签/外部链接仍然要能用
    filter: '',
    query: '',
    from: '',
    to: '',
    cols: '',
    sort: 'start_ms',
    dir: 'desc',
    group: 'service',
    step: '',
    trace: '',
    facets: '',
    // 聚合栏（Table 视图）：聚合函数与 having 都在 URL 上，可分享「按 p99 看、只留 >3 的组」。
    agg: '',
    having: '',
    // J1 实时跟随：?live=1 进 URL（可分享），页面据此每 3s 重跑当前查询
    live: '',
    // 分页（默认第 1 页 / 每页 50 条，默认值不写 URL；对齐 Langfuse 的 page/pageSize）
    page: '1',
    size: String(DEFAULT_PAGE_SIZE),
  });

  const llmView = profile === 'llm';
  const rawFilterText = u.filter || u.query;
  const filterText = llmView ? ensureLlmTraceFilter(rawFilterText) : rawFilterText;
  const panel = asPanel(u.panel);
  const sortKey = asSort(u.sort);
  const dir = asDir(u.dir);
  const group = asGroup(u.group, llmView);
  const rawPage = Math.max(1, Math.floor(Number(u.page) || 1));
  const rawSize = Math.min(TRACE_ROWS_MAX, Math.max(1, Math.floor(Number(u.size) || DEFAULT_PAGE_SIZE)));
  const [pageWindow, setPageWindow] = useState<{ from: number; to: number } | null>(null);
  const [runTick, setRunTick] = useState(0);
  const [draft, setDraft] = useState(filterText);
  const [commitError, setCommitError] = useState<string | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);

  // 聚合栏的 having：URL ?having= 是已应用值，输入框里是草稿（回车才生效，同筛选表达式的规矩）。
  // 草稿非法 → 就地报错、不发请求；URL 里的值非法（手改链接）时同样不发请求。
  const [havingDraft, setHavingDraft] = useState(u.having);
  useEffect(() => {
    setHavingDraft(u.having);
  }, [u.having]);
  const havingDraftParsed = useMemo(() => parseTraceHaving(havingDraft), [havingDraft]);
  const havingAppliedParsed = useMemo(() => parseTraceHaving(u.having), [u.having]);

  // facets 侧栏收起：URL ?facets=0|1 优先，其次上次的 localStorage 偏好（与日志页同一条路径）。
  const [facetsPref, setFacetsPref] = useState(() => readFacetsCollapsed());
  const facetsCollapsed = u.facets ? u.facets === '0' : facetsPref;

  // 时间范围：URL 的 from/to（图表下钻、深链）优先，否则跟随顶栏全局时间窗。
  const pinned = useMemo(() => readPinned(u.from, u.to), [u.from, u.to]);

  // J1 实时跟随：「固定区间不能实时跟随」的判断就写在这里 —— 绝对区间不会滚动，把同一段
  // 已经过去的时间窗每 3s 重跑一遍拿不到新数据，所以这时直接禁用（不起定时器、开关也置灰）。
  // URL 上的 ?live=1 保留不清：用户点「跟随顶栏」清掉 from/to 后，跟随自动恢复。
  const liveAllowed = pinned === null;
  const live = liveAllowed && u.live === '1';
  // 定时器只负责推一格 tick；重跑走的是「刷新/重试」同一条 runTick 路径（useTraceQuery 未改）。
  // 翻页期间冻结时间窗，实时跟随暂停打 tick（Langfuse usePaginationWindowPin 的语义）；
  // 回到第 1 页恢复 live。
  const liveTick = useLiveTail(live && rawPage === 1);
  const refreshTick = runTick + liveTick;

  const range = useMemo(
    () => pinned ?? winToRange(gwin),
    // refreshTick 参与：点刷新、或实时跟随时重新取「现在」，否则 6h 窗口会一直停在首次渲染的时刻
    // ——实时跟随要的正是「最近 N 分钟」跟着时钟往前滚。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [pinned?.from, pinned?.to, gwin, refreshTick],
  );

  // 顶栏换时间窗 = 用户要换范围：清掉页面里固定的 from/to，避免两套时间入口打架。
  const lastWin = useRef(gwin);
  useEffect(() => {
    if (lastWin.current === gwin) return;
    lastWin.current = gwin;
    if (u.from || u.to) setU({ from: '', to: '', page: '' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gwin]);

  // URL 是过滤条件的唯一真源：draft 只是输入框里的草稿（回车才提交）。
  // ?query= 是旧参数名（合并前的 LLM 链路页），按 filter 处理，只读不改写 URL。
  useEffect(() => {
    setDraft(filterText);
  }, [filterText]);

  const parsed = useMemo(() => parseTraceDsl(filterText), [filterText]);
  const chips: TraceChip[] = parsed.ok ? parsed.chips : [];
  const chipsEditable = parsed.ok && parsed.represented;
  // 与顶栏同一顺序：URL → localStorage → 空。两边读同一个值，口径才一致。
  useNamespaces();
  const namespaceScope = sp.get('namespace') ?? currentNamespace();
  const effectiveFilter = parsed.ok ? withNamespaceScope(parsed.dsl, namespaceScope) : '';

  // 筛选/排序/页大小/视图/全局时间窗变化 -> 回到第 1 页（只在变化时触发，初始深链 ?page=N 保留）
  const queryResetKey = `${filterText}\x1f${sortKey}\x1f${dir}\x1f${rawSize}\x1f${panel}\x1f${gwin}`;
  const prevResetKey = useRef(queryResetKey);
  useEffect(() => {
    if (prevResetKey.current !== queryResetKey) {
      prevResetKey.current = queryResetKey;
      if (rawPage > 1) setU({ page: '' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryResetKey]);

  // 第 2 页起固定时间窗（页面初次进入第 2 页时抓一次当前 range），第 1 页清空。
  useEffect(() => {
    if (panel === 'timeseries' || !parsed.ok) { setPageWindow(null); return; }
    if (rawPage > 1) setPageWindow(prev => prev ?? { from: range.from, to: range.to });
    else setPageWindow(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawPage, panel, parsed.ok]);

  const queryRange = rawPage > 1 && pageWindow ? pageWindow : range;
  const rowsLimit = rawSize;
  const rowsOffset = (rawPage - 1) * rawSize;
  const rowsParams: TraceQueryParams | null =
    parsed.ok && panel !== 'timeseries'
      ? { from: queryRange.from, to: queryRange.to, filter: effectiveFilter, requestType: 'rows', limit: rowsLimit, offset: rowsOffset, sort: sortKey, dir }
      : null;
  const step = u.step || stepFor(range.to - range.from);
  const seriesCommon = { from: range.from, to: range.to, filter: effectiveFilter, step, groupBy: [group] as string[] };
  const countParams: TraceQueryParams | null =
    parsed.ok && panel === 'timeseries' ? { ...seriesCommon, requestType: 'series', agg: 'count' } : null;
  const p95Params: TraceQueryParams | null =
    parsed.ok && panel === 'timeseries' ? { ...seriesCommon, requestType: 'series', agg: 'p95' } : null;
  const scalarParams: TraceQueryParams | null =
    parsed.ok && panel === 'timeseries' ? { from: range.from, to: range.to, filter: effectiveFilter, requestType: 'scalar', agg: 'count' } : null;

  // 聚合栏：Table 视图下按 service 分组、整窗一个桶（singleBucketStep）出汇总表。
  // u.agg 是原值直发：不支持的 fn 由后端 400 并把可用项贴回页面（traceQuery.ts 里有说明）。
  const aggStep = singleBucketStep(range.to - range.from);
  // having 只在 count 下可编辑（输入框只在 count 下显示），但已生效的 having 在任何聚合下都
  // 照旧发给后端：后端支持，?agg=p99&having=%3E3 这种链接才是可分享的。
  const havingApplied = havingAppliedParsed.ok ? havingAppliedParsed.having : null;
  const aggReady = parsed.ok && panel === 'table' && u.agg !== '' && havingAppliedParsed.ok;
  const aggCommon: TraceQueryParams = {
    from: range.from,
    to: range.to,
    filter: effectiveFilter,
    requestType: 'series',
    groupBy: [TRACE_AGG_GROUP],
    agg: u.agg,
    step: aggStep,
  };
  const aggParams: TraceQueryParams | null = aggReady ? { ...aggCommon, having: havingApplied } : null;
  // 没有任何 having 时这条查询是多余的（聚合后就是同一份结果）。
  const aggAllParams: TraceQueryParams | null = aggReady && havingApplied ? aggCommon : null;

  const rowsQ = useTraceQuery(rowsParams, refreshTick);
  const countQ = useTraceQuery(countParams, refreshTick);
  const p95Q = useTraceQuery(p95Params, refreshTick);
  const scalarQ = useTraceQuery(scalarParams, refreshTick);
  const aggQ = useTraceQuery(aggParams, refreshTick);
  const aggAllQ = useTraceQuery(aggAllParams, refreshTick);
  const anyLoading = rowsQ.loading || countQ.loading || p95Q.loading || scalarQ.loading || aggQ.loading || aggAllQ.loading;
  const anyCancelled = [rowsQ, countQ, p95Q, scalarQ, aggQ, aggAllQ].some(q => q.cancelled);
  const cancelQueries = () => {
    [rowsQ, countQ, p95Q, scalarQ, aggQ, aggAllQ].forEach(q => q.cancel?.());
  };

  const rows = useMemo<TraceRow[]>(() => (rowsQ.data?.type === 'rows' ? rowsQ.data.rows : []), [rowsQ.data]);
  // 多选：只对「当前这一页的行」有效，条件一变就清空（否则会偷偷把上一次筛选的行也入队）
  const [selected, setSelected] = useState<Set<string>>(new Set());
  useEffect(() => { setSelected(new Set()); }, [u.filter, u.from, u.to, panel, u.page, u.size]);
  const toggleSelect = (id: string) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const toggleSelectAll = (all: boolean) =>
    setSelected(all ? new Set(rows.map(r => r.trace_id)) : new Set());
  const enqueueSelected = async () => {
    const ids = [...selected];
    if (!ids.length) return;
    try {
      const r = await agentApi.enqueueAnnotationsBatch({ trace_ids: ids, queue: 'default', reason: '批量挑选' });
      toast(enqueueFeedback(r));
      setSelected(new Set());
    } catch (e) { toast('加入失败：' + errText(e)); }
  };
  const rowsTotal = rowsQ.data?.type === 'rows' ? rowsQ.data.total : 0;
  // 数据变少或末页被删空：退到最后一页（同 Langfuse/现有 sessions 的末页回退）
  const pg = paginate(rowsTotal, rawSize, rawPage);
  useEffect(() => {
    if (!rowsQ.loading && rowsQ.data?.type === 'rows' && rawPage > pg.totalPages) {
      setU({ page: pg.totalPages > 1 ? String(pg.totalPages) : '' });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rowsQ.loading, rowsQ.data, rawPage, pg.totalPages]);
  // chips 的取值建议只来自当前结果（不额外发接口）：同屏里能看到的值才是真能选的值。
  const suggestions = useMemo<Partial<Record<TraceChipField, string[]>>>(() => {
    const pick = (f: (r: TraceRow) => string) => [...new Set(rows.map(f).filter(Boolean))].slice(0, 20);
    return {
      service: pick(r => r.service),
      namespace: pick(r => r.namespace),
      agent: pick(r => r.agent),
      status: pick(r => r.status),
      // 模型/工具来自行数据（一条链路可能有多个模型），去重后给补全用
      model: [...new Set(rows.flatMap(r => r.models ?? []))].slice(0, 20),
      tool: [...new Set(rows.flatMap(r => r.tools ?? []))].slice(0, 20),
    };
  }, [rows]);
  const countSeries = useMemo(() => (countQ.data?.type === 'series' ? countQ.data.series : []), [countQ.data]);
  const p95Series = useMemo(() => (p95Q.data?.type === 'series' ? p95Q.data.series : []), [p95Q.data]);
  const countSum = traceSeriesSum(countSeries);
  const scalar = scalarQ.data?.type === 'scalar' ? scalarQ.data.value : null;
  // 重算期间不展示上一轮的数：聚合表的值与函数名是一体的（换了 fn 还挂着上一轮的值就是错的）。
  // 但实时跟随（J1）每 3s 重算的是同一份聚合，若也按「loading 就让位」处理，表格每 3s 空一帧
  // 就是闪烁 —— 所以改成按「聚合身份」缓存：同一身份重算时留着上一份已结算的结果，
  // 换了 fn/having 时 id 对不上，立刻让位（原来那条反闪烁的规矩不变）。
  const aggId = `${u.agg}|${havingApplied ? `${havingApplied.op}${havingApplied.value}` : ''}`;
  const [aggShown, setAggShown] = useState<{ id: string; series: TraceSeries[] }>({ id: '', series: [] });
  useEffect(() => {
    if (aggQ.data?.type === 'series' && !aggQ.loading) setAggShown({ id: aggId, series: aggQ.data.series });
  }, [aggQ.data, aggQ.loading, aggId]);
  const aggSeries = aggShown.id === aggId ? aggShown.series : [];
  /** 未加 having 的分组数：只在有 having 时才另发一条查询，用来算「过滤掉几组」。 */
  const aggAllGroups =
    aggAllQ.data?.type === 'series' && !aggAllQ.loading
      ? aggAllQ.data.series.length
      : havingApplied
        ? null
        : aggSeries.length;

  const chartMode = panel === 'timeseries';
  const activeQ = chartMode ? countQ : rowsQ;
  const dataReady = activeQ.data !== null;
  const loading = chartMode ? countQ.loading || p95Q.loading || scalarQ.loading : rowsQ.loading;
  const slow = chartMode ? countQ.slow || p95Q.slow || scalarQ.slow : rowsQ.slow;
  // 表达式非法（后端 400）时错误要就地贴在输入框下方；其它错误进结果区。
  const badRequest = activeQ.error?.status === 400 ? activeQ.error.message : null;
  const resultError = activeQ.error && activeQ.error.status !== 400 ? activeQ.error : null;
  const parseError = commitError ?? (parsed.ok ? null : parsed.error);

  const defaultCols = useMemo(() => {
    if (!llmView) return DEFAULT_TRACE_COLS;
    // LLM 视图首屏对齐 Langfuse TracesTable：时间 / 名称 / IO / 耗时 / Token / 成本 /
    // 错误数 / 模型。trace_id、service、agent、span_count、session_id、user_id
    // 等维度放「列」里按需打开（Langfuse 默认也隐藏 id / sessionId / userId），避免
    // 13~14 列把输入输出和成本挤出首屏。模型与 IO 保留在默认列是既有回归断言。
    const want = ['start_ms', 'name', 'io', 'duration_ms', 'tokens', 'cost_usd', 'error_count', 'models'];
    return want.filter(k => TRACE_COL_KEYS.includes(k));
  }, [llmView]);

  const visibleCols = useMemo<Set<string>>(() => {
    if (!u.cols) return new Set(defaultCols);
    const known = new Set(TRACE_COL_KEYS);
    const asked = u.cols.split(',').map(x => x.trim()).filter(x => known.has(x));
    return new Set(asked.length ? asked : defaultCols);
  }, [u.cols, defaultCols]);

  const toggleColumn = (key: string) => {
    const current = Array.from(visibleCols);
    if (current.length === 1 && current[0] === key) return;
    // 保持当前列序：LLM 首屏的顺序（时间/名称/IO/...）在点「列」增删后不应跳回
    // TRACE_COLUMNS 的旧顺序。APM 表视图本身仍按 TRACE_COLUMNS 固定顺序渲染。
    const next = current.includes(key) ? current.filter(k => k !== key) : [...current, key];
    setU({ cols: next.join(',') });
  };

  const applyChips = (chips: TraceChip[]) => {
    setCommitError(null);
    const next = chipsToTraceDsl(chips);
    setU({ filter: llmView ? ensureLlmTraceFilter(next) : next, page: '' });
    setRunTick(t => t + 1);
  };

  /**
   * 快捷筛选：点一次追加条件并立即查询，再点一次移除。
   * 与输入框共用同一份 DSL 真源（URL ?filter=），所以快捷条件也会出现在 chips 里、可手改。
   */
  const quickToggle = (clause: string) => {
    // 基于「输入框里看到的文本」而不是上次提交的 filter：否则用户打了半句再点快捷筛选，
    // 半句会被静默丢掉（看起来像按钮把输入清空了）。
    const cur = (draft || filterText).trim();
    const esc = clause.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const next = new RegExp(`(^|\\s)${esc}(?=\\s|$)`).test(cur)
      ? cur.replace(new RegExp(`(^|\\s)${esc}(?=\\s|$)`), ' ').replace(/\s+/g, ' ').trim()
      : (cur ? `${cur} ${clause}` : clause);
    const effective = llmView ? ensureLlmTraceFilter(next) : next;
    setDraft(effective);
    setCommitError(null);
    setU({ filter: effective, page: '' });
    setRunTick(t => t + 1);
  };

  const submit = () => {
    // 范围只在「运行」时生效（输入框里始终保留用户原话），避免边打字边被改写
    const scoped = applySearchScope(draft, asScope(u.scope));
    const next = parseTraceDsl(scoped);
    if (!next.ok) {
      // 非法表达式就地报错，不提交、不清空结果（P1）。
      setCommitError(next.error);
      return;
    }
    setCommitError(null);
    const effective = llmView ? ensureLlmTraceFilter(next.dsl) : next.dsl;
    setU({ filter: effective, page: '' });
    setDraft(effective);
    setRunTick(t => t + 1);
  };

  /** 分面取值被点击：走与 chips 完全同一条路径（同一字段单值 AND，再点=取消该字段）。 */
  const toggleFacetValue = (field: string, value: string) => {
    if (!isTraceChipField(field)) return;
    const applied = chips.some(c => c.field === field && c.value === value);
    const rest = chips.filter(c => c.field !== field);
    applyChips(applied ? rest : [...rest, { field, value }]);
  };

  // 预览抽屉（Langfuse peek）：点行先看，再决定进不进详情。
  // 数据由这里取（组件不发请求），与详情页同一条接口；评分另取 /evaluations。
  const [peekId, setPeekId] = useState<string | null>(null);
  const [peekData, setPeekData] = useState<ATraceDetail | null>(null);
  const [peekScores, setPeekScores] = useState<AScore[] | null>(null);
  const [peekLoading, setPeekLoading] = useState(false);
  const [peekErr, setPeekErr] = useState<string | null>(null);
  useEffect(() => {
    if (!peekId) return;
    let alive = true;
    setPeekLoading(true);
    setPeekErr(null);
    setPeekData(null);
    setPeekScores(null);
    agentApi.trace(peekId)
      .then(d => { if (alive) setPeekData(withPreview(d)); })
      .catch(e => { if (alive) setPeekErr(errText(e)); })
      .finally(() => { if (alive) setPeekLoading(false); });
    // 评分拿不到不影响预览主体（老数据可能没有评分）
    agentApi.traceEvals(peekId)
      .then(r => { if (alive) setPeekScores(r.scores ?? []); })
      .catch(() => { if (alive) setPeekScores([]); });
    return () => { alive = false; };
  }, [peekId]);

  // 详情接口的 summary 不带 preview（只有列表带），但 spans 上每条都有 ——
  // 不补这一步，peek 会对有 prompt 的链路显示「没有 LLM 输入/输出」。
  const withPreview = (d: ATraceDetail): ATraceDetail => {
    const s = d.summary;
    if (!s || s.preview_in || s.preview_out) return d;
    const sp = [...(d.spans ?? [])].reverse().find(x => x.input_preview || x.output_preview);
    if (!sp) return d;
    return { ...d, summary: { ...s, preview_in: sp.input_preview ?? '', preview_out: sp.output_preview ?? '' } };
  };

  const enqueueOne = async (id: string) => {
    try {
      const r = await agentApi.enqueueAnnotationsBatch({ trace_ids: [id], queue: 'default', reason: '预览加入' });
      toast(enqueueFeedback(r));
    } catch (e) { toast('加入失败：' + errText(e)); }
  };

  // 详情路径由 profile 决定，不再依赖 query 标记。
  const openTrace = (r: TraceRow) => nav(traceDetailPath(profile, r.trace_id));

  const clearAll = () => {
    setCommitError(null);
    const cleared = llmView ? 'kind:llm' : '';
    setDraft(cleared);
    setU({ filter: cleared, trace: '', page: '' });
  };

  /** 换聚合函数：离开 count 时把 having 一起清掉（界面上看不见的值不许继续生效）。 */
  const changeAgg = (next: string) => {
    setU(next === 'count' ? { agg: next } : { agg: next, having: '' });
    setRunTick(t => t + 1);
  };

  /** having 回车生效：非法写法就地报错、不写 URL、不发请求。 */
  const commitHaving = () => {
    const next = parseTraceHaving(havingDraft);
    if (!next.ok) return; // 错误已由 havingDraftParsed 渲染在聚合栏里
    setU({ having: next.text });
    setRunTick(t => t + 1);
  };

  const emptyAction = chips.length ? '清除筛选' : pinned ? '跟随顶栏时间窗' : '扩大到过去 24 小时';
  const onEmptyAction = () => {
    if (chips.length) clearAll();
    else if (pinned) setU({ from: '', to: '', page: '' });
    else setGwin('24h');
  };

  // `/` 聚焦查询条（与日志页同一个键）；输入框里不抢键。
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = !!el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
      if (e.key === '/' && !typing) {
        e.preventDefault();
        inputRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const hitCount = chartMode ? countSum : rowsTotal;
  const hitSource = chartMode ? '按时间序列各桶合计' : '按当前筛选实时统计';

  let body: ReactNode;
  if (!parsed.ok) {
    body = (
      <TraceEmpty
        title="过滤表达式无效，未执行查询"
        desc={parsed.error}
        actionLabel="清空筛选"
        onAction={clearAll}
        testId="traces-invalid-filter"
      />
    );
  } else if (!dataReady) {
    body = slow ? <TraceSkeleton rows={8} /> : resultError ? <TraceErrorBlock failure={resultError} onRetry={() => setRunTick(t => t + 1)} /> : <div className="flex-1" />;
  } else if (chartMode) {
    body =
      countSeries.length === 0 ? (
        <TraceEmpty
          title="这个时间范围内没有链路"
          desc="分组时间序列每个桶都是 0。可以清除筛选或放宽时间范围。"
          actionLabel={emptyAction}
          onAction={onEmptyAction}
        />
      ) : (
        <TraceTimeseriesView
          llm={llmView}
          group={group}
          onGroupChange={g => setU({ group: g })}
          step={step}
          onStepChange={s => {
            // 选回自适应步长时清掉 URL 参数（默认值不进 URL，链接保持短）
            setU({ step: s === stepFor(range.to - range.from) ? '' : s });
          }}
          p95={p95Series}
          count={countSeries}
          countSum={countSum}
          scalar={scalar}
          from={range.from}
          to={range.to}
          stepMs={countQ.data?.type === 'series' ? countQ.data.stats.stepMs ?? 0 : 0}
          onDrill={(from, to) => setU({ from: String(from), to: String(to), page: '' })}
        />
      );
  } else if (rows.length === 0) {
    body = (
      <TraceEmpty
        title={chips.length ? '没有匹配的链路' : '这个时间范围内没有链路'}
        desc="可以清除筛选、跟随顶栏时间窗，或扩大到过去 24 小时后再试。"
        actionLabel={emptyAction}
        onAction={onEmptyAction}
      />
    );
  } else if (panel === 'table') {
    // 聚合栏挂在明细表容器之外：TraceTableView 的容器（traces-table）里第一个 button 是
    // 列选择器，界面与既有检查都按这个位置点它，不让新控件插到它前面。
    body = (
      <div className="flex min-h-0 flex-1 flex-col">
        <TraceAggPanel
          agg={u.agg}
          onAggChange={changeAgg}
          havingDraft={havingDraft}
          onHavingDraftChange={setHavingDraft}
          onHavingCommit={commitHaving}
          havingError={havingDraftParsed.ok ? null : havingDraftParsed.error}
          havingApplied={!!havingApplied}
          havingText={u.having}
          series={aggSeries}
          unfilteredGroups={aggAllGroups}
          dataReady={aggQ.data !== null}
          loading={aggQ.loading}
          error={aggReady ? aggQ.error : null}
        />
        {selected.size > 0 ? (
          <div className="flex items-center gap-2 border-b border-line bg-surface-2 px-4 py-1.5 text-note" data-testid="traces-bulk">
            <span>已选 <strong>{selected.size}</strong> 条</span>
            <button className="btn btn-primary h-[24px] px-2" data-testid="traces-bulk-enqueue" onClick={enqueueSelected}>加入标注队列</button>
            {/* 批量动作（B1）：删除 / 导出 CSV。走 /api/v1/batch 的异步任务，失败原因就地显示。 */}
            <BatchTools
              selected={selected}
              onDeleted={() => { setSelected(new Set()); setRunTick(t => t + 1); }}
            />
            <button className="btn btn-ghost h-[24px] px-2" onClick={() => setSelected(new Set())}>取消选择</button>
            <span className="ml-auto text-t3">只对当前页勾选生效；条件变化会清空选择</span>
          </div>
        ) : null}
        <TraceTableView
          rows={rows}
          visible={visibleCols}
          onToggleColumn={toggleColumn}
          sort={sortKey}
          dir={dir}
          onSortChange={key => setU({ sort: key, dir: key === sortKey && dir === 'desc' ? 'asc' : 'desc', page: '' })}
          onOpen={openTrace}
          onPeek={r => setPeekId(r.trace_id)}
          selected={selected}
          onToggleSelect={toggleSelect}
          onToggleSelectAll={toggleSelectAll}
          llm={llmView}
        />
      </div>
    );
  } else if (panel === 'trace') {
    body = <TraceTraceView rows={rows} total={rowsTotal} onOpen={openTrace} />;
  } else {
    body = <TraceListView rows={rows} onOpen={openTrace} />;
  }

  return (
    <div className="sg-page flex h-full min-h-0 flex-col bg-page text-t1">
      {/* 标题行：所有元素 nowrap + shrink-0，右侧说明在窄屏隐藏。
          不加这些时 1100px 宽会把「链路」两个字挤成竖排（每个字一行）。 */}
      <header className="sg-toolbar flex h-12 shrink-0 items-center gap-2 overflow-hidden border-b border-line bg-surface px-4">
        <h1 className="sg-title m-0 shrink-0 whitespace-nowrap font-sans text-[20px] font-semibold tracking-tight text-t1">链路</h1>
        {llmView ? (
          <>
            <Badge variant="muted" className="shrink-0 whitespace-nowrap" data-testid="traces-llm-view">LLM 视图</Badge>
            <Link to="/llm/apps" className="sg-link shrink-0 whitespace-nowrap text-note" data-testid="traces-back-llm">← 回 LLM 服务</Link>
          </>
        ) : null}
        <button type="button" className="btn h-7 shrink-0 px-2" data-testid="traces-cancel" disabled={!anyLoading}
          onClick={cancelQueries} title="取消当前查询（保留上一次结果）">取消查询</button>
        <div role="tablist" aria-label="链路视图" className="ml-3 flex shrink-0 items-center gap-1">
          {TRACE_PANELS.map(item => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={panel === item.id}
              data-testid={`traces-panel-${item.id}`}
              title={item.hint}
              onClick={() => {
                setPeekId(null);
                setU({ panel: item.id, page: '' });
              }}
              className={'sg-tab transition-colors ' + (panel === item.id ? 'on font-semibold' : '')}
            >
              {item.label}
            </button>
          ))}
        </div>
      </header>

      <TraceQueryBar
        draft={draft}
        parseError={parseError}
        serverError={badRequest}
        onDraftChange={v => {
          setDraft(v);
          setCommitError(null);
        }}
        onCommit={submit}
        chips={chips}
        chipsEditable={chipsEditable}
        onChipsChange={applyChips}
        onQuickFilter={quickToggle}
        scope={asScope(u.scope)}
        onScopeChange={next => setU({ scope: next, page: '' })}
        valueSuggestions={suggestions}
        rangeLabel={pinned ? absLabel(`${pinned.from}~${pinned.to}`) : winLabel(gwin)}
        rangeDetail={`${range.from} → ${range.to}（${pinned ? 'URL 固定的绝对区间' : '跟随顶栏 ' + gwin}）`}
        pinned={!!pinned}
        onClearPin={() => setU({ from: '', to: '', page: '' })}
        loading={loading}
        onRefresh={() => setRunTick(t => t + 1)}
        live={live}
        liveDisabled={!liveAllowed}
        onLiveChange={next => setU({ live: next ? '1' : '' })}
        inputRef={inputRef}
      />

      {anyCancelled ? (
        <div className="flex items-center gap-2 border-b border-line bg-surface-2 px-4 py-1 text-note text-t3" data-testid="traces-cancelled">
          <span>已取消当前查询（保留上一次成功结果）</span>
          <button type="button" className="btn h-[24px] px-2" data-testid="traces-rerun" onClick={() => setRunTick(t => t + 1)}>重新运行</button>
        </div>
      ) : null}
      {parsed.ok && !parsed.represented && filterText ? (
        <div className="flex items-center gap-2 border-b border-line bg-surface-2 px-4 py-1 text-note text-t3">
          <span>
            这个表达式含 chips 表示不了的部分（否定 / OR / 比较符 / 全文词），chips 只展示不接管编辑；改成
            <span className="font-mono"> field:value </span>
            后即可点 chip 增删。
          </span>
        </div>
      ) : null}

      {dataReady && resultError ? <TraceErrorBanner failure={resultError} onRetry={() => setRunTick(t => t + 1)} /> : null}

      <div className="sg-split flex min-h-0 flex-1">
        <FacetsSidePanel
          from={range.from}
          to={range.to}
          filter={effectiveFilter}
          runTick={refreshTick}
          interactive={chipsEditable}
          chips={chips}
          onToggleValue={toggleFacetValue}
          emptyActionLabel={emptyAction}
          onEmptyAction={onEmptyAction}
          collapsed={facetsCollapsed}
          onToggleCollapsed={() => {
            const next = !facetsCollapsed;
            persistFacetsCollapsed(next);
            setFacetsPref(next);
            setU({ facets: next ? '0' : '1' });
          }}
          // 接口不可用时自动收起只写 URL（不落 localStorage），否则会把日志页的偏好一起改掉。
          onAutoCollapse={() => setU({ facets: '0' })}
          signal="traces"
          fields={TRACE_FACET_FIELDS}
          fieldLabel={name => (TRACE_FACET_LABEL as Record<string, string>)[name] ?? name}
          formatValue={(name, value) => name === 'namespace' ? (value ? namespaceName(value) : '未设置') : value}
          title="分类统计"
        />

        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          <div className="sg-panel-h flex h-9 shrink-0 items-center gap-3 border-b border-line bg-surface px-4">
            {!dataReady && loading ? (
              <span className="text-note text-t2">本次查询命中 计算中…</span>
            ) : (
              <TraceHitCount n={hitCount} source={hitSource} />
            )}


            <span className="ml-auto flex items-center gap-2 text-note text-t3">
              {loading ? <span>查询中…</span> : null}
            </span>
          </div>

          {body}
          {parsed.ok && dataReady && !chartMode && rowsTotal > 0 ? (
            <div className="shrink-0 border-t border-line">
              <PaginationBar
                total={rowsTotal} page={rawPage} pageSize={rawSize} loading={rowsQ.loading}
                note={rawPage > 1 ? '翻页已固定时间窗，回第 1 页恢复实时范围' : undefined}
                testId="traces-pager"
                onPageChange={p => setU({ page: p > 1 ? String(p) : '' })}
                onPageSizeChange={n => setU({ size: String(n), page: '' })}
              />
            </div>
          ) : null}
        </div>
      </div>
      <TracePeek
        traceId={peekId}
        data={peekData}
        loading={peekLoading}
        error={peekErr}
        scores={peekScores}
        llm={llmView}
        onClose={() => setPeekId(null)}
        onEnqueue={enqueueOne}
        onOpenFull={id => {
          setPeekId(null);
          const row = rows.find(r => r.trace_id === id);
          if (row) openTrace(row); else nav(traceDetailPath(profile, id));
        }}
      />
    </div>
  );
}
