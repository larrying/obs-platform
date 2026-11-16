// 统一把「列表页的筛选状态」写进 URL：刷新不丢、复制链接能还原、后退可回。
// 做法同 Datadog 的探索器：时间窗与筛选都放在 URL 查询串里，页面状态只是它的投影。
import { useCallback, useMemo } from 'react';
import { useSearchParams } from 'react-router-dom';

export function useUrlState<T extends Record<string, string>>(defaults: T) {
  const [sp, setSp] = useSearchParams();
  const state = useMemo(() => {
    const out = { ...defaults } as T;
    for (const k of Object.keys(defaults)) {
      const v = sp.get(k);
      if (v != null && v !== '') out[k as keyof T] = v as T[keyof T];
    }
    return out;
  }, [sp, defaults]);

  const set = useCallback((patch: Partial<T>) => {
    setSp(prev => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(patch)) {
        if (v == null || v === '' || v === (defaults as Record<string, string>)[k]) next.delete(k);
        else next.set(k, String(v));
      }
      return next;
    }, { replace: true });
  }, [setSp, defaults]);

  return [state, set] as const;
}

/** 列表页统一用法：err 有值就渲染 ErrorState，而不是空态。 */
export function errText(e: unknown) {
  const s = e instanceof Error ? e.message : String(e);
  return s.replace(/^\d{3}\s*/, '');
}
