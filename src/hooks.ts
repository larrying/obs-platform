import { useCallback } from 'react';
import { useSearchParams } from 'react-router-dom';

export type Compare = 'off' | 'prev' | 'yesterday' | 'week';

const MIN: Record<string, number> = { '15m': 15, '1h': 60, '6h': 360, '24h': 1440 };

// 时间窗与对比基线放进 URL（Datadog 的 ?from_ts=&to_ts=&live= 思路），
// 这样任何状态都能复制分享，reviewer 的「深链回落」问题才算真修掉。
export function useRange() {
  const [sp, setSp] = useSearchParams();
  const range = sp.get('range') ?? '1h';
  const compare = (sp.get('compare') ?? 'off') as Compare;
  const customFrom = sp.get('from') ? Number(sp.get('from')) : null;
  const patch = useCallback((kv: Record<string, string | null>) => {
    const next = new URLSearchParams(sp);
    for (const [k, v] of Object.entries(kv)) { if (v == null || v === '') next.delete(k); else next.set(k, v); }
    setSp(next, { replace: true });
  }, [sp, setSp]);

  const setRange = useCallback((r: string) => patch({ range: r, from: null, to: null }), [patch]);
  const setCompare = useCallback((c: Compare) => patch({ compare: c }), [patch]);
  // 直方图框选 → 绝对时间窗
  const zoom = useCallback((from: number, to: number) => patch({ range: 'custom', from: String(Math.round(from)), to: String(Math.round(to)) }), [patch]);

  const minutes = customFrom ? Math.max(1, Math.round((Date.now() - customFrom) / 60000)) : (MIN[range] ?? 60);
  const label = customFrom && sp.get('to') ? '自定义区间' : (Object.entries(MIN).find(([k]) => k === range)?.[0] ?? range);
  return { range, setRange, compare, setCompare, minutes, zoom, label, isCustom: !!customFrom, from: customFrom, to: sp.get('to') ? Number(sp.get('to')) : null };
}

// 对比基线：prev = 往前平移一个窗口；昨日/上周另算。
// （之前 'prev' 返回 null，导致「对比上一时段」永远画不出线 —— reviewer 抓到的 A4）
export function shiftForCompare<T extends { ts: number }>(points: T[], compare: Compare, windowMinutes = 60): T[] {
  const shift =
    compare === 'prev' ? windowMinutes * 60000 :
    compare === 'yesterday' ? 86400000 :
    compare === 'week' ? 7 * 86400000 : 0;
  if (!shift || !points.length) return [];
  return points.map(p => ({ ...p, ts: p.ts - shift }));
}
