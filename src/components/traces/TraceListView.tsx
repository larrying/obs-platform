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
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-testid="traces-list">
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
              // SigNoz 的 List 是"紧凑行"而不是卡片：单行、无圆角外框、只有底部分隔线。
              'sg-row flex w-full shrink-0 items-center gap-3 border-b border-line px-3 text-left transition-colors hover:bg-surface-2 ' +
              (bad ? 'bg-bad/5' : 'bg-surface')
            }
            style={{ height: TRACE_CARD_H }}
          >
            <span className="sg-mono shrink-0 rounded-[3px] bg-surface-2 px-1.5 text-note text-t1">{r.service}</span>
            <span className="sg-mono min-w-0 flex-1 truncate text-note text-t1">{r.name || '(未命名入口)'}</span>
            {bad ? (
              <span className="sg-badge bad shrink-0" data-testid="traces-card-error">错误 {r.error_count}</span>
            ) : null}
            <span className="sg-mono hidden shrink-0 text-note text-t3 md:inline" title={r.trace_id}>…{shortTraceId(r.trace_id)}</span>
            <span className="sg-num shrink-0 text-note text-t3">{r.span_count} span</span>
            <span className="h-1.5 w-[180px] shrink-0 overflow-hidden rounded-full bg-surface-3" aria-hidden="true">
              <span
                className="block h-full rounded-full"
                style={{
                  width: `${Math.max(2, Math.round((r.duration_ms / slowest) * 100))}%`,
                  background: bad ? 'var(--bad)' : serviceColor(r.service),
                }}
              />
            </span>
            <span className="sg-num w-[70px] shrink-0 font-mono text-note text-t1">{ms(r.duration_ms)}</span>
            <span className="sg-num w-[76px] shrink-0 font-mono text-note text-t3">{ts(r.start_ms)}</span>
          </button>
        );
      })}
    </div>
  );
}
