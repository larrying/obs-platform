// 模型定义（对齐 Langfuse Models）的接口层：仍然只用 /api/v1/prices 一个端点。
// GET 回 { prices: 旧元组视图, models: 完整定义 }；POST 发 { prices: 定义文档 }
// 整体替换（后端 cost.SetModels）。?match=<name> 让后端用它自己的匹配规则回答
// "这个名字命中哪条定义"，前端不复制一份最长前缀匹配。
import { currentEnv } from '../../data/agentApi';

const BASE = '/api/v1';

/** 一档价格：总 token（输入+输出）<= up_to_tokens 时命中，null 为尾部档。 */
export interface ModelTier {
  up_to_tokens: number | null;
  input: number;
  output: number;
}

/** 一条模型定义。单位只支持 per_1m_tokens（美元 / 百万 token）。 */
export interface ModelDefinition {
  input: number;
  output: number;
  cache_read?: number;
  unit?: string;
  tiers?: ModelTier[];
}

export type ModelDocument = Record<string, ModelDefinition>;

export type MatchKind = 'exact' | 'prefix' | 'default' | 'none';

export interface ModelMatch {
  model: string;
  resolved: string;
  kind: MatchKind;
  definition?: ModelDefinition;
}

export interface PricesResponse {
  /** 旧元组视图：[输入, 输出] 每百万 token 美元，成本页与 /meta 还在用 */
  prices: Record<string, [number, number]>;
  models: ModelDocument;
  match?: ModelMatch;
}

function withEnv(path: string): string {
  const env = currentEnv();
  if (!env) return BASE + path;
  return `${BASE}${path}${path.includes('?') ? '&' : '?'}env=${encodeURIComponent(env)}`;
}

async function get<T>(path: string): Promise<T> {
  const res = await fetch(withEnv(path), { headers: { Accept: 'application/json' }, cache: 'no-store' });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 160)}`);
  return (await res.json()) as T;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(withEnv(path), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 160)}`);
  return (await res.json().catch(() => ({}))) as T;
}

export const modelApi = {
  load: () => get<PricesResponse>('/prices'),
  match: (name: string) => get<PricesResponse>('/prices?match=' + encodeURIComponent(name)),
  save: (models: ModelDocument) => post<PricesResponse>('/prices', { prices: models }),
};
