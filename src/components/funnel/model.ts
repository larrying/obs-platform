// 漏斗的几何与比率：全部是纯函数，页面上每个数字都能手算复算。
//
// 三个量之间的关系（也是验收时手算的式子）：
//   条形宽度 = count[i] / total           （total = count[0]，满格 = 进入漏斗的全部链路）
//   相对上一步 = count[i] / count[i-1]
//   相对首步   = conversion[i] = count[i] / count[0]（后端算好的，保留 3 位）

/** 条形宽度（%）：count / total * 100，钳到 0..100；total 为 0 时给 0，不画一根满格的空条。 */
export function barWidthPct(count: number, total: number): number {
  if (!Number.isFinite(count) || !Number.isFinite(total) || total <= 0) return 0;
  return Math.max(0, Math.min(100, (count / total) * 100));
}

/** 相对上一步的转化率（%）：首步恒为 100%，上一步为 0 时给 0（0/0 不能变成 100%）。 */
export function prevStepPct(counts: number[], i: number): number {
  if (i <= 0) return 100;
  const prev = counts[i - 1] ?? 0;
  if (!Number.isFinite(prev) || prev <= 0) return 0;
  const cur = counts[i] ?? 0;
  return Number.isFinite(cur) ? (cur / prev) * 100 : 0;
}

/** 百分比文案：一位小数（66.7%）。非有限值按 0.0% 渲染，不出现 NaN/null。 */
export function pct1(v: number): string {
  return (Number.isFinite(v) ? v : 0).toFixed(1) + '%';
}

/**
 * 每一步的颜色：品牌紫（hsl 272）沿色相走到青（180），步进越深越冷。
 * 用 hsl 而不是写死十六进制：深浅色主题下都能看清（背景走 --surface）。
 */
export function stepGradient(i: number, n: number): string {
  const t = n <= 1 ? 0 : i / (n - 1);
  const h1 = 272 - 92 * t;
  const h2 = h1 - 22;
  return `linear-gradient(90deg, hsl(${h1} 62% 52%), hsl(${h2} 70% 45%))`;
}
