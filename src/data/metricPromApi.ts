import { apiFetch } from '@obs/data';

export interface DatasourceRef {
  type?: string;
  uid?: string;
}

/** Grafana Prometheus target shape stored in panel JSON and Explore state. */
export interface PromQuery {
  refId: string;
  datasource?: DatasourceRef;
  expr: string;
  range?: boolean;
  instant?: boolean;
  rangeAndInstant?: boolean;
  format?: string;
  legendFormat?: string;
  editorMode?: 'builder' | 'code';
  exemplar?: boolean;
  hinting?: boolean;
  interval?: string;
  intervalMs?: number;
  maxDataPoints?: number;
  hide?: boolean;
  disabled?: boolean;
  // Grafana __expr__ server-side expression target.
  type?: string;
  expression?: string;
}

export interface ScopedVarValue {
  values: string[];
  text?: string[];
  multi?: boolean;
}

export interface PromQueryBatch {
  requestId?: string;
  from: number;
  to: number;
  interval?: string;
  intervalMs?: number;
  maxDataPoints?: number;
  scopedVars?: Record<string, ScopedVarValue>;
  targets: PromQuery[];
}

export interface QuerySeries {
  refId?: string;
  name?: string;
  labels: Record<string, string>;
  points: [number, number][];
}

export interface QueryError {
  status: number;
  message: string;
}

export interface QueryResultMeta {
  source: string;
  effectiveStepMs?: number;
  seriesReturned: number;
  seriesLimit: number;
  dataPoints: number;
  truncated: boolean;
  deduped: boolean;
  durationMs: number;
}

export interface QueryResult {
  refId: string;
  state: 'done' | 'empty' | 'error' | 'cancelled';
  type: 'series' | 'scalar';
  series: QuerySeries[];
  scalar: number | null;
  warnings: string[];
  error: QueryError | null;
  meta: QueryResultMeta;
}

export interface QueryBatchResponse {
  results: Record<string, QueryResult>;
  tookMs: number;
}

export function queryPrometheusBatch(body: PromQueryBatch, signal?: AbortSignal) {
  return apiFetch<QueryBatchResponse>('/api/v1/query', {
    method: 'POST',
    body: { signal: 'metrics', ...body },
    signal,
    timeoutMs: 20_000,
  });
}

export interface CatalogCapabilities {
  search: boolean;
  stats: boolean;
  temporality: boolean;
}

export interface CatalogMetric {
  name: string;
  type: string;
  help: string;
  unit: string;
}

export interface CatalogPage {
  metrics: CatalogMetric[];
  source: string;
  truncated: boolean;
  total: number;
  limit: number;
  offset: number;
  units?: string[];
  capabilities: CatalogCapabilities;
}

export function fetchCatalog(
  p: {
    q?: string;
    type?: string;
    unit?: string;
    sort?: string;
    order?: 'asc' | 'desc';
    limit?: number;
    offset?: number;
  } = {},
  signal?: AbortSignal,
) {
  return apiFetch<CatalogPage>('/api/v1/metrics/catalog', {
    query: {
      q: p.q, type: p.type, unit: p.unit, sort: p.sort, order: p.order,
      limit: p.limit ?? 50, offset: p.offset ?? 0,
    },
    signal,
    timeoutMs: 12_000,
  });
}

export interface MetricLabel {
  name: string;
  values: string[];
  value_count?: number;
}

export interface MetricOverlay {
  source: string;
  metric: string;
  description: string | null;
  unit: string | null;
  alias: string | null;
  preferred_visualization: string | null;
  updated_ms: number;
  updated_by: string;
}

export interface MetricMetadata {
  name: string;
  type: string;
  help: string;
  unit: string;
  labels: MetricLabel[];
  source: {
    type: string;
    help: string;
    unit: string;
    labels?: MetricLabel[];
  };
  overlay?: MetricOverlay;
  effective: {
    type: string;
    help: string;
    unit: string;
    alias?: string | null;
    preferred_visualization?: string | null;
    labels?: MetricLabel[];
  };
}

export function fetchMetricMetadata(name: string, signal?: AbortSignal) {
  return apiFetch<MetricMetadata>(`/api/v1/metrics/${encodeURIComponent(name)}/metadata`, {
    signal, timeoutMs: 10_000,
  });
}

