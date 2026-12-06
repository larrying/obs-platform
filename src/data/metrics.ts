// 指标页数据层：目录 / 单指标元数据 / 统一查询入口的 metrics 分支。
//
// 本平台不存指标：目录与序列都来自公司已有采集系统（Prometheus 协议），我们只查询。
// 因此这里的每个数字都必须是接口原样返回的，页面不得自己生成序列——
// series.length（序列条数）与图例统计（avg/min/max/last）都从接口返回的 points 现算，
// 下面导出的是纯函数，脚本可以用同一份 JSON 复算出同样的数字。
import { apiFetch, ApiError } from '@obs/data';

/** GET /api/v1/metrics/catalog 的一条：type 是 Prometheus 的 counter|gauge|histogram 等。 */
export interface MetricCatalogEntry {
  name: string;
  type: string;
  help: string;
  unit: string;
}

export interface MetricsCatalog {
  metrics: MetricCatalogEntry[];
  /** 数据源标识（catalog 只对 Prometheus 协议开放，正常是 'prometheus'）。 */
  source: string;
  /** 大集群指标名上万个，后端会截断目录；截断时页面必须提示「用搜索缩小」。 */
  truncated: boolean;
}

export interface MetricLabel {
  name: string;
  values: string[];
}

/** GET /api/v1/metrics/{name}/metadata：详情抽屉与「分组 by」下拉的唯一来源。 */
export interface MetricMetadata {
  name: string;
  type: string;
  help: string;
  unit: string;
  labels: MetricLabel[];
}

export interface MetricsStats {
  /** 指标没有「扫描行数」，后端用点数代替（metricSeriesPoints 计的是 points 总数）。 */
  rowsScanned: number;
  durationMs: number;
  stepMs: number;
}

/** 一条序列：points 是 [时间戳 ms, 值] 的二元数组（后端定的紧凑格式）。 */
export interface MetricQuerySeries {
  labels: Record<string, string>;
  points: [number, number][];
}

export type MetricsQueryResult =
  | { type: 'series'; series: MetricQuerySeries[]; stats: MetricsStats }
  | { type: 'scalar'; value: number; stats: MetricsStats };

export interface MetricsQueryParams {
  from: number;
  to: number;
  /** PromQL 表达式（原样进 filter 字段）。 */
  expr: string;
  /** "60s" / "5m"；服务端要求 series 必须带 step。 */
  step: string;
}

interface RawQueryResponse {
  type?: string;
  value?: number;
  series?: MetricQuerySeries[] | null;
  stats?: Partial<MetricsStats>;
}

function normStats(raw: Partial<MetricsStats> | undefined): MetricsStats {
  return {
    rowsScanned: raw?.rowsScanned ?? 0,
    durationMs: raw?.durationMs ?? 0,
    stepMs: raw?.stepMs ?? 0,
  };
}

/** GET /api/v1/metrics/catalog —— 指标目录（名称/类型/说明/单位）。 */
export async function fetchMetricsCatalog(signal?: AbortSignal): Promise<MetricsCatalog> {
  const raw = await apiFetch<{
    metrics?: MetricCatalogEntry[] | null;
    source?: string;
    truncated?: boolean;
  }>('/api/v1/metrics/catalog', { signal, timeoutMs: 15_000 });
  return {
    metrics: raw.metrics ?? [],
    source: raw.source || 'prometheus',
    truncated: raw.truncated === true,
  };
}

/** GET /api/v1/metrics/{name}/metadata —— 单个指标的类型/说明/单位与标签取值。 */
export async function fetchMetricMetadata(name: string, signal?: AbortSignal): Promise<MetricMetadata> {
  const raw = await apiFetch<Partial<MetricMetadata>>(
    `/api/v1/metrics/${encodeURIComponent(name)}/metadata`,
    { signal, timeoutMs: 15_000 },
  );
  return {
    name: raw.name || name,
    type: raw.type || '',
    help: raw.help || '',
    unit: raw.unit || '',
    labels: (raw.labels ?? []).map(l => ({ name: l.name, values: l.values ?? [] })),
  };
}

/**
 * POST /api/v1/query（signal=metrics）—— range 查询，返回接口给的全部序列。
 * 只发 series：指标没有「原始行」，单值也不是页面需要的（图例 last 直接取每条序列最后一个点）。
 */
export async function queryMetrics(p: MetricsQueryParams, signal?: AbortSignal): Promise<MetricsQueryResult> {
  const raw = await apiFetch<RawQueryResponse>('/api/v1/query', {
    method: 'POST',
    body: {
      signal: 'metrics',
      from: p.from,
      to: p.to,
      filter: p.expr,
      step: p.step,
      requestType: 'series',
    },
    signal,
    timeoutMs: 20_000,
  });
  const stats = normStats(raw.stats);
  switch (raw.type) {
    case 'series':
      return {
        type: 'series',
        series: (raw.series ?? []).map(s => ({
          labels: s.labels ?? {},
          points: (s.points ?? []).map(pt => [Number(pt[0]), Number(pt[1])] as [number, number]),
        })),
        stats,
      };
    case 'scalar':
      return { type: 'scalar', value: raw.value ?? 0, stats };
    default:
      // 当作空结果会让页面看起来「查询成功但没数据」，必须显式失败。
      throw new ApiError(0, `未知的查询响应类型：${String(raw.type)}`);
  }
}

