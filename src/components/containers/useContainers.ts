// 容器页取数：ComponentSpec container/kubernetes 实例端点，配一个四态状态机。
//
// 与指标页同一套取舍（那边在 src/components/metrics/useMetrics.ts，这里不跨车道 import，
// 两条车道各自持有自己的取数状态机，改一边不会牵动另一边）：
//   - 加载超过 800ms 才出骨架屏（快请求不该闪一下骨架）；
//   - 失败保留上一次成功结果（错误块就地插在上方，列表不被清空）；
//   - 「重试」必须真的重发请求（只清 error 的话依赖没变，effect 不会重跑）。
import { useEffect, useState } from 'react';
import { isApiError } from '@obs/data';
import { fetchContainers, type ContainersResult } from './model';

/** P5：加载超过 800ms 才显示骨架屏。 */
export const SKELETON_DELAY_MS = 800;

export interface ContainersFailure {
  /** HTTP 状态码；0 表示没拿到响应（超时/连接断开）。 */
  status: number;
  /** 后端错误体里的中文原因（去掉了状态码前缀）。 */
  message: string;
}

function toFailure(err: unknown): ContainersFailure {
  if (isApiError(err)) return { status: err.status, message: err.message };
  if (err instanceof Error) return { status: 0, message: err.message };
  return { status: 0, message: String(err) };
}

function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

export interface ContainersResource {
  data: ContainersResult | null;
  loading: boolean;
  /** 已加载超过 800ms（只有这时才渲染骨架屏）。 */
  slow: boolean;
  error: ContainersFailure | null;
  retry: () => void;
}

/**
 * @param params  时间范围（毫秒）。null 表示还没拿到时间窗，不发请求。
 * @param refreshKey 自动刷新 tick：变一次重取一次（顶栏时间窗变化不需要它，params 会变）。
 */
export function useContainers(params: { from: number; to: number } | null, refreshKey = 0): ContainersResource {
  const [data, setData] = useState<ContainersResult | null>(null);
  const [error, setError] = useState<ContainersFailure | null>(null);
  const [loading, setLoading] = useState(params !== null);
  const [slow, setSlow] = useState(false);
  const [tick, setTick] = useState(0);

  const from = params?.from ?? 0;
  const to = params?.to ?? 0;
  const active = params !== null;

  useEffect(() => {
    if (!active) {
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    setError(null);
    fetchContainers({ from, to }, ctrl.signal)
      .then(res => {
        if (!alive) return;
        setData(res);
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
  }, [active, from, to, tick, refreshKey]);

  // 骨架屏延迟：每次重新发起请求都重新计时。
  useEffect(() => {
    if (!loading) {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
  }, [loading, from, to, tick, refreshKey]);

  return { data, loading, slow, error, retry: () => setTick(t => t + 1) };
}
