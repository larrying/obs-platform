// 链路取数：一律 POST /api/v1/query {signal:'traces'}（契约见 server/internal/api/query_traces.go）。
//
// 为什么不继续用 GET /api/v1/apm/traces：那个接口只回一页明细，图表/KPI 还得另找端点；
// signal=traces 把 rows / series / scalar 三种形状统一到同一个信封里，而且三者对同一个
// filter 的解释完全一致——所以页面上的「命中 N 条」在三个视图里是同一个数（rows 的 total、
// 分桶之和、scalar 的 value），不需要前端自己加。
//
// 命中数一律原样取接口字段（traceHitCount），前端不做任何求和/估算。
import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '@obs/data';
import { SKELETON_DELAY_MS, toApiFailure, type ApiFailure } from '../logs/useLogQuery';

/** 一条链路（字段与 model.TraceSummary 一致；只列页面真正用到的）。 */
export interface TraceRow {
  tenant: string;
  env: string;
  namespace: string;
  trace_id: string;
  service: string;
  agent: string;
  name: string;
  session_id: string;
  user_id: string;
  start_ms: number;
  end_ms: number;
  duration_ms: number;
  span_count: number;
  error_count: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  status: string;
  models?: string[] | null;
  preview_in?: string;
  preview_out?: string;
  /** 评分摘要（rows 响应顶层的 scores 映射按 trace_id 回填；没有评分就没有该字段） */
  score_avg?: number | null;
  score_n?: number | null;
  tools?: string[] | null;
}

export interface TraceSeries {
  labels: Record<string, string> | null;
  /** [桶起点 ms, 取值]：后端定的紧凑二元数组。 */
  points: [number, number][];
}

export interface TraceStats {
  rowsScanned: number;
  durationMs: number;
  stepMs?: number;
}

export type TraceQueryResult =
  | { type: 'rows'; rows: TraceRow[]; total: number; stats: TraceStats }
  | { type: 'series'; series: TraceSeries[]; stats: TraceStats }
  | { type: 'scalar'; value: number; stats: TraceStats };

export type TraceRequestType = 'rows' | 'series' | 'scalar';

/**
 * 聚合函数：与后端 traceAggNames 一致（query_traces.go）。顺序即聚合栏里的顺序。
 * 后端还支持 max，但页面没有「看一眼最大值」的场景，先不放进来。
 */
export const TRACE_AGG_FNS = ['count', 'p95', 'p99', 'avg', 'error_rate'] as const;
export type TraceAgg = (typeof TRACE_AGG_FNS)[number];

/** having 的比较运算符：后端 traceHavingOps 只认这四个。 */
export type TraceHavingOp = '>' | '>=' | '<' | '<=';

/** series 分组汇总值的过滤条件（series + groupBy 才有意义）。 */
export interface TraceHaving {
  op: TraceHavingOp;
  value: number;
}

export type TraceHavingParse =
  | { ok: true; having: TraceHaving | null; text: string }
  | { ok: false; error: string };

export const TRACE_HAVING_OPS: readonly TraceHavingOp[] = ['>', '>=', '<', '<='];

/** `> 3` / `>=10` / `<2.5`（空串 = 不过滤）。 */
const TRACE_HAVING_RE = /^(>=|<=|>|<)\s*(-?\d+(?:\.\d+)?)$/;

/**
 * 解析聚合栏的 having 输入。
 *
 * 前端先挡一道：后端只认 {op, value:number}，`> abc` 这种写法发过去要么 400、
 * 要么（更糟）被当成别的意思。所以非法写法就地报错、不发请求（与筛选表达式同一条规矩）。
 * 成功时 text 是写给 URL 的规范串（去掉空格，例如 `>3`）。
 */
export function parseTraceHaving(raw: string): TraceHavingParse {
  const text = raw.trim();
  if (!text) return { ok: true, having: null, text: '' };
  const m = TRACE_HAVING_RE.exec(text);
  if (!m) {
    return { ok: false, error: `having 要写成「比较符 + 数字」，例如 > 3 或 <=10（可用比较符：${TRACE_HAVING_OPS.join(' ')}）；收到「${raw.trim()}」` };
  }
  return { ok: true, having: { op: m[1] as TraceHavingOp, value: Number(m[2]) }, text: `${m[1]}${m[2]}` };
}

