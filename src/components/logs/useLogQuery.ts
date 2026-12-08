// 日志取数 hooks：查询 / 字段字典 / 上下文 / Live 轮询。
//
// 没有用 TanStack Query：应用根节点没挂 QueryClientProvider（src/main.tsx），
// 这里用「AbortController + 递增 runTick」做最小可用的取数原语，
// 语义与 P5 对齐：错误原样暴露（不伪装成空数据）、骨架屏延迟 800ms 才出现。
import { useEffect, useRef, useState } from 'react';
import { ApiError, apiFetch, isApiError } from '@obs/data';
import {
  fetchLogContext,
  fetchLogFields,
  queryLogs,
  type LogField,
  type LogQueryParams,
  type LogQueryResult,
  type LogQueryStats,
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

/** 一页 logs rows（游标分页的单位）。nextCursor 为空串 = 已经到底。 */
interface RowsPage {
  rows: LogRecord[];
  nextCursor: string;
  stats: LogQueryStats;
}

/**
 * 取一页日志。
 *
 * 这里直接打 POST /api/v1/query，而不是复用 queryLogs：data/logs.queryLogs 既不接收
 * cursor 也不透传 nextCursor（本车道不改那个文件），用它就翻不了页。请求体与 rows
 * 分支逐字段一致（signal=logs、limit 原样传），所以两边的结果口径不会漂移。
 */
async function fetchRowsPage(p: LogQueryParams, cursor: string, signal?: AbortSignal): Promise<RowsPage> {
  const raw = await apiFetch<{
    type?: string;
    rows?: LogRecord[] | null;
    nextCursor?: string;
    stats?: Partial<LogQueryStats>;
  }>('/api/v1/query', {
    method: 'POST',
    body: {
      signal: 'logs',
      from: p.from,
      to: p.to,
      filter: p.filter,
      groupBy: p.groupBy,
      step: p.step,
      limit: p.limit ?? 0,
      requestType: 'rows',
      // 空串 = 第一页（后端 queryRequest.Cursor 的约定）。
      cursor,
    },
    signal,
    timeoutMs: 20_000,
  });
  if (raw.type !== 'rows') {
    // 与 queryLogs 一致：类型不对就显式失败，不把「查询成功但没数据」装成空结果。
    throw new ApiError(0, `rows 请求返回了未知的响应类型：${String(raw.type)}`);
  }
  return {
    rows: raw.rows ?? [],
    nextCursor: raw.nextCursor ?? '',
    stats: {
      rowsScanned: raw.stats?.rowsScanned ?? 0,
      durationMs: raw.stats?.durationMs ?? 0,
      stepMs: raw.stats?.stepMs,
    },
  };
}

export interface LogRowsState {
  /** 第一页的响应：命中数（rows.length）与耗时/扫描三处口径固定取它，分页不改写。 */
  data: LogQueryResult | null;
  /** 已加载的全部行（第一页 + 追加页），按 id 去重，顺序即后端返回顺序。 */
  rows: LogRecord[];
  loading: boolean;
  /** 第一页加载超过 800ms（只有这时才渲染骨架屏）。 */
  slow: boolean;
  error: ApiFailure | null;
  /** 还有下一页（后端 nextCursor 非空）；到底时为 false。 */
  hasMore: boolean;
  loadingMore: boolean;
  /** 追加页失败：已加载的行不动，错误只出现在底部那一行，按钮可再点（游标没前进）。 */
  loadMoreError: ApiFailure | null;
  loadMore: () => void;
}

/**
 * 日志列表（list / table / Live 首屏）的取数：第一页 + 游标翻页。
 *
 * 分页只影响「已加载哪些行」，不影响命中数：命中数、耗时、扫描行数仍然只取第一页响应，
 * 所以加了「加载更多」之后 `data` 的语义与改造前完全一致。
 *
 * resetKey 是视图标识（list/table/chart/live）：它变化时只把已加载列表截回第一页并复位
 * 游标，不重新取数——切视图不该改动查询条件，也不该多发一个请求。
 */
export function useLogRows(params: LogQueryParams | null, runTick: number, resetKey: string): LogRowsState {
  const [state, setState] = useState<Omit<LogRowsState, 'loadMore'>>(() => ({
    data: null,
    rows: [],
    loading: params !== null,
    slow: false,
    error: null,
    hasMore: false,
    loadingMore: false,
    loadMoreError: null,
  }));
  // 查询身份只含决定第一页的字段（视图不在内，视图切换见 resetKey）。
  const key = params
    ? [params.from, params.to, params.limit ?? 0, params.groupBy.join(','), params.step, params.filter].join('|')
    : '';
  // 游标 / 第一页 / 已见 id 放 ref：翻页是「读游标 → 请求 → 写回游标」，不参与渲染；
  // 渲染只关心 rows / hasMore / loadingMore。
  const cursor = useRef('');
  /** 第一页（行 + 游标）：视图切换时把列表截回它。 */
  const firstPage = useRef<{ rows: LogRecord[]; cursor: string }>({ rows: [], cursor: '' });
  const seen = useRef<Set<string>>(new Set());
  /** 换查询 +1：晚到的旧响应据此丢弃，上一份结果不会拼到新列表里。 */
  const runId = useRef(0);
  const moreCtrl = useRef<AbortController | null>(null);

  useEffect(() => {
    if (!params) return;
    const myRun = ++runId.current;
    const ctrl = new AbortController();
    moreCtrl.current?.abort();
    moreCtrl.current = null;
    // 换 filter / 时间窗 / 刷新：游标立刻作废。屏幕上的旧行先留着，等第一页到了再整份替换
    // （与「非法表达式不清空结果」同一个取向），但旧游标绝不能再用来翻页。
    cursor.current = '';
    firstPage.current = { rows: [], cursor: '' };
    seen.current = new Set();
    setState(s => ({
      ...s,
      loading: true,
      slow: false,
      error: null,
      hasMore: false,
      loadingMore: false,
      loadMoreError: null,
    }));
    const slowTimer = setTimeout(() => {
      if (runId.current === myRun) setState(s => ({ ...s, slow: true }));
    }, SKELETON_DELAY_MS);
    fetchRowsPage(params, '', ctrl.signal)
      .then(page => {
        if (runId.current !== myRun) return;
        cursor.current = page.nextCursor;
        firstPage.current = { rows: page.rows, cursor: page.nextCursor };
        seen.current = new Set(page.rows.map(r => r.id));
        setState({
          data: { type: 'rows', rows: page.rows, stats: page.stats },
          rows: page.rows,
          loading: false,
          slow: false,
          error: null,
          hasMore: page.nextCursor !== '',
          loadingMore: false,
          loadMoreError: null,
        });
      })
      .catch(err => {
        if (runId.current !== myRun || isAbort(err)) return;
        setState(s => ({ ...s, loading: false, slow: false, error: toApiFailure(err) }));
      });
    return () => {
      clearTimeout(slowTimer);
      ctrl.abort();
    };
    // key 已编码 params 的全部字段；runTick 用于「重试 / 刷新」强制重取。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, runTick]);

  // 视图切换（list ⇄ table）：已加载列表回到第一页、游标复位。第一页的行与游标都还在手上，
  // 所以这里不重新取数；第一页正在重取时（loading）跳过，那一份本来就是第一页。
  useEffect(() => {
    moreCtrl.current?.abort();
    moreCtrl.current = null;
    const first = firstPage.current;
    cursor.current = first.cursor;
    seen.current = new Set(first.rows.map(r => r.id));
    setState(s =>
      s.loading || !s.data
        ? s
        : {
            ...s,
            rows: first.rows,
            hasMore: first.cursor !== '',
            loadingMore: false,
            loadMoreError: null,
          },
    );
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  // 卸载时取消还在飞的追加请求（第一页由上面那个 effect 自己的 cleanup 负责）。
  useEffect(() => () => moreCtrl.current?.abort(), []);

  /**
   * 拉下一页并追加。
   * 并发保护：同一时刻只允许一个追加请求（重复点击直接忽略）；追加失败不动已加载的行，
   * 只把错误放在底部行里，按钮仍可再点（游标没前进，再点就是重试）。
   */
  const loadMore = () => {
    if (!params || !cursor.current || moreCtrl.current) return;
    const ctrl = new AbortController();
    moreCtrl.current = ctrl;
    setState(s => ({ ...s, loadingMore: true, loadMoreError: null }));
    fetchRowsPage(params, cursor.current, ctrl.signal)
      .then(page => {
        // moreCtrl 被清空 = 期间换了查询或切了视图：晚到的这一页不能拼进新列表。
        if (moreCtrl.current !== ctrl) return;
        cursor.current = page.nextCursor;
        // 已加载集合按 row.id 去重：页边界若有重叠，同一行绝不渲染第二遍。
        const fresh = page.rows.filter(r => !seen.current.has(r.id));
        for (const r of fresh) seen.current.add(r.id);
        setState(s => ({
          ...s,
          rows: fresh.length ? [...s.rows, ...fresh] : s.rows,
          hasMore: page.nextCursor !== '',
          loadingMore: false,
          loadMoreError: null,
        }));
      })
      .catch(err => {
        if (moreCtrl.current !== ctrl || isAbort(err)) return;
        setState(s => ({ ...s, loadingMore: false, loadMoreError: toApiFailure(err) }));
      })
      .finally(() => {
        if (moreCtrl.current === ctrl) moreCtrl.current = null;
      });
  };

  return { ...state, loadMore };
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
