// 聚合栏（对齐 SigNoz Traces Explorer 的 aggregate by）：Table 视图顶部一个聚合选择器 +
// 可选的 having，结果是一张「分组值 / 聚合值」的 dense 表。
//
// 取数只走 POST /api/v1/query {signal:'traces', requestType:'series', groupBy:[服务],
// step: 整窗, aggregations:[{fn}], having?}（契约见 server/internal/api/query_traces.go）。
//
// 为什么 step 用整窗（singleBucketStep）：后端按 step 分桶，step ≥ 窗口宽度时每个分组
// 只有 1 个桶，点值就是整窗聚合值 —— 与后端 having 比较的整窗汇总值完全一致，
// 所以「表里的数」和「被 having 过滤掉的组」用同一把尺子。按 5m 分桶的话 p99 的多个桶
// 在页面上没法合成一个数，表格与过滤就会各说各话。
//
// having 的输入框只在 count 下出现（产品约定）。但已生效的 having 在其它聚合下也照旧
// 发给后端（后端支持，且 ?agg=p99&having=%3E3 这种链接要能分享）：这种情况在聚合栏里
// 明写「having 已生效，切回 count 可改」，不静默应用也不静默丢弃。
// 切换聚合函数离开 count 时由页面把 ?having= 清掉，不留一个界面上看不见的值。
// 非法写法就地报错且不发请求（traceQuery.ts: parseTraceHaving）；后端仍然 400 的（例如
// URL 里写了不支持的 fn）也贴在聚合栏里，不静默降级成 count。
//
// 分组维度固定 service：后端 traceGroupNames 没有 operation（会 400），而聚合栏的用途正是
// 「哪个服务最慢/最吵」，所以不做一个只会报错的维度选择器。
import { ms, nf } from '../../ui';
import type { ApiFailure } from '../logs/useLogQuery';
import { TRACE_AGG_FNS, type TraceAgg, type TraceSeries } from './traceQuery';

/** 聚合栏的分组维度（URL 里不落参数：固定 service，见文件头）。 */
export const TRACE_AGG_GROUP = 'service';

const AGG_LABEL: Record<TraceAgg, string> = {
  count: 'count（链路条数）',
  p95: 'p95（耗时）',
  p99: 'p99（耗时）',
  avg: 'avg（duration_ms）',
  error_rate: 'error_rate（错误率 %）',
};

/** 聚合值按函数各自的单位渲染：条数取整、错误率是百分数、耗时走 ms()。 */
function aggText(fn: string, v: number): string {
  if (fn === 'count') return nf(v);
  if (fn === 'error_rate') return `${v.toFixed(2)}%`;
  return ms(v);
}

/** 每个分组只有一个桶（请求用整窗 step），所以取第一个点的值就是整窗聚合值。 */
function groupValue(s: TraceSeries): number {
  return s.points.length ? s.points[0][1] : 0;
}

export interface TraceAggPanelProps {
  /** URL ?agg= 的原值：'' = 不聚合，其余原样发给后端（不认识的 fn 由后端报可用项）。 */
  agg: string;
  onAggChange: (agg: string) => void;
  /** having 输入框的草稿；URL ?having= 是已应用值（回车才写）。 */
  havingDraft: string;
  onHavingDraftChange: (v: string) => void;
  onHavingCommit: () => void;
  /** 本地语法错误：有值时既不写 URL 也不发请求。 */
  havingError: string | null;
  /** 当前是否挂着已应用的 having（文案要区分「本次结果已过滤」与「草稿还没生效」）。 */
  havingApplied: boolean;
  /** 已生效的 having 文本（如 `>3`）；非 count 聚合下也照样生效，只是输入框不显示。 */
  havingText: string;
  /** having 过滤后的分组序列。 */
  series: TraceSeries[];
  /** 未加 having 的同一查询的分组数（null = 还没回来）：用来算「过滤掉几组」。 */
  unfilteredGroups: number | null;
  dataReady: boolean;
  loading: boolean;
  /** 后端拒绝（例如 fn 不支持）时的错误，就地贴在聚合栏里。 */
  error: ApiFailure | null;
}

