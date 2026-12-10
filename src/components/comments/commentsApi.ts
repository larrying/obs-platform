// 评论 API 的薄客户端：/api/v1/comments。
// objectType 与 Langfuse 对齐：trace（链路级）、score（评分级）、
// observation（span 级，id 就是 span_id）。
export type CommentEntity = 'trace' | 'score' | 'observation';

export interface Comment {
  id: string;
  body: string;
  author: string;
  created_ms: number;
  /** 空/缺省 = 顶级评论；非空 = 对某条顶级评论的回复（只支持一层） */
  parent_id?: string;
}

async function failure(res: Response): Promise<string> {
  const text = await res.text().catch(() => '');
  try {
    const j = JSON.parse(text) as { error?: string };
    if (j.error) return j.error;
  } catch { /* 非 JSON 错误体：退回原文 */ }
  return text.slice(0, 160) || `${res.status} ${res.statusText}`;
}

export async function listComments(entity: CommentEntity, id: string): Promise<Comment[]> {
  const qs = new URLSearchParams({ entity, id });
  const res = await fetch(`/api/v1/comments?${qs}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(await failure(res));
  const j = (await res.json().catch(() => ({}))) as { comments?: Comment[] };
  return j.comments ?? [];
}

export async function addComment(entity: CommentEntity, id: string, body: string, parentId?: string): Promise<Comment> {
  const res = await fetch('/api/v1/comments', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ entity, id, body, parent_id: parentId ?? '' }),
  });
  if (!res.ok) throw new Error(await failure(res));
  const j = (await res.json().catch(() => ({}))) as { comment?: Comment };
  if (!j.comment) throw new Error('响应里没有评论');
  return j.comment;
}

export async function removeComment(entity: CommentEntity, id: string, commentId: string): Promise<void> {
  const qs = new URLSearchParams({ entity, id, comment_id: commentId });
  const res = await fetch(`/api/v1/comments?${qs}`, { method: 'DELETE' });
  if (!res.ok) throw new Error(await failure(res));
}
