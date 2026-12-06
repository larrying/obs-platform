// 指标取数 hooks：目录 / 单指标元数据 / 一次 range 查询。
//
// 与日志页同一套取数原语（AbortController + runTick 重试、加载超过 800ms 才出骨架），
// 但**不 import src/components/logs/**：两条车道各自持有自己的状态机，
// 一边改取数逻辑不会牵动另一边；只有 DOM 契约之外的纯函数才考虑共享。
import { useEffect, useRef, useState } from 'react';
import { isApiError } from '@obs/data';
import {
  fetchMetricMetadata,
  fetchMetricsCatalog,
  queryMetrics,
  type MetricMetadata,
  type MetricsCatalog,
  type MetricsQueryParams,
  type MetricsQueryResult,
} from '../../data/metrics';

/** P5：加载超过 800ms 才显示骨架屏（快请求不该闪一下骨架）。 */
export const SKELETON_DELAY_MS = 800;

/** 失败原因：状态码 + 中文原因（后端错误体 {"error":"..."} 已经是中文）。 */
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
    // reset 参与依赖：重新发起请求时重新计时（骨架只在「确实慢」时出现）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reset, active]);
  return slow;
}

export interface ResourceState<T> {
  data: T | null;
  loading: boolean;
  /** 已加载超过 800ms（只有这时才渲染骨架屏）。 */
  slow: boolean;
  error: ApiFailure | null;
  retry: () => void;
}

/** 指标目录：一次拉全量，页面内搜索/筛选都在客户端做（目录接口不支持分页参数）。 */
export function useMetricsCatalog(): ResourceState<MetricsCatalog> {
  const [data, setData] = useState<MetricsCatalog | null>(null);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [loading, setLoading] = useState(true);
  const [tick, setTick] = useState(0);
  const slow = useDelayedFlag(tick, loading);

  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    setError(null);
    fetchMetricsCatalog(ctrl.signal)
      .then(catalog => {
        if (!alive) return;
        setData(catalog);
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
  }, [tick]);

  return { data, loading, slow, error, retry: () => setTick(t => t + 1) };
}

// 元数据缓存：分组下拉与详情抽屉经常要同一个指标（点目录 → 看抽屉），
// 不缓存就要为同一个名字发两次请求；name → 结果按进程生命周期保留（元数据不随时间变）。
const metadataCache = new Map<string, MetricMetadata>();

/** 单指标元数据（为空名字时不发请求）。 */
export function useMetricMetadata(name: string): ResourceState<MetricMetadata> {
  const cached = name ? metadataCache.get(name) ?? null : null;
  const [data, setData] = useState<MetricMetadata | null>(cached);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const slow = useDelayedFlag(name + '|' + tick, loading);

  // 换指标时立刻切到缓存值：抽屉不能先显示上一个指标的标签再跳变。
  const last = useRef<string>('');
  useEffect(() => {
    if (last.current === name) return;
    last.current = name;
    setData(name ? metadataCache.get(name) ?? null : null);
    setError(null);
  }, [name]);

  useEffect(() => {
    if (!name) {
      setLoading(false);
      return;
    }
    if (metadataCache.has(name)) {
      setData(metadataCache.get(name) ?? null);
      setLoading(false);
      return;
    }
    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    setError(null);
    fetchMetricMetadata(name, ctrl.signal)
      .then(meta => {
        metadataCache.set(name, meta);
        if (!alive) return;
        setData(meta);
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
  }, [name, tick]);

  return { data, loading, slow, error, retry: () => setTick(t => t + 1) };
}

export interface MetricsQueryState {
  data: MetricsQueryResult | null;
  loading: boolean;
  slow: boolean;
  error: ApiFailure | null;
}

/**
 * 一次 range 查询。params=null 表示「本次不发请求」（表达式为空时页面保持空态，
 * 不伪装成一次成功的空结果）。参数身份用字符串比较：params 每次渲染都是新对象。
 */
export function useMetricsQuery(params: MetricsQueryParams | null, runTick: number): MetricsQueryState {
  const [state, setState] = useState<MetricsQueryState>({ data: null, loading: params !== null, slow: false, error: null });
  const key = params ? [params.from, params.to, params.step, params.expr].join('|') : '';

  useEffect(() => {
    if (!params) return;
    const ctrl = new AbortController();
    let alive = true;
    setState(s => ({ ...s, loading: true, error: null }));
    const slowTimer = setTimeout(() => {
      if (alive) setState(s => ({ ...s, slow: true }));
    }, SKELETON_DELAY_MS);
    queryMetrics(params, ctrl.signal)
      .then(data => {
        if (!alive) return;
        setState({ data, loading: false, slow: false, error: null });
      })
      .catch(err => {
        if (!alive || isAbort(err)) return;
        setState(s => ({ data: s.data, loading: false, slow: false, error: toApiFailure(err) }));
      });
    return () => {
      alive = false;
      clearTimeout(slowTimer);
      ctrl.abort();
    };
    // key 已经编码了 params 的全部字段；runTick 用于「运行 / 重试」强制重取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, runTick]);

  return state;
}
