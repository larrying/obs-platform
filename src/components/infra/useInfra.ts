// 基础设施取数 hooks：清单 / 单主机时序。
//
// 与指标页、日志页同一套取数定式（AbortController + retry tick，加载超过 800ms 才出骨架，
// 失败保留上一次成功结果），但本车道自带状态机，**不 import 其它车道的 hooks**：
// 改一边的取数逻辑不该牵动另一边。
import { useEffect, useRef, useState } from 'react';
import { isApiError } from '@obs/data';
import {
  fetchInfraHostDetail,
  fetchInfraList,
  type InfraHostDetail,
  type InfraKind,
  type InfraList,
  type InfraRange,
} from './infraApi';

/** P5：加载超过 800ms 才显示骨架（快请求不该闪一下骨架）。 */
export const SKELETON_DELAY_MS = 800;

/** 失败原因：状态码 + 中文原因（后端错误体 {"error":"…"} 本身就是中文）。 */
export interface ApiFailure {
  status: number;
  message: string;
}

export function toApiFailure(err: unknown): ApiFailure {
  if (isApiError(err)) return { status: err.status, message: err.message };
  if (err instanceof Error) return { status: 0, message: err.message };
  return { status: 0, message: String(err) };
}

function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

function useDelayedFlag(reset: unknown, active: boolean): boolean {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    if (!active) {
      setSlow(false);
      return;
    }
    const timer = setTimeout(() => setSlow(true), SKELETON_DELAY_MS);
    return () => clearTimeout(timer);
    // reset 参与依赖：换请求（换时间窗/重试）时重新计时
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reset, active]);
  return slow;
}

export interface ResourceState<T> {
  data: T | null;
  loading: boolean;
  /** 本次加载已超过 800ms（只有这时才渲染骨架屏）。 */
  slow: boolean;
  error: ApiFailure | null;
  retry: () => void;
}

/**
 * 一次取数。key=null 表示「本次不发请求」（例如抽屉没打开），页面保持空态而不是伪装成
 * 一次成功的空结果。identity 变化（换行/换主机）时先清掉旧数据，避免抽屉先显示上一个
 * 资源的图再跳变；只有时间窗变化时保留旧数据（换窗口不该闪白）。
 */
function useResource<T>(
  key: string | null,
  identity: string,
  load: (signal: AbortSignal) => Promise<T>,
): ResourceState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [loading, setLoading] = useState(key !== null);
  const [tick, setTick] = useState(0);
  const slow = useDelayedFlag(`${key ?? ''}|${tick}`, loading);

  // load 每次渲染都是新函数（闭包里带着最新的 range/kind）；用 ref 取最新的一份，
  // 效果只按 key/tick 触发，不会因为函数身份变化而重复请求。
  const loadRef = useRef(load);
  loadRef.current = load;

  useEffect(() => {
    setData(null);
    setError(null);
  }, [identity]);

  useEffect(() => {
    if (key === null) {
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    setError(null);
    loadRef.current(ctrl.signal)
      .then(d => {
        if (!alive) return;
        setData(d);
        setLoading(false);
      })
      .catch(err => {
        if (!alive || isAbort(err)) return;
        setError(toApiFailure(err));
        setLoading(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [key, tick]);

  return { data, loading, slow, error, retry: () => setTick(t => t + 1) };
}

/** 资源清单：kind + 时间窗决定一次请求。 */
export function useInfraList(kind: InfraKind, range: InfraRange): ResourceState<InfraList> {
  return useResource<InfraList>(`${kind}|${range.from}|${range.to}`, kind, signal =>
    fetchInfraList(kind, range, signal),
  );
}

/** 单主机时序：name 为空串时不发请求（抽屉关闭）。 */
export function useInfraHostDetail(name: string, range: InfraRange): ResourceState<InfraHostDetail> {
  return useResource<InfraHostDetail>(
    name ? `${name}|${range.from}|${range.to}` : null,
    name,
    signal => fetchInfraHostDetail(name, range, signal),
  );
}
