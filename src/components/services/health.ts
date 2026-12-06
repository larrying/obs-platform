// 服务健康度：列表里的红/黄/绿环、行左侧色条、详情页状态胶囊共用这一份阈值。
//
// 为什么必须只有一份：同一行既画环又画色条，详情页还画胶囊；阈值写两处就会
// 出现「列表绿色、详情 ALERT」这种自相矛盾的结论。环的颜色只由错误率决定，
// 颜色取 token（--ok / --warn / --bad），不写死色值，深色主题自动跟随。
export type ServiceHealth = 'ok' | 'warn' | 'bad';

/** 错误率阈值（百分比）：>=12% 判异常（红），>=1% 判警告（黄），其余健康（绿）。 */
export const SERVICE_HEALTH_BAD_PCT = 12;
export const SERVICE_HEALTH_WARN_PCT = 1;

export const SERVICE_HEALTH_LABEL: Record<ServiceHealth, string> = { ok: '健康', warn: '警告', bad: '异常' };

/** 错误率（百分比）：分母为 0 时算 0，不能靠接口保证 count>0。 */
export function serviceErrorRate(errors: number, count: number): number {
  return count > 0 ? (errors / count) * 100 : 0;
}

export function serviceHealth(errorRatePct: number): ServiceHealth {
  if (errorRatePct >= SERVICE_HEALTH_BAD_PCT) return 'bad';
  if (errorRatePct >= SERVICE_HEALTH_WARN_PCT) return 'warn';
  return 'ok';
}

/** 环/色条的颜色：与 Pill 的 state 同名，样式表里 --ok/--warn/--bad 已经是语义 token。 */
export function serviceHealthColor(h: ServiceHealth): string {
  return `var(--${h})`;
}
