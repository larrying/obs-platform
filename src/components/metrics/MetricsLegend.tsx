// 图例与统计：每条序列的 avg/min/max/last 全部由接口返回的 points 现算（seriesStats）。
//
// 四处刻意的设计：
//   1. 每个统计格同时输出可见文本与 data-value（原始浮点），脚本可以按接口 JSON 精确复算，
//      不必去猜显示层的四舍五入；
//   2. 整行是按钮：点图例项打开详情抽屉（P3），不跳页；
//   3. 公式行明确标「公式」并在 key 上加前缀，避免与真实序列混在同一份数字口径里；
//   4. 行高 24、色块 8×8、统计列等宽右对齐（紧凑表格，series 多时首屏仍能看到图）。
import { seriesStats, formatMetricValue } from '../../data/metrics';

export interface LegendRow {
  key: string;
  name: string;
  color: string;
  /** 由接口 points 的 v 组成；公式行是客户端算出的值。 */
  values: number[];
  /** 这一行属于哪个指标（点图例项时用它拉 metadata）；聚合表达式可能拿不到 __name__。 */
  metricName?: string;
  formula?: boolean;
}

const FIELDS = ['avg', 'min', 'max', 'last'] as const;

/** 统计列固定 72px：数字列不随内容跳动，avg..last 与表头始终对齐。 */
const GRID_WITH_STATS = 'grid-cols-[minmax(0,1fr)_repeat(4,72px)]';
const GRID_NO_STATS = 'grid-cols-[minmax(0,1fr)]';

export function MetricsLegend({
  rows,
  onOpen,
  showStats = true,
}: {
  rows: LegendRow[];
  onOpen: (row: LegendRow) => void;
  /** 第二行的「图例统计」开关：关掉只留序列名（图更宽裕时用）。 */
  showStats?: boolean;
}) {
  const grid = showStats ? GRID_WITH_STATS : GRID_NO_STATS;
  return (
    <div className="sg-panel flex min-h-0 flex-col rounded-lg border border-line bg-card" data-testid="metrics-legend">
      <div
        className={
          'grid h-[24px] shrink-0 items-center gap-2 border-b border-line bg-surface-2 px-3 text-[11px] font-medium text-t3 ' +
          grid
        }
      >
        <span className="truncate">序列（{rows.length}）</span>
        {showStats
          ? FIELDS.map(f => (
              <span key={f} className="font-mono text-right">
                {f}
              </span>
            ))
          : null}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto">
        {rows.length === 0 ? (
          <div className="px-3 py-3 text-note text-t3">没有序列可展示。</div>
        ) : (
          rows.map(row => {
            const stats = seriesStats(row.values);
            return (
              <button
                key={row.key}
                type="button"
                data-testid="metrics-legend-item"
                data-series={row.name}
                onClick={() => onOpen(row)}
                title={`${row.name} · 点击查看元数据`}
                className={
                  // 原生 <button> 没有 preflight：border-0 + bg-transparent 先归零 UA 的 2px outset 边框与按钮底色。
                  'sg-row grid h-[24px] w-full items-center gap-2 border-0 border-b border-line bg-transparent px-3 text-left text-note transition-colors last:border-0 hover:bg-surface-2 ' +
                  grid
                }
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <i className="h-[8px] w-[8px] shrink-0 rounded-[2px]" style={{ background: row.color }} />
                  <span className="sg-mono min-w-0 truncate text-t1">{row.name}</span>
                  {row.formula ? (
                    <span className="shrink-0 rounded-ctl border border-line px-1 text-[10px] leading-[14px] text-t3">公式</span>
                  ) : null}
                </span>
                {showStats
                  ? FIELDS.map(f => (
                      <span
                        key={f}
                        data-field={f}
                        data-value={stats ? String(stats[f]) : ''}
                        className="sg-mono text-right tabular-nums text-t2"
                      >
                        {stats ? formatMetricValue(stats[f]) : '—'}
                      </span>
                    ))
                  : null}
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
