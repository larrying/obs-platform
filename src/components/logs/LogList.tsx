// 结果区的两种明细视图：List（原始日志行）与 Table（列格式）。
//
// 照搬 SigNoz LogsExplorer 的部分：行左侧 severity 色条、等宽时间戳、body 单行截断、
// 行点击打开右侧抽屉；改造：列表与表格共用同一份行渲染 + 同一套虚拟滚动
// （>350 行启用，行高 28），切换视图不会因为两套渲染而出现「同一行两种长相」。
import { useEffect, useState, type RefObject } from 'react';
import type { LogRecord } from '../../data/logs';
import { hostOf, logTime, podOf, serviceOf, severityColor } from './format';
import { LOG_ROW_H } from './ResultStates';

/** P2：>350 行启用虚拟滚动（行高 28）。 */
export const VIRTUAL_THRESHOLD = 350;
const OVERSCAN = 10;
const AT_TOP_PX = 8;

export type LogRowsMode = 'list' | 'table';

const LIST_COLUMNS = '12px 96px 60px 150px minmax(0, 1fr)';
const TABLE_COLUMNS = '12px 104px 60px 140px 130px 150px minmax(0, 1fr)';

export interface LogRowsViewProps {
  mode: LogRowsMode;
  rows: LogRecord[];
  /** 键盘选中行（-1 = 未选）。 */
  selectedIndex: number;
  /** 抽屉当前打开的行（URL ?activeId=）。 */
  activeId: string;
  onSelect: (index: number) => void;
  onOpen: (index: number) => void;
  scrollRef: RefObject<HTMLDivElement | null>;
  /** 查询身份变化时回到顶部（切视图不重置，只有换查询才重置）。 */
  resetKey: string;
  /** 传给 Live 的停靠检测：滚离顶部自动暂停、回到顶部自动恢复。 */
  onScrollTopChange?: (atTop: boolean) => void;
}

export function LogRowsView(p: LogRowsViewProps) {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewH, setViewH] = useState(0);

  useEffect(() => {
    const el = p.scrollRef.current;
    if (!el) return;
    setViewH(el.clientHeight);
    const ro = new ResizeObserver(() => setViewH(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, [p.scrollRef]);

  useEffect(() => {
    p.scrollRef.current?.scrollTo({ top: 0 });
    setScrollTop(0);
    // resetKey 变化 = 换了一次查询；切视图/开抽屉都不应把滚动位置打回顶部。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [p.resetKey]);

  const virtual = p.rows.length > VIRTUAL_THRESHOLD;
  const start = virtual ? Math.max(0, Math.floor(scrollTop / LOG_ROW_H) - OVERSCAN) : 0;
  const end = virtual ? Math.min(p.rows.length, Math.ceil((scrollTop + viewH) / LOG_ROW_H) + OVERSCAN) : p.rows.length;
  const visible = p.rows.slice(start, end);
  const columns = p.mode === 'table' ? TABLE_COLUMNS : LIST_COLUMNS;

  return (
    <div
      ref={p.scrollRef}
      role="grid"
      aria-rowcount={p.rows.length}
      aria-label={p.mode === 'table' ? '日志表格' : '日志列表'}
      data-testid={`logs-rows-${p.mode}`}
      className="min-h-0 flex-1 overflow-auto"
      onScroll={e => {
        const el = e.currentTarget;
        setScrollTop(el.scrollTop);
        p.onScrollTopChange?.(el.scrollTop <= AT_TOP_PX);
      }}
    >
      <div
        className="sticky top-0 z-10 grid h-7 items-center gap-2 border-b border-line bg-surface-2 px-4 text-note font-medium text-t3"
        style={{ gridTemplateColumns: columns }}
        role="row"
      >
        <span aria-hidden />
        <span>时间</span>
        <span>级别</span>
        <span>服务</span>
        {p.mode === 'table' ? (
          <>
            <span>主机</span>
            <span>Pod</span>
          </>
        ) : null}
        <span>内容</span>
      </div>

      <div style={{ height: virtual ? p.rows.length * LOG_ROW_H : undefined }}>
        <div style={{ transform: virtual ? `translateY(${start * LOG_ROW_H}px)` : undefined }}>
          {visible.map((r, i) => {
            const index = start + i;
            const selected = index === p.selectedIndex;
            const active = r.id === p.activeId;
            return (
              <div
                key={r.id}
                role="row"
                aria-selected={selected}
                aria-rowindex={index + 1}
                data-testid={`logs-row-${r.id}`}
                data-row-index={index}
                onClick={() => {
                  p.onSelect(index);
                  p.onOpen(index);
                }}
                className={
                  'grid cursor-pointer items-center gap-2 border-b border-line px-4 font-mono text-note ' +
                  (active
                    ? 'bg-primary/10 text-t1'
                    : selected
                      ? 'bg-surface-3 text-t1'
                      : 'text-t2 hover:bg-surface-2')
                }
                style={{ gridTemplateColumns: columns, height: LOG_ROW_H }}
                title={r.body}
              >
                <span
                  aria-hidden
                  className="h-4 w-[3px] rounded-full"
                  style={{ background: severityColor(r.severity) }}
                />
                <span className="tabular-nums whitespace-nowrap">{logTime(r.timestamp_ms)}</span>
                <span className="font-semibold" style={{ color: severityColor(r.severity) }}>
                  {r.severity}
                </span>
                <span className="truncate">{serviceOf(r)}</span>
                {p.mode === 'table' ? (
                  <>
                    <span className="truncate">{hostOf(r)}</span>
                    <span className="truncate">{podOf(r)}</span>
                  </>
                ) : null}
                <span className={'truncate ' + (active || selected ? 'text-t1' : 'text-t2')}>{r.body}</span>
              </div>
            );
          })}
        </div>
      </div>

      {p.rows.length > VIRTUAL_THRESHOLD ? (
        <div className="border-t border-line px-4 py-1 text-note text-t3">
          已渲染 {start + 1}–{end} / 共 {p.rows.length} 行（虚拟滚动，行高 {LOG_ROW_H}px）
        </div>
      ) : null}
    </div>
  );
}
