// 日志取数 hooks：查询 / 字段字典 / 上下文 / Live 轮询。
//
// 没有用 TanStack Query：应用根节点没挂 QueryClientProvider（src/main.tsx），
// 这里用「AbortController + 递增 runTick」做最小可用的取数原语，
// 语义与 P5 对齐：错误原样暴露（不伪装成空数据）、骨架屏延迟 800ms 才出现。
import { useEffect, useRef, useState } from 'react';
import { isApiError } from '@obs/data';
import {
  fetchLogContext,
  fetchLogFields,
  queryLogs,
  type LogField,
  type LogQueryParams,
  type LogQueryResult,
  type LogRecord,
} from '../../data/logs';

/** P5：加载超过 800ms 才显示骨架屏（快请求不该闪一下骨架）。 */
export const SKELETON_DELAY_MS = 800;

/** Live 列表上限（与 SigNoz 的 MAX_LOGS_LIST_SIZE 同值，防止长时间挂着吃内存）。 */
export const MAX_LIVE_ROWS = 1000;

export interface ApiFailure {
  /** HTTP 状态；0 = 没能拿到响应（网络/超时）。 */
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

export interface LogQueryState {
  data: LogQueryResult | null;
  loading: boolean;
  /** 已加载超过 800ms（只有这时才渲染骨架屏）。 */
  slow: boolean;
  error: ApiFailure | null;
}

/**
 * 一次日志查询。params=null 表示「本次不发请求」（过滤表达式非法时保留上一次结果，
 * 这是 P1「非法表达式不清空结果」的实现）。
 */
export function useLogQuery(params: LogQueryParams | null, runTick: number): LogQueryState {
  const [state, setState] = useState<LogQueryState>({ data: null, loading: params !== null, slow: false, error: null });
  // 参数身份用字符串比较：params 是每次渲染新建的对象，直接进依赖会无限重取。
  const key = params
    ? [params.requestType, params.from, params.to, params.step, params.limit ?? 0, params.groupBy.join(','), params.filter].join('|')
    : '';

  useEffect(() => {
    if (!params) return;
    const ctrl = new AbortController();
    let alive = true;
    setState(s => ({ ...s, loading: true, error: null }));
    const slowTimer = setTimeout(() => {
      if (alive) setState(s => ({ ...s, slow: true }));
    }, SKELETON_DELAY_MS);
    queryLogs(params, ctrl.signal)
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
    // key 已经编码了 params 的全部字段；runTick 用于「重试 / 刷新」强制重取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, runTick]);

  return state;
}

/** 字段字典：查询条 chips 的字段下拉来源；失败时页面退化为内置的 severity/service/body。 */
export function useLogFields(): { fields: LogField[]; error: ApiFailure | null; retry: () => void } {
  const [fields, setFields] = useState<LogField[]>([]);
  const [error, setError] = useState<ApiFailure | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    fetchLogFields(ctrl.signal)
      .then(list => {
        if (!alive) return;
        setFields(list);
        setError(null);
      })
      .catch(err => {
        if (!alive || isAbort(err)) return;
        setError(toApiFailure(err));
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [tick]);

  return { fields, error, retry: () => setTick(t => t + 1) };
}

export interface LogContextState {
  rows: LogRecord[];
  loading: boolean;
  error: ApiFailure | null;
  retry: () => void;
}

/** 详情抽屉的「上下文」：同服务前后各 N 条，锚点包含在内。 */
export function useLogContext(id: string, before: number, after: number, enabled: boolean): LogContextState {
  const [state, setState] = useState<Omit<LogContextState, 'retry'>>({ rows: [], loading: false, error: null });
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (!enabled || !id) {
      setState({ rows: [], loading: false, error: null });
      return;
    }
    const ctrl = new AbortController();
    let alive = true;
    setState(s => ({ ...s, loading: true, error: null }));
    fetchLogContext(id, before, after, ctrl.signal)
      .then(rows => {
        if (alive) setState({ rows, loading: false, error: null });
      })
      .catch(err => {
        if (!alive || isAbort(err)) return;
        setState({ rows: [], loading: false, error: toApiFailure(err) });
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, before, after, enabled, tick]);

  return { ...state, retry: () => setTick(t => t + 1) };
}

/** 按 id 拉单条日志（深链 activeId 指向当前结果之外时补数据）。 */
export function useLogRecord(id: string, enabled: boolean): { row: LogRecord | null; loading: boolean; error: ApiFailure | null } {
  const [state, setState] = useState<{ row: LogRecord | null; loading: boolean; error: ApiFailure | null }>({
    row: null,
    loading: false,
    error: null,
  });

  useEffect(() => {
    if (!enabled || !id) {
      setState({ row: null, loading: false, error: null });
      return;
    }
    const ctrl = new AbortController();
    let alive = true;
    setState({ row: null, loading: true, error: null });
    // 没有 GET /logs/{id}：用 context 接口取 before=after=0，后端会返回锚点本身。
    fetchLogContext(id, 0, 0, ctrl.signal)
      .then(rows => {
        if (alive) setState({ row: rows[0] ?? null, loading: false, error: null });
      })
      .catch(err => {
        if (!alive || isAbort(err)) return;
        setState({ row: null, loading: false, error: toApiFailure(err) });
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [id, enabled]);

  return state;
}

export interface LiveTail {
  rows: LogRecord[];
  /** 轮询追加的条数（与初始查询的命中数分开计数，数字才不会混在一起）。 */
  appended: number;
  paused: boolean;
  /** 用户滚离顶部时自动暂停，回到顶部自动恢复（P2 Live 的要求）。 */
  autoPaused: boolean;
  error: ApiFailure | null;
  pause: () => void;
  resume: () => void;
  handleScroll: (atTop: boolean) => void;
}

/**
 * Live 视图：对同一个 /api/v1/query 轮询，用「上一批最大时间戳 + 1」作为游标增量拉取，
 * 新行插到头部、按 id 去重、上限 MAX_LIVE_ROWS。
 *
 * 为什么用游标而不是每次重查整个窗口：重查会整表替换，滚动位置与「新日志」高亮都会跳；
 * 增量只追加新行，暂停/恢复的语义才成立。
 */
export function useLiveTail(opts: {
  filter: string;
  enabled: boolean;
  /** 初始结果（来自列表查询，保证 Live 首屏与列表一致）。 */
  seed: LogRecord[];
  /** seed 对应的查询身份；变了才重置（filter / 时间窗 / 手动刷新）。 */
  seedKey: string;
  intervalMs?: number;
}): LiveTail {
  const { filter, enabled, seed, seedKey, intervalMs = 1000 } = opts;
  const [rows, setRows] = useState<LogRecord[]>(seed);
  const [appended, setAppended] = useState(0);
  const [paused, setPaused] = useState(false);
  const [autoPaused, setAutoPaused] = useState(false);
  const [error, setError] = useState<ApiFailure | null>(null);
  const cursor = useRef(0);
  const seen = useRef<Set<string>>(new Set());

  // 查询身份变化（改过滤/时间窗/点刷新）→ 用新的初始结果重置游标与去重表。
  useEffect(() => {
    setRows(seed);
    setAppended(0);
    setError(null);
    seen.current = new Set(seed.map(r => r.id));
    // 游标不能超过「现在」：日志源按分钟出桶时，最后半个桶里可能有 ts > to 的记录，
    // 直接拿它当游标会让下一次轮询出现 from > to（后端 400）。
    cursor.current = Math.min(Date.now(), seed.reduce((max, r) => Math.max(max, r.timestamp_ms), 0));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [seedKey, seed]);

  useEffect(() => {
    if (!enabled || paused || autoPaused) return;
    let alive = true;
    const pull = async () => {
      const now = Date.now();
      const from = Math.min(cursor.current > 0 ? cursor.current + 1 : now - 60_000, now);
      const to = now + 1000;
      try {
        const res = await queryLogs({
          from,
          to,
          filter,
          groupBy: [],
          step: '',
          limit: 200,
          requestType: 'rows',
        });
        if (!alive || res.type !== 'rows') return;
        // 只靠 id 去重，不再用「timestamp >= from」过滤：日志源按分钟出桶时，
        // 桶内时间戳可能晚于 from，用时间戳做二次过滤会漏掉每个新分钟开头的几条。
        const fresh = res.rows.filter(r => !seen.current.has(r.id));
        setError(null);
        if (!fresh.length) return;
        for (const r of fresh) {
          seen.current.add(r.id);
          cursor.current = Math.max(cursor.current, r.timestamp_ms);
        }
        setRows(prev => {
          const next = [...fresh, ...prev].slice(0, MAX_LIVE_ROWS);
          // 去重表跟着列表一起裁剪：被挤出上限的行不再占用内存（也从不会被重复追加）。
          seen.current = new Set(next.map(r => r.id));
          return next;
        });
        setAppended(n => n + fresh.length);
      } catch (err) {
        if (!alive || isAbort(err)) return;
        const failure = toApiFailure(err);
        setError(failure);
        // 4xx 是请求本身不对，每秒重试只会刷屏：停下来等用户处理。
        if (failure.status >= 400 && failure.status < 500) setPaused(true);
      }
    };
    void pull();
    const timer = setInterval(() => void pull(), intervalMs);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [enabled, filter, paused, autoPaused, intervalMs]);

  return {
    rows,
    appended,
    paused,
    autoPaused,
    error,
    pause: () => setPaused(true),
    resume: () => {
      setAutoPaused(false);
      setPaused(false);
    },
    handleScroll: atTop => {
      if (atTop) setAutoPaused(false);
      else setAutoPaused(true);
    },
  };
}
