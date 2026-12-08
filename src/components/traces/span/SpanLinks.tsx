// Linked Spans tab：同一条 trace 内的父子/兄弟关系（不跨 trace，也不跳页）。
//   - 父 span：点一下切到这个父 span；根 span 明说「没有父 span」
//   - 直接子 span：列出所有 parent_span_id 等于当前 span 的 span
//   - 同级 span：同父的其它 span（含条数），点任一条同样只是切换选中
// 切换由页面处理（只改 ?span=），所以这里只回调 span_id。
//
// 明细接口单条链路最多 5000 span，一个父 span 可能有几千个子节点：列表按 CAP 截断并说明
// 还有多少条没列出，避免一进 tab 就渲染几千个按钮。
import type { ASpan } from '../../../data/agentApi';
import { ms, Pill } from '../../../ui';

const LINK_CAP = 50;

function LinkRow({ span, role, onClick }: { span: ASpan; role: string; onClick: () => void }) {
  const bad = span.status === 'error';
  return (
    <button
      type="button"
      onClick={onClick}
      title={`切到 ${span.name}（${span.span_id}）`}
      style={{
        display: 'flex', gap: 8, width: '100%', alignItems: 'baseline', textAlign: 'left',
        padding: '5px 6px', background: 'none', border: 'none', borderTop: '1px solid var(--line)', cursor: 'pointer',
      }}
    >
      <span className="mono" style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{span.name}</span>
      <span className="dim" style={{ fontSize: 11.5, flex: '0 0 auto' }}>{role}</span>
      <span className="dim" style={{ flex: '0 0 auto' }}>{span.service}</span>
      <span className="tnum" style={{ flex: '0 0 auto' }}>{ms(span.duration_ms)}</span>
      <Pill state={bad ? 'bad' : 'ok'}>{bad ? 'error' : 'ok'}</Pill>
    </button>
  );
}

function SectionTitle({ title, count }: { title: string; count?: number }) {
  return (
    <div className="row" style={{ gap: 6, marginBottom: 4, alignItems: 'baseline' }}>
      <b style={{ fontSize: 12.5 }}>{title}</b>
      {count !== undefined && <span className="dim" style={{ fontSize: 11.5 }}>{count}</span>}
    </div>
  );
}

export function SpanLinks({ span, spans, onSelect }: {
  span: ASpan;
  /** 本 trace 的全部 span（明细接口返回的 spans[]） */
  spans: ASpan[];
  onSelect: (spanId: string) => void;
}) {
  const byId = new Map(spans.map(s => [s.span_id, s]));
  const parent = span.parent_span_id ? byId.get(span.parent_span_id) : undefined;
  const children = spans.filter(s => s.span_id !== span.span_id && s.parent_span_id === span.span_id);
  const siblings = spans.filter(s => s.span_id !== span.span_id && (s.parent_span_id || '') === (span.parent_span_id || ''));

  const more = (n: number) => (n > LINK_CAP ? (
    <div className="dim" style={{ fontSize: 11.5, padding: '4px 6px' }}>还有 {n - LINK_CAP} 条未列出（用瀑布或 Span 列表查看全部）</div>
  ) : null);

  return (
    <div data-testid="span-links" style={{ maxHeight: 360, overflow: 'auto' }}>
      <section style={{ marginBottom: 10 }}>
        <SectionTitle title="父 span" />
        {!span.parent_span_id ? (
          <div className="dim" style={{ fontSize: 12 }}>这是链路的根 span，没有父 span。</div>
        ) : parent ? (
          <LinkRow span={parent} role="父" onClick={() => onSelect(parent.span_id)} />
        ) : (
          <div className="dim" style={{ fontSize: 12 }}>
            <span className="mono">{span.parent_span_id}</span> —— 父 span 不在本次返回的明细里（链路超过 5000 span 上限时会被截断）。
          </div>
        )}
      </section>

      <section style={{ marginBottom: 10 }}>
        <SectionTitle title="直接子 span" count={children.length} />
        {children.length === 0 ? (
          <div className="dim" style={{ fontSize: 12 }}>没有子 span（这段是叶子节点）。</div>
        ) : (
          <>
            {children.slice(0, LINK_CAP).map(c => <LinkRow key={c.span_id} span={c} role="子" onClick={() => onSelect(c.span_id)} />)}
            {more(children.length)}
          </>
        )}
      </section>

      <section>
        <SectionTitle title="同级 span" count={siblings.length} />
        <div className="dim" style={{ fontSize: 11.5, marginBottom: 4 }}>
          同一条 trace 内同一层级（同父）的 span 共 {siblings.length + 1} 个（含当前 span）
        </div>
        {siblings.length === 0 ? (
          <div className="dim" style={{ fontSize: 12 }}>没有同级 span。</div>
        ) : (
          <>
            {siblings.slice(0, LINK_CAP).map(s => <LinkRow key={s.span_id} span={s} role="同级" onClick={() => onSelect(s.span_id)} />)}
            {more(siblings.length)}
          </>
        )}
      </section>
    </div>
  );
}
