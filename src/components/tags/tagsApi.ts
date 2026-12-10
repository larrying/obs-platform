// 对象标签（B2）的薄客户端：/api/v1/tags。
// target_type 决定 id 空间：trace = trace_id、prompt = prompt name、dataset = id。
export type TagTarget = 'trace' | 'prompt' | 'dataset';

export interface TagTopRow { tag: string; count: number }

/** 与后端 store.MaxTagsPerObject / MaxTagLen / tagMaxBatchIDs 一一对应 */
export const TAG_MAX_PER_OBJECT = 20;
export const TAG_MAX_LEN = 32;
export const TAG_BATCH_MAX_IDS = 200;

async function failure(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const j = JSON.parse(text) as { error?: string };
    if (j.error) return j.error;
  } catch { /* 非 JSON 错误体：退回原文 */ }
  return text.slice(0, 160) || `${res.status} ${res.statusText}`;
}

/**
 * 批量取一组对象的标签。ids 超过后端单次上限（200）时按批发、合并结果——
 * 链路表一屏可能超过 200 行，悄悄返回一个 400 会让整列变成「—」。
 */
export async function listTags(target: TagTarget, ids: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  const uniq = Array.from(new Set(ids.filter(Boolean)));
  for (let i = 0; i < uniq.length; i += TAG_BATCH_MAX_IDS) {
    const chunk = uniq.slice(i, i + TAG_BATCH_MAX_IDS);
    const qs = new URLSearchParams({ target_type: target, target_ids: chunk.join(',') });
    const res = await fetch(`/api/v1/tags?${qs}`, { cache: 'no-store' });
    if (!res.ok) throw new Error(await failure(res));
    const j = (await res.json().catch(() => ({}))) as { items?: Record<string, string[]> };
    Object.assign(out, j.items ?? {});
  }
  for (const id of uniq) if (!out[id]) out[id] = [];
  return out;
}

/** 打标签：后端回该对象的最新标签列表，调用方就地更新，不必再查一次。 */
export async function addTag(target: TagTarget, id: string, tag: string): Promise<string[]> {
  const res = await fetch('/api/v1/tags', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ target_type: target, target_id: id, tag }),
  });
  if (!res.ok) throw new Error(await failure(res));
  const j = (await res.json().catch(() => ({}))) as { tags?: string[] };
  return j.tags ?? [];
}

/** 删标签：同样回最新列表；标签本来就没有也是 200（幂等）。 */
export async function removeTag(target: TagTarget, id: string, tag: string): Promise<string[]> {
  const qs = new URLSearchParams({ target_type: target, target_id: id, tag });
  const res = await fetch(`/api/v1/tags?${qs}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(await failure(res));
  const j = (await res.json().catch(() => ({}))) as { tags?: string[] };
  return j.tags ?? [];
}

/** 最常用的标签：给筛选建议 / 快捷筛选用。 */
export async function topTags(target: TagTarget, limit = 20): Promise<TagTopRow[]> {
  const qs = new URLSearchParams({ target_type: target, limit: String(limit) });
  const res = await fetch(`/api/v1/tags/top?${qs}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(await failure(res));
  const j = (await res.json().catch(() => ({}))) as { tags?: TagTopRow[] };
  return j.tags ?? [];
}
