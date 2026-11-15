// 数据契约：所有页面只依赖这里的类型。
// 真实后端接入时，改的是 data.ts 的实现，不是页面。

// agentobs 迁入后它的数据以 'agentobs' 身份存在，和 SW/OTel 并列但独立打标，
// 避免历史数据与未来 OTel 数据混淆（迁移方案见 docs/migration-from-agentobs.md）
export type TraceSource = 'skywalking' | 'otel' | 'agentobs';
// 数据来源分两类：remote = 联邦查询别人（prom/sw/doris/es），local = 我们自己的存储。
// agentobs 迁入 = 第一个 local 源，所以接口现在就要能表达它。
export type Origin = 'remote' | 'local';
export type LogIndex = 'doris' | 'es';
export type SpanKind = 'entry' | 'db' | 'cache' | 'mq' | 'rpc' | 'internal' | 'llm' | 'tool' | 'agent' | 'chain';

export interface MetricPoint { ts: number; value: number }
export interface MetricSeries { name: string; points: MetricPoint[]; color?: string; axis?: 'left' | 'right'; dashed?: boolean; chart?: 'line' | 'bar' }
export interface PromResult { series: MetricSeries[]; source: 'prometheus' }

export interface Span {
  spanId: string; parentSpanId: string; name: string; service: string;
  kind: SpanKind; start: number; duration: number; status: 'ok' | 'error';
  source: TraceSource; attrs: Record<string, string | number | boolean>;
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
