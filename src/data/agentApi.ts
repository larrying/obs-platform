// ============================================================================
// 平台后端（server/）的真实 API 客户端。
// 全部走 /api/v1，由 vite 代理到 obs-platform 自己启动的进程（:18700）。
// ============================================================================
export interface SeriesPoint { ts_ms: number; count: number; errors: number; p50: number; p95: number; p99: number; tokens: number; cost_usd: number }
export interface Row { key: string; count: number; errors: number; avg_ms: number; p95: number; tokens: number; cost_usd: number; share: number }
export interface AOverview {
  overview: { traces: number; spans: number; sessions: number; errors: number; error_rate: number; p95: number; tokens: number; cost_usd: number };
  by_kind?: Row[]; by_model?: Row[]; by_tool?: Row[]; by_status?: Row[];
}
export interface ATrace {
  trace_id: string; service: string; agent: string;
  agent_id?: string;
  /** 智能体类型（workflow/chatflow/agent）：对齐 Dify 监控截图的类型列 */
  agent_type?: string;
  app?: string; app_id?: string; app_mode?: string; namespace?: string; name: string; session_id: string; user_id: string;
  preview_in?: string; preview_out?: string;
  start_ms: number; end_ms: number; duration_ms: number; span_count: number; error_count: number;
  input_tokens: number; output_tokens: number; cost_usd: number; status: string; models?: string[]; tools?: string[];
}
export interface ASpan {
  span_id: string; parent_span_id: string; name: string; service: string; agent: string; kind: string;
  /** OTel span kind（server/internal/client/…）：区分「数据库/外部调用」比语义 kind 更准 */
  span_kind?: string;
  start_ms: number; duration_ms: number; status: string; model?: string; tool_name?: string;
  input_tokens?: number; output_tokens?: number; cost_usd?: number; error_msg?: string; attributes?: Record<string, unknown>;
  /** 明细接口会带 span 级预览（列表接口不带，只有 summary 上有） */
  input_preview?: string; output_preview?: string;
}
export interface ATraceDetail { summary: ATrace; spans: ASpan[]; critical_path_ms?: number; self_time_ms?: Record<string, number>; bottleneck?: string }
export interface AProblemEvent { ts_ms: number; kind: string; actor?: string; message: string }
export interface AProblem {
  id: string; title: string; severity: string; status: string; service: string;
  root_cause?: string; impact?: string; evidence?: string;
  assignee?: string; first_ms?: number; last_ms?: number; count?: number;
  ignore_until_ms?: number; ignore_reason?: string; events?: string;
}
export interface AFacetItem { value: string; count: number; errors: number; rate: number; outlier: boolean }
export interface AFacet { field: string; items: AFacetItem[] }
export interface ARootPathNode { type: string; name: string; state: string; errors?: number; ms?: number }
export interface AHypothesis { rank: number; kind: string; title: string; detail: string; confidence: number; query?: string; trace_id?: string; span_id?: string }
export interface ARcImpact { type: string; name: string; issue: string; error_rate: number; p95_ms: number; requests: number; errors: number; is_root: boolean; share: number }
export interface ABaselineSeries { metric?: string; current?: { ts_ms: number; v: number }[]; baseline?: { ts_ms: number; v: number }[] }
export interface AFirstBad { trace_id: string; span_id?: string; start_ms: number; error_type: string; service: string }
export interface ARootCause {
  from_ms?: number; to_ms?: number; symptom?: string; category?: string; severity?: string;
  summary?: string; root_entity?: { type: string; name: string }; path?: ARootPathNode[];
  confidence?: number; evidence?: string[] | Record<string, unknown>;
  hypotheses?: AHypothesis[]; impact?: ARcImpact[]; baseline?: ABaselineSeries;
  first_bad?: AFirstBad; requests?: number; errors?: number; drills?: { label: string; query: string }[];
}
export interface AImpactRow { key: string; count: number; errors: number; avg_ms: number; p95: number; tokens: number; cost_usd: number; share: number }
export interface AErrorGroup {
  type: string; message: string; count: number; first_ms: number; last_ms: number;
  trace_id?: string; service?: string; tool?: string; model?: string;
  /** Error Tracking 的样本：栈帧与关键属性（点开 issue 就地看，不必跳链路） */
  stack_trace?: string; span_id?: string; span_name?: string;
  attributes?: Record<string, string>; triaged?: boolean;
}
export interface AAlertContext {
  alert: AAlert;
  rule?: AAlertRule;
  window?: { from_ms: number; to_ms: number };
  series?: { ts_ms: number; count: number; errors: number; p50: number; p95: number; p99: number; tokens: number; cost_usd: number }[];
  root_cause?: ARootCause;
  impact?: AImpactRow[];
  errors?: AErrorGroup[];
  related_problems?: AProblem[];
  traces?: ATrace[];
  queries?: Record<string, string>;
}
export interface AProblemContext {
  problem: AProblem;
  root_cause: ARootCause;
  window: { from_ms: number; to_ms: number };
  series: { ts_ms: number; count: number; errors: number; p95_ms: number; cost_usd?: number }[];
  impact: AImpactRow[];
  traces: ATrace[];
  errors: AErrorGroup[];
  exceptions: AErrorGroup[];
  queries: Record<string, string>;
}
export interface AAlert { id: string; rule_id?: string; group?: string; rule_name: string; title: string; severity: string; status: string; message: string; value?: number; threshold?: number; started_ms?: number; ended_ms?: number; silenced?: boolean; notified?: boolean; service?: string }
export interface AEvaluator { name: string; kind: string; target: string; description: string; threshold: number; enabled: boolean; archived?: boolean }
export interface AScore {
  id: number; run_id: string; trace_id: string; span_id?: string; evaluator: string;
  score: number; label: string; reasoning?: string; ts_ms?: number;
  service?: string; agent?: string; model?: string; prompt_version?: string; threshold?: number;
}
export interface APromptVersion { name: string; version: string; body?: string; model?: string; notes?: string; created_ms?: number; created_by?: string }
/** /prompts 按名称聚合：一个 prompt 有多个版本 + 真实使用量（来自 spans） */
export interface APrompt {
  name: string; versions: APromptVersion[];
  count?: number; errors?: number; avg_ms?: number; cost_usd?: number; unused?: boolean;
}
export interface AStorage { driver: string; rollup_lag_ms?: number; ungrouped_minutes?: number; retention_keep?: string; warnings?: string[]; total_bytes?: number; retention: { content_days: number; metadata_days: number; archive: boolean }; tables: { name: string; rows: number; bytes: number; oldest_ms: number; newest_ms: number }[] }
export interface AAudit { id?: number; ts_ms?: number; user?: string; role?: string; action?: string; target?: string; ip?: string; detail?: string }
// API Key（/api-keys）：明文只在创建响应里出现一次，列表只有前 8 位前缀 + sha256 前 16 位。
export interface AApiKey {
  id: string; name: string; prefix: string; hash_prefix: string;
  created_ms: number; created_by: string; last_used_ms: number; status: string;
}
export interface AMapNode { id: string; kind: string; name: string; requests: number; errors: number; error_rate: number; p95_ms: number; cost_usd: number; tier: number; upstream: number; downstream: number }
export interface AMapEdge { from: string; to: string; kind: string; count: number; errors: number; error_rate: number }
export interface AMap { from_ms: number; to_ms: number; nodes: AMapNode[]; edges: AMapEdge[]; note?: string }
export interface AExperiment {
  id: string; name?: string; status?: string; error?: string; created_ms?: number; finished_ms?: number;
  dataset?: string; dataset_id?: string; prompt_name?: string; prompt_version?: string; model?: string;
  evaluators?: string[]; rerun_of?: string; mode?: string;
  results?: { evaluators?: { name: string; count: number; passed: number; pass_rate: number }[]; items?: number; note?: string };
  variants?: { id: string; name: string; pass_rate?: number; count?: number }[];
}
export interface ACost {
  by_namespace?: { key: string; count: number; errors: number; tokens: number; cost_usd: number }[];
  by_service?: Row[];
  by_app?: { app: string; namespace?: string; requests: number; errors: number; p95: number; tokens: number; cost_usd: number }[];
  total_cost_usd: number;
  by_agent: Row[]; by_model: Row[]; by_team: Row[]; by_tenant: Row[];
  price_table: Record<string, [number, number]>;
  ungrouped_minutes?: number;
}
export interface APipeline { config: Record<string, string | number>; pipeline: { accepted_spans: number; rejected_spans: number; queue_depth: number; dropped_spans: number; flush_latency_ms: number; ingest_qps: number; rate_limited: number; spool_bytes: number; uptime_seconds: number } }
export interface AAlertRule { id: string; name: string; metric: string; comparator: string; threshold: number; window_s: number; for_s?: number; severity: string; enabled: boolean; scope?: Record<string, string>; channels?: string[] | null; group_by?: string; no_data?: string }
export interface ADelivery {
  id: number; alert_id: string; fingerprint: string; event: string;
  attempt: number; code: number; error: string; ts_ms: number;
}
export interface AChannel { id: string; name: string; type: string; config?: Record<string, string>; enabled: boolean; last_sent_ms?: number; last_error?: string }
export interface ASilence { id: string; matchers?: Record<string, string>; start_ms?: number; end_ms?: number; comment?: string; creator?: string; created_ms?: number }
export interface ASlo {
  target: number; requests: number; errors: number; availability: number;
  budget_left_pct: number; burn_rate?: number; short_window_ms?: number; short_availability?: number;
  // 命名 SLO（/slos）：一个对象一份承诺
  id?: string; name?: string; kind?: string; service?: string; query?: string;
  window_days?: number; owner?: string; status?: 'ok' | 'warning' | 'breached' | 'nodata';
  burn_1h?: number; burn_6h?: number; burn_1d?: number;
  series?: { ts_ms: number; count: number; errors: number }[];
}
export interface ASession {
  session_id: string; user_id: string; agent: string; start_ms: number; end_ms: number; turns: number;
  traces: number; error_count: number; input_tokens: number; output_tokens: number; cost_usd: number; satisfaction: number;
  /** 智能体类型（workflow/chatflow/agent）：对齐 Dify 监控截图的类型列；会话里没有智能体信息时为空串 */
  type?: string;
  /** 会话状态（normal/error）：后端由 error_count 派生，一条失败链路即 error */
  status?: string;
}
// 会话筛选（服务端过滤，作用在会话聚合行上）。空字段不上送 = 不筛。
// offset 是分页游标：/sessions 没有 nextCursor，用 total + offset 翻页。
export interface ASessionQuery {
  from: string; limit?: number; offset?: number; user?: string; q?: string;
  min_turns?: string; min_cost?: string; has_error?: '1' | ''; min_duration_ms?: string;
}
// 实验对比（/experiments/compare）：一行一个实验，summary 是指标表的一列。
export interface AExperimentSummary {
  items: number; pass_rate: number; avg_score: number; p95_ms: number; cost_usd: number; tokens: number;
}
export interface AExperimentCompareRun {
  id: string; name?: string; dataset_id?: string; created_ms?: number; status?: string; summary: AExperimentSummary;
}

