import { apiFetch } from '@obs/data';
import type { InfraKind } from './infraApi';

export type ComponentKind = InfraKind | 'container';

export interface ComponentMetricSpec {
  id: string;
  label: string;
  unit: string;
  query: string;
  agg: string;
}

export interface ComponentSpec {
  id: string;
  kind: string;
  display_name: string;
  exporter: string;
  presence_query: string;
  instance_label: string;
  overview: ComponentMetricSpec[];
  instance_cols: ComponentMetricSpec[];
  instance_series: ComponentMetricSpec[];
}

export interface ComponentKPI extends ComponentMetricSpec {
  value: number | null;
}

export interface ComponentInstance {
  id: string;
  labels: Record<string, string>;
  values: Record<string, number | null>;
}

export interface ComponentPoint {
  ts: number;
  value: number;
}

export interface ComponentSeriesData {
  labels: Record<string, string>;
  points: ComponentPoint[];
}

export interface ComponentSeries {
  id: string;
  label: string;
  unit: string;
  query: string;
  data: ComponentSeriesData[];
}

export interface ComponentOverview {
  kind: string;
  component: string;
  display_name: string;
  exporter: string;
  connected: boolean;
  presence: { query: string; supported: boolean; message: string };
  spec: ComponentSpec;
  kpis: ComponentKPI[];
  overview_series: ComponentSeries[];
  top_instances: ComponentInstance[];
  instance_count: number;
}

export interface ComponentInstances {
  kind: string;
  component: string;
  items: ComponentInstance[];
  total: number;
  limit: number;
  offset: number;
}

export interface ComponentInstanceSeries {
  kind: string;
  component: string;
  instance: string;
  from: number;
  to: number;
  step_ms: number;
  series: ComponentSeries[];
}

export function fetchComponentOverview(
  kind: ComponentKind,
  component: string,
  range: { from: number; to: number },
  signal?: AbortSignal,
) {
  return apiFetch<ComponentOverview>(
    `/api/v1/infra/${encodeURIComponent(kind)}/${encodeURIComponent(component)}/overview`,
    { query: range, signal, timeoutMs: 8000 },
  );
}

export function fetchComponentInstances(
  kind: ComponentKind,
  component: string,
  range: { from: number; to: number },
  options: { q?: string; limit?: number; offset?: number } = {},
  signal?: AbortSignal,
) {
  return apiFetch<ComponentInstances>(
    `/api/v1/infra/${encodeURIComponent(kind)}/${encodeURIComponent(component)}/instances`,
    {
      query: {
        ...range,
        q: options.q || undefined,
        limit: options.limit ?? 50,
        offset: options.offset ?? 0,
      },
      signal,
      timeoutMs: 8000,
    },
  );
}

export function fetchComponentInstanceSeries(
  kind: ComponentKind,
  component: string,
  instance: string,
  range: { from: number; to: number },
  signal?: AbortSignal,
) {
  return apiFetch<ComponentInstanceSeries>(
    `/api/v1/infra/${encodeURIComponent(kind)}/${encodeURIComponent(component)}/instances/${encodeURIComponent(instance)}/series`,
    { query: range, signal, timeoutMs: 8000 },
  );
}

export function formatComponentValue(value: number | null | undefined, unit: string): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—';
  switch (unit) {
    case 'percent':
      return `${value.toFixed(1)}%`;
    case 'percentunit':
      return `${(value * 100).toFixed(1)}%`;
    case 'reqps':
      return `${compact(value)} req/s`;
    case 'bytes':
      return bytes(value);
    case 'ms':
      return `${compact(value)} ms`;
    case 's':
      return `${compact(value)} s`;
    default:
      return compact(value);
  }
}

function compact(value: number): string {
  const abs = Math.abs(value);
  if (abs >= 1_000_000_000) return `${trim(value / 1_000_000_000)}B`;
  if (abs >= 1_000_000) return `${trim(value / 1_000_000)}M`;
  if (abs >= 1_000) return `${trim(value / 1_000)}K`;
  return trim(value);
}

function trim(value: number): string {
  return value.toFixed(Math.abs(value) >= 100 ? 1 : 2).replace(/\.?0+$/, '');
}

function bytes(value: number): string {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB'];
  let n = value;
  let unit = 0;
  while (Math.abs(n) >= 1024 && unit < units.length - 1) {
    n /= 1024;
    unit++;
  }
  return `${trim(n)} ${units[unit]}`;
}
