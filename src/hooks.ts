// 统一把「列表页的筛选状态」写进 URL：刷新不丢、复制链接能还原、后退可回。
// 做法同 Datadog 的探索器：时间窗与筛选都放在 URL 查询串里，页面状态只是它的投影。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { apiFetch } from '@obs/data';

const WIN_KEY = 'obs:win';
function readGlobalWin(): string {
  try { return localStorage.getItem(WIN_KEY) || ''; } catch { return ''; }
}
export function persistWin(v: string) {
  try { if (v) localStorage.setItem(WIN_KEY, v); } catch { /* ignore */ }
}

/** 全局时间窗（跨页面保持）。未显式传 ?win= 时，用上一次选择，默认 fallback。 */
export function useGlobalWin(fallback = '6h'): [string, (v: string) => void] {
  const [sp, setSp] = useSearchParams();
  const fromUrl = sp.get('win');
  const [win, setWin] = useState<string>(fromUrl || readGlobalWin() || fallback);
  useEffect(() => {
    const next = sp.get('win');
    if (next && next !== win) setWin(next);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sp]);
  const set = useCallback((v: string) => {
    setWin(v);
    persistWin(v);
    const next = new URLSearchParams(sp);
    next.set('win', v);
    setSp(next, { replace: true });
  }, [setSp, sp]);
  return [win, set];
}

export function useControlPermissions() {
  const [permissions, setPermissions] = useState<Record<string, boolean> | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    apiFetch<{ permissions?: Record<string, boolean> }>('/api/v1/meta', {
      signal: ctrl.signal,
      timeoutMs: 5000,
    }).then((meta) => {
      if (alive && meta.permissions) setPermissions(meta.permissions);
    }).catch(() => { /* backend still enforces permissions */ });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, []);
  const can = useCallback(
    (action: string) => permissions == null || permissions[action] !== false,
    [permissions],
  );
  return {
    permissions,
    can,
    loaded: permissions !== null,
  };
}

export function useUrlState<T extends Record<string, string>>(defaults: T) {
  const [sp, setSp] = useSearchParams();
  // defaults 通常是行内字面量（每次渲染都是新对象）。若把它当依赖，state 每次渲染
  // 都会换身份，页面里依赖 state 的「URL → 表单」effect 就会在 URL 尚未写回时
  // 用旧值覆盖用户刚输入的内容（打字丢字）。
  const dkey = JSON.stringify(defaults);
  const state = useMemo(() => {
    const out = { ...defaults } as T;
    for (const k of Object.keys(defaults)) {
      const v = sp.get(k);
      if (v != null && v !== '') out[k as keyof T] = v as T[keyof T];
      // win 是全局偏好：URL 没带时用上次选择（换菜单不再回到 6 小时）
      else if (k === 'win') {
        const g = readGlobalWin();
        if (g) out[k as keyof T] = g as T[keyof T];
      }
    }
    return out;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sp, dkey]);

  // win 是全局偏好：任何页面改动都记下来，换菜单后仍保持
  useEffect(() => {
    const w = (sp.get('win') ?? '') as string;
    if (w) persistWin(w);
  }, [sp]);

  const set = useCallback((patch: Partial<T>) => {
    setSp(prev => {
      const next = new URLSearchParams(prev);
      for (const [k, v] of Object.entries(patch)) {
        if (v == null || v === '' || v === (defaults as Record<string, string>)[k]) next.delete(k);
        else next.set(k, String(v));
        if (k === 'win' && v) persistWin(String(v));
      }
      return next;
    }, { replace: true });
  }, [setSp, defaults]);

  return [state, set] as const;
}

/** 列表页统一用法：err 有值就渲染 ErrorState，而不是空态。 */
export function errText(e: unknown) {
  const raw = (e instanceof Error ? e.message : String(e)).replace(/^\d{3}\s*/, '').trim();
  if (!raw.startsWith('{')) return raw;
  try {
    const data = JSON.parse(raw) as { error?: string | { message?: string }; message?: string };
    if (typeof data.error === 'string' && data.error.trim()) return data.error.trim();
    if (data.error && typeof data.error === 'object' && typeof data.error.message === 'string' && data.error.message.trim()) {
      return data.error.message.trim();
    }
    if (typeof data.message === 'string' && data.message.trim()) return data.message.trim();
  } catch { /* 非 JSON 错误体保留原文 */ }
  return raw;
}

