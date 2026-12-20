// Timeseries 视图：按 service / namespace / status 分组，画「耗时 p95」与「链路条数」两条曲线，
// 点任意桶把时间范围固定到该桶（写进 URL 的 from/to，可再点「跟随顶栏」恢复）。
//
// 数字口径（query_traces.go）：series 与 scalar 是同一个聚合函数的两种形状，所以
// 「各桶之和 = scalar.value」是构造出来的等式，不是碰巧对上的——页面把它显式打出来，
// 对不上就红色标出，方便一眼发现后端换了实现。
import { Chart, ms, nf } from '../../ui';
import type { MetricSeries } from '../../types';
import type { TraceSeries } from './traceQuery';

// APM 保持原有分组；LLM 视图按后端 traceGroupNames 支持且更贴合排障的 agent 分组。
export const TRACE_GROUPS = ['service', 'namespace', 'status', 'model'] as const;
export const LLM_TRACE_GROUPS = ['service', 'namespace', 'status', 'agent'] as const;
export type TraceGroup = (typeof TRACE_GROUPS)[number] | (typeof LLM_TRACE_GROUPS)[number];

export const TRACE_STEPS = ['1m', '5m', '15m', '1h', '6h'] as const;

const GROUP_LABEL: Record<TraceGroup, string> = { service: '服务', namespace: '命名空间', status: '状态', model: '模型', agent: '智能体' };
const STEP_LABEL: Record<string, string> = { '1m': '1 分钟', '5m': '5 分钟', '15m': '15 分钟', '1h': '1 小时', '6h': '6 小时' };

