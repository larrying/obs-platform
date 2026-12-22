import { apiFetch } from '@obs/data';
import type { PromQuery } from './metricPromApi';

export interface DashboardSummary {
  uid: string;
  title: string;
  description: string;
  tags: string[];
  panel_count: number;
  version: number;
  created_ms?: number;
  created_by?: string;
  updated_ms: number;
  updated_by: string;
  warning_count: number;
  imported_from?: string;
  starred?: boolean;
  datasources?: string[];
  panel_types?: string[];
}

export interface DashboardRecord {
  uid: string;
  title: string;
  description: string;
  tags: string[];
  doc: Record<string, unknown>;
  version: number;
  created_ms: number;
  created_by: string;
  updated_ms: number;
  updated_by: string;
}

export interface DashboardComponentLink {
  dashboard_uid?: string;
  kind: 'host' | 'container' | 'db' | 'middleware';
  component: string;
  relation?: 'auto' | 'manual';
  role?: 'primary' | 'related';
}

export interface ImportWarning {
  path: string;
  code: string;
  message: string;
}

export interface ImportReport {
  uid: string;
  title: string;
  applied: Record<string, number>;
  warnings: ImportWarning[];
  blocked: ImportWarning[];
  components: DashboardComponentLink[];
}

export interface ImportPreview {
  report: ImportReport;
  conflict: boolean;
  existing_version?: number;
  dry_run: true;
}

export interface DashboardImportResult {
  dashboard: DashboardRecord;
  report: ImportReport;
  links: DashboardComponentLink[];
  overwritten?: boolean;
}

export interface RelatedDashboard {
  uid: string;
  title: string;
  description: string;
  tags: string[];
  version: number;
  updated_ms: number;
  updated_by: string;
  warning_count: number;
  imported_from?: string;
  relation: 'auto' | 'manual';
  role: 'primary' | 'related';
  is_default: boolean;
  components: DashboardComponentLink[];
}

export type DashboardVariableValue = {
  values: string[];
  multi?: boolean;
};

export interface DashboardQueryPanel {
  id: string;
  targets: PromQuery[];
  from?: number;
  to?: number;
  compareFrom?: number;
  compareTo?: number;
  maxDataPoints?: number;
  minInterval?: string;
  step?: string;
}

export interface DashboardQuerySeries {
  refId: string;
  name: string;
  labels: Record<string, string>;
  points: [number, number][];
}

export interface DashboardQueryError {
  status: number;
  message: string;
}

export interface DashboardPanelResult {
  state: 'done' | 'empty' | 'error' | 'cancelled';
  series: DashboardQuerySeries[];
  warnings: string[];
  error: DashboardQueryError | null;
  meta: {
    effectiveStepMs: number;
    seriesReturned: number;
    seriesLimit: number;
    truncated: boolean;
    deduped: boolean;
    durationMs: number;
  };
}

export interface DashboardQueryResponse {
  results: Record<string, DashboardPanelResult>;
  tookMs: number;
}

export interface DashboardListFacets {
  tags?: string[];
  datasources?: string[];
  panel_types?: string[];
  creators?: string[];
}

export interface DashboardListQuery {
  q?: string;
  tag?: string;
  starred?: boolean;
  datasource_type?: string;
  panel_type?: string;
  created_by?: string;
  sort?: string;
  order?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

export function listDashboards(p: DashboardListQuery = {}, signal?: AbortSignal) {
  return apiFetch<{ items: DashboardSummary[]; total: number; limit: number; offset: number; facets?: DashboardListFacets }>(
    '/api/v1/platform/dashboards',
    {
      query: {
        q: p.q, tag: p.tag,
        starred: p.starred ? 1 : undefined,
        datasource_type: p.datasource_type, panel_type: p.panel_type,
        created_by: p.created_by, sort: p.sort, order: p.order,
        limit: p.limit ?? 50, offset: p.offset ?? 0,
      },
      signal,
    },
  );
}

export function getDashboard(uid: string, signal?: AbortSignal) {
  return apiFetch<{ dashboard: DashboardRecord; links: DashboardComponentLink[]; starred: boolean }>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}`,
    { signal },
  );
}

export function createDashboard(body: {
  title: string;
  description?: string;
  tags?: string[];
  doc?: Record<string, unknown>;
}) {
  return apiFetch<{ dashboard: DashboardRecord }>('/api/v1/platform/dashboards', {
    method: 'POST',
    body,
  });
}

export function saveDashboard(
  uid: string,
  dashboard: Record<string, unknown>,
  version: number,
  message = '',
) {
  return apiFetch<{ dashboard: DashboardRecord }>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}`,
    { method: 'PUT', body: { dashboard, version, message } },
  );
}

