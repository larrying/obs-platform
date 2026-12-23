// 服务详情的两个 APM 接口（后端 server/internal/api/apm_api.go）：
//   GET /api/v1/apm/services/{name}/overview?from=&to=&apdex_t_ms=500
//   GET /api/v1/apm/services/{name}/calls?from=&to=&kind=external|db
//
// 只有服务详情用它们，所以不放 agentApi：那里是跨页面共用的窄接口集。但 namespace
// 这个全局维度仍按 agentApi 的口径带上去，避免页面数字和列表口径不一致。
// 数字一律来自接口：窗口内没有请求时接口回 0（不是 null、也不代表健康），
// 页面负责把「0 个请求」渲染成「—」，不把 0 当成真实测量值。
import { useEffect, useState } from 'react';
import { currentNamespace, winParams } from '../../data/agentApi';
import { errText } from '../../hooks';

const BASE = '/api/v1';

/** Apdex 阈值 T（毫秒）：与 SigNoz 默认一致；接口会在 apdex_t_ms 里回显，页面标在 KPI 上。 */
export const SERVICE_APDEX_T_MS = 500;

/** GET /services/{name}/metrics：字段名与后端 JSON 一一对应。 */
export interface ServiceMetrics {
  name: string;
  window: { from: number; to: number };
  rps: number;
  error_rate_pct: number;
  /** 接口恒为数字；窗口内没有请求时是 0，渲染侧按 total=0 显示「—」 */
  p50_ms: number | null;
  p90_ms: number | null;
  p99_ms: number | null;
  /** (satisfied + tolerating/2) / total；total=0 时接口给 0 */
  apdex: number;
  apdex_t_ms: number;
  /** 窗口内的请求数（链路级）：判断「有没有数」的唯一依据 */
  total: number;
  series: Array<{ ts_ms: number; count: number; errors: number; p50_ms: number; p95_ms: number; p99_ms: number }>;
  dependencies: Array<{ direction: 'upstream' | 'downstream'; service: string; count: number; errors: number; error_rate: number; p99_ms: number }>;
  cost_usd: number;
  tokens: number;
  tokens_in: number;
  tokens_out: number;
  llm_calls: number;
  warnings: string[];
}

export type ServiceCallKind = 'external' | 'db';

/** calls 的一行：target 是 peer.service（external）或 db.system（db，缺失时 "unknown"）。 */
export interface ServiceCallRow {
  target: string;
  count: number;
  error_rate_pct: number;
  p50_ms: number | null;
  p99_ms: number | null;
}

export interface ServiceCalls {
  kind: ServiceCallKind;
  rows: ServiceCallRow[];
  /** 命中的调用次数（各行 count 之和），不是目标个数 */
  total: number;
}

/** 四态里的三态：data 为 null 表示还没取到（loading 或 error）。 */
export interface ServiceApiState<T> {
  data: T | null;
  loading: boolean;
  error: string;
}

/** 与 agentApi 的 get() 同口径：namespace 跟着全局选择走，no-store 保证自动刷新真的走网络。 */
async function getJSON<T>(path: string, params: Record<string, string | number>): Promise<T> {
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const sys = currentNamespace();
  if (sys && !qs.has('namespace')) qs.set('namespace', sys);
  const res = await fetch(`${BASE}${path}?${qs}`, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  if (!res.ok) throw new Error(`${res.status} ${(await res.text()).slice(0, 160)}`);
  return (await res.json()) as T;
}

/** 概览顶部指标条与 Overview 面板共用的数据源（含 Apdex/RED series/deps/cost/LLM）。 */
export function useServiceOverview(name: string, win: string) {
  return useServiceMetrics(name, win);
}

/** 概览顶部指标条的数据源（含 Apdex）。返回 [state, 重试]。 */
export function useServiceMetrics(name: string, win: string) {
  const [state, setState] = useState<ServiceApiState<ServiceMetrics>>({ data: null, loading: true, error: '' });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setState(s => ({ ...s, loading: true }));
    getJSON<ServiceMetrics>(`/apm/services/${encodeURIComponent(name)}/overview`,
      { ...winParams(win), apdex_t_ms: SERVICE_APDEX_T_MS })
      .then(d => { if (alive) setState({ data: d, loading: false, error: '' }); })
      .catch(e => { if (alive) setState(s => ({ ...s, loading: false, error: errText(e) })); });
    return () => { alive = false; };
  }, [name, win, tick]);
  return [state, () => setTick(t => t + 1)] as const;
}

/** 外部调用 / 数据库调用两个 tab 的数据源。返回 [state, 重试]。 */
export function useServiceCalls(name: string, win: string, kind: ServiceCallKind) {
  const [state, setState] = useState<ServiceApiState<ServiceCalls>>({ data: null, loading: true, error: '' });
  const [tick, setTick] = useState(0);
  useEffect(() => {
    let alive = true;
    setState(s => ({ ...s, loading: true }));
    getJSON<ServiceCalls>(`/apm/services/${encodeURIComponent(name)}/calls`, { ...winParams(win), kind })
      .then(d => { if (alive) setState({ data: d, loading: false, error: '' }); })
      .catch(e => { if (alive) setState(s => ({ ...s, loading: false, error: errText(e) })); });
    return () => { alive = false; };
  }, [name, win, kind, tick]);
  return [state, () => setTick(t => t + 1)] as const;
}