/** 服务端排序支持按列（query_traces.go:traceFilter 的白名单：超出会 400）。 */
export const TRACE_SORT_KEYS = ['start_ms', 'duration_ms', 'cost_usd', 'span_count'] as const;
export type TraceSortKey = (typeof TRACE_SORT_KEYS)[number];

/** 统一查询里 traces 一次最多回 500 行（traceRowsMaxLimit），rows 支持 offset 分页。 */
export const TRACE_ROWS_MAX = 500;

export interface TraceQueryParams {
  from: number;
  to: number;
  filter: string;
  requestType: TraceRequestType;
  groupBy?: string[];
  /**
   * 聚合函数名。页面只给 TRACE_AGG_FNS 里这几项，但 URL（?agg=）是用户可改的，
   * 所以这里不收窄类型：不认识的 fn 原样发出去，由后端 400 并把可用项列出来
   * （traceAggregation），页面就地显示 —— 前端静默替换成 count 才是最坏的做法。
   */
  agg?: string;
  /** 只对 series 生效：按分组整窗汇总值过滤（见 query_traces.go:traceHaving）。 */
  having?: TraceHaving | null;
  /** "60s" / "5m"；series 必填。 */
  step?: string;
  limit?: number;
  /** rows 的偏移（分页用，从 0 开始；后端限制 offset>=0）。 */
  offset?: number;
  sort?: TraceSortKey | null;
  dir?: 'asc' | 'desc';
}

interface RawTracesResponse {
  type?: string;
  value?: number;
  series?: TraceSeries[] | null;
  rows?: TraceRow[] | null;
  total?: number;
  stats?: Partial<TraceStats> | null;
}

function statsOf(raw: RawTracesResponse): TraceStats {
  return {
    rowsScanned: raw.stats?.rowsScanned ?? 0,
    durationMs: raw.stats?.durationMs ?? 0,
    stepMs: raw.stats?.stepMs,
  };
}

/** POST /api/v1/query, signal=traces。 */
export async function queryTraces(p: TraceQueryParams, signal?: AbortSignal): Promise<TraceQueryResult> {
  const body: Record<string, unknown> = {
    signal: 'traces',
    from: p.from,
    to: p.to,
    filter: p.filter,
    requestType: p.requestType,
  };
  if (p.requestType === 'rows') {
    body.limit = p.limit ?? TRACE_ROWS_MAX;
    if ((p.offset ?? 0) > 0) body.offset = p.offset;
    const sort = p.sort ?? 'start_ms';
    const dir = p.dir ?? 'desc';
    // 时间序沿用旧写法（order=asc|desc）：服务端默认就是 desc，所以只在升序时显式传。
    // 列排序是新契约（order=<列名>&dir=asc|desc，映射到 store.Filter.OrderBy）。
    if (sort === 'start_ms') {
      if (dir === 'asc') body.order = 'asc';
    } else {
      body.order = sort;
      body.dir = dir;
    }
  } else {
    body.groupBy = p.groupBy ?? [];
    if (p.agg) body.aggregations = [{ fn: p.agg }];
    if (p.requestType === 'series') body.step = p.step ?? '';
    // having 只有 series 接受；rows/scalar 上带 having 后端会 400（不是静默忽略）。
    if (p.requestType === 'series' && p.having) body.having = p.having;
  }

  const raw = await apiFetch<RawTracesResponse & { scores?: Record<string, { n: number; avg: number; passed: number }> }>('/api/v1/query', {
    method: 'POST',
    body,
    signal,
    timeoutMs: 30_000,
  });
  const stats = statsOf(raw);
  switch (raw.type) {
    case 'rows': {
      // 评分摘要按 trace_id 回填到行上：表格列直接读 score_avg/score_n，不再单发请求
      const scores = raw.scores ?? {};
      const rows = (raw.rows ?? []).map(r => {
        const sc = scores[r.trace_id];
        return sc ? { ...r, score_avg: sc.avg, score_n: sc.n } : { ...r, score_avg: null, score_n: null };
      });
      return { type: 'rows', rows, total: raw.total ?? 0, stats };
    }
    case 'series':
      return { type: 'series', series: raw.series ?? [], stats };
    case 'scalar':
      return { type: 'scalar', value: raw.value ?? 0, stats };
    default:
      // 静默当空结果 = 页面显示「查询成功但没数据」，比报错更难发现。
      throw new Error(`未知的查询响应类型：${String(raw.type)}`);
  }
}