export function TraceAggPanel(p: TraceAggPanelProps) {
  const active = p.agg !== '';
  const filtered = p.series.length;
  const settled = p.dataReady && !p.loading;
  const removed = !settled || p.unfilteredGroups === null ? null : Math.max(0, p.unfilteredGroups - filtered);
  const localError = p.havingError;

  return (
    <div className={'flex shrink-0 flex-col' + (active ? ' border-b border-line' : '')} data-testid="traces-agg-bar">
      <div className="sg-toolbar">
        <span className="sg-sub">聚合</span>
        <select
          data-testid="traces-agg"
          aria-label="聚合函数"
          value={p.agg}
          onChange={e => p.onAggChange(e.target.value)}
          className="h-7 rounded-ctl border border-line-2 bg-surface px-1.5 text-note text-t1"
        >
          <option value="">不聚合</option>
          {TRACE_AGG_FNS.map(fn => (
            <option key={fn} value={fn}>
              {AGG_LABEL[fn]}
            </option>
          ))}
        </select>
        <span className="sg-sub">
          按 <span className="sg-mono">{TRACE_AGG_GROUP}</span> 分组 · 整窗一个桶（每组一个数）
        </span>

        {p.agg === 'count' ? (
          <>
            <span className="ml-2 sg-sub">having</span>
            <input
              data-testid="traces-agg-having"
              aria-label="having：只保留汇总值满足条件的组"
              aria-invalid={!!localError}
              value={p.havingDraft}
              spellCheck={false}
              placeholder="> 3"
              onChange={e => p.onHavingDraftChange(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  p.onHavingCommit();
                } else if (e.key === 'Escape') {
                  e.currentTarget.blur();
                }
              }}
              className="sg-mono h-7 w-24 rounded-ctl border border-line-2 bg-surface px-1.5 text-note text-t1"
            />
            <span className="sg-sub">回车应用</span>
          </>
        ) : null}

        {active ? (
          <span className="ml-auto flex items-center gap-2 text-note text-t2" data-testid="traces-agg-groups">
            <span className="sg-sub">{p.havingApplied ? 'having 后' : '共'}</span>
            <b className="sg-num text-t1">{settled ? nf(filtered) : '…'}</b>
            <span className="sg-sub">组</span>
            {p.unfilteredGroups !== null && removed !== null ? (
              <span className="sg-sub">
                （未过滤 {nf(p.unfilteredGroups)} 组{removed > 0 ? `，过滤掉 ${nf(removed)} 组` : '，无组被过滤'}）
              </span>
            ) : null}
            {!settled ? <span className="sg-sub">计算中…</span> : null}
          </span>
        ) : (
          <span className="sg-sub ml-auto">选一个聚合函数，按服务出汇总表；count 才支持 having</span>
        )}
      </div>

      {p.agg !== '' && p.agg !== 'count' && p.havingApplied ? (
        <div className="px-3 pb-1 text-note text-warn">
          having {p.havingText} 已生效（只列满足条件的组）；输入框只在 count 聚合下显示，切回 count 即可改
        </div>
      ) : null}

      {localError ? (
        <div className="flex items-center gap-2 px-3 py-1 text-note text-bad" role="alert" data-testid="traces-agg-error">
          <span>{localError}</span>
          <span className="text-t3">（未发请求；结果仍是上一次已应用的 having）</span>
        </div>
      ) : p.error ? (
        <div className="flex items-center gap-2 px-3 py-1 text-note text-bad" role="alert" data-testid="traces-agg-error">
          <span>
            {p.error.status ? `HTTP ${p.error.status} · ` : ''}
            {p.error.message}
          </span>
          <span className="text-t3">（聚合未执行；明细表不受影响）</span>
        </div>
      ) : null}

      {active ? (
        <div className="sg-panel mx-3 mb-2 flex max-h-[40vh] min-h-0 flex-col" data-testid="traces-agg-table">
          <div className="sg-panel-h shrink-0">
            <span>
              按 {TRACE_AGG_GROUP} 聚合 · {p.agg}
            </span>
            <span className="sg-sub">{p.havingApplied ? 'having 已生效：只列满足条件的组' : '未过滤：列出全部分组'}</span>
          </div>
          <div className="min-h-0 flex-1 overflow-auto">
            <table className="sg-table">
              <thead>
                <tr>
                  <th className="sg-th">{TRACE_AGG_GROUP}</th>
                  <th className="sg-th sg-num">{p.agg}</th>
                </tr>
              </thead>
              <tbody>
                {filtered === 0 ? (
                  <tr>
                    <td className="sg-td" colSpan={2}>
                      {!settled
                        ? p.error
                          ? '聚合未执行，见上方错误'
                          : '计算中…'
                        : p.havingApplied
                          ? `having 把 ${nf(p.unfilteredGroups ?? 0)} 组全部过滤掉了：放宽阈值或清空 having`
                          : '这个时间窗里没有可聚合的链路'}
                    </td>
                  </tr>
                ) : (
                  p.series.map(s => {
                    const group = s.labels?.[TRACE_AGG_GROUP] || '(unknown)';
                    return (
                      <tr key={group} className="sg-row" data-testid={`traces-agg-row-${group}`}>
                        <td className="sg-td sg-mono" title={group}>
                          {group}
                        </td>
                        <td className="sg-td sg-num">{aggText(p.agg, groupValue(s))}</td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>
        </div>
      ) : null}
    </div>
  );
}
