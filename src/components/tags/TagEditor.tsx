// 标签编辑器（B2）：横向 chips + 输入框，回车新增、点 × 删除。
// 数据读写全在 useObjectTags 里；这里只管「长什么样 + 交回去做什么」。
// 只读场景用 TagChips（链路表的列），不要为了看一行标签挂一个编辑器。
import { useState } from 'react';
import { toast } from '../../ui';
import { TAG_MAX_LEN, TAG_MAX_PER_OBJECT, type TagTarget } from './tagsApi';
import { errTextOf, useObjectTags } from './useTags';

export function TagEditor({ targetType, targetId, placeholder }: {
  targetType: TagTarget;
  /** 目标 id：trace = trace_id、prompt = prompt name、dataset = id */
  targetId: string;
  placeholder?: string;
}) {
  const { tags, loading, error, add, remove } = useObjectTags(targetType, targetId);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    const tag = draft.trim();
    if (!tag || busy) return;
    if ([...tag].length > TAG_MAX_LEN) {
      toast(`标签最多 ${TAG_MAX_LEN} 个字符`);
      return;
    }
    if (tags.includes(tag)) {
      setDraft('');
      return;
    }
    if (tags.length >= TAG_MAX_PER_OBJECT) {
      toast(`一个对象最多 ${TAG_MAX_PER_OBJECT} 个标签`);
      return;
    }
    setBusy(true);
    try {
      await add(tag);
      setDraft('');
    } catch (e) {
      toast('加标签失败：' + errTextOf(e));
    }
    setBusy(false);
  };

  const drop = async (tag: string) => {
    if (busy) return;
    setBusy(true);
    try {
      await remove(tag);
    } catch (e) {
      toast('删标签失败：' + errTextOf(e));
    }
    setBusy(false);
  };

  if (error) {
    return (
      <span data-testid="tag-editor" className="dim" style={{ fontSize: 12, color: 'var(--bad)' }}>
        标签加载失败：{error}
      </span>
    );
  }

  return (
    <span data-testid="tag-editor" className="row" style={{ gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
      {tags.map(tag => (
        <span key={tag} className="tagchip" data-testid="tag-chip" title={tag}>
          <span className="v">{tag}</span>
          <button
            type="button"
            aria-label={`删除标签 ${tag}`}
            onClick={() => void drop(tag)}
            style={{
              border: 0, background: 'transparent', cursor: busy ? 'default' : 'pointer',
              color: 'var(--t3)', fontSize: 13, lineHeight: 1, padding: '0 5px 0 2px',
            }}
          >×</button>
        </span>
      ))}
      <input
        className="input"
        data-testid="tag-input"
        style={{ width: 132, height: 22, fontSize: 12 }}
        value={draft}
        disabled={busy}
        placeholder={loading ? '加载中…' : (placeholder ?? '加标签，回车')}
        onChange={e => setDraft(e.target.value)}
        onKeyDown={e => {
          if (e.key === 'Enter') { e.preventDefault(); void submit(); }
          if (e.key === 'Backspace' && !draft && tags.length) void drop(tags[tags.length - 1]);
        }}
      />
    </span>
  );
}
