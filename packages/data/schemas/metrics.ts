// 指标契约：对应 server/internal/model/model.go 的 TimePoint / Overview / BreakdownRow，
// 以及 handleSeries / handleBreakdown / handleOverview 的包装形状。
import { z } from 'zod';
import { listOf } from './common';

/** model.TimePoint：时序的一桶。 */
export const timePointSchema = z.object({
  ts_ms: z.number(),
  count: z.number(),
  errors: z.number(),
  p50: z.number(),
  p95: z.number(),
  p99: z.number(),
  tokens: z.number(),
  cost_usd: z.number(),
});
export type TimePoint = z.infer<typeof timePointSchema>;

/** GET /api/v1/series → {series, step_ms}。scope=trace 时与 KPI 同口径。 */
export const seriesResponseSchema = z.object({
  series: listOf(timePointSchema),
  step_ms: z.number(),
});
export type SeriesResponse = z.infer<typeof seriesResponseSchema>;

/**
 * model.BreakdownRow：任意维度的聚合行（service/model/tool/kind/status...）。
 * avg_ms 只在 Analytics 里出现，但一直是零值输出；extra 是 omitempty。
 */
export const breakdownRowSchema = z.object({
  key: z.string(),
  count: z.number(),
  errors: z.number(),
  avg_ms: z.number(),
  p95: z.number(),
  tokens: z.number(),
  cost_usd: z.number(),
  share: z.number(),
  extra: z.string().optional(),
});
export type BreakdownRow = z.infer<typeof breakdownRowSchema>;

/** GET /api/v1/breakdown → {field, rows}（field 回显实际使用的维度）。 */
export const breakdownResponseSchema = z.object({
  field: z.string(),
  rows: listOf(breakdownRowSchema),
});
export type BreakdownResponse = z.infer<typeof breakdownResponseSchema>;

/**
 * model.Overview：落地页 KPI。errors 是失败链路数，span_errors 是失败 span 数——
 * 两者口径不同，不能相加。
 */
export const overviewSchema = z.object({
  from_ms: z.number(),
  to_ms: z.number(),
  traces: z.number(),
  spans: z.number(),
  sessions: z.number(),
  errors: z.number(),
  span_errors: z.number(),
  /** 百分比（0-100）。 */
  error_rate: z.number(),
  p50: z.number(),
  p95: z.number(),
  p99: z.number(),
  tokens: z.number(),
  cost_usd: z.number(),
  success_rate: z.number(),
  tool_success_rate: z.number(),
  avg_turns: z.number(),
  avg_cost: z.number(),
  cache_hit_rate: z.number(),
});
export type Overview = z.infer<typeof overviewSchema>;

/**
 * GET /api/v1/overview → buildOverview 的聚合体（见 server/internal/api/handlers.go:152）。
 * 用 looseObject：problems 等字段的契约归问题域维护，这里只声明落地页真正消费的部分。
 */
export const overviewResponseSchema = z.looseObject({
  overview: overviewSchema,
  series: listOf(timePointSchema),
  step_ms: z.number(),
  by_model: listOf(breakdownRowSchema),
  by_kind: listOf(breakdownRowSchema),
  by_tool: listOf(breakdownRowSchema),
  by_status: listOf(breakdownRowSchema),
});
export type OverviewResponse = z.infer<typeof overviewResponseSchema>;