export function setDashboardStar(uid: string, starred: boolean) {
  return apiFetch<{ starred: boolean }>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}/star`,
    { method: starred ? 'PUT' : 'DELETE' },
  );
}

export function cloneDashboard(uid: string) {
  return apiFetch<{ dashboard: DashboardRecord }>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}/clone`,
    { method: 'POST' },
  );
}

export interface DashboardVersionSummary {
  dashboard_uid: string;
  version: number;
  title: string;
  description: string;
  tags: string[];
  message: string;
  created_ms: number;
  created_by: string;
}

export interface DashboardVersionRecord extends DashboardVersionSummary {
  doc: Record<string, unknown>;
}

export function listDashboardVersions(uid: string, limit = 50, offset = 0, signal?: AbortSignal) {
  return apiFetch<{ items: DashboardVersionSummary[]; total: number; limit: number; offset: number }>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}/versions`,
    { query: { limit, offset }, signal },
  );
}

export function getDashboardVersion(uid: string, version: number, signal?: AbortSignal) {
  return apiFetch<{ version: DashboardVersionRecord }>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}/versions/${version}`,
    { signal },
  );
}

export function restoreDashboardVersion(uid: string, version: number, currentVersion: number) {
  return apiFetch<{ dashboard: DashboardRecord }>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}/versions/${version}/restore`,
    { method: 'POST', body: { version: currentVersion } },
  );
}

export function deleteDashboard(uid: string) {
  return apiFetch<{ deleted: string }>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}`,
    { method: 'DELETE' },
  );
}

export function previewDashboardImport(
  dashboard: Record<string, unknown>,
  links: DashboardComponentLink[] = [],
) {
  return apiFetch<ImportPreview>('/api/v1/platform/dashboards/import', {
    method: 'POST',
    query: { dryRun: 1 },
    body: { dashboard, links },
  });
}

export function importDashboard(
  dashboard: Record<string, unknown>,
  options: {
    onConflict?: 'error' | 'overwrite' | 'clone';
    links?: DashboardComponentLink[];
  } = {},
) {
  return apiFetch<DashboardImportResult>('/api/v1/platform/dashboards/import', {
    method: 'POST',
    query: { onConflict: options.onConflict ?? 'error' },
    body: { dashboard, links: options.links ?? [] },
  });
}

export function exportDashboard(uid: string, raw = false) {
  return apiFetch<Record<string, unknown>>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}/export`,
    { query: raw ? { raw: 1 } : undefined, timeoutMs: 15_000 },
  );
}

export function queryDashboard(
  body: {
    from: number;
    to: number;
    vars: Record<string, DashboardVariableValue>;
    panels: DashboardQueryPanel[];
  },
  signal?: AbortSignal,
) {
  return apiFetch<DashboardQueryResponse>('/api/v1/platform/dashboards/query', {
    method: 'POST',
    body,
    signal,
    timeoutMs: 15_000,
  });
}

export function queryDashboardVariable(
  query: string,
  signal?: AbortSignal,
  vars: Record<string, DashboardVariableValue> = {},
) {
  return apiFetch<{ values: string[]; truncated: boolean }>(
    '/api/v1/platform/dashboards/variables/query',
    { method: 'POST', body: { query, vars }, signal, timeoutMs: 10_000 },
  );
}

export function listRelatedDashboards(
  kind: DashboardComponentLink['kind'],
  component = '',
  signal?: AbortSignal,
) {
  return apiFetch<{ items: RelatedDashboard[]; total: number }>(
    '/api/v1/platform/dashboards/related',
    { query: { kind, component }, signal },
  );
}

export function replaceDashboardLinks(uid: string, links: DashboardComponentLink[]) {
  return apiFetch<{ links: DashboardComponentLink[] }>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}/links`,
    { method: 'PUT', body: { links } },
  );
}

export function setDefaultDashboard(uid: string, kind: DashboardComponentLink['kind'], component: string) {
  return apiFetch<{ default: string }>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}/default`,
    { method: 'POST', body: { kind, component } },
  );
}

export function clearDefaultDashboard(uid: string, kind: DashboardComponentLink['kind'], component: string) {
  return apiFetch<{ cleared: boolean }>(
    `/api/v1/platform/dashboards/${encodeURIComponent(uid)}/default`,
    { method: 'DELETE', query: { kind, component } },
  );
}
