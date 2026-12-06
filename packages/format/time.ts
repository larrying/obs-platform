// 时间窗、时刻、时长、相对时间。
// 结论先行：所有输入/输出都是“毫秒数”或“本地时间字符串”，不做时区换算。

/** 页面 TimeRange 的四个预设档位。 */
export type WindowKey = '1h' | '6h' | '24h' | '7d';

export const WINDOW_MS: Record<WindowKey, number> = {
  '1h': 3_600_000,
  '6h': 21_600_000,
  '24h': 86_400_000,
  '7d': 604_800_000,
};

const MINUTE_MS = 60_000;

/**
 * 时间窗 → 绝对毫秒区间。
 *
 * to 向上取整到整分钟，与后端的相对窗口口径一致（server/internal/api/api.go parseRange：
 * now.Truncate(minute).Add(minute)）。两边算法一致，隔几秒打开两个页面才不会看到不同的计数。
 */
export function parseWindow(win: WindowKey, now: number = Date.now()): { from: number; to: number } {
  const span = WINDOW_MS[win];
  if (!span) throw new RangeError(`parseWindow: 未知时间窗 ${JSON.stringify(win)}`);
  const to = Math.ceil(now / MINUTE_MS) * MINUTE_MS;
  return { from: to - span, to };
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 本地时刻：默认 HH:mm:ss；withDate 时给 MM-DD HH:mm:ss（跨天列表用）。 */
export function fmtTime(ms: number, withDate = false): string {
  const d = new Date(ms);
  const clock = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  return withDate ? `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${clock}` : clock;
}

/**
 * 时长：沿用页面既有的 ms() 口径（<1s 给 ms，<60s 给 s），更长的跨度再进 m/h，
 * 否则 7 天窗口的 P99 会显示成 "604800.00s"。
 */
export function fmtDuration(ms: number): string {
  if (ms < 1000) return `${ms < 1 ? ms.toFixed(2) : Math.round(ms)}ms`;
  if (ms < MINUTE_MS) return `${(ms / 1000).toFixed(2)}s`;
  if (ms < 3_600_000) return `${(ms / MINUTE_MS).toFixed(1)}m`;
  return `${(ms / 3_600_000).toFixed(1)}h`;
}

/** 相对时间（未来时间按“刚刚”处理，时钟偏差不该显示成“-3 分钟前”）。 */
export function fmtRelative(ts: number, now: number = Date.now()): string {
  const diff = now - ts;
  if (diff < 5_000) return '刚刚';
  if (diff < MINUTE_MS) return `${Math.floor(diff / 1000)} 秒前`;
  if (diff < 3_600_000) return `${Math.floor(diff / MINUTE_MS)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return `${Math.floor(diff / 86_400_000)} 天前`;
}
