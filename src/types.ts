// 数据契约：所有页面只依赖这里的类型。
// 真实后端接入时，改的是 data.ts 的实现，不是页面。

// 链路来源：外部 APM、外部 OTel、本平台自采（local）
export type TraceSource = 'otel' | 'obs';
// 数据来源分两类：remote = 联邦查询外部系统，local = 本平台自己的存储
export type Origin = 'remote' | 'local';
export type LogIndex = 'obs';
export type SpanKind = 'entry' | 'db' | 'cache' | 'mq' | 'rpc' | 'internal' | 'llm' | 'tool' | 'agent' | 'chain' | 'retriever' | 'embedding';

export interface MetricPoint { ts: number; value: number }
export interface MetricSeries { name: string; points: MetricPoint[]; color?: string; axis?: 'left' | 'right'; dashed?: boolean; chart?: 'line' | 'bar' | 'area' }
export interface PromResult { series: MetricSeries[]; source: 'prometheus' }

export interface Span {
  spanId: string; parentSpanId: string; name: string; service: string;
  kind: SpanKind; start: number; duration: number; status: 'ok' | 'error';
  /** 后端原始状态（ok/error/unset）；瀑布统一把非 error 画成 ok，详情页需要区分 unset */
  statusRaw?: string;
  source: TraceSource; attrs: Record<string, string | number | boolean>;
  /** 后端并行归并后的自身耗时（可选） */
  self_ms?: number;
  /** 行内徽标：Token 与成本（瀑布里直接标在 span 名后面） */
  in_tok?: number; out_tok?: number; cost_usd?: number;
  /** OTLP span events（重试/缓存/异常） */
  events?: { name: string; ts_ms: number; attrs?: Record<string, string | number | boolean> }[];
}
export interface Trace {
  traceId: string; source: TraceSource; service: string; start: number;
  duration: number; status: 'ok' | 'error'; spans: Span[]; logCount: number;
  /** mock 找不到原始链路时的降级标记，UI 必须显式提示，不能假装是真的 */
  reconstructed?: boolean;
}

export interface LogRow {
  id: string; ts: number; level: 'INFO' | 'WARN' | 'ERROR';
  service: string; pod: string; traceId: string; body: string; index: LogIndex;
}

export interface LinkKeys { metric: string[]; trace: string[]; log: string[] }
export interface Service {
  name: string; domain: string; source: TraceSource; pods: string[];
  rps: number; err: number; p95: number; link: LinkKeys;
}

export interface SourceStatus {
  name: string; role: '指标' | '链路' | '日志'; mode: string;
  targets: number; latency: number; state: 'ok' | 'warn' | 'bad'; note: string;
}

export interface KpiSpec { k: string; name: string; base: number; amp: number; unit: string; bad?: number }
export interface CatalogSeries { k: string; name: string; base: number; amp: number; period: number; axis?: 'left' | 'right' }
export interface DomainCatalog {
  id: string; label: string; exporter: string; kpis: KpiSpec[];
  series: CatalogSeries[];
  table: { cols: { key: string; label: string }[]; rows: Record<string, string | number>[] };
}

export interface DataSource {
  services(): Service[];
  sources(): SourceStatus[];
  promQuery(key: string, fromMin: number): PromResult;
  catalog(id: string): DomainCatalog;
  traces(service: string, n?: number): Trace[];
  traceById(id: string): Trace;
  logs(q: { service?: string; text?: string; index?: LogIndex | 'all'; n?: number; fromMin?: number; traceId?: string }): LogRow[];
  logHistogram(fromMin: number): MetricPoint[];
}
