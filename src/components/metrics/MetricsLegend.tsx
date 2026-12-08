// 图例与统计：每条序列的 avg/min/max/last 全部由接口返回的 points 现算（seriesStats）。
//
// 五处刻意的设计：
//   1. 每个统计格同时输出可见文本与 data-value（原始浮点），脚本可以按接口 JSON 精确复算，
//      不必去猜显示层的四舍五入；
//   2. 整行可点：点图例项打开详情抽屉（P3），不跳页；
//   3. 公式行明确标「公式」并在 key 上加前缀，避免与真实序列混在同一份数字口径里；
//   4. 行高 24、色块 8×8、统计列等宽右对齐（紧凑表格，series 多时首屏仍能看到图）；
//   5. 行尾两个下钻图标（悬停出现）：按序列标签跳到链路/日志。映射与置灰规则在 drilldown.ts，
//      这里只渲染——目标页的筛选方言不在图例里复制一份。
import type { ReactNode } from 'react';
import { Link } from 'react-router-dom';
import { ScrollText, Waypoints } from 'lucide-react';
import { seriesStats, formatMetricValue } from '../../data/metrics';
import { logsDrill, traceDrill, type DrillLink, type DrillRange } from './drilldown';

export interface LegendRow {
  key: string;
  name: string;
  color: string;
  /** 由接口 points 的 v 组成；公式行是客户端算出的值。 */
  values: number[];
  /** 这一行属于哪个指标（点图例项时用它拉 metadata）；聚合表达式可能拿不到 __name__。 */
  metricName?: string;
  formula?: boolean;
  /** 接口返回的标签集：下钻靠它映射到链路/日志的筛选字段（公式行没有标签）。 */
  labels: Record<string, string>;
}

const FIELDS = ['avg', 'min', 'max', 'last'] as const;

/** 统计列固定 72px、下钻列固定 48px：数字列不随内容跳动，avg..last 与表头始终对齐。 */
const GRID_WITH_STATS = 'grid-cols-[minmax(0,1fr)_repeat(4,72px)_48px]';
const GRID_NO_STATS = 'grid-cols-[minmax(0,1fr)_48px]';

export function MetricsLegend({
  rows,
  onOpen,
  showStats = true,
  drillRange = null,
}: {
  rows: LegendRow[];
  onOpen: (row: LegendRow) => void;
  /** 第二行的「图例统计」开关：关掉只留序列名（图更宽裕时用）。 */
  showStats?: boolean;
  /** 本页固定的时间范围（图上缩放过才有）；有值就带 from/to 到目标页，否则目标页跟随全局 ?win=。 */
  drillRange?: DrillRange | null;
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
              <div
                key={row.key}
                className={
                  'sg-row group relative grid h-[24px] items-center gap-2 border-b border-line px-3 text-note transition-colors last:border-0 hover:bg-surface-2 ' +
                  grid
                }
              >
                {/* 整行的点击目标仍是一个真正的 <button>（键盘可达、语义不变）；它铺在行上，
                    下面文字靠透明背景透出来，行尾的两个下钻 <a> 用更高的 z 叠在上面。 */}
                <button
                  type="button"
                  data-testid="metrics-legend-item"
                  data-series={row.name}
                  onClick={() => onOpen(row)}
                  title={`${row.name} · 点击查看元数据`}
                  className="absolute inset-0 z-10 w-full cursor-pointer border-0 bg-transparent p-0 text-left"
                />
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
                <span className="relative z-20 flex items-center justify-end gap-1 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                  <DrillAction testId="metrics-legend-trace" label="查链路" link={traceDrill(row.labels, drillRange)} icon={<Waypoints className="h-3 w-3" />} />
                  <DrillAction testId="metrics-legend-logs" label="查日志" link={logsDrill(row.labels, drillRange)} icon={<ScrollText className="h-3 w-3" />} />
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

/**
 * 一个下钻图标：能映射时是 <Link>（新页面保留可点、可 cmd+点击开新标签）；映射不到时是
 * 置灰的 <span>——不用 disabled <button>，因为 Firefox/Chrome 对 disabled 元素不弹 title，
 * 用户就看不到置灰原因了。
 */
function DrillAction({ testId, label, link, icon }: { testId: string; label: string; link: DrillLink; icon: ReactNode }) {
  const base = 'flex h-4 w-4 items-center justify-center rounded-[2px] border border-line';
  if (!link.href) {
    return (
      <span
        role="button"
        data-testid={testId}
        aria-disabled="true"
        aria-label={`${label}（不可用）`}
        title={link.title}
        className={base + ' cursor-not-allowed text-t3 opacity-40'}
      >
        {icon}
      </span>
    );
  }
  return (
    <Link
      to={link.href}
      data-testid={testId}
      aria-label={label}
      title={link.title}
      className={base + ' text-t3 hover:border-primary hover:text-primary'}
    >
      {icon}
    </Link>
  );
}
