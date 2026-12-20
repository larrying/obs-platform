// 命名空间注册表：接口/URL 里只用 id（ns_xxx），界面显示中文名。
import { useEffect, useState } from 'react';

export interface Namespace { id: string; name: string; source?: string }
let cache: Namespace[] = [];
let at = 0;
let loaded = false;
const subs = new Set<() => void>();

async function load(force = false): Promise<Namespace[]> {
  if (!force && loaded && Date.now() - at < 60_000 && cache.length) {
    subs.forEach(fn => fn());
    return cache;
  }
  try {
    const r = await fetch('/api/v1/namespaces', { cache: 'no-store' });
    const j = await r.json();
    cache = (j.namespaces ?? []) as Namespace[];
    at = Date.now();
  } catch { /* 保留旧缓存 */ }
  loaded = true;
  subs.forEach(fn => fn());
  return cache;
}

let lastKick = 0;
/** id → 中文名；未知 id 原样返回，并在后台补拉一次注册表（数据可能刚写入）。 */
export function namespaceName(id?: string): string {
  if (!id) return '—';
  const hit = cache.find(s => s.id === id);
  if (hit) return hit.name;
  // 新命名空间可能是在页面加载之后才自动登记的：节流刷新一次，避免永远显示 ns_xxx
  if (Date.now() - lastKick > 15_000) {
    lastKick = Date.now();
    void load(true);
  }
  return id;
}

export function useNamespaceRegistry(): { list: Namespace[]; loading: boolean } {
  const [state, setState] = useState<{ list: Namespace[]; loading: boolean }>(() => ({
    list: cache,
    loading: !loaded,
  }));
  useEffect(() => {
    const fn = () => setState({ list: cache, loading: !loaded });
    subs.add(fn);
    fn();
    void load(false);
    return () => { subs.delete(fn); };
  }, []);
  return state;
}

export function useNamespaces(): Namespace[] {
  return useNamespaceRegistry().list;
}

/** 强制刷新（新建命名空间后调用）。 */
export function reloadNamespaces() { void load(true); }