// ---------- 平台设置：AI 模型 / 话题规则 / PII 规则 ----------
// 三组配置都是平台级（不是某个时间窗的数据视图），GET 取当前值、POST 整体覆盖。
export interface AAiConfig { enabled: boolean; base_url: string; model: string; api_key_set: boolean }
/** /ai/test 的结果：测试会真发一次请求，失败时必须给出原因而不是只说“失败”。 */
export interface AAiTest { ok: boolean; latency_ms: number; error?: string; model?: string; reply?: string }
export interface APiiPattern { name: string; regex: string }
export interface APiiRules { patterns: APiiPattern[]; enabled: boolean }

/**
 * 接口还没上线（这一版后端没注册路由）与真实故障要分开报：
 * 前者显示“暂未就绪”，后者显示错误 + 重试。get()/post() 的错误文本以状态码开头，
 * errText() 会把状态码抹掉，所以判断必须用原始 message。
 */
export function apiMissing(e: unknown): boolean {
  const s = e instanceof Error ? e.message : String(e);
  return /^(404|405|501)\b/.test(s);
}

const BASE = '/api/v1';

// 后端错误统一是 {"error":"中文原因"}。直接把响应体拼到 Error 里会把 JSON
// 原文漏到页面（Playground 的 503 就是典型），这里先抽出可读原因，再保留状态码
// 供 apiMissing() 判断。
async function reasonOf(res: Response): Promise<string> {
  const text = (await res.text()).trim();
  let reason = text;
  try {
    const payload = JSON.parse(text) as { error?: unknown; message?: unknown };
    if (typeof payload.error === 'string' && payload.error.trim()) reason = payload.error.trim();
    else if (typeof payload.message === 'string' && payload.message.trim()) reason = payload.message.trim();
  } catch { /* 代理返回 HTML 等非 JSON 时保留原文 */ }
  return `${res.status} ${reason.slice(0, 300) || res.statusText}`;
}

