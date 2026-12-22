import type { QuerySeries } from '../../data/metricPromApi';
import { asArray, asRecord, asString, type DashboardPanel } from './model';

export interface HistogramBucket {
  le: number;
  value: number;
  index: number;
}

export interface HeatmapMatrix {
  xLabels: string[];
  yLabels: string[];
  data: [number, number, number][];
}

export function panelReduceCalc(panel: DashboardPanel): string {
  const reduceOptions = asRecord(asRecord(panel.raw.options).reduceOptions);
  const calcs = asArray(reduceOptions.calcs);
  return asString(calcs[0]) || 'lastNotNull';
}

export function reduceSeriesValue(item: QuerySeries, calc = 'lastNotNull'): number | null {
  const values = item.points.map(([, value]) => Number(value)).filter(Number.isFinite);
  if (!values.length) return null;
  switch (calc) {
    case 'last': return Number(item.points[item.points.length - 1]?.[1] ?? values[values.length - 1]);
    case 'first': return values[0];
    case 'mean':
    case 'avg': return values.reduce((a, b) => a + b, 0) / values.length;
    case 'sum': return values.reduce((a, b) => a + b, 0);
    case 'min': return Math.min(...values);
    case 'max': return Math.max(...values);
    case 'count': return values.length;
    case 'lastNotNull':
    default: return values[values.length - 1];
  }
}

export function histogramBuckets(series: QuerySeries[], calc = 'lastNotNull'): HistogramBucket[] {
  return series
    .filter(item => item.labels?.le != null)
    .map((item, index) => ({
      le: Number(item.labels?.le),
      value: reduceSeriesValue(item, calc) ?? 0,
      index,
    }))
    .filter(item => Number.isFinite(item.le))
    .sort((a, b) => a.le - b.le);
}

export function heatmapMatrix(
  series: QuerySeries[],
  range: { from: number; to: number },
  heatBuckets = 12,
): HeatmapMatrix {
  const span = Math.max(1, range.to - range.from);
  const bucketMs = span / heatBuckets;
  const xLabels = Array.from({ length: heatBuckets }, (_, index) => {
    const ts = range.from + bucketMs * index;
    return new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  });
  const allYLabels = [...new Set(series.flatMap(item =>
    Object.entries(item.labels ?? {}).map(([k, v]) => `${k}=${v}`)))];
  const yLabels = allYLabels.length ? allYLabels.slice(0, 12) : series.map((item, index) => item.name || `series ${index + 1}`);
  const data: [number, number, number][] = [];
  series.forEach((item, y) => {
    const rowIndex = allYLabels.length ? Math.min(y, yLabels.length - 1) : y;
    for (const [rawTs, rawVal] of item.points) {
      const ts = Number(rawTs);
      const value = Number(rawVal);
      if (!Number.isFinite(ts) || !Number.isFinite(value)) continue;
      const x = Math.max(0, Math.min(heatBuckets - 1, Math.floor(((ts - range.from) / span) * heatBuckets)));
      data.push([x, rowIndex, value]);
    }
  });
  return { xLabels, yLabels, data };
}
