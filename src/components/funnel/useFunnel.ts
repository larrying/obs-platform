// 漏斗取数：按「steps + 时间窗」取一次，改输入不重取（只有点「运行」或重试才发请求）。
//
// 定式与其它车道一致（AbortController + retry tick + 加载超过 800ms 才出骨架），
// 差别只有一处：换一组 steps / 换窗口时**先清掉旧结果**——上一次的转化率如果留在新
// 步骤下面，读者会把旧数字当成新步骤的答案。
import { useEffect, useMemo, useRef, useState } from 'react';
import { isApiError } from '@obs/data';
import { fetchFunnel, type FunnelRange, type FunnelResult, type FunnelStepInput } from './funnelApi';

/** 失败原因：状态码 + 中文原文（后端错误体 {"error":"…"} 本身就是中文）。 */
export interface FunnelFailure {
  status: number;
  message: string;
}

export interface FunnelState {
  data: FunnelResult | null;
  loading: boolean;
  /** 本次加载已超过 800ms（只有这时才渲染骨架屏，快请求不闪）。 */
  slow: boolean;
  error: FunnelFailure | null;
  retry: () => void;
}

export interface FunnelQuery {
  steps: FunnelStepInput[];
  range: FunnelRange;
}

const SKELETON_DELAY_MS = 800;

function toFailure(err: unknown): FunnelFailure {
  if (isApiError(err)) return { status: err.status, message: err.message };
  if (err instanceof Error) return { status: 0, message: err.message };
  return { status: 0, message: String(err) };
}

function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

export function useFunnel(query: FunnelQuery): FunnelState {
  const key = useMemo(
    () => JSON.stringify({ steps: query.steps, from: query.range.from, to: query.range.to }),
    [query.steps, query.range.from, query.range.to],
  );
  const [data, setData] = useState<FunnelResult | null>(null);
  const [error, setError] = useState<FunnelFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [slow, setSlow] = useState(false);
  const [tick, setTick] = useState(0);

  // query 每次渲染都是新对象；用 ref 取最新的一份，效果只按 key/tick 触发。
  const queryRef = useRef(query);
  queryRef.current = query;

  useEffect(() => {
    setSlow(false);
    if (!loading) return;
    const timer = setTimeout(() => setSlow(true), SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
    // 只有「正在加载」时计时；key/tick 变化会重新计时
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [loading, key, tick]);

  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    setData(null);
    setError(null);
    setLoading(true);
    const q = queryRef.current;
    fetchFunnel(q.steps, q.range, ctrl.signal)
      .then(d => {
        if (!alive) return;
        setData(d);
        setLoading(false);
      })
      .catch(err => {
        if (!alive || isAbort(err)) return;
        setError(toFailure(err));
        setLoading(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [key, tick]);

  return { data, loading, slow, error, retry: () => setTick(t => t + 1) };
}
