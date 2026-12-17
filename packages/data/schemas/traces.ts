// 链路契约：直接对应 server/internal/model/model.go 的 JSON tag 与
// server/internal/api/handlers.go 里 handleTraces / handleTraceDetail / handleSpans /
// handleTraceDistribution 的返回体。字段名保持 snake_case，与后端一致。
import { z } from 'zod';
import { attributesSchema, listOf } from './common';

/** model.SpanKind。 */
export const spanKindSchema = z.enum(['agent', 'llm', 'tool', 'retriever', 'embedding', 'chain', 'other']);
export type SpanKind = z.infer<typeof spanKindSchema>;

/** model.Status（OTLP status code）。 */
export const traceStatusSchema = z.enum(['ok', 'error', 'unset']);
export type TraceStatus = z.infer<typeof traceStatusSchema>;

/** model.Event：span event（重试、工具输出、异常）。attributes 是 omitempty。 */
export const spanEventSchema = z.object({
  name: z.string(),
  time_ms: z.number(),
  attributes: attributesSchema.optional(),
});
export type SpanEvent = z.infer<typeof spanEventSchema>;

/** model.Span。除 attributes/events/ingested_ms 外后端都会输出（含零值）。 */
export const spanSchema = z.object({
  tenant: z.string(),
  env: z.string(),
  namespace: z.string(),
  trace_id: z.string(),
  span_id: z.string(),
  parent_span_id: z.string(),
  session_id: z.string(),
  user_id: z.string(),
  service: z.string(),
  agent: z.string(),
  /** ml_app：一个应用可跨多个 service。 */
  app: z.string(),
  name: z.string(),
  kind: spanKindSchema,
  start_ms: z.number(),
  end_ms: z.number(),
  duration_ms: z.number(),
  status: traceStatusSchema,
  error_type: z.string(),
  error_msg: z.string(),
  gen_ai_system: z.string(),
  model: z.string(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cost_usd: z.number(),
  finish_reason: z.string(),
  tool_name: z.string(),
  prompt_name: z.string(),
  prompt_version: z.string(),
  retry_count: z.number(),
  cache_hit: z.boolean(),
  attributes: attributesSchema.optional(),
  input_preview: z.string(),
  output_preview: z.string(),
  events: listOf(spanEventSchema).optional(),
  ingested_ms: z.number().optional(),
});
export type Span = z.infer<typeof spanSchema>;

/**
 * model.TraceSummary：链路列表的一行（trace 口径）。
 * models/tools 在聚合未落定时是 nil → JSON null，listOf 归一成 []。
 */
export const traceSummarySchema = z.object({
  tenant: z.string(),
  env: z.string(),
  namespace: z.string(),
  trace_id: z.string(),
  service: z.string(),
  agent: z.string(),
  agent_id: z.string(),
  agent_type: z.string(),
  app: z.string(),
  name: z.string(),
  session_id: z.string(),
  user_id: z.string(),
  start_ms: z.number(),
  end_ms: z.number(),
  duration_ms: z.number(),
  span_count: z.number(),
  error_count: z.number(),
  input_tokens: z.number(),
  output_tokens: z.number(),
  cost_usd: z.number(),
  status: traceStatusSchema,
  models: listOf(z.string()),
  tools: listOf(z.string()),
  /** 仅 ?preview=1 时后端才查这两列（omitempty）。 */
  preview_in: z.string().optional(),
  preview_out: z.string().optional(),
});
export type TraceSummary = z.infer<typeof traceSummarySchema>;

/** GET /api/v1/traces → {traces,total,limit,offset}。 */
export const tracesPageSchema = z.object({
  traces: listOf(traceSummarySchema),
  total: z.number(),
  limit: z.number(),
  offset: z.number(),
});
export type TracesPage = z.infer<typeof tracesPageSchema>;

/** GET /api/v1/spans → {spans,total}。 */
export const spansPageSchema = z.object({
  spans: listOf(spanSchema),
  total: z.number(),
});
export type SpansPage = z.infer<typeof spansPageSchema>;

/** model.TraceDetail：summary + 全部 span + 派生聚合（model.ComputeTraceDetail）。 */
export const traceDetailSchema = z.object({
  summary: traceSummarySchema,
  spans: listOf(spanSchema),
  critical_path_ms: z.number(),
  /** span_id → 自身耗时（毫秒）。 */
  self_time_ms: z.record(z.string(), z.number()),
  /** 自身耗时最大的 span_id；空字符串表示没有。 */
  bottleneck: z.string(),
});
export type TraceDetail = z.infer<typeof traceDetailSchema>;

/** store.HistBucket：链路时长直方图的一桶（对数刻度）。 */
export const histBucketSchema = z.object({
  from_ms: z.number(),
  to_ms: z.number(),
  count: z.number(),
  errors: z.number(),
});
export type HistBucket = z.infer<typeof histBucketSchema>;

/** GET /api/v1/traces/distribution → {buckets}。 */
export const traceDistributionSchema = z.object({
  buckets: listOf(histBucketSchema),
});
export type TraceDistribution = z.infer<typeof traceDistributionSchema>;
