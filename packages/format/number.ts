// 数字格式化：计数、字节、百分比、紧凑量纲。

/** 千分位计数。digits 是小数位（默认 0）。非有限值统一给 "—"，页面不用自己判 NaN。 */
export function fmtNum(v: number, digits = 0): string {
  if (!Number.isFinite(v)) return '—';
  const fixed = Math.abs(v).toFixed(digits);
  const [int, frac] = fixed.split('.');
  const grouped = int.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  return `${v < 0 ? '-' : ''}${grouped}${frac ? `.${frac}` : ''}`;
}

/** 字节：1024 进制，B/KB/MB/GB/TB/PB；与存储页现有口径一致（1536 → 1.5 KB）。 */
const BYTE_UNITS = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'] as const;

export function fmtBytes(bytes: number, digits = 1): string {
  if (!Number.isFinite(bytes)) return '—';
  const sign = bytes < 0 ? '-' : '';
  let n = Math.abs(bytes);
  let unit = 0;
  while (n >= 1024 && unit < BYTE_UNITS.length - 1) {
    n /= 1024;
    unit += 1;
  }
  return `${sign}${unit === 0 ? Math.round(n) : n.toFixed(digits)} ${BYTE_UNITS[unit]}`;
}

/**
 * 百分比：入参已经是百分点（后端 error_rate / rate 都是 0-100），不再乘 100。
 * 与页面既有的 pct(v, d) 同口径。
 */
export function fmtPct(percent: number, digits = 1): string {
  if (!Number.isFinite(percent)) return '—';
  return `${percent.toFixed(digits)}%`;
}

/** 紧凑量纲：与页面既有 nf 的档位一致（1e4 起走 k，1e6 走 M，1e9 走 B）。 */
export function fmtCompact(v: number): string {
  if (!Number.isFinite(v)) return '—';
  const n = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (n >= 1e9) return `${sign}${(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `${sign}${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e4) return `${sign}${(n / 1e3).toFixed(1)}k`;
  return `${sign}${Math.round(n)}`;
}
