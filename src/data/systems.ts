// 系统注册表：接口/URL 里只用 id（sys_xxx），界面显示中文名。
import { useEffect, useState } from 'react';

export interface Sys { id: string; name: string; source?: string }
let cache: Sys[] = [];
let at = 0;
const subs = new Set<() => void>();

async function load(force = false): Promise<Sys[]> {
  if (!force && Date.now() - at < 60_000 && cache.length) return cache;
  try {
    const env = (() => { try { return localStorage.getItem('obs:env') || ''; } catch { return ''; } })();
    const r = await fetch('/api/v1/systems' + (env ? `?env=${encodeURIComponent(env)}` : ''), { cache: 'no-store' });
    const j = await r.json();
    cache = (j.systems ?? []) as Sys[];
    at = Date.now();
    subs.forEach(fn => fn());
  } catch { /* 保留旧缓存 */ }
  return cache;
}

let lastKick = 0;
/** id → 中文名；未知 id 原样返回，并在后台补拉一次注册表（数据可能刚写入）。 */
export function sysName(id?: string): string {
  if (!id) return '—';
  const hit = cache.find(s => s.id === id);
  if (hit) return hit.name;
  // 新系统可能是在页面加载之后才自动登记的：节流刷新一次，避免永远显示 sys_xxx
  if (Date.now() - lastKick > 15_000) {
    lastKick = Date.now();
    void load(true);
  }
  return id;
}

export function useSystems(): Sys[] {
  const [list, setList] = useState<Sys[]>(cache);
  useEffect(() => {
    const fn = () => setList(cache);
    subs.add(fn);
    void load(list.length === 0);
    return () => { subs.delete(fn); };
  }, [list.length]);
  return list;
}

/** 强制刷新（新建系统后调用）。 */
export function reloadSystems() { void load(true); }
