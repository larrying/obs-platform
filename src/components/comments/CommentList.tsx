// 评论列表：链路级与 span 级（observation）共用这一份渲染，避免两套输入框/删除逻辑。
// 数据的读写由调用方的 useComments 负责，这里只管“长什么样 + 交回去做什么”。
import { useState } from 'react';
import { Empty, toast, tsFull } from '../../ui';
import { addComment, listComments, removeComment, type Comment, type CommentEntity } from './commentsApi';
import { useCallback, useEffect } from 'react';

/** 读某一实体的评论。id 变化（切换选中的 span）时自动重拉并丢弃过期响应。 */
export function useComments(entity: CommentEntity, id: string) {
  const [comments, setComments] = useState<Comment[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError('');
    setComments([]);
    listComments(entity, id)
      .then(list => { if (alive) setComments(list); })
      .catch(e => { if (alive) setError(errTextOf(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [entity, id]);

  const add = useCallback(async (body: string) => {
    const c = await addComment(entity, id, body);
    setComments(prev => [...prev, c]);
  }, [entity, id]);

  const remove = useCallback(async (comment: Comment) => {
    await removeComment(entity, id, comment.id);
    setComments(prev => prev.filter(x => x.id !== comment.id));
  }, [entity, id]);

  return { comments, loading, error, add, remove };
}

export function CommentList({ comments, loading, error, add, remove, placeholder, emptyMain, emptyWhy }: {
  comments: Comment[];
  loading: boolean;
  error: string;
  add: (body: string) => Promise<void>;
  remove: (c: Comment) => Promise<void>;
  placeholder?: string;
  emptyMain?: string;
  emptyWhy?: string;
}) {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const body = draft.trim();
    if (!body || busy) return;
    setBusy(true);
    try {
      await add(body);
      setDraft('');
      toast('已发表评论');
    } catch (e) {
      toast('发表失败：' + errTextOf(e));
    }
    setBusy(false);
  };

  return (
    <>
      <div className="row" style={{ gap: 8, marginBottom: 10 }}>
        <input className="input" style={{ flex: 1 }} value={draft}
          placeholder={placeholder ?? '写下你的判断或结论（最多 2000 字）'}
          onChange={e => setDraft(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') void submit(); }} />
        <button className="btn btn-primary" disabled={busy || !draft.trim()} onClick={() => void submit()}>发表</button>
      </div>
      {error ? <div className="dim" style={{ fontSize: 12, color: 'var(--bad)' }}>评论加载失败：{error}</div>
        : loading ? <div className="dim" style={{ fontSize: 12 }}>加载评论…</div>
          : comments.length === 0 ? <Empty main={emptyMain ?? '还没有评论'} why={emptyWhy} />
            : (
              <div className="stack">
                {comments.slice().sort((a, b) => b.created_ms - a.created_ms).map(c => (
                  <div key={c.id} className="row" style={{ gap: 10, padding: '8px 0', borderBottom: '1px solid var(--line)', alignItems: 'flex-start' }}>
                    <span style={{ width: 70, flex: '0 0 70px', fontSize: 12, color: 'var(--t3)' }}>{c.author || '匿名'}</span>
                    <span style={{ flex: 1, fontSize: 13, whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>{c.body}</span>
                    <span className="dim" style={{ fontSize: 11.5 }}>{tsFull(c.created_ms)}</span>
                    <button className="btn btn-ghost" style={{ height: 22 }} onClick={async () => {
                      try { await remove(c); toast('已删除'); }
                      catch (e) { toast('删除失败：' + errTextOf(e)); }
                    }}>删除</button>
                  </div>
                ))}
              </div>
            )}
    </>
  );
}

function errTextOf(e: unknown): string {
  return String((e as Error)?.message ?? e);
}