function durationLabel(ms: number): string {
  if (ms >= 3600_000) {
    const h = ms / 3600_000;
    return `${Number.isInteger(h) ? h : h.toFixed(1)} 小时`;
  }
  return `${Math.round(ms / 60_000)} 分钟`;
}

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
  llm,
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
  /** LLM 视图：中文分组与智能体维度；APM 不传，保持原样。 */
  llm?: boolean;
}) {
  const groups: readonly TraceGroup[] = llm ? LLM_TRACE_GROUPS : TRACE_GROUPS;
  const activeGroup = (groups as readonly string[]).includes(group) ? group : 'service';
  const p95Chart = toChartSeries(p95, activeGroup);
  const countChart = toChartSeries(count, activeGroup);
  const matches = scalar !== null && countSum === scalar;

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="traces-timeseries">
      <div className="sg-toolbar shrink-0 text-note"
        style={{ flexWrap: 'wrap', height: 'auto', minHeight: 40, paddingTop: 6, paddingBottom: 6, rowGap: 6 }}>
        <span className="sg-sub" style={{ whiteSpace: 'nowrap', flex: '0 0 auto' }}>分组</span>
        <div className="inline-flex items-center gap-1" role="tablist" aria-label="分组维度" style={{ flex: '0 0 auto' }}>
          {groups.map(g => (
            <button
              key={g}
              type="button"
              role="tab"
              aria-selected={group === g}
              data-testid={`traces-group-${g}`}
              onClick={() => onGroupChange(g)}
              title={llm ? `按${GROUP_LABEL[g]}分组` : undefined}
              className={'sg-tab ' + (activeGroup === g ? 'on font-semibold' : '')}
            >
              {llm ? GROUP_LABEL[g] : g}
            </button>
          ))}
        </div>

        <span className={'sg-sub' + (llm ? '' : ' ml-2')} style={llm ? { whiteSpace: 'nowrap', flex: '0 0 auto', marginLeft: 4 } : { whiteSpace: 'nowrap', flex: '0 0 auto' }}>步长</span>
        <select
          className="h-7 rounded-ctl border border-line-2 bg-surface px-1.5 text-note text-t1"
          value={step}
          data-testid="traces-step"
          style={{ flex: '0 0 auto' }}
          onChange={e => onStepChange(e.target.value)}
        >
          {TRACE_STEPS.map(s => (
            <option key={s} value={s}>
              {llm ? STEP_LABEL[s] ?? s : s}
            </option>
          ))}
        </select>

        <span className="sg-sub" style={{ whiteSpace: 'nowrap', flex: '0 0 auto' }}>
          {llm ? '点曲线上任意桶，可以下钻到该时间桶' : `点曲线上任意桶，时间范围固定到该桶（${step}）`}
        </span>

        <span className="ml-auto flex items-center gap-2" data-testid="traces-series-check"
          style={{ flex: '0 0 auto', whiteSpace: 'nowrap', flexWrap: 'wrap', rowGap: 4 }}>
          <span className="sg-sub">条数分桶之和</span>
          <b className="sg-num text-t1">{nf(countSum)}</b>
          <span className="sg-sub">{llm ? '全窗总数' : 'scalar.value'}</span>
          <b className={'sg-num ' + (matches ? 'text-ok' : 'text-bad')}>{scalar === null ? '计算中…' : nf(scalar)}</b>
          <span className={'sg-badge ' + (scalar === null ? 'warn' : matches ? 'ok' : 'bad')}>
            {scalar === null ? '计算中' : matches ? '✓ 相等' : '≠ 不相等'}
          </span>
        </span>
      </div>

      <div className="flex flex-col gap-2 p-3">
        <section className="flex flex-col gap-1">
          <div className="sg-panel-h" style={llm ? { height: 'auto', minHeight: 32, flexWrap: 'wrap', paddingTop: 4, paddingBottom: 4, rowGap: 2 } : undefined}>
            <span className="font-medium text-t1">{llm ? `耗时 p95（按${GROUP_LABEL[activeGroup]}）` : `耗时 p95（按 ${activeGroup}）`}</span>
            <span className="sg-sub">{llm ? '与列表/服务页同一 P95 口径（最近秩）' : '聚合函数 p95 · nearest-rank，与列表/服务页同一口径'}</span>
            {p95Chart.hidden ? <span className="sg-sub">· 仅画最活跃的 {MAX_LINES} 组，另有 {p95Chart.hidden} 组未画</span> : null}
          </div>
          {p95Chart.lines.length === 0 ? (
            <div className="rounded-ctl border border-line bg-surface px-3 py-6 text-center text-note text-t3">这个窗口没有链路</div>
          ) : (
            <Chart height={190} range={{ from, to }} series={p95Chart.lines} onPick={ts => onDrill(ts, ts + stepMs)} />
          )}
        </section>

        <section className="flex flex-col gap-1">
          <div className="sg-panel-h" style={llm ? { height: 'auto', minHeight: 32, flexWrap: 'wrap', paddingTop: 4, paddingBottom: 4, rowGap: 2 } : undefined}>
            <span className="font-medium text-t1">{llm ? `链路条数（按${GROUP_LABEL[activeGroup]}）` : `链路条数（按 ${activeGroup}）`}</span>
            <span className="sg-sub">{llm ? '各桶相加 = 上方分桶之和（全窗总数）' : '各桶相加 = 上面的分桶之和 = scalar.value'}</span>
            {countChart.hidden ? <span className="sg-sub">· 仅画最活跃的 {MAX_LINES} 组，另有 {countChart.hidden} 组未画</span> : null}
          </div>
          {countChart.lines.length === 0 ? (
            <div className="rounded-ctl border border-line bg-surface px-3 py-6 text-center text-note text-t3">这个窗口没有链路</div>
          ) : (
            <Chart height={170} range={{ from, to }} series={countChart.lines} onPick={ts => onDrill(ts, ts + stepMs)} />
          )}
        </section>

        <div className="sg-sub">
          p95 图例里最慢的一组：{slowestLabel(p95, activeGroup)}；窗口 {llm ? durationLabel(to - from) : ms(to - from)}，步长 {llm ? STEP_LABEL[step] ?? step : step}
        </div>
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
