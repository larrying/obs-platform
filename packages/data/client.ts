// 统一 API 客户端：同源 + JSON + 统一错误体。
//
// 后端没有“成功信封”（直接返回对象/数组），只有错误信封 {"error":"..."}（api.go:714 writeErr）。
// 因此 apiFetch 成功时原样返回解析后的 JSON，失败时统一抛 ApiError。
import { ApiError } from './errors';

/** 与 vite 代理一致：/api/v1 → 127.0.0.1:18700，所以 baseURL 就是同源空串。 */
export const API_BASE = '';

/** 可选令牌（见 docs/track-b-copy-plan.md：请求拦截读 localStorage 的 obs:token）。 */
export const TOKEN_STORAGE_KEY = 'obs:token';
export const TOKEN_HEADER = 'X-Obs-Token';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export type QueryValue = string | number | boolean | null | undefined;

export interface ApiRequest {
  method?: HttpMethod;
  /** 会被 JSON.stringify；GET 不允许带 body。 */
  body?: unknown;
  /** null / undefined / 空串会被跳过，避免 ?env=&from= 这种空参数。 */
  query?: Record<string, QueryValue> | URLSearchParams;
  /** 调用方自己的取消信号（组件卸载、TanStack Query 取消）原样透传。 */
  signal?: AbortSignal;
  /** 超时后以 status=0 的 ApiError 失败，不会吞掉调用方的 abort。 */
  timeoutMs?: number;
}

export function readToken(): string {
  try {
    return localStorage.getItem(TOKEN_STORAGE_KEY) ?? '';
  } catch {
    // 隐私模式 / SSR：没有 localStorage 时按未登录处理，不能因此让请求崩掉。
    return '';
  }
}

function queryString(query: ApiRequest['query']): string {
  if (!query) return '';
  if (query instanceof URLSearchParams) return query.toString();
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(query)) {
    if (v === null || v === undefined || v === '') continue;
    qs.set(k, String(v));
  }
  return qs.toString();
}

/**
 * 多环境门户的作用域参数。
 *
 * 后端按 `?env=` 把请求路由到对应环境实例（prod/test 是独立进程、独立库），
 * 按 `?namespace=` 做命名空间过滤。这两个值只存在 localStorage 里（顶栏选择器写），
 * 所以任何「直接 fetch」的页面都必须自己补上 —— 漏掉的表现是：切到测试环境后
 * 页面永远是 0 条（请求一直打到 prod）。这里统一补，页面不用各自记。
 */
function scopeParams(): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    const env = localStorage.getItem('obs:env');
    if (env) out.env = env;
    const ns = localStorage.getItem('obs:namespace');
    if (ns) out.namespace = ns;
  } catch {
    /* 非浏览器环境（测试/SSR）：不加作用域 */
  }
  return out;
}

function buildURL(path: string, query: ApiRequest['query']): string {
  let qs: string;
  if (query instanceof URLSearchParams) {
    // URLSearchParams 不能直接展开成对象（会变成空对象），单独合并
    const merged = new URLSearchParams(query.toString());
    for (const [k, v] of Object.entries(scopeParams())) if (!merged.has(k)) merged.set(k, v);
    qs = merged.toString();
  } else {
    qs = queryString({ ...scopeParams(), ...(query ?? {}) });
  }
  const base = path.startsWith('http://') || path.startsWith('https://') ? path : `${API_BASE}${path}`;
  if (!qs) return base;
  return `${base}${base.includes('?') ? '&' : '?'}${qs}`;
}

interface TimeoutGuard {
  signal: AbortSignal | undefined;
  /** true 表示本次失败是 timeoutMs 到点，而不是调用方取消。 */
  timedOut: () => boolean;
  cleanup: () => void;
}

function withTimeout(external: AbortSignal | undefined, timeoutMs: number | undefined): TimeoutGuard {
  if (!timeoutMs || timeoutMs <= 0) {
    return { signal: external, timedOut: () => false, cleanup: () => {} };
  }
  const ctrl = new AbortController();
  const forwardAbort = () => ctrl.abort(external?.reason);
  if (external) {
    if (external.aborted) forwardAbort();
    else external.addEventListener('abort', forwardAbort, { once: true });
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort(new DOMException(`apiFetch timeout ${timeoutMs}ms`, 'TimeoutError'));
  }, timeoutMs);
  return {
    signal: ctrl.signal,
    timedOut: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener('abort', forwardAbort);
    },
  };
}

function isAbortError(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

function asRecord(v: unknown): Record<string, unknown> | null {
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
}

/**
 * 从错误响应体里取可读原因。优先级与真实后端一致：
 * {"error":"..."} > {"error":{"message":"..."}} > {"message":"..."} > 原始文本 > HTTP 状态。
 */
function errorMessage(data: unknown, status: number, raw: string): string {
  const body = asRecord(data);
  if (body) {
    const err = body.error;
    if (typeof err === 'string' && err.trim()) return err;
    const nested = asRecord(err);
    if (nested && typeof nested.message === 'string' && nested.message.trim()) return nested.message;
    if (typeof body.message === 'string' && body.message.trim()) return body.message;
  }
  const text = raw.trim();
  if (text) return text.slice(0, 200);
  return `HTTP ${status}`;
}

function parseJSON(raw: string): unknown {
  if (!raw) return undefined;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * 唯一的请求入口。
 *
 * - 同源（API_BASE 为空）+ 有 token 时带 X-Obs-Token
 * - body 走 JSON 序列化；GET/DELETE 不带 body
 * - 非 2xx 抛 ApiError{status, message, detail}
 * - signal 透传；timeoutMs 走内部 AbortController，调用方 abort 优先按取消处理
 */
export async function apiFetch<T>(path: string, req: ApiRequest = {}): Promise<T> {
  const method = req.method ?? 'GET';
  const url = buildURL(path, req.query);

  const headers: Record<string, string> = { Accept: 'application/json' };
  const token = readToken();
  if (token) headers[TOKEN_HEADER] = token;

  let payload: string | undefined;
  if (req.body !== undefined && method !== 'GET' && method !== 'DELETE') {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(req.body);
  }

  const guard = withTimeout(req.signal, req.timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers,
      body: payload,
      signal: guard.signal,
      // 自动刷新必须真的走网络：命中浏览器启发式缓存时页面会“假装刷新”。
      cache: 'no-store',
    });
    const raw = await res.text();
    const data = parseJSON(raw);
    if (!res.ok) {
      throw new ApiError(res.status, errorMessage(data, res.status, raw), data ?? raw);
    }
    if (data === undefined && raw.trim()) {
      // 2xx 却不是 JSON（多为代理错误页）：静默返回 undefined 会让页面显示成空数据。
      throw new ApiError(res.status, `响应不是合法 JSON：${raw.trim().slice(0, 120)}`, raw);
    }
    return data as T;
  } catch (err) {
    if (guard.timedOut()) {
      throw new ApiError(0, `请求超时（${req.timeoutMs}ms）：${path}`, err);
    }
    if (isAbortError(err)) {
      // 调用方取消：保持 AbortError 原样抛，TanStack Query 靠它识别“被取消”。
      throw err;
    }
    if (err instanceof ApiError) throw err;
    // 网络层错误（DNS/连接重置）：status=0，页面按“后端不可达”展示。
    const reason = err instanceof Error ? err.message : String(err);
    throw new ApiError(0, `无法连接后端：${reason}`, err);
  } finally {
    guard.cleanup();
  }
}
