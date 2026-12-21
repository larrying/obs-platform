// Shared display-only helpers for Prometheus series. Query transport lives in
// metricPromApi.ts and always uses Grafana PromQuery targets.

export interface SeriesStats {
  count: number;
  avg: number;
  min: number;
  max: number;
  last: number;
}

export function seriesName(labels: Record<string, string>, metricName = ''): string {
  const base = metricName || labels.__name__ || '';
  const parts = Object.entries(labels)
    .filter(([key]) => key !== '__name__')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`);
  if (!parts.length) return base || 'series';
  return `${base ? base + ' ' : ''}{${parts.join(',')}}`;
}

export function seriesLabelMap(labels: Record<string, string>): { name: string; value: string }[] {
  return Object.entries(labels)
    .filter(([key]) => key !== '__name__')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, value]) => ({ name, value }));
}

export function seriesValues(points: [number, number][]): number[] {
  return points.map(([, value]) => value).filter(Number.isFinite);
}

export function seriesStats(points: [number, number][] | number[]): SeriesStats | null {
  const vals = typeof points[0] === 'number'
    ? points as number[]
    : seriesValues(points as [number, number][]);
  if (!vals.length) return null;
  let sum = 0;
  let min = vals[0];
  let max = vals[0];
  for (const value of vals) {
    sum += value;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  return {
    count: vals.length,
    avg: sum / vals.length,
    min,
    max,
    last: vals[vals.length - 1],
  };
}

export function formatMetricValue(value: number): string {
  if (!Number.isFinite(value)) return '—';
  const abs = Math.abs(value);
  if (abs === 0) return '0';
  if (abs >= 1000) return value.toFixed(0);
  if (abs >= 100) return value.toFixed(1);
  if (abs >= 1) return value.toFixed(2);
  if (abs >= 0.01) return value.toFixed(4);
  return value.toExponential(2);
}
