// 链路详情 span 侧栏的「评论」tab：objectType=observation，id 就是 span_id。
// 评论数徽标跟着选中的 span 变，切 span 立刻重拉——徽标的数字就是列表条数。
import { Pill } from '../../ui';
import { CommentList, useComments } from './CommentList';

export function SpanComments({ spanId }: { spanId: string }) {
  const { comments, loading, error, add, remove } = useComments('observation', spanId);
  return (
    <div data-testid="span-comments">
      <div className="row" style={{ gap: 8, marginBottom: 8 }}>
        <span className="dim" style={{ fontSize: 12 }}>
          讨论挂在这段 span 上（span_id <span className="mono">{spanId}</span>）
        </span>
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 12 }}>评论</span>
        <span data-testid="span-comment-count"><Pill state="plain">{comments.length}</Pill></span>
      </div>
      <CommentList comments={comments} loading={loading} error={error} add={add} remove={remove}
        emptyMain="这段 span 还没有评论"
        emptyWhy="把结论写在出问题的那段 span 上，别人打开同一段就能看到" />
    </div>
  );
}
