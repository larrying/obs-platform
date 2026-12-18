// 列表分页器（参考 Langfuse TracesTable / DataTablePagination / PaginationBar）：
//   · 共 N 条 + 当前区间
//   · 每页条数选择（10/20/30/40/50/100；URL 里的自定义 size 保留）
//   · 首页 / 上一页 / 页码输入跳转 / 下一页 / 末页
// 只负责展示与回调，不自己持有页码真源（页码/每页条数由页面写 URL，可分享、可刷新）。
import { useEffect, useState } from 'react';
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight } from 'lucide-react';

export const PAGE_SIZE_OPTIONS = [10, 20, 30, 40, 50, 100] as const;
export const DEFAULT_PAGE_SIZE = 50;

export interface PaginationBarProps {
  total: number;
  page: number;
  pageSize: number;
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  /** 请求进行中时禁用翻页，避免旧响应覆盖新页（Langfuse 同款处理）。 */
  loading?: boolean;
  /** 额外的说明，例如「翻页期间已固定时间窗」。 */
  note?: string;
  testId?: string;
}

export function paginate(total: number, pageSize: number, page: number) {
  const size = Math.max(1, Math.floor(pageSize) || DEFAULT_PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(Math.max(0, total) / size));
  const safePage = Math.min(totalPages, Math.max(1, Math.floor(page) || 1));
  const offset = (safePage - 1) * size;
  const from = total > 0 && offset < total ? offset + 1 : 0;
  const to = Math.min(total, offset + size);
  return { size, totalPages, page: safePage, offset, from, to };
}

export default function PaginationBar({
  total,
  page,
  pageSize,
  onPageChange,
  onPageSizeChange,
  loading = false,
  note,
  testId = 'pager',
}: PaginationBarProps) {
  const pg = paginate(total, pageSize, page);
  const [draft, setDraft] = useState(String(pg.page));
  useEffect(() => {
    setDraft(String(pg.page));
  }, [pg.page]);

  const go = (next: number) => {
    const n = Math.min(pg.totalPages, Math.max(1, Math.floor(next) || 1));
    if (n !== pg.page) onPageChange(n);
  };
  // URL 里可能有非预设的每页条数（比如手工分享 ?size=25），不要静默吞掉
  const sizes = Array.from(new Set<number>([
    ...PAGE_SIZE_OPTIONS,
    ...(Number.isFinite(pg.size) && pg.size > 0 ? [pg.size] : []),
  ])).sort((a, b) => a - b);
  const disabled = loading;

  return (
    <div className="pager pg-bar" data-testid={testId} role="navigation" aria-label="分页">
      <span className="pg-info" data-testid={`${testId}-info`}>
        共 {total.toLocaleString('zh-CN')} 条{total > 0 ? ` · 第 ${pg.from}–${pg.to} 条` : ''}
      </span>
      {note ? <span className="pg-note" data-testid={`${testId}-note`}>{note}</span> : null}
      <span className="pg-spacer" />
      <label className="pg-size">
        <span>每页</span>
        <select
          value={pg.size}
          disabled={disabled}
          data-testid={`${testId}-size`}
          onChange={e => onPageSizeChange(Number(e.target.value))}
          aria-label="每页条数"
        >
          {sizes.map(n => <option key={n} value={n}>{n} 条</option>)}
        </select>
      </label>
      <div className="pg-btns">
        <button
          type="button" className="pg-btn" disabled={disabled || pg.page <= 1}
          title="第一页" aria-label="第一页" data-testid={`${testId}-first`}
          onClick={() => go(1)}
        ><ChevronsLeft size={13} /></button>
        <button
          type="button" className="pg-btn" disabled={disabled || pg.page <= 1}
          title="上一页" aria-label="上一页" data-testid={`${testId}-prev`}
          onClick={() => go(pg.page - 1)}
        ><ChevronLeft size={13} /><span className="pg-btn-txt">上一页</span></button>
        <span className="pg-page">
          <input
            type="number" min={1} max={pg.totalPages} value={draft} disabled={disabled}
            data-testid={`${testId}-page`} aria-label="页码"
            onChange={e => setDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') { go(Number(draft)); e.currentTarget.blur(); }
              if (e.key === 'Escape') { setDraft(String(pg.page)); e.currentTarget.blur(); }
            }}
            onBlur={() => {
              const n = Number(draft);
              if (!Number.isFinite(n) || n < 1) { setDraft(String(pg.page)); return; }
              go(n);
              setDraft(String(Math.min(pg.totalPages, Math.max(1, Math.floor(n)))));
            }}
          />
          <span className="pg-total">/ {pg.totalPages}</span>
        </span>
        <button
          type="button" className="pg-btn" disabled={disabled || pg.page >= pg.totalPages}
          title="下一页" aria-label="下一页" data-testid={`${testId}-next`}
          onClick={() => go(pg.page + 1)}
        ><span className="pg-btn-txt">下一页</span><ChevronRight size={13} /></button>
        <button
          type="button" className="pg-btn" disabled={disabled || pg.page >= pg.totalPages}
          title="最后一页" aria-label="最后一页" data-testid={`${testId}-last`}
          onClick={() => go(pg.totalPages)}
        ><ChevronsRight size={13} /></button>
      </div>
    </div>
  );
}
