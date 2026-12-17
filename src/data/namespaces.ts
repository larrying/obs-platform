// 命名空间注册表：接口/URL 里只用 id（ns_xxx），界面显示中文名。
import { useEffect, useState } from 'react';
import { currentEnv } from './agentApi';

export interface Namespace { id: string; name: string; source?: string }
let cache: Namespace[] = [];
let at = 0;
let cacheEnv = '';
let loadedEnv: string | null = null;
const subs = new Set<() => void>();

async function load(force = false): Promise<Namespace[]> {
  const env = currentEnv();
  // 环境变了必须重取：每个环境的命名空间清单不同（id 也可能不同）
  if (!force && env === cacheEnv && Date.now() - at < 60_000 && cache.length) {
    loadedEnv = env;
    subs.forEach(fn => fn());
    return cache;
  }
  try {
    const r = await fetch('/api/v1/namespaces' + (env ? `?env=${encodeURIComponent(env)}` : ''), { cache: 'no-store' });
    const j = await r.json();
    cache = (j.namespaces ?? []) as Namespace[];
    cacheEnv = env;
    at = Date.now();
  } catch { /* 保留旧缓存 */ }
  loadedEnv = env;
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
  const env = currentEnv();
  const [state, setState] = useState<{ list: Namespace[]; loading: boolean }>(() => ({
    list: cacheEnv === env ? cache : [],
    loading: loadedEnv !== env,
  }));
  useEffect(() => {
    const fn = () => setState({
      list: cacheEnv === env ? cache : [],
      loading: loadedEnv !== env,
    });
    subs.add(fn);
    fn();
    void load(cacheEnv !== env);
    return () => { subs.delete(fn); };
  }, [env]);
  return state;
}

export function useNamespaces(): Namespace[] {
  return useNamespaceRegistry().list;
}

/** 强制刷新（新建命名空间后调用）。 */
export function reloadNamespaces() { void load(true); }
