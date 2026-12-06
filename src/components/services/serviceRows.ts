// 服务列表的视图模型：把「现有接口的聚合结果」拼成一行所需的形状。
// 所有字段都能追到一个接口，没有任何占位数字：
//   count/errors/p95/cost_usd ← GET /breakdown?field=service&scope=trace
//   llmCalls/models           ← GET /analytics?group_by=service,model
//   deps/peers                ← GET /servicemap（edges 命中 service:<name>）
//   lastSeen                  ← GET /traces?service=<name>&limit=1（见 useServiceLastSeen）
import type { AMap, Row } from '../../data/agentApi';
import { serviceErrorRate } from './health';

export interface ServiceRowView {
  name: string;
  isLlm: boolean;
  /** 请求数（链路口径，不被子 span 稀释） */
  count: number;
  errors: number;
  /** 错误率（百分比）：健康环与错误率列都读它 */
  errRate: number;
  p95: number;
  tokens: number;
  costUsd: number;
  /** LLM 调用次数（带 model 的 span 计数）；0 表示窗口内没有模型调用 */
  llmCalls: number;
  models: string[];
  /** 依赖数 = 服务地图里与本服务相连的边数 */
  deps: number;
  peers: string[];
  /** 最后一条链路的开始时间；0 = 窗口内没有链路 */
  lastSeen: number;
}

/** 服务地图的节点 id 形如 service:cs-agent，比对必须用 id 而不是裸名字。 */
const selfId = (name: string) => `service:${name}`;

export function buildServiceRows(opts: {
  rows: Row[];
  llmServices: Set<string>;
  llmCalls: Record<string, number>;
  llmModels: Record<string, string[]>;
  map: AMap | null;
  lastSeen: Record<string, number>;
}): ServiceRowView[] {
  const nodeName = new Map((opts.map?.nodes ?? []).map(n => [n.id, n.name]));
  const peerName = (id: string) => nodeName.get(id) ?? id.replace(/^[a-z]+:/, '');
  return opts.rows.map(r => {
    const id = selfId(r.key);
    const peers = (opts.map?.edges ?? [])
      .filter(e => e.from === id || e.to === id)
      .map(e => peerName(e.from === id ? e.to : e.from));
    return {
      name: r.key,
      isLlm: opts.llmServices.has(r.key),
      count: r.count,
      errors: r.errors,
      errRate: serviceErrorRate(r.errors, r.count),
      p95: r.p95,
      tokens: r.tokens ?? 0,
      costUsd: r.cost_usd ?? 0,
      llmCalls: opts.llmCalls[r.key] ?? 0,
      models: opts.llmModels[r.key] ?? [],
      deps: peers.length,
      peers: Array.from(new Set(peers)),
      lastSeen: opts.lastSeen[r.key] ?? 0,
    };
  });
}

/** analytics 的 key 是「服务 · 模型」：拆出来按服务汇总调用次数与模型清单。 */
export function collectLlmCalls(rows: Row[]): { calls: Record<string, number>; models: Record<string, string[]> } {
  const calls: Record<string, number> = {};
  const models: Record<string, string[]> = {};
  for (const row of rows) {
    const [name, model] = String(row.key).split(' · ');
    if (!name || !model) continue;
    // 没有模型名的 span 不是模型调用（与 apps 页既有口径一致）
    if (model === '(unknown)' || model === '(none)') continue;
    calls[name] = (calls[name] ?? 0) + row.count;
    models[name] = Array.from(new Set([...(models[name] ?? []), model]));
  }
  return { calls, models };
}
