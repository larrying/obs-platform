// 结果区的两种明细视图：List（原始日志行）与 Table（列格式）。
//
// 照搬 SigNoz LogsExplorer 的部分：行左侧 severity 色条、等宽时间戳、body 单行截断、
// 行点击打开右侧抽屉；改造：列表与表格共用同一份行渲染 + 同一套虚拟滚动
// （>350 行启用，行高 26），切换视图不会因为两套渲染而出现「同一行两种长相」。
//
// 列的集合由页面传进来（?cols= 或视图默认列，见 data/logs.LOG_VIEW_DEFAULT_COLUMNS）：
// 两个视图渲染同一组列，唯一的差别是列表视图更紧凑、表格视图列更宽。
import { useEffect, useState, type CSSProperties, type RefObject } from 'react';
import { LOG_COLUMN_LABEL, type LogColumn, type LogRecord } from '../../data/logs';
import { logColumnText, logTime, severityColor } from './format';
import { LOG_ROW_H } from './ResultStates';

/** P2：>350 行启用虚拟滚动（行高 26）。 */
export const VIRTUAL_THRESHOLD = 350;
const OVERSCAN = 10;
const AT_TOP_PX = 8;

/** 表头行高（与结果区计数条同为 32px；数据行才是 26px）。 */
const HEADER_H = 32;

export type LogRowsMode = 'list' | 'table';

/**
 * 固定列宽（R4，对齐 SigNoz 日志表）：时间 104 / 严重度 76 / 服务 140 / 主机 150 /
 * pod 160 / status_code 70，body 吃掉剩余宽度。表头与单元格共用同一条 grid 模板，
 * 列宽不随内容跳动（等价于 <colgroup> + table-layout:fixed）。
 */
const COLUMN_WIDTH: Record<LogColumn, string> = {
  time: '104px',
  severity: '76px',
  service: '140px',
  host: '150px',
  pod: '160px',
  status_code: '70px',
  body: 'minmax(0, 1fr)',
};

/** 最左多出 12px 给 severity 色条（不属于任何可选列）。 */
function gridTemplate(columns: readonly LogColumn[]): string {
  return ['12px', ...columns.map(c => COLUMN_WIDTH[c])].join(' ');
}

/**
 * 单元格内边距 0 8px（R4）。时间列是唯一例外：`07:12:33.456` 是 12 个字，12px 等宽
 * 字体约占 86px，而 92px 列宽减左右各 8px 只剩 76px，毫秒一定会被省略号吃掉。
 * 所以时间列只留左侧 4px（右侧 0，右侧间距由下一列自己的 8px 提供）：可用 88px，
 * 与改前的 104−16 相同，毫秒不会被截掉。
 */
function cellStyle(col: LogColumn, extra?: CSSProperties): CSSProperties {
  return {
    padding: col === 'time' ? '0 0 0 4px' : '0 8px',
    // 行高 26 钉在单元格上：行高只由 LOG_ROW_H 一处定义，不再依赖皮肤层类的优先级
    height: LOG_ROW_H,
    lineHeight: `${LOG_ROW_H}px`,
    // 时间列锁 12px：皮肤层会把 .sg-td 抬到 12.5px，12.5×12 字就装不下
    ...(col === 'time' ? { fontSize: 12 } : null),
    ...extra,
  };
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
      className="sg-table compact min-h-0 flex-1 overflow-auto"
      onScroll={e => {
        const el = e.currentTarget;
        setScrollTop(el.scrollTop);
        p.onScrollTopChange?.(el.scrollTop <= AT_TOP_PX);
      }}
    >
      {/* 表头 32px：.sg-th 的 12px/500/t3 与 surface-2 底色来自皮肤层，几何（行高/内边距）在这里钉死 */}
      <div
        className="sg-th sticky top-0 z-10 grid items-center border-b border-line bg-surface-2 text-note font-medium text-t3"
        style={{ gridTemplateColumns: template, padding: 0, height: HEADER_H }}
        role="row"
      >
        <span aria-hidden />
        {p.columns.map(c => (
          <span
            key={c}
            data-col={c}
            className={'truncate ' + (c === 'status_code' ? 'sg-num' : '')}
            style={cellStyle(c)}
          >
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
                  'sg-row grid cursor-pointer items-center border-b border-line font-mono text-note ' +
                  // 打开/选中只用 token（--sel-bg-strong / --sel-bg），深浅色下都不会过暗
                  (active
                    ? 'bg-[var(--sel-bg-strong)] text-t1'
                    : selected
                      ? 'bg-[var(--sel-bg)] text-t1'
                      : 'text-t2')
                }
                style={{ gridTemplateColumns: template, height: LOG_ROW_H }}
                title={r.body}
              >
                <span
                  aria-hidden
                  className="ml-1.5 h-3.5 w-[3px] rounded-full"
                  style={{ background: severityColor(r.severity) }}
                />
                {p.columns.map(c => (
                  <span
                    key={c}
                    data-col={c}
                    title={c === 'body' ? undefined : logColumnText(c, r)}
                    className={'sg-td ' + cellClass(c, active || selected)}
                    style={cellStyle(c, c === 'severity' ? { color: severityColor(r.severity) } : undefined)}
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
