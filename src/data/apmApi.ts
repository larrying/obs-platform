import { apiFetch } from '@obs/data';

export interface ApmFunnelStep {
  id?: string;
  step_order: number;
  name?: string;
  description?: string;
  service_name: string;
  span_name: string;
  filters?: { op?: string; items?: Array<{ key: string; op: string; value?: unknown }> };
  latency_pointer: 'start' | 'end';
  latency_type?: 'p90' | 'p95' | 'p99' | '';
  has_errors: boolean;
}

export interface ApmFunnel {
  funnel_id: string;
  funnel_name: string;
  description?: string;
  tags?: string[];
  steps: ApmFunnelStep[];
  version: number;
  created_at?: number;
  updated_at?: number;
  created_by?: string;
  updated_by?: string;
}

export interface ApmFunnelList {
  items: ApmFunnel[];
  total: number;
  page: number;
  size: number;
}

export interface ApmFunnelAnalytics {
  total: number;
  from_ms: number;
  to_ms: number;
  conversion_rate: number;
  avg_duration_ms: number;
  latency_p99_ms: number;
  error_count: number;
  steps: Array<{
    step_order: number; name?: string; service_name?: string; span_name?: string;
    count: number; conversion: number; conversion_rate: number; error_count: number;
  }>;
  transitions: Array<{ from_order: number; to_order: number; conversion: number; conversion_rate: number; error_rate: number }>;
  slowest_traces: Array<Record<string, unknown>>;
  error_traces: Array<Record<string, unknown>>;
}

export interface ApmExceptionGroup {
  group_id: string; exception_type: string; exception_message: string; service: string; span_name?: string;
  count: number; first_seen_ms: number; last_seen_ms: number;
  error_id?: string; timestamp_ms?: number; sample_trace_id?: string; sample_span_id?: string;
}

export interface ApmExceptionEvent {
  group_id: string; error_id: string; timestamp_ms: number;
  exception_type: string; exception_message: string; service: string; span_name?: string;
  trace_id: string; span_id: string;
  attributes?: Record<string, unknown>;
  events?: Array<Record<string, unknown>>;
  stack_trace?: string;
  status?: string;
}

export const apmApi = {
  listFunnels: (query: { q?: string; sort?: string; dir?: string; page?: number; size?: number } = {}) =>
    apiFetch<ApmFunnelList>('/api/v1/apm/funnels', { query: { ...query } }),
  createFunnel: (body: { funnel_name: string; description?: string; tags?: string[] }) =>
    apiFetch<{ funnel_id: string; funnel: ApmFunnel }>('/api/v1/apm/funnels', { method: 'POST', body }),
  getFunnel: (id: string) => apiFetch<ApmFunnel>(`/api/v1/apm/funnels/${encodeURIComponent(id)}`),
  updateFunnel: (id: string, body: { funnel_name?: string; description?: string; tags?: string[]; version?: number }) =>
    apiFetch<ApmFunnel>(`/api/v1/apm/funnels/${encodeURIComponent(id)}`, { method: 'PUT', body }),
  updateFunnelSteps: (id: string, steps: ApmFunnelStep[], version?: number) =>
    apiFetch<ApmFunnel>(`/api/v1/apm/funnels/${encodeURIComponent(id)}/steps`, { method: 'PUT', body: { steps, version } }),
  deleteFunnel: (id: string) =>
    apiFetch<{ deleted: boolean }>(`/api/v1/apm/funnels/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  funnelAnalytics: (id: string, from: string | number, to?: string | number, steps?: ApmFunnelStep[]) =>
    apiFetch<ApmFunnelAnalytics>(`/api/v1/apm/funnels/${encodeURIComponent(id)}/analytics/overview`, {
      method: 'POST', body: { from, ...(to != null ? { to } : {}), ...(steps ? { steps } : {}) },
    }),
  validateFunnel: (id: string, steps?: ApmFunnelStep[]) =>
    apiFetch<{ valid: boolean; warnings?: string[]; error?: string }>(`/api/v1/apm/funnels/${encodeURIComponent(id)}/analytics/validate`, {
      method: 'POST', body: { steps },
    }),
  listExceptions: (body: { from?: number | string; to?: number | string; q?: string; service?: string; exceptionType?: string; limit?: number; offset?: number }) =>
    apiFetch<{ items: ApmExceptionGroup[]; total: number; page: number; size: number }>('/api/v1/apm/exceptions/list', {
      method: 'POST', body,
    }),
  countExceptions: (body: { from?: number | string; to?: number | string; q?: string; service?: string; exceptionType?: string }) =>
    apiFetch<{ count: number }>('/api/v1/apm/exceptions/count', { method: 'POST', body }),
  exceptionGroup: (groupId: string, errorId?: string, timestamp?: number | string) =>
    apiFetch<ApmExceptionEvent>(`/api/v1/apm/exceptions/groups/${encodeURIComponent(groupId)}`, {
      query: { ...(errorId ? { errorId } : {}), ...(timestamp ? { timestamp } : {}) },
    }),
  listExceptionsSorted: (body: { from?: number | string; to?: number | string; q?: string; service?: string; exceptionType?: string; tags?: string[]; sort?: string; order?: string; limit?: number; offset?: number }) =>
    apiFetch<{ items: ApmExceptionGroup[]; total: number; page: number; size: number }>('/api/v1/apm/exceptions/list', { method: 'POST', body }),
  exceptionEvent: (errorId: string) =>
    apiFetch<ApmExceptionEvent>(`/api/v1/apm/exceptions/events/${encodeURIComponent(errorId)}`),
  exceptionNeighbors: (errorId: string, groupId?: string, timestamp?: number) =>
    apiFetch<{ prev_error_id?: string; prev_timestamp_ms?: number; next_error_id?: string; next_timestamp_ms?: number }>(
      `/api/v1/apm/exceptions/events/${encodeURIComponent(errorId)}/neighbors`,
      { query: { ...(groupId ? { groupId } : {}), ...(timestamp ? { timestamp } : {}) } },
    ),
  traceThread: (traceId: string, query: { cursor?: string; limit?: number; spanId?: string } = {}) =>
    apiFetch<{ items: ApmExceptionEvent[]; total: number; next_cursor?: string }>(`/api/v1/apm/traces/${encodeURIComponent(traceId)}/thread`, {
      query: { ...query },
    }),
  traceSpans: (traceId: string, query: { view?: string; query?: string; limit?: number; offset?: number } = {}) =>
    apiFetch<{ spans: Array<Record<string, unknown>>; total: number; truncated: boolean }>(`/api/v1/apm/traces/${encodeURIComponent(traceId)}/spans`, {
      query: { ...query },
    }),
  traceSummary: (traceId: string) =>
    apiFetch<Record<string, unknown>>(`/api/v1/apm/traces/${encodeURIComponent(traceId)}/summary`),
  traceSpan: (traceId: string, spanId: string) =>
    apiFetch<Record<string, unknown>>(`/api/v1/apm/traces/${encodeURIComponent(traceId)}/spans/${encodeURIComponent(spanId)}`),
  traceHighlights: (traceId: string) =>
    apiFetch<Record<string, unknown>>(`/api/v1/apm/traces/${encodeURIComponent(traceId)}/highlights`),
  serviceOperations: (name: string, from: string) =>
    apiFetch<{ items: Array<Record<string, unknown>>; total: number }>(`/api/v1/apm/services/${encodeURIComponent(name)}/operations`, { query: { from } }),
};
