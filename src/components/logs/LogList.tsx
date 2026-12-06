// 结果区的两种明细视图：List（原始日志行）与 Table（列格式）。
//
// 照搬 SigNoz LogsExplorer 的部分：行左侧 severity 色条、等宽时间戳、body 单行截断、
// 行点击打开右侧抽屉；改造：列表与表格共用同一份行渲染 + 同一套虚拟滚动
// （>350 行启用，行高 28），切换视图不会因为两套渲染而出现「同一行两种长相」。
//
// 列的集合由页面传进来（?cols= 或视图默认列，见 data/logs.LOG_VIEW_DEFAULT_COLUMNS）：
// 两个视图渲染同一组列，唯一的差别是列表视图更紧凑、表格视图列更宽。
import { useEffect, useState, type RefObject } from 'react';
import { LOG_COLUMN_LABEL, type LogColumn, type LogRecord } from '../../data/logs';
import { logColumnText, logTime, severityColor } from './format';
import { LOG_ROW_H } from './ResultStates';

/** P2：>350 行启用虚拟滚动（行高 28）。 */
export const VIRTUAL_THRESHOLD = 350;
const OVERSCAN = 10;
const AT_TOP_PX = 8;

export type LogRowsMode = 'list' | 'table';

/** 列宽：body 吃掉剩余宽度，其余列定宽（表头与单元格用同一条模板，保证上下对齐）。 */
const COLUMN_WIDTH: Record<LogColumn, string> = {
  time: '104px',
  severity: '60px',
  service: '150px',
  host: '130px',
  pod: '150px',
  status_code: '76px',
  body: 'minmax(0, 1fr)',
};

/** 最左多出 12px 给 severity 色条（不属于任何可选列）。 */
function gridTemplate(columns: readonly LogColumn[]): string {
  return ['12px', ...columns.map(c => COLUMN_WIDTH[c])].join(' ');
}

export interface LogRowsViewProps {
  mode: LogRowsMode;
  rows: LogRecord[];
  /** 可见列（顺序即渲染顺序）；少一列就少一个单元格，不做「隐藏但仍渲染」的假隐藏。 */
  columns: readonly LogColumn[];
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
  const template = gridTemplate(p.columns);

  return (
    <div
      ref={p.scrollRef}
      role="grid"
      aria-rowcount={p.rows.length}
      aria-label={p.mode === 'table' ? '日志表格' : '日志列表'}
      data-testid={`logs-rows-${p.mode}`}
      className="sg-table min-h-0 flex-1 overflow-auto"
      onScroll={e => {
        const el = e.currentTarget;
        setScrollTop(el.scrollTop);
        p.onScrollTopChange?.(el.scrollTop <= AT_TOP_PX);
      }}
    >
      <div
        className="sg-th sticky top-0 z-10 grid h-7 items-center gap-2 border-b border-line bg-surface-2 px-4 text-note font-medium text-t3"
        style={{ gridTemplateColumns: template }}
        role="row"
      >
        <span aria-hidden />
        {p.columns.map(c => (
          <span key={c} data-col={c} className="sg-th">
            {LOG_COLUMN_LABEL[c]}
          </span>
        ))}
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
                  'sg-row grid cursor-pointer items-center gap-2 border-b border-line px-4 font-mono text-note ' +
                  (active
                    ? 'bg-primary/10 text-t1'
                    : selected
                      ? 'bg-surface-3 text-t1'
                      : 'text-t2 hover:bg-surface-2')
                }
                style={{ gridTemplateColumns: template, height: LOG_ROW_H }}
                title={r.body}
              >
                <span
                  aria-hidden
                  className="h-4 w-[3px] rounded-full"
                  style={{ background: severityColor(r.severity) }}
                />
                {p.columns.map(c => (
                  <span
                    key={c}
                    data-col={c}
                    title={c === 'body' ? undefined : logColumnText(c, r)}
                    className={'sg-td ' + cellClass(c, active || selected)}
                    style={c === 'severity' ? { color: severityColor(r.severity) } : undefined}
                  >
                    {c === 'time' ? logTime(r.timestamp_ms) : logColumnText(c, r)}
                  </span>
                ))}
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

/** 单元格样式：数字列等宽右对齐、body 占满剩余宽度、severity 加粗着色。 */
function cellClass(col: LogColumn, highlighted: boolean): string {
  switch (col) {
    case 'time':
      return 'truncate sg-mono tabular-nums whitespace-nowrap';
    case 'severity':
      return 'truncate font-semibold';
    case 'status_code':
      return 'truncate sg-num tabular-nums';
    case 'body':
      return 'truncate ' + (highlighted ? 'text-t1' : 'text-t2');
    default:
      return 'truncate';
  }
}