/**
 * 用 URL 的查询参数（默认 ?tab=）作为 tab 的唯一真源。
 *
 * 之前每个页面都是「useState(初始值) + 只在 mount 时读一次 location.hash」，
 * 结果从 #/quality?tab=prompts 点侧栏的「实验」时组件不重建，tab 还停在 prompts，
 * 用户点的是实验、看到的是 Prompt。这里把 tab 变成 URL 的投影，切路由必然生效。
 */
export function useHashTab(def: string, key = 'tab') {
  const loc = useLocation();
  const nav = useNavigate();
  const sp = useMemo(() => new URLSearchParams(loc.search), [loc.search]);
  const tab = sp.get(key) || def;
  const setTab = useCallback((t: string) => {
    const next = new URLSearchParams(sp);
    if (!t || t === def) next.delete(key); else next.set(key, t);
    const qs = next.toString();
    nav({ pathname: loc.pathname, search: qs ? '?' + qs : '' }, { replace: true });
  }, [nav, sp, def, key, loc.pathname]);
  return [tab, setTab] as const;
}

// ---------- 自动刷新：全局开关 + 页面忙碌/后台时不打扰 ----------
const AR_KEY = 'obs:autoRefresh';
const arSubs = new Set<() => void>();

/** 全局自动刷新开关（默认开）。顶栏可切换，记在 localStorage。 */
export function autoRefreshOn(): boolean {
  try { return localStorage.getItem(AR_KEY) !== 'off'; } catch { return true; }
}
export function setAutoRefresh(on: boolean) {
  try { localStorage.setItem(AR_KEY, on ? 'on' : 'off'); } catch { /* ignore */ }
  arSubs.forEach(fn => fn());
}
export function useAutoRefreshSetting(): boolean {
  const [on, setOn] = useState(autoRefreshOn);
  useEffect(() => {
    const fn = () => setOn(autoRefreshOn());
    arSubs.add(fn);
    return () => { arSubs.delete(fn); };
  }, []);
  return on;
}

/**
 * 页面是不是正在被人操作：弹窗/抽屉/AI 面板打开、或焦点在输入框里。
 * 这时候刷新会把用户正在做的事冲掉（输入一半的查询、看了一半的抽屉）。
 */
export function pageBusy(): boolean {
  if (typeof document === 'undefined') return false;
  if (document.querySelector('.modal, .drawer, .cmdk, .cp2, [aria-modal="true"]')) return true;
  const el = document.activeElement as HTMLElement | null;
  if (!el) return false;
  const tag = el.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
}

// ---------- 手动刷新：快捷键 r / 顶栏刷新 ----------
const refreshSubs = new Set<() => void>();

/**
 * 让人主动要求「重新取一次数」。
 * 走的是和自动刷新同一条 tick，所以页面不用为此额外写逻辑。
 * 返回 false 表示当前页面没有任何 useAutoRefresh 订阅者（例如日志/指标页自己管取数），
 * 调用方要自己决定用什么方式重取（壳层此时整块重挂载当前路由）。
 */
export function refreshNow(): boolean {
  refreshSubs.forEach(fn => fn());
  return refreshSubs.size > 0;
}

/**
 * 自动刷新计时器：后台标签页、关闭全局开关、页面忙碌时都不 tick。
 * 返回递增的 tick，页面把它放进依赖里即可重新取数。
 */
export function useAutoRefresh(ms: number, enabled = true): number {
  const [tick, setTick] = useState(0);
  // 手动刷新与定时器共用 tick；与 enabled 无关 —— 关掉自动刷新的人也会想手动刷
  useEffect(() => {
    const fn = () => setTick(v => v + 1);
    refreshSubs.add(fn);
    return () => { refreshSubs.delete(fn); };
  }, []);
  useEffect(() => {
    if (!enabled || ms <= 0) return;
    const t = setInterval(() => {
      if (document.visibilityState !== 'visible') return; // 后台不刷
      if (!autoRefreshOn()) return;                        // 全局开关关掉
      if (pageBusy()) return;                              // 别打断正在操作的人
      setTick(v => v + 1);
    }, ms);
    return () => clearInterval(t);
  }, [ms, enabled]);
  return tick;
}
