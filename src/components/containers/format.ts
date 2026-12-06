// 容器页的数字格式：只做展示，不改数值；接口没给的字段显示「—」（不是 0）。
// 口径写在这里，报告与截图里的「1.2 核」「512 MiB」「3d 4h」都能按同一份规则复算。

/** 去掉小数尾零（"1.20" → "1.2"、"0.500" → "0.5"），整数原样返回。 */
function trimZeros(s: string): string {
  return s.includes('.') ? s.replace(/0+$/, '').replace(/\.$/, '') : s;
}

/**
 * 核数：>= 10 保留 1 位、>= 1 保留 2 位、其余保留 3 位（0.053 核看得出量级），0 显示 0。
 * undefined = 接口没给这个值 → 「—」。
 */
export function fmtCores(v: number | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  if (v === 0) return '0';
  const a = Math.abs(v);
  const digits = a >= 10 ? 1 : a >= 1 ? 2 : 3;
  return trimZeros(v.toFixed(digits));
}

const BYTE_UNITS = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];

/** 字节：1024 进制，单位后保留 1 位小数；< 1 KiB 显示整字节。undefined → 「—」。 */
export function fmtBytes(v: number | undefined): string {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  if (v <= 0) return '0 B';
  let n = v;
  let i = 0;
  while (n >= 1024 && i < BYTE_UNITS.length - 1) {
    n /= 1024;
    i += 1;
  }
  return i === 0 ? `${Math.round(n)} B` : `${trimZeros(n.toFixed(1))} ${BYTE_UNITS[i]}`;
}

/** 运行时长：只显示最大的两级（3d 4h / 5h 12m / 42s）；undefined 或 0 显示「—」。 */
export function fmtUptime(seconds: number | undefined): string {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) return '—';
  const s = Math.floor(seconds);
  const d = Math.floor(s / 86400);
  const h = Math.floor((s % 86400) / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  if (m > 0) return `${m}m ${sec}s`;
  return `${sec}s`;
}

/** 计数（重启次数等）：undefined → 「—」。 */
export function fmtCount(v: number | undefined): string {
  return typeof v === 'number' && Number.isFinite(v) ? String(Math.round(v)) : '—';
}
