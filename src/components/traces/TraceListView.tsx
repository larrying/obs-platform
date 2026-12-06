// List 视图：一条链路一张卡（服务·操作 / 耗时条 / span 数 / 错误标记 / 时间 / 链路短 ID）。
//
// 交互出处：SigNoz Traces Explorer 的列表 + Jaeger 的「一眼看耗时分布」。
// 点卡直达链路详情（不跳中间抽屉）；耗时条的宽度按当前结果集里最慢的一条归一，
// 所以条长是「相对这一屏」的比较，不是绝对色阶。
import { ms, serviceColor, ts } from '../../ui';
import type { TraceRow } from './traceQuery';
import { TRACE_CARD_H } from './TraceStates';

/** trace 短 ID：取后 12 位（链路 ID 前缀相同，取前面的位看不出区别）。 */
export const shortTraceId = (id: string) => (id.length > 12 ? id.slice(-12) : id);

export function TraceListView({ rows, onOpen }: { rows: TraceRow[]; onOpen: (row: TraceRow) => void }) {
  const slowest = Math.max(1, ...rows.map(r => r.duration_ms));
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-3" data-testid="traces-list">
      {rows.map(r => {
        const bad = r.error_count > 0;
        return (
          <button
            key={r.trace_id}
            type="button"
            onClick={() => onOpen(r)}
            data-testid="traces-card"
            data-trace-id={r.trace_id}
            data-duration-ms={r.duration_ms}
            title={`${r.trace_id}\n${r.service} · ${r.name} · ${ms(r.duration_ms)} · ${r.span_count} span${bad ? ` · ${r.error_count} 个错误` : ''}\n点击打开链路详情`}
            className={
              'flex w-full shrink-0 items-center gap-3 rounded-ctl border px-3 text-left transition-colors ' +
              (bad
                ? 'border-bad/40 bg-bad/5 hover:border-bad/70 hover:bg-bad/10'
                : 'border-line bg-surface hover:border-line-2 hover:bg-surface-2')
            }
            style={{ height: TRACE_CARD_H }}
          >
            <span className="flex min-w-0 flex-col gap-1" style={{ flex: '1 1 40%' }}>
              <span className="flex min-w-0 items-center gap-1.5 text-note">
                <span className="shrink-0 rounded-[3px] bg-surface-2 px-1.5 py-[1px] font-mono text-note text-t1">{r.service}</span>
                <span className="text-t3">·</span>
                <span className="truncate font-mono text-t1">{r.name || '(未命名入口)'}</span>
                {bad ? (
                  <span
                    className="shrink-0 rounded-full border border-bad/50 px-1.5 text-note font-medium text-bad"
                    data-testid="traces-card-error"
                  >
                    错误 {r.error_count}
                  </span>
                ) : null}
              </span>
              <span className="flex min-w-0 items-center gap-1.5 text-note text-t3">
                <span className="font-mono" title={r.trace_id}>
                  …{shortTraceId(r.trace_id)}
                </span>
                <span>·</span>
                <span className="tabular-nums">{r.span_count} span</span>
                {r.status && r.status !== 'ok' ? (
                  <>
                    <span>·</span>
                    <span className="text-bad">{r.status}</span>
                  </>
                ) : null}
              </span>
            </span>

            <span className="flex shrink-0 items-center gap-2" style={{ flex: '1 1 40%' }}>
              <span className="h-2 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-2" aria-hidden="true">
                <span
                  className="block h-full rounded-full"
                  style={{
                    width: `${Math.max(2, Math.round((r.duration_ms / slowest) * 100))}%`,
                    background: bad ? 'var(--bad)' : serviceColor(r.service),
                  }}
                />
              </span>
              <span className="w-[70px] shrink-0 text-right font-mono text-note tabular-nums text-t1">{ms(r.duration_ms)}</span>
            </span>

            <span className="w-[86px] shrink-0 text-right font-mono text-note tabular-nums text-t2">{ts(r.start_ms)}</span>
          </button>
        );
      })}
    </div>
  );
}