export interface TraceQueryState {
  data: TraceQueryResult | null;
  loading: boolean;
  /** 已加载超过 800ms（只有这时才画骨架屏，P5）。 */
  slow: boolean;
  error: ApiFailure | null;
  cancelled?: boolean;
  cancel?: () => void;
}

/**
 * 一次链路查询。params=null 表示「本次不发请求」：表达式非法时保留上一次的成功结果，
 * 不为一个必然失败的请求把结果区清空（P1）。
 */
export function useTraceQuery(params: TraceQueryParams | null, runTick: number): TraceQueryState {
  const [state, setState] = useState<TraceQueryState>({ data: null, loading: params !== null, slow: false, error: null });
  const ctrlRef = useRef<AbortController | null>(null);
  // params 是每次渲染新建的对象，用字符串做依赖身份，否则会无限重取。
  const key = params
    ? [
        params.requestType,
        params.from,
        params.to,
        params.filter,
        params.step ?? '',
        params.limit ?? 0,
        params.offset ?? 0,
        (params.groupBy ?? []).join(','),
        params.agg ?? '',
        params.having ? `${params.having.op}${params.having.value}` : '',
        params.sort ?? '',
        params.dir ?? '',
      ].join('|')
    : '';

  useEffect(() => {
    if (!params) return;
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    let alive = true;
    setState(s => ({ ...s, loading: true, error: null, cancelled: false }));
    const slowTimer = setTimeout(() => {
      if (alive) setState(s => ({ ...s, slow: true }));
    }, SKELETON_DELAY_MS);
    queryTraces(params, ctrl.signal)
      .then(data => {
        if (!alive) return;
        setState({ data, loading: false, slow: false, error: null, cancelled: false });
      })
      .catch(err => {
        if (!alive || (err as { name?: string })?.name === 'AbortError') return;
        setState(s => ({ data: s.data, loading: false, slow: false, error: toApiFailure(err) }));
      });
    return () => {
      alive = false;
      clearTimeout(slowTimer);
      if (ctrlRef.current === ctrl) ctrlRef.current = null;
      ctrl.abort();
    };
    // key 已编码 params 的全部字段；runTick 用于「刷新 / 重试」强制重取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, runTick]);

  const cancel = useCallback(() => {
    ctrlRef.current?.abort();
    setState(s => ({ ...s, loading: false, slow: false, cancelled: true }));
  }, []);
  return { ...state, cancel };
}

/** 时间序列里所有桶的求和：用来和 scalar.value 对账（不一致就在页面上标出来）。 */
export function traceSeriesSum(series: TraceSeries[]): number {
  let sum = 0;
  for (const s of series) for (const [, v] of s.points) sum += v;
  return sum;
}

/**
 * 整窗一个桶的步长（聚合栏用）。
 *
 * 后端按 ceil((to-from)/step) 分桶（traceBucketCount），所以 step ≥ 窗口宽度时每个分组
 * 只有一个桶：桶里的值就是整窗聚合值。这样聚合表的「聚合值」与后端 having 比较的
 * 那个整窗汇总值（traceGroupsPassingHaving 合并的累加器）是同一个数——如果按 5m 分桶，
 * p99 的多个桶在页面上没办法合成一个数，表格里的值就会和 having 用的值对不上。
 */
export function singleBucketStep(spanMs: number): string {
  return `${Math.max(1, Math.ceil(spanMs / 3_600_000))}h`;
}

/** 桶宽按时长自适应：1h 用 1m、6h 用 5m……7 天以上 6h（避免几千根 1px 细线）。 */
export function stepFor(spanMs: number): string {
  if (spanMs <= 3600_000) return '1m';
  if (spanMs <= 6 * 3600_000) return '5m';
  if (spanMs <= 24 * 3600_000) return '15m';
  if (spanMs <= 7 * 86400_000) return '1h';
  return '6h';
}

/** 顶栏「命名空间」作用域：URL 的 ?namespace= 是定义域，查询时折算成 DSL 里的 namespace: 条件。 */
export function withNamespaceScope(filter: string, namespace: string): string {
  if (!namespace) return filter;
  if (/(^|\s|\()-?namespace:/.test(filter)) return filter;
  const scope = `namespace:${/^[\w.\-*]+$/.test(namespace) ? namespace : `"${namespace.replace(/"/g, '')}"`}`;
  return filter ? `${scope} ${filter}` : scope;
}
