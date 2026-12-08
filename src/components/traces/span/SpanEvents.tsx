// Events tab：OTLP 的 span events（后端 model.Event 序列化为 {name, time_ms, attributes}），
// 按时间升序列出，每条给「相对 span 开始的偏移」+ 属性。
//
// 大多数 span 根本没有 events（普通 HTTP/db span 就是这样），后端对空列表用
// `json:"events,omitempty"` 直接省掉字段 —— 「字段缺失」与「没有事件」是同一件事，
// 必须显示一行说明，不能白屏也不能当成加载失败。
import type { ASpan } from '../../../data/agentApi';
import { JsonTree, ms, ts } from '../../../ui';

export interface SpanEvent {
  name: string;
  /** epoch ms（与 span.start_ms 同一口径） */
  time_ms: number;
  attributes?: Record<string, unknown>;
}

/** 从明细接口的 span 上读事件；字段缺失/为 null 都按「没有事件」处理。 */
export function spanEventsOf(span: ASpan): SpanEvent[] {
  const evs = (span as ASpan & { events?: SpanEvent[] | null }).events;
  return Array.isArray(evs) ? evs : [];
}

export function SpanEvents({ span }: { span: ASpan }) {
  const events = spanEventsOf(span).slice().sort((a, b) => a.time_ms - b.time_ms);

  if (!events.length) {
    return (
      <div data-testid="span-events">
        <div className="dim" style={{ fontSize: 12 }}>
          这段 span 没有上报事件（OTLP span events 为空）——多数 span 本来就没有事件，属于正常情况，不是加载失败。
        </div>
      </div>
    );
  }

  return (
    <div data-testid="span-events" style={{ maxHeight: 360, overflow: 'auto' }}>
      <div className="dim" style={{ fontSize: 11.5, marginBottom: 6 }}>
        {events.length} 条事件 · 偏移相对 span 开始（{ts(span.start_ms)}）
      </div>
      {events.map((e, i) => (
        <div key={`${e.name}-${e.time_ms}-${i}`} style={{ borderTop: i ? '1px solid var(--line)' : 'none', padding: '6px 0' }}>
          <div className="row" style={{ gap: 8, alignItems: 'baseline' }}>
            <span className="mono" style={{ fontWeight: 600 }}>{e.name}</span>
            <span className="dim" title="相对 span 开始的偏移">+{ms(Math.max(0, e.time_ms - span.start_ms))}</span>
            <span style={{ flex: 1 }} />
            <span className="dim" style={{ fontSize: 11.5 }}>{ts(e.time_ms)}</span>
          </div>
          {e.attributes && Object.keys(e.attributes).length > 0 && (
            <div style={{ marginTop: 4, paddingLeft: 8 }}>
              {Object.entries(e.attributes).map(([k, v]) => (
                <div key={k} style={{ display: 'grid', gridTemplateColumns: 'minmax(150px, 220px) 1fr', gap: '2px 12px', alignItems: 'start' }}>
                  <span className="mono dim" style={{ wordBreak: 'break-all' }}>{k}</span>
                  <JsonTree data={v} />
                </div>
              ))}
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
