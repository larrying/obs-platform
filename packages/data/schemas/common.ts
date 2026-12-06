// 公共契约：错误体、属性、分面、列表归一。
// 字段名与 server 的 JSON tag 一一对应（snake_case），前后端用同一个词，出错时不用在两层之间翻译。
import { z } from 'zod';

/**
 * Go 的 map[string]any（span.attributes / span event.attributes）序列化后可以是任意嵌套结构，
 * 因此值类型保持 unknown —— 不能假装只有标量，否则 OTLP 里合法的事件属性会校验失败。
 */
export const attributesSchema = z.record(z.string(), z.unknown());
export type Attributes = z.infer<typeof attributesSchema>;

/**
 * 错误体：server 的 writeErr 统一写 {"error":"..."}（server/internal/api/api.go:714），
 * 网关层还可能给 {"error":{"message":...}} 或 {"message":...}，三种都收。
 */
export const errorBodySchema = z.looseObject({
  error: z.union([z.string(), z.looseObject({ message: z.string() })]).optional(),
  message: z.string().optional(),
});
export type ErrorBody = z.infer<typeof errorBodySchema>;

/**
 * Go 的 nil slice 序列化成 null，契约语义是“空列表”。
 * 统一归一成 []：调用方拿到的永远是数组，不用在每个页面写 `?? []`。
 */
export function listOf<T extends z.ZodType>(item: T) {
  return z
    .array(item)
    .nullish()
    .transform(v => v ?? []);
}

/** 分面值（GET /api/v1/facets → store.FacetItem）。rate 是百分比，outlier 用于 OUTLIERS 区。 */
export const facetItemSchema = z.object({
  value: z.string(),
  count: z.number(),
  errors: z.number(),
  rate: z.number(),
  outlier: z.boolean(),
});
export type FacetItem = z.infer<typeof facetItemSchema>;

/** 一个维度（GET /api/v1/facets → store.Facet）。 */
export const facetSchema = z.object({
  field: z.string(),
  items: listOf(facetItemSchema),
});
export type Facet = z.infer<typeof facetSchema>;

/** facets 响应；scope=trace 时后端会额外回 scope: "trace"（按链路去重计数）。 */
export const facetListSchema = z.object({
  facets: listOf(facetSchema),
  scope: z.string().optional(),
});
export type FacetList = z.infer<typeof facetListSchema>;
