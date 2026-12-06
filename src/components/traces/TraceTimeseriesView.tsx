// Timeseries 视图：按 service / system / status 分组，画「耗时 p95」与「链路条数」两条曲线，
// 点任意桶把时间范围固定到该桶（写进 URL 的 from/to，可再点「跟随顶栏」恢复）。
//
// 数字口径（query_traces.go）：series 与 scalar 是同一个聚合函数的两种形状，所以
// 「各桶之和 = scalar.value」是构造出来的等式，不是碰巧对上的——页面把它显式打出来，
// 对不上就红色标出，方便一眼发现后端换了实现。
import { Chart, ms, nf } from '../../ui';
import type { MetricSeries } from '../../types';
import type { TraceSeries } from './traceQuery';

export const TRACE_GROUPS = ['service', 'system', 'status'] as const;
export type TraceGroup = (typeof TRACE_GROUPS)[number];

export const TRACE_STEPS = ['1m', '5m', '15m', '1h', '6h'] as const;

const PALETTE = ['#632ca6', '#006cc2', '#2f9e44', '#c2410c', '#b5179e', '#0b7285', '#7a5c00', '#4c6ef5'];
/** 一张图最多画几条线：再多图例比图还高，剩下的用一句话交代（不静默丢）。 */
const MAX_LINES = 8;

function toChartSeries(series: TraceSeries[], group: TraceGroup): { lines: MetricSeries[]; hidden: number } {
  const ranked = [...series]
    .map(s => ({ s, weight: s.points.reduce((a, [, v]) => a + v, 0) }))
    .sort((a, b) => b.weight - a.weight);
  const shown = ranked.slice(0, MAX_LINES);
  return {
    lines: shown.map(({ s }, i) => ({
      name: s.labels?.[group] || '(unknown)',
      color: PALETTE[i % PALETTE.length],
      chart: 'line' as const,
      points: s.points.map(([ts, value]) => ({ ts, value })),
    })),
    hidden: Math.max(0, ranked.length - shown.length),
  };
}

export function TraceTimeseriesView({
  group,
  onGroupChange,
  step,
  onStepChange,
  p95,
  count,
  countSum,
  scalar,
  from,
  to,
  stepMs,
  onDrill,
}: {
  group: TraceGroup;
  onGroupChange: (g: TraceGroup) => void;
  step: string;
  onStepChange: (s: string) => void;
  p95: TraceSeries[];
  count: TraceSeries[];
  /** 条数序列所有桶之和（接口 series）。 */
  countSum: number;
  /** 同一窗口的 scalar 值（接口 scalar.value）；null = 还没回来。 */
  scalar: number | null;
  from: number;
  to: number;
  stepMs: number;
  onDrill: (from: number, to: number) => void;
}) {
  const p95Chart = toChartSeries(p95, group);
  const countChart = toChartSeries(count, group);
  const matches = scalar !== null && countSum === scalar;

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3" data-testid="traces-timeseries">
      <div className="flex flex-wrap items-center gap-2 text-note">
        <span className="text-t3">分组</span>
        <div className="inline-flex h-7 items-center rounded-ctl border border-line-2 bg-surface p-0.5" role="tablist" aria-label="分组维度">
          {TRACE_GROUPS.map(g => (
            <button
              key={g}
              type="button"
              role="tab"
              aria-selected={group === g}
              data-testid={`traces-group-${g}`}
              onClick={() => onGroupChange(g)}
              className={
                'h-full rounded-[3px] px-2 text-note ' +
                (group === g ? 'bg-surface-2 font-semibold text-t1' : 'text-t2 hover:bg-surface-2 hover:text-t1')
              }
            >
              {g}
            </button>
          ))}
        </div>

        <span className="ml-2 text-t3">步长</span>
        <select
          className="h-7 rounded-ctl border border-line-2 bg-surface px-1.5 text-note text-t1"
          value={step}
          data-testid="traces-step"
          onChange={e => onStepChange(e.target.value)}
        >
          {TRACE_STEPS.map(s => (
            <option key={s} value={s}>
              {s}
            </option>
          ))}
        </select>

        <span className="text-t3">点曲线上任意桶，时间范围固定到该桶（{step}）</span>

        <span className="ml-auto flex items-center gap-2" data-testid="traces-series-check">
          <span className="text-t3">条数分桶之和</span>
          <b className="tabular-nums text-t1">{nf(countSum)}</b>
          <span className="text-t3">scalar.value</span>
          <b className={'tabular-nums ' + (matches ? 'text-ok' : 'text-bad')}>{scalar === null ? '计算中…' : nf(scalar)}</b>
          <span className={matches ? 'text-ok' : 'text-bad'}>{scalar === null ? '' : matches ? '✓ 相等' : '≠ 不相等'}</span>
        </span>
      </div>

      <section className="flex flex-col gap-1">
        <div className="flex items-baseline gap-2 text-note">
          <span className="font-medium text-t1">耗时 p95（按 {group}）</span>
          <span className="text-t3">聚合函数 p95 · nearest-rank，与列表/服务页同一口径</span>
          {p95Chart.hidden ? <span className="text-t3">· 仅画最活跃的 {MAX_LINES} 组，另有 {p95Chart.hidden} 组未画</span> : null}
        </div>
        {p95Chart.lines.length === 0 ? (
          <div className="rounded-ctl border border-line bg-surface px-3 py-6 text-center text-note text-t3">这个窗口没有链路</div>
        ) : (
          <Chart height={190} range={{ from, to }} series={p95Chart.lines} onPick={ts => onDrill(ts, ts + stepMs)} />
        )}
      </section>

      <section className="flex flex-col gap-1">
        <div className="flex items-baseline gap-2 text-note">
          <span className="font-medium text-t1">链路条数（按 {group}）</span>
          <span className="text-t3">各桶相加 = 上面的分桶之和 = scalar.value</span>
          {countChart.hidden ? <span className="text-t3">· 仅画最活跃的 {MAX_LINES} 组，另有 {countChart.hidden} 组未画</span> : null}
        </div>
        {countChart.lines.length === 0 ? (
          <div className="rounded-ctl border border-line bg-surface px-3 py-6 text-center text-note text-t3">这个窗口没有链路</div>
        ) : (
          <Chart height={170} range={{ from, to }} series={countChart.lines} onPick={ts => onDrill(ts, ts + stepMs)} />
        )}
      </section>

      <div className="text-note text-t3">
        p95 图例里最慢的一组：{slowestLabel(p95, group)}；窗口 {ms(to - from)}，步长 {step}
      </div>
    </div>
  );
}

/** 图例里最慢的一组（按窗口内最大 p95），没有数据时给「—」。 */
function slowestLabel(series: TraceSeries[], group: TraceGroup): string {
  let best = '';
  let max = -1;
  for (const s of series) {
    const peak = s.points.reduce((a, [, v]) => Math.max(a, v), 0);
    if (peak > max) {
      max = peak;
      best = s.labels?.[group] || '(unknown)';
    }
  }
  return max < 0 ? '—' : `${best}（${ms(max)}）`;
}
