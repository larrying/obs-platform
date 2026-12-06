// 结果区右上角的两个动作：列选择（?cols=）、导出 CSV（当前可见列）。
//
// 为什么列选择写进 URL：和本页其它状态（filter / panel / facets）同一个口径——
// 刷新、后退、把链接发给同事都必须看到同一组列，不能只活在组件 state 里。
//
// 为什么导出直接复用 ui.exportCsv：它是全站唯一的 CSV 实现（UTF-8 BOM + 引号转义
// 都在里面），这里再写一份转义逻辑就等于给「导出文件长什么样」造了第二个真源。
import { useState } from 'react';
import { Columns3, Download } from 'lucide-react';
import { exportCsv } from '../../ui';
import { LOG_COLUMNS, LOG_COLUMN_LABEL, serializeLogColumns, type LogColumn, type LogRecord } from '../../data/logs';
import { logColumnText } from './format';

export interface LogResultActionsProps {
  /** 当前可见列（顺序即列顺序 = CSV 列顺序）。 */
  columns: readonly LogColumn[];
  /** 勾选后的新列集合；按 LOG_COLUMNS 的固定顺序规范化后写 URL。 */
  onColumnsChange: (cols: LogColumn[]) => void;
  /** 当前结果（Live 视图可能到 1000 条，导出只取前 limit 条）。 */
  rows: readonly LogRecord[];
  /** 与查询同一份时间范围：文件名 logs-<from>-<to>.csv 能被 curl 复现。 */
  from: number;
  to: number;
  limit: number;
}

const btnClass =
  'sg-btn inline-flex h-6 items-center gap-1 rounded-ctl border border-line-2 px-2 text-note text-t1 hover:bg-surface-2 disabled:cursor-not-allowed disabled:opacity-50';

export function LogResultActions(p: LogResultActionsProps) {
  const [open, setOpen] = useState(false);
  const exportable = p.rows.slice(0, p.limit);

  const toggle = (col: LogColumn) => {
    const next = p.columns.includes(col) ? p.columns.filter(c => c !== col) : [...p.columns, col];
    // 至少留一列：0 列的表既看不懂，也导不出有意义的 CSV。
    if (!next.length) return;
    p.onColumnsChange(next);
  };

  const doExport = () => {
    if (!exportable.length) return;
    exportCsv(
      `logs-${p.from}-${p.to}.csv`,
      p.columns.map(c => LOG_COLUMN_LABEL[c]),
      exportable.map(r => p.columns.map(c => logColumnText(c, r))),
    );
  };

  return (
    <span className="flex items-center gap-2 text-note">
      <div className="relative">
        <button
          type="button"
          data-testid="logs-columns"
          aria-expanded={open}
          title="选择显示列（写入 URL ?cols=）"
          className={btnClass}
          onClick={() => setOpen(o => !o)}
        >
          <Columns3 className="h-3.5 w-3.5" />
          列
        </button>
        {open ? (
          <>
            <div className="fixed inset-0 z-40" onClick={() => setOpen(false)} />
            <div
              data-testid="logs-columns-menu"
              role="group"
              aria-label="显示列"
              className="sg-panel absolute top-7 right-0 z-50 flex w-44 flex-col rounded-ctl border border-line bg-surface p-1 shadow-xl"
            >
              <div className="sg-panel-h px-1.5 py-1 text-note text-t3">显示列</div>
              {LOG_COLUMNS.map(col => {
                const on = p.columns.includes(col);
                return (
                  <label
                    key={col}
                    data-testid={`logs-columns-${col}`}
                    className="flex cursor-pointer items-center gap-1.5 rounded-[3px] px-1.5 py-1 text-note text-t1 hover:bg-surface-2"
                  >
                    <input type="checkbox" checked={on} disabled={on && p.columns.length === 1} onChange={() => toggle(col)} />
                    <span className={col === 'body' ? '' : 'font-mono'}>{LOG_COLUMN_LABEL[col]}</span>
                  </label>
                );
              })}
              <div className="border-t border-line px-1.5 pt-1 font-mono text-note text-t3">
                ?cols={serializeLogColumns(p.columns)}
              </div>
            </div>
          </>
        ) : null}
      </div>

      <button
        type="button"
        data-testid="logs-export"
        disabled={!exportable.length}
        title={
          exportable.length
            ? `导出当前 ${exportable.length} 行、${p.columns.length} 列为 CSV`
            : '当前没有可导出的行（图表视图不导出，切到列表/表格）'
        }
        className={btnClass}
        onClick={doExport}
      >
        <Download className="h-3.5 w-3.5" />
        导出 CSV
      </button>
      <span data-testid="logs-export-count" className="sg-num text-t3">
        导出 {exportable.length} 行
      </span>
    </span>
  );
}
