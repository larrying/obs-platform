// /api/v1/attr-mapping 的客户端。
// 只有三个端点，所以不走 agentApi：这一页的特殊之处在于后端 400 的中文原因
// 要原样显示在页面顶部（"组「A」第 2 条规则缺少 source 属性名"），
// 而 agentApi 的错误文本是「状态码 + 原文」，还得反解析一次。
import type { MappingDoc, MappingGroup, MappingTestResult } from './types';

const BASE = '/api/v1/attr-mapping';

export function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null;
}

/** 后端 / 网络的错误 → 一句中文。后端 400 的 {"error": "..."} 原样取出。 */
export function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

async function request<T>(path: string, method: 'GET' | 'POST', body?: unknown): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    cache: 'no-store',
    headers: body === undefined ? { Accept: 'application/json' } : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let payload: unknown = null;
  try { payload = text ? JSON.parse(text) : null; } catch { /* 代理的 HTML 错误页按原文显示 */ }
  if (!res.ok) {
    const reason = isRecord(payload) && typeof payload.error === 'string' ? payload.error : text.slice(0, 200) || `HTTP ${res.status}`;
    throw new Error(reason);
  }
  return (payload ?? {}) as T;
}

export const attrMappingApi = {
  load: () => request<MappingDoc>('', 'GET'),
  // 保存是整份替换：页面提交的就是它看到的全量配置，没有增量对账
  save: (groups: MappingGroup[]) => request<MappingDoc>('', 'POST', { groups }),
  // 带上草稿组：正在编辑、还没保存的规则也能试映射，这就是 Test tab 的用处
  test: (attributes: Record<string, unknown>, groups: MappingGroup[]) =>
    request<MappingTestResult>('/test', 'POST', { attributes, groups }),
};
