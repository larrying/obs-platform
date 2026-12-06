// 日志契约。
//
// 后端当前没有“查日志”的端点：/v1/logs 只做 OTLP 接入，且 logs/metrics 信号明确返回 501
// （server/internal/api/otlp.go:93、api/openapi.yaml:3312）。日志探索页今天用的是前端
// 自己的数据源，行契约就是 src/types.ts 的 LogRow。这里把它固化成 zod 契约：
// 后端将来提供查询接口时只换实现（把行映射到这个形状），页面与字段名不动。
import { z } from 'zod';

export const logLevelSchema = z.enum(['INFO', 'WARN', 'ERROR']);
export type LogLevel = z.infer<typeof logLevelSchema>;

/** 日志来源索引：doris / es（与页面「来源」列一致）。 */
export const logSourceSchema = z.enum(['doris', 'es']);
export type LogSource = z.infer<typeof logSourceSchema>;

export const logRowSchema = z.object({
  id: z.string(),
  /** 毫秒时间戳。 */
  ts: z.number(),
  level: logLevelSchema,
  service: z.string(),
  pod: z.string(),
  /** 关联链路；空字符串表示这条日志没带 trace。 */
  traceId: z.string(),
  body: z.string(),
  source: logSourceSchema,
});
export type LogRow = z.infer<typeof logRowSchema>;
