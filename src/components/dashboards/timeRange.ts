import { asRecord, asString, type Raw } from './model';

export interface ResolvedPanelTime {
  from: number;
  to: number;
  compareFrom?: number;
  compareTo?: number;
  overridden: boolean;
  compare: boolean;
  warnings: string[];
  zoomBehavior: string;
  hideTimeOverride: boolean;
  colorMode: string;
}

export function resolvePanelTime(
  raw: Raw,
  parent: { from: number; to: number },
  parentRelative = true,
): ResolvedPanelTime {
  let from = parent.from;
  let to = parent.to;
  let overridden = false;
  const warnings: string[] = [];

  const timeFrom = parseDurationMs(asString(raw.timeFrom));
  if (timeFrom != null) {
    if (parentRelative) {
      const span = Math.abs(timeFrom);
      if (span > 0) {
        from = Math.max(parent.from, parent.to - span);
        to = parent.to;
        overridden = true;
      }
    } else {
      warnings.push('父级是绝对时间范围，已忽略 panel.timeFrom');
    }
  }

  const shift = parseDurationMs(asString(raw.timeShift));
  if (shift != null && shift !== 0) {
    // Grafana's positive timeShift means "look this far into the past".
    const delta = shift > 0 ? -shift : Math.abs(shift);
    from += delta;
    to += delta;
    overridden = true;
  }

  const comparison = asRecord(raw.timeCompare);
  const compareWith = asString(raw.compareWith) || asString(comparison.compareWith);
  let compareFrom: number | undefined;
  let compareTo: number | undefined;
  if (compareWith) {
    const span = to - from;
    let offset = span;
    if (compareWith !== 'previous' && compareWith !== 'previousPeriod') {
      const parsed = parseDurationMs(compareWith);
      if (parsed == null || parsed === 0) {
        warnings.push(`无法识别 compareWith=${compareWith}，已跳过对比查询`);
      } else {
        offset = Math.abs(parsed);
      }
    }
    if (offset > 0) {
      compareFrom = from - offset;
      compareTo = to - offset;
    }
  }

  return {
    from,
    to,
    compareFrom,
    compareTo,
    overridden,
    compare: compareFrom != null && compareTo != null && compareTo > compareFrom,
    warnings,
    zoomBehavior: asString(raw.zoomBehavior) || 'panel_and_dashboard',
    hideTimeOverride: raw.hideTimeOverride === true,
    colorMode: asString(comparison.colorMode) || 'standard',
  };
}

export function parseDurationMs(raw: string): number | null {
  const value = raw.trim().toLowerCase();
  if (!value) return null;
  const match = /^([+-]?)(\d+(?:\.\d+)?)(ms|s|m|h|d|w)$/.exec(value);
  if (!match) return null;
  const amount = Number(match[2]);
  if (!Number.isFinite(amount)) return null;
  const unit = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
    w: 7 * 86_400_000,
  }[match[3]];
  if (!unit) return null;
  return (match[1] === '-' ? -1 : 1) * amount * unit;
}

export function panelTimeSummary(timing: ResolvedPanelTime): string {
  const span = Math.max(0, timing.to - timing.from);
  const range = `${formatDuration(span)} 窗口`;
  return timing.compare ? `${range} · 同期对比` : range;
}

export function formatDuration(ms: number): string {
  if (ms >= 7 * 86_400_000) return `${trim(ms / (7 * 86_400_000))}w`;
  if (ms >= 86_400_000) return `${trim(ms / 86_400_000)}d`;
  if (ms >= 3_600_000) return `${trim(ms / 3_600_000)}h`;
  if (ms >= 60_000) return `${trim(ms / 60_000)}m`;
  if (ms >= 1000) return `${trim(ms / 1000)}s`;
  return `${Math.round(ms)}ms`;
}

function trim(value: number): string {
  return value.toFixed(2).replace(/\.?0+$/, '');
}
