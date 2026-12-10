// 评论列表：链路级与 span 级（observation）共用这一份渲染，避免两套输入框/删除逻辑。
// 数据的读写由调用方的 useComments 负责，这里只管“长什么样 + 交回去做什么”。
//
// 回复（B4）只支持一层：列表按父评论分组，父在前，子回复缩进 REPLY_INDENT 排在
// 父下面（父评论按时间倒序，同一父下的回复按时间正序，读起来像一段对话）。
// 「回复的回复」在 UI 上不给入口，后端也会 400——两层以上的评论要折叠/展开，
// 而列表页没有那个空间。
import { useCallback, useEffect, useState } from 'react';
import { Empty, toast, tsFull } from '../../ui';
import { addComment, listComments, removeComment, type Comment, type CommentEntity } from './commentsApi';

/** 子回复的缩进（px）：16 刚好一眼看出层级，又不至于把正文挤成一列窄条。 */
const REPLY_INDENT = 16;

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

  // 写完就重拉：分组渲染要的 parent_id 与顺序都以服务端为准，
  // 本地追加一条会让“父评论还没回来、回复先到”这种竞态在列表里留个错位的坑。
  const add = useCallback(async (body: string, parentId?: string) => {
    await addComment(entity, id, body, parentId);
    setComments(await listComments(entity, id));
  }, [entity, id]);

  const remove = useCallback(async (comment: Comment) => {
    await removeComment(entity, id, comment.id);
    setComments(await listComments(entity, id));
  }, [entity, id]);

  return { comments, loading, error, add, remove };
}

export function CommentList({ comments, loading, error, add, remove, placeholder, emptyMain, emptyWhy }: {
  comments: Comment[];
  loading: boolean;
  error: string;
  add: (body: string, parentId?: string) => Promise<void>;
  remove: (c: Comment) => Promise<void>;
  placeholder?: string;
  emptyMain?: string;
  emptyWhy?: string;
}) {
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  /** 正在回复哪条父评论（null = 没有打开的行内输入框）。 */
  const [replyTo, setReplyTo] = useState<string | null>(null);
  const [replyDraft, setReplyDraft] = useState('');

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

  const sendReply = async (parent: Comment) => {
    const body = replyDraft.trim();
    if (!body || busy) return;
    setBusy(true);
    try {
      await add(body, parent.id);
      setReplyDraft('');
      setReplyTo(null);
      toast('已回复');
    } catch (e) {
      toast('回复失败：' + errTextOf(e));
    }
    setBusy(false);
  };

  const del = async (c: Comment, replies: number) => {
    // 删父评论会连带删掉它下面的回复（后端一并处理），所以有回复时必须先讲清楚。
    if (replies > 0 && !window.confirm(`删除这条评论？将同时删除 ${replies} 条回复。`)) return;
    try {
      await remove(c);
      if (replyTo === c.id) setReplyTo(null);
      toast('已删除');
    } catch (e) {
      toast('删除失败：' + errTextOf(e));
    }
  };

  const roots = comments.filter(c => !c.parent_id).sort((a, b) => b.created_ms - a.created_ms);
  const repliesOf = (id: string) => comments.filter(c => c.parent_id === id).sort((a, b) => a.created_ms - b.created_ms);

  const row = (c: Comment, depth: 0 | 1, replies: number) => (
    <div key={c.id} style={{ paddingLeft: depth * REPLY_INDENT }}>
      <div className="row" style={{ gap: 10, padding: '8px 0', borderBottom: '1px solid var(--line)', alignItems: 'flex-start' }}>
        <span style={{ width: 70, flex: '0 0 70px', fontSize: 12, color: 'var(--t3)' }}>{c.author || '匿名'}</span>
        <span style={{ flex: 1, fontSize: 13, whiteSpace: 'pre-wrap', lineHeight: 1.6 }}>{c.body}</span>
        <span className="dim" style={{ fontSize: 11.5 }}>{tsFull(c.created_ms)}</span>
        {depth === 0 && (
          <button className="btn btn-ghost" style={{ height: 22 }} data-testid="cmt-reply"
            onClick={() => {
              setReplyTo(replyTo === c.id ? null : c.id);
              setReplyDraft('');
            }}>回复</button>
        )}
        <button className="btn btn-ghost" style={{ height: 22 }} onClick={() => void del(c, replies)}>删除</button>
      </div>
      {replyTo === c.id && (
        <div className="row" style={{ gap: 6, margin: '6px 0 6px', paddingLeft: REPLY_INDENT }}>
          <input className="input" style={{ flex: 1 }} data-testid="cmt-reply-input"
            value={replyDraft}
            placeholder={`回复 ${c.author || '匿名'}`}
            onChange={e => setReplyDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') { e.preventDefault(); void sendReply(c); }
              if (e.key === 'Escape') setReplyTo(null);
            }} />
          <button className="btn btn-primary" data-testid="cmt-reply-send"
            disabled={busy || !replyDraft.trim()} onClick={() => void sendReply(c)}>发送</button>
        </div>
      )}
    </div>
  );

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
                {roots.flatMap(c => {
                  const replies = repliesOf(c.id);
                  return [row(c, 0, replies.length), ...replies.map(r => row(r, 1, 0))];
                })}
              </div>
            )}
    </>
  );
}

function errTextOf(e: unknown): string {
  return String((e as Error)?.message ?? e);
}
