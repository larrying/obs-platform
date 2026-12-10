// 只读标签展示（链路表的「标签」列）。空 = 「—」，和表格里其它空列一致。
// 编辑走 TagEditor：表格一屏几十行，每行挂一个编辑器会把输入框数量乘以行数。
import type { ReactNode } from 'react';

export function TagChips({ tags }: { tags: string[] }) {
  if (!tags.length) {
    return <span className="sg-num text-t3" data-testid="tag-chips-empty">—</span>;
  }
  return (
    <span
      data-testid="tag-chips"
      title={tags.join('、')}
      style={{ display: 'inline-flex', gap: 3, flexWrap: 'wrap', maxWidth: '100%' }}
    >
      {tags.map((tag): ReactNode => (
        <span key={tag} className="pill plain" style={{ maxWidth: 72, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {tag}
        </span>
      ))}
    </span>
  );
}
