// 拓扑图节点详情（J3）：固定 260px 右栏。内容取自链路详情里已有的 span，不再发请求：
// 名称 / 服务 / kind / 耗时 / 自身耗时 / 属性前 8 条 / 错误信息。
// 属性只列前 8 条：260px 宽放不下完整 attributes，完整视图在 Span 列表 → 属性 tab。
import { KIND_COLOR, ms, Pill } from '../../../ui';
import type { GraphNode } from './layout';

const ATTR_LIMIT = 8;
/** 单个属性值最多渲染 120 字：侧栏只有 260px，长 JSON 会把面板撑成一面墙。 */
const ATTR_TEXT_MAX = 120;

export function TraceGraphSide({ node, selfMs, onClose }: {
  /** 当前选中的节点；未选中时右栏显示操作提示 */
  node?: GraphNode;
  selfMs: number;
  onClose: () => void;
}) {
  const attrs = node ? Object.entries(node.span.attributes ?? {}) : [];
  const shown = attrs.slice(0, ATTR_LIMIT);

  return (
    <aside
      data-testid="graph-side"
      style={{
        width: 260, flex: '0 0 260px', borderLeft: '1px solid var(--line)', background: 'var(--surface)',
        overflow: 'auto', padding: 10, fontSize: 12,
      }}
    >
      {!node ? (
        <div className="dim" style={{ fontSize: 11.5, lineHeight: 1.7 }}>
          点击图上的节点看详情：名称、服务、kind、耗时、自身耗时、属性与错误信息；
          同时高亮它在链路里的祖先与后代路径，其它节点淡化。
        </div>
      ) : (<>
        <div className="row" style={{ gap: 6, alignItems: 'flex-start' }}>
          <span style={{ width: 8, height: 8, borderRadius: 4, marginTop: 5, flex: '0 0 8px', background: KIND_COLOR[node.span.kind] ?? '#8a949e' }} />
          <b style={{ fontSize: 12.5, lineHeight: 1.4, wordBreak: 'break-all' }}>{node.span.name}</b>
          <span className="spacer" />
          <button className="lnk" style={{ fontSize: 11 }} title="取消选中（不再淡化其它节点）" onClick={onClose}>收起</button>
        </div>
        <dl style={{ display: 'grid', gridTemplateColumns: '60px 1fr', gap: '4px 8px', margin: '8px 0 0', fontSize: 11.5 }}>
          <dt style={{ color: 'var(--t3)' }}>服务</dt>
          <dd className="mono" style={{ margin: 0, wordBreak: 'break-all' }}>{node.span.service || '—'}</dd>
          <dt style={{ color: 'var(--t3)' }}>kind</dt>
          <dd className="mono" style={{ margin: 0 }}>{node.span.kind}</dd>
          <dt style={{ color: 'var(--t3)' }}>耗时</dt>
          <dd className="mono" style={{ margin: 0 }}>{ms(node.span.duration_ms)}</dd>
          <dt style={{ color: 'var(--t3)' }}>自身耗时</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {ms(selfMs)}
            <span className="dim">（{node.span.duration_ms > 0 ? Math.round((selfMs / node.span.duration_ms) * 100) : 100}%）</span>
          </dd>
          <dt style={{ color: 'var(--t3)' }}>状态</dt>
          <dd style={{ margin: 0 }}>{node.error ? <Pill state="bad">error</Pill> : <Pill state="ok">{node.span.status || 'ok'}</Pill>}</dd>
          <dt style={{ color: 'var(--t3)' }}>父 span</dt>
          <dd className="mono" style={{ margin: 0, wordBreak: 'break-all' }}>{node.span.parent_span_id || '—'}</dd>
        </dl>
        {node.span.error_msg ? (
          <section style={{ marginTop: 10 }}>
            <div className="dim" style={{ fontSize: 11 }}>错误信息</div>
            <div className="mono" style={{ fontSize: 11, marginTop: 2, color: 'var(--bad)', whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
              {node.span.error_msg}
            </div>
          </section>
        ) : null}
        <section style={{ marginTop: 10 }}>
          <div className="row" style={{ gap: 6 }}>
            <span className="dim" style={{ fontSize: 11 }}>属性</span>
            <span className="dim" style={{ fontSize: 11 }}>
              {attrs.length ? `前 ${shown.length} / ${attrs.length} 条` : '该 span 没有上报属性'}
            </span>
          </div>
          {shown.map(([k, v]) => (
            <div key={k} style={{ marginTop: 5 }}>
              <div className="mono dim" style={{ fontSize: 10.5, wordBreak: 'break-all' }}>{k}</div>
              <div className="mono" style={{ fontSize: 11, wordBreak: 'break-word' }}>{attrText(v)}</div>
            </div>
          ))}
          {attrs.length > shown.length && (
            <div className="dim" style={{ fontSize: 10.5, marginTop: 6 }}>
              还有 {attrs.length - shown.length} 条，完整属性见 Span 列表 → 属性 tab
            </div>
          )}
        </section>
      </>)}
    </aside>
  );
}

function attrText(value: unknown): string {
  const raw: unknown = typeof value === 'string' ? value : JSON.stringify(value);
  const text = typeof raw === 'string' ? raw : String(value);
  return text.length > ATTR_TEXT_MAX ? text.slice(0, ATTR_TEXT_MAX) + '…' : text;
}
