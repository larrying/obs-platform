// 链路漏斗数据层：GET /api/v1/traces/funnel。
//
// 契约（server/internal/api/funnel_api.go）：
//   GET /api/v1/traces/funnel?from=&to=&steps=<JSON>
//     steps = [{"name":"入口","filter":"service:api-gateway"},
//              {"name":"调支付","filter":"service:payment-service"}]   // 2..8 步
//   → 200 {steps:[{name,filter,count,conversion,traces:[…]}], total}
//   400 {error:"中文原因"}  步数不在 2..8 / filter 解析不了 / 窗口内链路超过 50k
//
// 口径（页面上的每个数字都只来自这三个量，没有前端二次加工）：
//   total        = 进入漏斗的链路数 = steps[0].count
//   count[i]     = 走到第 i 步的链路数（同一 trace，按 steps 顺序逐步收窄 → 单调不增）
//   conversion[i]= count[i] / count[0]，后端已保留 3 位（0.667 = 66.7%）
//
// 不做任何缺值补 0：接口没给的字段保持 undefined，页面渲染成「—」。
import { ApiError, apiFetch } from '@obs/data';

/** 后端接受的最小/最大步数（与 funnelMinSteps / funnelMaxSteps 一致）。 */
export const FUNNEL_MIN_STEPS = 2;
export const FUNNEL_MAX_STEPS = 8;

/** 一步的输入：name 只是给人看的标签，filter 是 trace DSL。 */
export interface FunnelStepInput {
  name: string;
  filter: string;
}

/** 某一步的一条链路样本（字段取自 model.TraceSummary，与 /api/v1/traces 同源）。 */
export interface FunnelTraceRow {
  trace_id: string;
  service: string;
  /** 根 span 名；后端没给时为空串（页面显示「—」）。 */
  name: string;
  start_ms: number;
  duration_ms: number;
  span_count: number;
  error_count: number;
  status: string;
}

export interface FunnelStepResult {
  name: string;
  filter: string;
  count: number;
  conversion: number;
  /** 最近的样本链路（最多 50 条）：点一行进链路详情。 */
  traces: FunnelTraceRow[];
}

export interface FunnelResult {
  steps: FunnelStepResult[];
  total: number;
}

export interface FunnelRange {
  from: number;
  to: number;
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

function num(v: unknown, fallback = 0): number {
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

function str(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
}

/** 一行样本 → FunnelTraceRow。没有 trace_id 的行无法跳详情，直接丢弃。 */
function normTrace(raw: unknown): FunnelTraceRow | null {
  const o = asRecord(raw);
  if (!o) return null;
  const traceId = str(o.trace_id).trim();
  if (!traceId) return null;
  return {
    trace_id: traceId,
    service: str(o.service),
    name: str(o.name),
    start_ms: num(o.start_ms),
    duration_ms: num(o.duration_ms),
    span_count: num(o.span_count),
    error_count: num(o.error_count),
    status: str(o.status),
  };
}

function normStep(raw: unknown): FunnelStepResult | null {
  const o = asRecord(raw);
  if (!o) return null;
  const tracesRaw = o.traces;
  if (tracesRaw !== undefined && tracesRaw !== null && !Array.isArray(tracesRaw)) return null;
  const traces = ((tracesRaw as unknown[] | undefined) ?? [])
    .map(normTrace)
    .filter((t): t is FunnelTraceRow => t !== null);
  return {
    name: str(o.name),
    filter: str(o.filter),
    count: num(o.count),
    conversion: num(o.conversion),
    traces,
  };
}

/** GET /api/v1/traces/funnel —— steps 原样序列化成查询参数（后端用 encoding/json 解析）。 */
export async function fetchFunnel(
  steps: FunnelStepInput[],
  range: FunnelRange,
  signal?: AbortSignal,
): Promise<FunnelResult> {
  const raw = await apiFetch<unknown>('/api/v1/traces/funnel', {
    query: {
      from: range.from,
      to: range.to,
      steps: JSON.stringify(steps.map(s => ({ name: s.name, filter: s.filter }))),
    },
    signal,
    // 漏斗要扫整个窗口的链路 + 每一步的 span：比列表页慢一个量级，超时给足。
    timeoutMs: 60_000,
  });
  const body = asRecord(raw);
  if (!body) throw new ApiError(0, '漏斗响应不是 JSON 对象');
  if (!Array.isArray(body.steps)) throw new ApiError(0, '漏斗响应里的 steps 不是数组');
  const outSteps = (body.steps as unknown[])
    .map(normStep)
    .filter((s): s is FunnelStepResult => s !== null);
  if (outSteps.length !== body.steps.length) {
    throw new ApiError(0, '漏斗响应里有无法解析的步骤（缺 name/count 或 traces 不是数组）');
  }
  return { steps: outSteps, total: num(body.total, outSteps[0]?.count ?? 0) };
}