export function saveMetricOverlay(name: string, body: {
  description?: string;
  unit?: string;
  alias?: string;
  preferred_visualization?: string;
}) {
  return apiFetch<{ overlay: MetricOverlay }>(
    `/api/v1/metrics/${encodeURIComponent(name)}/overlay`,
    { method: 'PUT', body },
  );
}

export function deleteMetricOverlay(name: string) {
  return apiFetch<{ deleted: string }>(
    `/api/v1/metrics/${encodeURIComponent(name)}/overlay`,
    { method: 'DELETE' },
  );
}

export function fetchMetricStats(name: string, signal?: AbortSignal) {
  return apiFetch<{
    metric: string;
    supported: boolean;
    reason: string;
    samples?: number;
    series?: number;
    last_received_ms?: number;
    capabilities: CatalogCapabilities;
  }>(`/api/v1/metrics/${encodeURIComponent(name)}/stats`, { signal });
}

export interface MetricReference {
  uid: string;
  title: string;
  version: number;
  updated_ms: number;
}

export function fetchMetricReferences(name: string, signal?: AbortSignal) {
  return apiFetch<{
    metric: string;
    dashboards: MetricReference[];
    alerts: Array<{ id: string; name: string; kind: string; enabled: boolean }>;
    truncated: boolean;
  }>(`/api/v1/metrics/${encodeURIComponent(name)}/references`, {
    signal, timeoutMs: 10_000,
  });
}

export function inspectMetric(body: {
  target: PromQuery;
  from: number;
  to: number;
}, signal?: AbortSignal) {
  return apiFetch<{
    result: QueryResult;
    query: string;
    stepMs: number;
  }>('/api/v1/metrics/inspect', {
    method: 'POST', body, signal, timeoutMs: 8000,
  });
}

export interface SavedView {
  id: string;
  name: string;
  source: string;
  visibility: 'private' | 'shared';
  query_payload: Record<string, unknown>;
  time_settings: Record<string, unknown>;
  tags: string[];
  version: number;
  created_ms: number;
  created_by: string;
  updated_ms: number;
  updated_by: string;
  starred: boolean;
}

export function listSavedViews(p: {
  source?: string;
  scope?: 'mine' | 'shared';
  q?: string;
  starred?: boolean;
  limit?: number;
  offset?: number;
}, signal?: AbortSignal) {
  return apiFetch<{ items: SavedView[]; total: number; limit: number; offset: number }>(
    '/api/v1/saved-views',
    {
      query: {
        source: p.source, scope: p.scope, q: p.q,
        starred: p.starred ? 1 : undefined,
        limit: p.limit ?? 50, offset: p.offset ?? 0,
      },
      signal,
    },
  );
}

export function createSavedView(body: {
  name: string;
  source?: string;
  visibility?: 'private' | 'shared';
  query_payload: Record<string, unknown>;
  time_settings: Record<string, unknown>;
  tags?: string[];
}) {
  return apiFetch<{ view: SavedView }>('/api/v1/saved-views', { method: 'POST', body });
}

export function fetchSavedView(id: string, signal?: AbortSignal) {
  return apiFetch<{ view: SavedView }>(`/api/v1/saved-views/${encodeURIComponent(id)}`, { signal });
}

export function updateSavedView(id: string, body: Partial<SavedView> & { version: number }) {
  return apiFetch<{ view: SavedView }>(`/api/v1/saved-views/${encodeURIComponent(id)}`, {
    method: 'PUT', body,
  });
}

export function deleteSavedView(id: string) {
  return apiFetch<{ deleted: string }>(`/api/v1/saved-views/${encodeURIComponent(id)}`, {
    method: 'DELETE',
  });
}

export function cloneSavedView(id: string) {
  return apiFetch<{ view: SavedView }>(
    `/api/v1/saved-views/${encodeURIComponent(id)}/clone`,
    { method: 'POST' },
  );
}

export function setSavedViewStar(id: string, starred: boolean) {
  return apiFetch<{ starred: boolean }>(
    `/api/v1/saved-views/${encodeURIComponent(id)}/star`,
    { method: starred ? 'PUT' : 'DELETE' },
  );
}