// ---------------------------------------------------------------------------
// 表达式生成（聚合 / 分组 / 步长）
// ---------------------------------------------------------------------------

export const AGGREGATIONS = ['avg', 'max', 'min', 'sum', 'p95'] as const;
export type Aggregation = (typeof AGGREGATIONS)[number];

/** probe 窗口：counter 用 rate() 才有意义，p95 用 _bucket 的 rate 再算分位。 */
export const RATE_WINDOW = '5m';

/**
 * 生成 PromQL。语义按指标类型分三档，生成结果会写进可编辑的表达式框，
 * 用户随时能看清「页面替你写了什么」：
 *   - counter  → rate(metric[5m])（原始计数器是单调递增的，直接画没有意义）
 *   - p95      → histogram_quantile(0.95, sum by (le, …) (rate(metric_bucket[5m])))
 *   - 其余     → agg by (group) (metric)
 */
export function buildExpression(o: {
  metric: string;
  type?: string;
  agg: Aggregation;
  group?: string;
}): string {
  const group = (o.group ?? '').trim();
  const by = (extra: string[] = []): string => {
    const dims = [...extra, ...(group ? [group] : [])];
    return dims.length ? ` by (${dims.join(', ')})` : '';
  };
  if (o.agg === 'p95') {
    return `histogram_quantile(0.95, sum${by(['le'])} (rate(${o.metric}_bucket[${RATE_WINDOW}])))`;
  }
  if (o.type === 'counter') {
    return `${o.agg}${by()} (rate(${o.metric}[${RATE_WINDOW}]))`;
  }
  return `${o.agg}${by()} (${o.metric})`;
}

/** 步长下拉：auto 按时间跨度自适应，其余是固定值。 */
export const STEP_OPTIONS: { value: string; label: string }[] = [
  { value: 'auto', label: '自动' },
  { value: '30s', label: '30 秒' },
  { value: '60s', label: '1 分钟' },
  { value: '5m', label: '5 分钟' },
  { value: '15m', label: '15 分钟' },
  { value: '1h', label: '1 小时' },
];

/** 自动步长：6h 用 60s、24h 用 5m，避免 7 天窗口变成几千根 1px 细线。 */
export function stepForSpan(spanMs: number): string {
  if (spanMs <= 3600_000) return '30s';
  if (spanMs <= 6 * 3600_000) return '60s';
  if (spanMs <= 24 * 3600_000) return '5m';
  if (spanMs <= 7 * 86400_000) return '15m';
  return '1h';
}

/** 步长文案（"60s" → "1 分钟"），用于状态行与图例说明。 */
export function stepLabel(step: string): string {
  return STEP_OPTIONS.find(o => o.value === step)?.label ?? step;
}

// ---------------------------------------------------------------------------
// 序列展示与统计（纯函数：脚本拿接口 JSON 能复算出同样的数字）
// ---------------------------------------------------------------------------

/**
 * 序列显示名：`metric {service=api, job=x}`。
 * 后端（metrics/prometheus.go:decodeSeries）会把 `__name__` 从 labels 里去掉——指标名不是
 * 维度，语义已经写在表达式里；所以名字由调用方把「当前指标」传进来补上。
 * 标签按 key 排序：Prometheus 返回的 map 顺序不固定，不排序图例每刷新一次就换排列。
 */
export function seriesName(labels: Record<string, string>, metricName = ''): string {
  const base = metricName || labels.__name__ || '';
  const parts = Object.entries(labels)
    .filter(([k]) => k !== '__name__')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`);
  if (!parts.length) return base || 'series';
  return `${base ? base + ' ' : ''}{${parts.join(', ')}}`;
}

/** Prometheus 的标签值可能带引号/空格；这里只做展示，不参与过滤语义。 */
export function seriesLabelMap(labels: Record<string, string>): { name: string; value: string }[] {
  return Object.entries(labels)
    .filter(([k]) => k !== '__name__')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => ({ name, value }));
}

export function seriesValues(points: [number, number][]): number[] {
  return points.map(([, v]) => v).filter(v => Number.isFinite(v));
}

export interface SeriesStats {
  count: number;
  avg: number;
  min: number;
  max: number;
  last: number;
}

/** 图例统计：avg/min/max/last 全部由接口 points 现算（点数为 0 时返回 null）。 */
export function seriesStats(points: [number, number][] | number[]): SeriesStats | null {
  const vals = (typeof points[0] === 'number' ? (points as number[]) : seriesValues(points as [number, number][]));
  if (!vals.length) return null;
  let sum = 0;
  let min = vals[0];
  let max = vals[0];
  for (const v of vals) {
    sum += v;
    if (v < min) min = v;
    if (v > max) max = v;
  }
  return { count: vals.length, avg: sum / vals.length, min, max, last: vals[vals.length - 1] };
}

/**
 * 数值展示：量级决定小数位，保证图例里同一列不会一会儿 0.0123 一会儿 1.23e-5。
 * 精确值另外用 data-value 输出（脚本核对时按原始浮点比，不按这个字符串）。
 */
export function formatMetricValue(v: number): string {
  if (!Number.isFinite(v)) return '—';
  const a = Math.abs(v);
  if (a === 0) return '0';
  if (a >= 1000) return v.toFixed(0);
  if (a >= 100) return v.toFixed(1);
  if (a >= 1) return v.toFixed(2);
  if (a >= 0.01) return v.toFixed(4);
  return v.toExponential(2);
}
