// AI 可观测扩展接口层（评估模板 / 智能体 / 人工纠错 / 自动化 / Prompt 导入导出）。
// 统一带全局 namespace 作用域，错误格式与 agentApi 一致（errText() 可读）。
import { currentNamespace } from './agentApi';

const BASE = '/api/v1';

function withScope(path: string, params: Record<string, string | number | undefined> = {}): string {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') qs.set(k, String(v));
  }
  const sys = currentNamespace();
  if (sys && !qs.has('namespace')) qs.set('namespace', sys);
  const q = qs.toString();
  return `${BASE}${path}${q ? `?${q}` : ''}`;
}

async function reasonOf(res: Response): Promise<string> {
  const raw = (await res.text()).trim();
  let reason = raw;
  try {
    const j = JSON.parse(raw) as { error?: string | { message?: string } };
    if (typeof j.error === 'string') reason = j.error;
    else if (j.error && typeof j.error === 'object' && j.error.message) reason = j.error.message;
  } catch { /* raw fallback */ }
  return `${res.status} ${reason.slice(0, 240) || res.statusText}`;
}

async function get<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  const res = await fetch(withScope(path, params), { headers: { Accept: 'application/json' }, cache: 'no-store' });
  if (!res.ok) throw new Error(await reasonOf(res));
  return (await res.json()) as T;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(withScope(path), {
    method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify(body), cache: 'no-store',
  });
  if (!res.ok) throw new Error(await reasonOf(res));
  return (await res.json().catch(() => ({}))) as T;
}

async function del<T>(path: string, params: Record<string, string | number | undefined> = {}): Promise<T> {
  const res = await fetch(withScope(path, params), { method: 'DELETE', headers: { Accept: 'application/json' }, cache: 'no-store' });
  if (!res.ok) throw new Error(await reasonOf(res));
  return (await res.json().catch(() => ({}))) as T;
}

// ---------- 评估模板（P0-1） ----------
export interface EvalTemplateCategory { label: string; value: number }
export interface EvalTemplate {
  id: string;
  name: string;
  version: number;
  prompt: string;
  vars: string[];
  output_kind: 'numeric' | 'boolean' | 'categorical';
  categories?: EvalTemplateCategory[];
  model?: string;
  model_params?: Record<string, unknown>;
  description?: string;
  enabled: boolean;
}
export interface EvalTemplateTestResult {
  template: EvalTemplate;
  system: string;
  user: string;
  trace_id: string;
  score?: number;
  label?: string;
  reasoning?: string;
  judge_error?: string;
}
export const evalTemplateApi = {
  list: () => get<{ templates: EvalTemplate[] }>('/eval-templates'),
  save: (x: EvalTemplate) => post<{ template: EvalTemplate; templates: EvalTemplate[] }>('/eval-templates', x),
  remove: (id: string) => del<{ deleted: string; templates: EvalTemplate[] }>(`/eval-templates/${encodeURIComponent(id)}`),
  test: (template: EvalTemplate, traceId?: string) =>
    post<EvalTemplateTestResult>('/eval-templates/test', { template, ...(traceId ? { trace_id: traceId } : {}) }),
};

// ---------- 智能体（P1 Agents） ----------
export interface AgentRow {
  id?: string;
  name: string;
  type: string;
  app: string;
  app_mode?: string;
  namespace?: string;
  env?: string;
  requests: number;
  errors: number;
  success_rate: number;
  tokens_in: number;
  tokens_out: number;
  tokens: number;
  avg_ms: number;
  p95_ms: number;
  sessions: number;
  last_seen_ms?: number;
  active?: boolean;
}
export const agentsApi = {
  list: (params: { from: string; type?: string; q?: string; limit?: number; offset?: number }) =>
    get<{ agents: AgentRow[]; total: number; limit: number; offset: number }>('/agents', params),
};

// ---------- 人工纠错（P1 Corrections） ----------
export interface OutputCorrection {
  trace_id: string;
  span_id?: string;
  field: 'input' | 'output';
  corrected: string;
  note?: string;
  updated_ms?: number;
}
export const correctionsApi = {
  list: (traceId: string) => get<{ corrections: OutputCorrection[]; total: number }>('/corrections', { trace_id: traceId }),
  save: (x: OutputCorrection) => post<{ correction: OutputCorrection }>('/corrections', x),
  remove: (traceId: string, spanId: string, field: 'input' | 'output') =>
    del<{ deleted: boolean }>('/corrections', { trace_id: traceId, span_id: spanId, field }),
};

// ---------- 自动化（P2 Automations） ----------
export interface Automation {
  id: string;
  name: string;
  enabled: boolean;
  trigger: { type: string; severity: string[] };
  action: { type: string; url: string; secret?: string; headers?: Record<string, string> };
}
export const automationsApi = {
  list: () => get<{ automations: Automation[] }>('/automations'),
  save: (automations: Automation[]) => post<{ automations: Automation[]; total: number }>('/automations', { automations }),
  test: (id: string) => post<{ id: string; ok: boolean; status_code?: number; duration_ms?: number; error?: string }>(`/automations/${encodeURIComponent(id)}/test`, {}),
};

// ---------- 受保护 Prompt labels（P2） ----------
export const promptProtectedApi = {
  list: () => get<{ labels: Record<string, string[]> }>('/prompt-protected-labels'),
  save: (name: string, labels: string[]) => post<{ labels: Record<string, string[]> }>('/prompt-protected-labels', { name, labels }),
};