// 命名空间作用域：随每个请求下发，避免逐页手工透传漏掉
export function currentNamespace(): string {
  try { return localStorage.getItem('obs:namespace') || ''; } catch { return ''; }
}
export function setCurrentNamespace(v: string) {
  try { if (v) localStorage.setItem('obs:namespace', v); else localStorage.removeItem('obs:namespace'); } catch { /* ignore */ }
}

function withScope(path: string): string {
  const sys = currentNamespace();
  if (!sys) return BASE + path;
  return `${BASE}${path}${path.includes('?') ? '&' : '?'}namespace=${encodeURIComponent(sys)}`;
}

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(withScope(path), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), cache: 'no-store' });
  if (!res.ok) throw new Error(await reasonOf(res));
  return (await res.json().catch(() => ({}))) as T;
}

async function del<T>(path: string, params: Record<string, string | number> = {}): Promise<T> {
  const qs = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const sys = currentNamespace();
  // 页面自己已经指定 namespace 时以页面为准，避免出现 ?namespace=A&namespace=B（服务端只认第一个）
  if (sys && !qs.has('namespace')) qs.set('namespace', sys);
  const res = await fetch(`${BASE}${path}?${qs}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(await reasonOf(res));
  return (await res.json().catch(() => ({}))) as T;
}

/**
 * 时间窗参数归一：页面里统一传 win（'1h' / '24h' / '<fromMs>~<toMs>'）。
 * 绝对范围要拆成后端认识的 from + to 两个参数，否则后端会当成相对窗口。
 */
export function winParams(win: string): Record<string, string> {
  if (typeof win === 'string' && win.includes('~')) {
    const [f, t] = win.split('~');
    if (Number(f) > 0 && Number(t) > Number(f)) return { from: f, to: t };
  }
  return { from: win };
}

async function get<T>(path: string, params: Record<string, string | number> = {}): Promise<T> {
  let merged: Record<string, string | number> = params;
  const fv = params.from;
  if (typeof fv === 'string' && fv.includes('~')) {
    const { from: _drop, ...rest } = params;
    void _drop;
    merged = { ...rest, ...winParams(fv) };
  }
  const qs = new URLSearchParams(Object.entries(merged).map(([k, v]) => [k, String(v)]));
  const sys = currentNamespace();
  // 页面自己已经指定 namespace 时以页面为准，避免出现 ?namespace=A&namespace=B（服务端只认第一个）
  if (sys && !qs.has('namespace')) qs.set('namespace', sys);
  // no-store：自动刷新必须真的走网络。之前命中了浏览器的启发式缓存，
  // 页面每 10s 打一次“假请求”，KPI 永远是旧的。
  const res = await fetch(`${BASE}${path}?${qs}`, { headers: { Accept: 'application/json' }, cache: 'no-store' });
  if (!res.ok) throw new Error(await reasonOf(res));
  return (await res.json()) as T;
}

export interface ADataSource {
  id: string; name: string; kind: string; proto: string; endpoint: string;
  configured: boolean; builtin: boolean; env_hint: string;
  signals: string[]; coverage: number; last_sync_ms: number; note: string;
  last_test?: ASourceTest;
}
export interface ASourceTest {
  id: string; ok: boolean; latency_ms: number; checked_at: number; detail: string; hint?: string;
}
export interface ASourceRawRow {
  time_ms: number; trace_id: string; span_id: string; service: string; name: string; kind: string;
  model?: string; duration_ms: number; status: string; attributes?: Record<string, unknown>;
}

export interface AAnnotationItem {
  id: string; queue: string; trace_id: string; service?: string; evaluator?: string;
  score: number; reason?: string; status: 'pending' | 'pass' | 'fail';
  assignee?: string;
  created_ms: number; decided_ms?: number; decided_by?: string; note?: string;
  /** 领取锁：locked_until_ms 为空表示当前没人持有（过期锁按未锁算） */
  locked_by?: string; locked_at?: number; locked_until_ms?: number;
  /** 这条锁是不是当前请求者持有的（后端按登录态判定） */
  locked_by_me?: boolean;
}
export interface AAnnotationQueue { queue: string; pending: number; done: number; total: number }
/** 整队列进度（annotations 页顶部的进度条）；total = pending + pass + fail */
export interface AAnnotationProgress { total: number; pending: number; pass: number; fail: number }
export interface AAnnotationBatchResult { enqueued: number; skipped: number }

export interface AApplication {
  app: string;
  namespace?: string; requests: number; errors: number; error_rate: number; p95: number;
  tokens: number; cost_usd: number; services?: string[]; models?: string[];
  app_modes?: string[];
  evals: number; eval_passed: number; eval_pass_rate: number;
  tokens_in?: number; tokens_out?: number; sessions?: number; avg_ms?: number;
  agent_count?: number; active_agents?: number;
}
export interface AApplicationSummary {
  requests: number; tokens_in: number; tokens_out: number; tokens: number;
  cost_usd: number; evals: number; eval_passed: number; eval_pass_rate: number;
}
export interface AServiceType { name: string; type: 'llm' | 'standard'; source: 'observed' | 'manual'; updated_ms: number }

export const agentApi = {
  overview: (from: string) => get<AOverview>('/overview', { from }),
  traces: (from: string, limit = 50) => get<{ total: number; traces: ATrace[] }>('/traces', { from, limit }),
  trace: (id: string) => get<ATraceDetail>(`/traces/${id}`),
  problems: (from: string) => get<{ problems: AProblem[] }>('/problems', { from }),
  problemContext: (id: string) => get<AProblemContext>('/problems/' + encodeURIComponent(id)),
  sessions: (from: string, limit = 50) => get<{ total: number; sessions: ASession[] }>('/sessions', { from, limit }),
  meta: () => get<Record<string, unknown>>('/meta'),
  // 数据源页：列表 / 真实连通性测试 / 原始数据样本
  dataSources: () => get<{ sources: ADataSource[] }>('/datasources'),
  testDataSource: (id: string) => post<ASourceTest>(`/datasources/${encodeURIComponent(id)}/test`, {}),
  dataSourceRaw: (id: string, limit = 20) => get<{ rows: ASourceRawRow[]; columns: string[]; note: string; total?: number }>(
    `/datasources/${encodeURIComponent(id)}/raw`, { limit }),
  series: (from: string, opts: { service?: string; app?: string; query?: string; to?: number; scope?: 'trace' } = {}) => get<{ series: SeriesPoint[] }>('/series', { from, ...opts }),
  breakdown: (from: string, field = 'service', opts: { scope?: 'span' | 'trace'; service?: string } = {}) =>
    get<{ field: string; rows: Row[] }>('/breakdown', { from, field, ...(opts.scope === 'trace' ? { scope: 'trace' } : {}), ...(opts.service ? { service: opts.service } : {}) }),
  analytics: (from: string, groupBy: string, query = '', service = '') => get<{ group_by: string[]; rows: Row[] }>(
    '/analytics', { from, group_by: groupBy, ...(query ? { query } : {}), ...(service ? { service } : {}) }),
  slo: (from: string, target = 99.9) => get<ASlo & { target: number; short_window_ms: number }>('/slo', { from, target }),
  slos: () => get<{ slos: ASlo[] }>('/slos'),
  createSlo: (x: { name: string; service?: string; query?: string; target: number; window_days?: number; owner?: string }) =>
    post<{ slo: ASlo }>('/slos', x),
  deleteSlo: (id: string) => del<{ ok: boolean }>('/slos', { id }),
  traceEvals: (id: string) => get<{ scores: AScore[] }>(`/traces/${id}/evaluations`),
  baseline: (id: string) => get<Record<string, unknown>>(`/traces/${id}/baseline`),
  alertRules: () => get<{ rules: AAlertRule[] }>('/alert-rules'),
  simulateRule: (id: string, hours = 6) => get<{
    points: { ts_ms: number; value: number; breach: boolean; alerting: boolean }[];
    threshold: number; transitions: number; would_notify: number; no_data_minutes: number; window_hours: number;
  }>(`/alert-rules/${encodeURIComponent(id)}/simulate`, { hours }),
  silences: () => get<{ silences: ASilence[] }>('/silences'),
  createSilence: (matchers: Record<string, string>, comment: string, minutes: number) => post<unknown>('/silences', {
    matchers, comment, end_ms: Date.now() + minutes * 60_000,
  }),
  channels: () => get<{ channels: AChannel[] }>('/alert-channels'),
  webhook: () => get<{ webhook: { enabled: boolean; url: string; secret_set: boolean; base_url: string } }>('/webhook'),
  setWebhook: (x: { enabled: boolean; url?: string; secret?: string }) => post<{ webhook: unknown }>('/webhook', x),
  testWebhook: () => post<{ ok: boolean; at: number }>('/webhook/test', {}),
  deliveries: (limit = 100) => get<{ deliveries: ADelivery[] }>('/alert-deliveries', { limit }),
  resendDelivery: (id: number) => post<{ ok: boolean }>(`/alert-deliveries/${id}/resend`, {}),
  createChannel: (name: string, type: string, config: Record<string, string>) => post<unknown>('/alert-channels', { name, type, config }),
  testChannel: (id: string) => post<unknown>(`/alert-channels/${id}/test`, {}),
  deleteChannel: (id: string) => fetch(`/api/v1/alert-channels/${id}`, { method: 'DELETE' }).then(r => r.ok),
  ackProblem: (id: string) => post<unknown>(`/problems/${id}/ack`, {}),
  closeProblem: (id: string) => post<unknown>(`/problems/${id}/close`, {}),
  commentProblem: (id: string, text: string) => post<unknown>(`/problems/${id}/comments`, { text }),
  ignoreProblem: (id: string, minutes: number, reason: string) => post<{ until_ms: number }>(`/problems/${id}/ignore`, { minutes, reason }),
  assignProblem: (id: string, assignee: string) => post<unknown>(`/problems/${id}/assign`, { assignee }),
  alertAction: (id: string, action: 'ack' | 'close' | 'reopen') => post<unknown>(`/alerts/${id}/${action}`, {}),
  alertContext: (id: string) => get<AAlertContext>(`/alerts/${encodeURIComponent(id)}/context`),
  evalRun: (name: string, from: string) => post<unknown>('/evaluations/run', { evaluator: name, from }),
  createPrompt: (name: string, version: string, body: string) => post<unknown>('/prompts', { name, version, body }),
  datasets: () => get<{ datasets: { id: string; name?: string; items?: number }[] | null }>('/datasets'),
  createDataset: (name: string, opts: { fromMs?: number; toMs?: number; limit?: number; query?: string } = {}) =>
    post<unknown>('/datasets', { name, from_ms: opts.fromMs, to_ms: opts.toMs, limit: opts.limit, query: opts.query ?? '' }),
  traceOf: (from: string, service: string, limit = 40) => get<{ total: number; traces: ATrace[] }>('/traces', { from, service, limit }),
  alerts: (from: string) => get<{ alerts: AAlert[] }>('/alerts', { from }),
  evaluators: (from: string, namespace?: string) => get<{ evaluators: AEvaluator[]; stats: { evaluator: string; count: number; passed: number; avg_score: number }[] }>('/evaluations', { from, ...(namespace ? { namespace } : {}) }),
  setEvaluatorConfig: (name: string, enabled: boolean, threshold: number) =>
    post<{ evaluators: AEvaluator[] }>('/evaluator-configs', { name, enabled, threshold }),
  // limit=500（后端上限）：窗口内超过 100 条时不能只显示前 100 还不说
  scores: (from: string, app?: string, namespace?: string) => get<{ scores: AScore[]; total?: number }>('/evaluations/scores', { from, limit: 500, ...(app ? { app } : {}), ...(namespace ? { namespace } : {}) }),
  // LLM 应用清单（ml_app 维度）：服务端分页 + 服务端 LLM/服务过滤，total/summary 是全量窗口的
  applications: (from: string, namespace?: string, opts: { limit?: number; offset?: number; service?: string; q?: string; llm?: boolean; sort?: string; dir?: 'asc' | 'desc' } = {}) =>
    get<{ applications: AApplication[]; total: number; limit: number; offset: number; summary?: AApplicationSummary; sort?: string; dir?: string }>('/applications', {
      from, ...(namespace ? { namespace } : {}),
      ...(opts.limit ? { limit: opts.limit } : {}), ...(opts.offset ? { offset: opts.offset } : {}),
      ...(opts.service ? { service: opts.service } : {}), ...(opts.q ? { q: opts.q } : {}), ...(opts.llm ? { llm: 1 } : {}),
      ...(opts.sort ? { sort: opts.sort } : {}), ...(opts.dir ? { dir: opts.dir } : {}),
    }),
  observedServiceNamespaces: (from: string) => get<{ observed: { service: string; namespace: string; requests: number }[] }>('/service-namespaces', { observed: 1, from }),
  // 服务类型（落库）：LLM 应用 vs 普通服务，与所选时间窗无关
  serviceTypes: () => get<{ services: AServiceType[] }>('/service-types'),
  setServiceType: (name: string, type: 'llm' | 'standard') => post<{ ok: boolean }>('/service-types', { name, type }),
  annotations: (queue = '', status = '') => get<{ items: AAnnotationItem[]; queues: AAnnotationQueue[]; progress?: AAnnotationProgress }>('/annotations', {
    ...(queue ? { queue } : {}), ...(status ? { status } : {}),
  }),
  enqueueAnnotation: (x: { queue: string; trace_id: string; service?: string; score?: number; reason?: string }) =>
    post<{ item: AAnnotationItem }>('/annotations', x),
  // 批量入队（链路列表勾选多条）：后端按 trace_id 去重，返回真正入队/跳过的条数
  enqueueAnnotationsBatch: (x: { trace_ids: string[]; queue: string; reason?: string }) =>
    post<AAnnotationBatchResult>('/annotations/batch', x),
  // 指派复核人：同一个 POST /annotations，带 id 表示“改这条”，assignee 为空表示取消指派
  assignAnnotation: (id: string, assignee: string) =>
    post<{ item: AAnnotationItem }>('/annotations', { id, assignee }),
  decideAnnotation: (id: string, decision: 'pass' | 'fail' | 'pending', note = '') =>
    post<AAnnotationDecideResult>(`/annotations/${encodeURIComponent(id)}/decide`, { decision, note }),
  prompts: () => get<{ prompts: APrompt[]; usage?: { name?: string; version?: string; count?: number }[] }>('/prompts'),
  cost: (from: string, app?: string) => get<ACost>('/platform/cost', { from, ...(app ? { app } : {}) }),
  // 价目表（每百万 token 的美元单价）：[输入, 输出]
  savePrices: (prices: Record<string, [number, number]>) =>
    post<{ prices: Record<string, [number, number]> }>('/prices', { prices }),
  rollupVerify: () => post<{ repaired: number }>('/platform/rollup/verify', {}),
  storage: () => get<AStorage>('/platform/storage'),
  audit: (from: string) => get<{ audit: AAudit[] }>('/platform/audit', { from }),
  serviceMap: (from: string) => get<AMap>('/servicemap', { from }),
  tracesDistribution: (from: string) => get<{ buckets: { from_ms: number; to_ms: number; count: number; errors: number }[] }>('/traces/distribution', { from }),
  experiment: (id: string) => get<{ experiment: Record<string, unknown> }>(`/experiments/${id}`),
  // scope=trace：链路列表的分面按“链路”计数，数字与列表行数一致
  facets: (from: string, query = '', scope: 'span' | 'trace' = 'span') =>
    get<{ facets: AFacet[] }>('/facets', { from, ...(query ? { query } : {}), ...(scope === 'trace' ? { scope: 'trace' } : {}) }),
  tracesQuery: (from: string, query: string, limit = 60, offset = 0, range?: { from: number; to: number } | null, sort?: { key: string; dir: 'asc' | 'desc' } | null, preview = false, namespace?: string) => get<{ total: number; traces: ATrace[] }>('/traces', { ...(query ? { query } : {}), ...(namespace ? { namespace } : {}), ...(range ? { from: Math.round(range.from), to: Math.round(range.to) } : { from }), limit, offset, ...(sort ? { order: sort.key, desc: sort.dir === 'desc' ? 1 : 0 } : {}), ...(preview ? { preview: 1 } : {}) }) as Promise<{ total: number; traces: ATrace[] }>,
  session: (id: string, from = '168h') => get<{ session_id: string; traces: ATrace[] }>(`/sessions/${id}`, { from }),
  pipeline: () => get<APipeline>('/platform/pipeline'),
  catalog: () => get<{ agent: Row[]; model: Row[]; prompt: Row[]; service: Row[]; tool: Row[] }>('/platform/catalog'),
  keys: () => get<{ mode: string; note: string }>('/keys'),
  // API Key 管理：列表永不含明文；新建返回 {key, secret}，secret 只在这一次响应里
  apiKeys: () => get<{ keys: AApiKey[]; total: number }>('/api-keys'),
  createApiKey: (name: string) => post<{ key: AApiKey; secret: string }>('/api-keys', { name }),
  deleteApiKey: (id: string) => del<{ deleted: string }>(`/api-keys/${encodeURIComponent(id)}`),
  // 平台 › AI 模型设置：base_url/model/api_key/enabled + 连通性测试
  aiConfig: () => get<AAiConfig>('/ai/config'),
  // api_key 只在填了新值时才下发：空值表示“保持已配置的密钥不变”
  saveAiConfig: (x: { enabled: boolean; base_url: string; model: string; api_key?: string }) =>
    post<AAiConfig>('/ai/config', x),
  testAi: () => post<AAiTest>('/ai/test', {}),
  // AI 可观测 › 话题规则 / PII 规则（话题聚类与脱敏共用这份配置）
  piiRules: () => get<APiiRules>('/pii-rules'),
  savePiiRules: (x: { patterns: APiiPattern[]; enabled: boolean }) => post<APiiRules>('/pii-rules', x),
  experiments: () => get<{ experiments: AExperiment[] | null }>('/experiments'),
  // 实验对比：ids 最多 4 个，缺失的 id 会在 missing 里返回
  experimentCompare: (ids: string[]) =>
    get<{ runs: AExperimentCompareRun[]; missing: string[]; threshold: number }>('/experiments/compare', { ids: ids.join(',') }),
  // 会话筛选：与 sessions() 同一响应结构（sessions + total），多几个可选过滤
  sessionsFiltered: (params: ASessionQuery) => {
    const p: Record<string, string | number> = { from: params.from, limit: params.limit ?? 100 };
    if (params.offset) p.offset = params.offset;
    if (params.user) p.user = params.user;
    if (params.q) p.q = params.q;
    if (params.min_turns) p.min_turns = params.min_turns;
    if (params.min_cost) p.min_cost = params.min_cost;
    if (params.has_error) p.has_error = params.has_error;
    if (params.min_duration_ms) p.min_duration_ms = params.min_duration_ms;
    return get<{ total: number; sessions: ASession[] }>('/sessions', p);
  },
  // A13 人工评分：量表（scale）跟着评估器配置走，写进 eval_scores 并标 source=human
  evaluatorConfigs: () => get<{ evaluators: AEvalConfig[] }>('/evaluator-configs'),
  createScore: (x: { trace_id: string; span_id?: string; evaluator: string; score: number; label: string; reasoning?: string }) =>
    post<{ score: AManualScore }>('/scores', x),
  deleteScore: (id: number) => del<{ deleted?: number; trace_id?: string }>('/scores', { id }),
  // A11 监控器：同一路径 POST 新建/更新（带 id 即更新），删除按 id
  // 评估计划（kind=eval_schedule）与指标监控（kind=metric）走同一个端点，入参形状不同
  monitors: () => get<{ monitors: AMonitor[]; total?: number }>('/monitors'),
  // P0-5 标注队列闭环：next=1 领取并锁定下一条；after=<id> 是只读游标翻页
  annotationNext: (queue = '') =>
    get<AAnnotationNext>('/annotations', { next: 1, ...(queue ? { queue } : {}) }),
  annotationsAfter: (after: string, queue = '', limit = 50) =>
    get<AAnnotationPage>('/annotations', { after, limit, ...(queue ? { queue } : {}) }),
  saveMonitor: (x: (AMonitorInput & { kind?: AMonitorKind }) | AMetricMonitorInput) => post<{ monitor: AMonitor }>('/monitors', x),
  runMonitor: (id: string) => post<AMonitorRunAny>(`/monitors/${encodeURIComponent(id)}/run`, {}),
  deleteMonitor: (id: string) => del<{ deleted?: string; total?: number }>('/monitors', { id }),
  // A5 Playground：用选定的 prompt 版本 + 变量真跑一次模型
  playgroundRun: (x: APlaygroundInput) => post<APlaygroundResult>('/playground/run', x),
  // P0-3 数据集条目：CRUD + 从链路加入 + 纯文本条目「跑一次模型再评估」
  datasetItems: (id: string) =>
    get<{ items: ADatasetItem[]; total: number; active?: number; archived?: number }>(
      `/datasets/${encodeURIComponent(id)}/items`),
  addDatasetItem: (id: string, x: ADatasetItemInput) =>
    post<{ item: ADatasetItem }>(`/datasets/${encodeURIComponent(id)}/items`, x),
  patchDatasetItem: (id: string, itemId: string, x: ADatasetItemInput & { status?: 'active' | 'archived' }) =>
    sendJSON<{ item: ADatasetItem }>(`/datasets/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}`, 'PATCH', x),
  // 软删：条目不消失，状态变 archived（GET 仍返回，抽屉里看得见）
  deleteDatasetItem: (id: string, itemId: string) =>
    sendJSON<{ item: ADatasetItem; deleted: boolean }>(`/datasets/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}`, 'DELETE'),
  runDatasetItem: (id: string, itemId: string) =>
    post<ADatasetItemRun>(`/datasets/${encodeURIComponent(id)}/items/${encodeURIComponent(itemId)}/run`, {}),
  // P1-7 Prompt 发布能力：整版保存可带 labels/tags/config/commit_message；
  // 带 set_label 时只移动 label 指针（发布 / 回滚），不新建版本
  createPromptVersion: (x: APromptSaveBody) => post<{ prompt: APromptVersionRelease }>('/prompts', x),
  setPromptLabel: (name: string, label: string, version: string) =>
    post<APromptLabelResult>('/prompts', { name, set_label: label, version }),
  // 线上读 prompt：GET /prompts?name=x&label=production（不存在就 404）
  promptByLabel: (name: string, label: string) =>
    get<{ prompt: APromptVersionRelease; label: string }>('/prompts', { name, label }),
};

// ---------- 第四批：A13 人工评分 / A11 监控器 / A5 Playground ----------
/** 一个评估器的评分量表（A1 的 scale）：数值 / 分类 / 布尔 */
export interface AEvalScale { kind: 'numeric' | 'categorical' | 'boolean'; min?: number; max?: number; categories?: string[] }
/** GET /evaluator-configs 的评估器条目：评分类型决定人工评分表单长什么样 */
export interface AEvalConfig { name: string; kind: string; target?: string; description?: string; threshold: number; enabled: boolean; scale?: AEvalScale }
/** 一条人工评分（POST /scores 的入参与回包形状一致，source=human） */
export interface AManualScore {
  id: number; trace_id: string; span_id?: string; evaluator: string;
  score: number; label: string; reasoning?: string; source?: string; ts_ms?: number;
}
/** 定时任务上次运行的结论（/run 的返回同样放这里） */
export interface AMonitorResult { matched?: number; n?: number; scored?: number; errors?: number; took_ms?: number; error?: string }
export interface AMonitor {
  id: string; name: string; query?: string; every_minutes?: number; evaluators?: string[]; enabled?: boolean;
  last_run_ms?: number; last_result?: AMonitorResult | string;
  /** eval_schedule（评估计划，默认）| metric（指标监控） */
  kind?: AMonitorKind;
  view?: AMonitorView; metric?: AMonitorMetric; window_minutes?: number; evaluator?: string;
  alert_threshold?: number; warning_threshold?: number; comparator?: '>' | '<';
  last_value?: number; last_severity?: 'ok' | 'warning' | 'alert'; alert_started_ms?: number;
  /** 最近 50 次运行快照（时间正序），用于监控器历史趋势 */
  history?: AMonitorHistoryPoint[];
}
/** 一次监控器运行的快照：指标监控带 value/severity，评估计划带 matched/n/scored/errors */
export interface AMonitorHistoryPoint {
  ts_ms: number; value?: number; severity?: 'ok' | 'warning' | 'alert';
  matched?: number; n?: number; scored?: number; errors?: number; no_data?: boolean;
}
/** POST /monitors：带 id 表示更新（启用/停用），不带 id 表示新建 */
export interface AMonitorInput { id?: string; name: string; query?: string; every_minutes: number; evaluators: string[]; enabled: boolean }
/** POST /monitors/{id}/run：这一次真跑了多少链路、出了多少评分、几条错误 */
export interface AMonitorRun { monitor_id?: string; matched?: number; n: number; scored: number; errors: number; took_ms: number; messages?: string[] }
/** 同一个 /run 回包：评估计划返回 n/scored/errors，指标监控返回 value/threshold/severity */
export type AMonitorRunAny = AMonitorRun & Partial<AMetricRun>;
/** POST /playground/run 的入参：prompt 传模板原文，变量替换与 warnings 由后端做 */
export interface APlaygroundMessage { role: 'system' | 'user' | 'assistant'; content: string }
export interface APlaygroundInput {
  prompt: string; vars: Record<string, string>; model?: string; temperature?: number; max_tokens?: number;
  /** 多轮消息模式（与 prompt 二选一；提供后后端忽略 prompt） */
  messages?: APlaygroundMessage[];
  /** OpenAI function tools（最多 4 个） */
  tools?: unknown[];
  /** 结构化输出 JSON Schema：后端包装成 json_response 工具 */
  response_schema?: Record<string, unknown>;
}
export interface APlaygroundResult {
  output: string; model?: string; latency_ms?: number;
  usage?: { input_tokens?: number; output_tokens?: number };
  cost_usd?: number; warnings?: string[];
}

// ---------- P0-4 / P0-5 / P1-6：量表取值、标注锁、指标监控 ----------
/** 分类量表的一档：value 是它对应的 0..1 显式分值（旧数据是纯字符串，后端读时折算） */
export interface AScoreCategory { label: string; value: number }
/** 评分量表：numeric / categorical / boolean / text（text 不打分，只记自由文本） */
export interface AScoreScale {
  kind: 'numeric' | 'categorical' | 'boolean' | 'text';
  min?: number; max?: number; categories?: AScoreCategory[];
  description?: string; archived?: boolean;
}
/** GET /evaluator-configs 的新形状：多了 archived 与带分值的量表（AEvalConfig 仍兼容老字段） */
export type AEvaluatorConfigView = AEvalConfig & { archived?: boolean; scale?: AScoreScale };
/** POST /annotations/{id}/decide：除了样本，还回报人工评分有没有回写成功 */
export interface AAnnotationDecideResult { item: AAnnotationItem; score_written?: boolean; score_warn?: string }
/** GET /annotations?next=1：领取到的样本；队列空了就是 null */
export interface AAnnotationNext { item: AAnnotationItem | null }
/** GET /annotations?after=<id>：游标之后的 N 条（只读，不锁） */
export interface AAnnotationPage { items: AAnnotationItem[]; cursor?: string }
export type AMonitorKind = 'eval_schedule' | 'metric';
export type AMonitorView = 'traces' | 'spans';
// score_avg / score_pass_rate：评分类指标（按评估器汇总窗口内的 eval_scores）
export type AMonitorMetric = 'count' | 'error_rate' | 'p95_ms' | 'cost_usd' | 'score_avg' | 'score_pass_rate';
/** POST /monitors（kind=metric）：阈值必填，filter 与 query 同义 */
export interface AMetricMonitorInput {
  id?: string; kind: 'metric'; name: string; view: AMonitorView; filter?: string;
  metric: AMonitorMetric; window_minutes: number; evaluator?: string;
  alert_threshold: number; warning_threshold?: number; comparator: '>' | '<'; enabled: boolean;
}
/** POST /monitors/{id}/run（kind=metric）：本轮的指标值、判定线与严重度 */
export interface AMetricRun {
  monitor_id?: string; kind?: string; view?: string; metric?: string;
  value: number; threshold: number; severity: 'ok' | 'warning' | 'alert'; matched: boolean;
  /** 窗口内没有数据：此时 severity 恒为 ok，且不更新最近值 */
  no_data?: boolean;
  took_ms: number; messages?: string[];
}

// ---------- P0-3 数据集条目 ----------
/** 一条数据集样本：source_trace_id 非空=来自链路（可回放），空的=纯文本（要先跑模型） */
export interface ADatasetItemRun {
  ts_ms: number; output?: string; model?: string; latency_ms?: number; cost_usd?: number;
}
export interface ADatasetItem {
  id: string; input: string; expected?: string; metadata?: Record<string, string>;
  source_trace_id?: string; source_span_id?: string;
  status?: 'active' | 'archived'; created_ms?: number;
  version?: number; run_history?: ADatasetItemRun[];
  last_output?: string; last_run_ms?: number; last_cost_usd?: number;
}
/** POST /datasets/{id}/items：只给 source_trace_id 也行，input/expected 会从链路里取 */
export interface ADatasetItemInput {
  input?: string; expected?: string; metadata?: Record<string, string>;
  source_trace_id?: string; source_span_id?: string;
}
/** POST /datasets/{id}/items/{itemId}/run：模型输出 + 回写的规则评估分数 */
export interface ADatasetItemRun {
  item: ADatasetItem; output?: string; model?: string; latency_ms?: number; cost_usd?: number;
  trace_id?: string; warnings?: string[];
  scores?: { evaluator: string; score: number; label: string; reasoning?: string }[];
}

/** PATCH / DELETE 共用入口：数据集条目的改与软删要带 JSON body，现有 get/post/del 不覆盖 PATCH */
async function sendJSON<T>(path: string, method: 'PATCH' | 'DELETE', body?: unknown): Promise<T> {
  const res = await fetch(withScope(path), {
    method,
    headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: 'no-store',
  });
  if (!res.ok) throw new Error(await reasonOf(res));
  return (await res.json().catch(() => ({}))) as T;
}

// ---------- P1-7 Prompt 发布能力（labels / config / commit_message / tags） ----------
/** 一版的推理参数：可空，空表示沿用线上默认 */
export interface APromptConfig { temperature?: number; max_tokens?: number; [key: string]: number | string | undefined }
/** 版本的发布信息：labels 是指针（production = 线上生效版本），一个 label 只指向一个版本 */
export interface APromptRelease {
  labels?: string[]; tags?: string[];
  config?: APromptConfig;
  commit_message?: string;
}
/** GET /prompts 的版本条目：APromptVersion 加上发布信息 */
export type APromptVersionRelease = APromptVersion & APromptRelease;
/** POST /prompts 的入参：整版保存；带 set_label 时只切 label（不新建版本） */
export interface APromptSaveBody extends APromptRelease {
  name: string; version: string | number; body?: string; model?: string; notes?: string; set_label?: string;
}
export interface APromptLabelResult { prompt: APromptVersionRelease; label: string }
