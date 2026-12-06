// 链路取数：一律 POST /api/v1/query {signal:'traces'}（契约见 server/internal/api/query_traces.go）。
//
// 为什么不继续用 GET /api/v1/traces：那个接口只回一页明细，图表/KPI 还得另找端点；
// signal=traces 把 rows / series / scalar 三种形状统一到同一个信封里，而且三者对同一个
// filter 的解释完全一致——所以页面上的「命中 N 条」在三个视图里是同一个数（rows 的 total、
// 分桶之和、scalar 的 value），不需要前端自己加。
//
// 命中数一律原样取接口字段（traceHitCount），前端不做任何求和/估算。
import { useEffect, useState } from 'react';
import { apiFetch } from '@obs/data';
import { SKELETON_DELAY_MS, toApiFailure, type ApiFailure } from '../logs/useLogQuery';

/** 一条链路（字段与 model.TraceSummary 一致；只列页面真正用到的）。 */
export interface TraceRow {
  tenant: string;
  env: string;
  system: string;
  trace_id: string;
  service: string;
  agent: string;
  app: string;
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

/** 聚合函数：后端 traces 只支持这三个（traceAggCount / traceAggP95 / traceAggErrorRate）。 */
export type TraceAgg = 'count' | 'p95' | 'error_rate';

/** 服务端排序支持按列（query_traces.go:traceFilter 的白名单：超出会 400）。 */
export const TRACE_SORT_KEYS = ['start_ms', 'duration_ms', 'cost_usd', 'span_count'] as const;
export type TraceSortKey = (typeof TRACE_SORT_KEYS)[number];

/** 统一查询里 traces 一次最多回 500 行（traceRowsMaxLimit），且契约没有 offset。 */
export const TRACE_ROWS_MAX = 500;

export interface TraceQueryParams {
  from: number;
  to: number;
  filter: string;
  requestType: TraceRequestType;
  groupBy?: string[];
  agg?: TraceAgg;
  /** "60s" / "5m"；series 必填。 */
  step?: string;
  limit?: number;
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
  }

  const raw = await apiFetch<RawTracesResponse>('/api/v1/query', {
    method: 'POST',
    body,
    signal,
    timeoutMs: 30_000,
  });
  const stats = statsOf(raw);
  switch (raw.type) {
    case 'rows':
      return { type: 'rows', rows: raw.rows ?? [], total: raw.total ?? 0, stats };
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
}

/**
 * 一次链路查询。params=null 表示「本次不发请求」：表达式非法时保留上一次的成功结果，
 * 不为一个必然失败的请求把结果区清空（P1）。
 */
export function useTraceQuery(params: TraceQueryParams | null, runTick: number): TraceQueryState {
  const [state, setState] = useState<TraceQueryState>({ data: null, loading: params !== null, slow: false, error: null });
  // params 是每次渲染新建的对象，用字符串做依赖身份，否则会无限重取。
  const key = params
    ? [
        params.requestType,
        params.from,
        params.to,
        params.filter,
        params.step ?? '',
        params.limit ?? 0,
        (params.groupBy ?? []).join(','),
        params.agg ?? '',
        params.sort ?? '',
        params.dir ?? '',
      ].join('|')
    : '';

  useEffect(() => {
    if (!params) return;
    const ctrl = new AbortController();
    let alive = true;
    setState(s => ({ ...s, loading: true, error: null }));
    const slowTimer = setTimeout(() => {
      if (alive) setState(s => ({ ...s, slow: true }));
    }, SKELETON_DELAY_MS);
    queryTraces(params, ctrl.signal)
      .then(data => {
        if (!alive) return;
        setState({ data, loading: false, slow: false, error: null });
      })
      .catch(err => {
        if (!alive || (err as { name?: string })?.name === 'AbortError') return;
        setState(s => ({ data: s.data, loading: false, slow: false, error: toApiFailure(err) }));
      });
    return () => {
      alive = false;
      clearTimeout(slowTimer);
      ctrl.abort();
    };
    // key 已编码 params 的全部字段；runTick 用于「刷新 / 重试」强制重取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, runTick]);

  return state;
}

/** 时间序列里所有桶的求和：用来和 scalar.value 对账（不一致就在页面上标出来）。 */
export function traceSeriesSum(series: TraceSeries[]): number {
  let sum = 0;
  for (const s of series) for (const [, v] of s.points) sum += v;
  return sum;
}

/** 桶宽按时长自适应：1h 用 1m、6h 用 5m……7 天以上 6h（避免几千根 1px 细线）。 */
export function stepFor(spanMs: number): string {
  if (spanMs <= 3600_000) return '1m';
  if (spanMs <= 6 * 3600_000) return '5m';
  if (spanMs <= 24 * 3600_000) return '15m';
  if (spanMs <= 7 * 86400_000) return '1h';
  return '6h';
}

/** 顶栏「系统」作用域：URL 的 ?system= 是定义域，查询时折算成 DSL 里的 system: 条件。 */
export function withSystemScope(filter: string, system: string): string {
  if (!system) return filter;
  if (/(^|\s|\()-?system:/.test(filter)) return filter;
  const scope = `system:${/^[\w.\-*]+$/.test(system) ? system : `"${system.replace(/"/g, '')}"`}`;
  return filter ? `${scope} ${filter}` : scope;
}
