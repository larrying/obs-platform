// 服务地图右侧详情面板：选中节点的 RED 指标 + 上下游每条边的指标。
// 点上下游行可以继续下钻到那个节点，形成「地图 → 邻接 → 邻接」的收窄。
import type { AMapEdge, AMapNode } from '../../data/agentApi';
import { ms, nf, pct } from '../../ui';
import { KIND_LABEL, rpsText, toneOf } from './geometry';

export interface NodeDetailPanelProps {
  node: AMapNode;
  /** 该节点的上下游边（取全量边，不受图上的收窄影响，否则详情会缺邻居） */
  upstream: AMapEdge[];
  downstream: AMapEdge[];
  byId: Map<string, AMapNode>;
  windowMs: number;
  onClose: () => void;
  onSelectNode: (id: string) => void;
  onOpenService: (name: string) => void;
  onOpenTraces: (query: string) => void;
}

const COLS: [string, number][] = [['调用', 54], ['错误率', 52], ['p95', 48]];

function EdgeRow({ name, edge, peerP95, onPick }: { name: string; edge: AMapEdge; peerP95?: number; onPick: () => void }) {
  const tone = toneOf(edge.error_rate);
  return (
    <div className="dep-row" style={{ cursor: 'pointer', alignItems: 'baseline' }} onClick={onPick} title={`打开 ${name} 的详情`}>
      <span className="mono" style={{ color: 'var(--t1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{name}</span>
      <span style={{ width: COLS[0][1], textAlign: 'right', fontVariantNumeric: 'tabular-nums' }}>{nf(edge.count)}</span>
      <span style={{ width: COLS[1][1], textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: tone === 'ok' ? 'var(--t2)' : `var(--${tone})` }}>
        {edge.error_rate.toFixed(1)}%
      </span>
      <span style={{ width: COLS[2][1], textAlign: 'right', fontVariantNumeric: 'tabular-nums', color: 'var(--t3)' }}>
        {peerP95 == null ? '—' : ms(peerP95)}
      </span>
    </div>
  );
}

export function NodeDetailPanel({
  node, upstream, downstream, byId, windowMs, onClose, onSelectNode, onOpenService, onOpenTraces,
}: NodeDetailPanelProps) {
  const tone = toneOf(node.error_rate);
  const head = (
    <div className="dep-row" style={{ fontSize: 11, color: 'var(--t3)', borderBottom: '1px solid var(--line)' }}>
      <span>节点</span>
      {COLS.map(([label, w]) => <span key={label} style={{ width: w, textAlign: 'right' }}>{label}</span>)}
    </div>
  );
  return (
    <aside
      data-testid="topo-detail"
      style={{
        width: 320, flex: '0 0 320px', alignSelf: 'stretch', border: '1px solid var(--line)',
        borderRadius: 6, background: 'var(--surface-2)', padding: '8px 10px', overflow: 'auto',
      }}
    >
      <div className="row" style={{ gap: 6, alignItems: 'center' }}>
        <i style={{ width: 8, height: 8, borderRadius: 2, background: `var(--${tone})` }} />
        <b className="mono" style={{ fontSize: 12.5, flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{node.name}</b>
        <button className="btn btn-ghost" style={{ height: 22 }} title="关闭详情" onClick={onClose}>✕</button>
      </div>
      <div className="dim" style={{ fontSize: 11, padding: '2px 0 6px' }}>
        {KIND_LABEL[node.kind] ?? node.kind} · 上游 {node.upstream} · 下游 {node.downstream}
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '2px 10px', fontSize: 11.5, paddingBottom: 8 }}>
        <span className="dim">吞吐</span><span style={{ textAlign: 'right' }} className="mono">{rpsText(node.requests, windowMs)}</span>
        <span className="dim">错误率</span><span style={{ textAlign: 'right' }} className="mono">{pct(node.error_rate)}</span>
        <span className="dim">P95 延迟</span><span style={{ textAlign: 'right' }} className="mono">{ms(node.p95_ms)}</span>
        <span className="dim">窗口内请求</span><span style={{ textAlign: 'right' }} className="mono">{nf(node.requests)}</span>
      </div>

      <div className="legend-head" style={{ padding: 0 }}>上游（谁调它）· {upstream.length}</div>
      {upstream.length === 0 ? <div className="dim" style={{ fontSize: 11.5, padding: '4px 0' }}>没有上游</div> : (
        <>
          {head}
          {upstream.map(e => (
            <EdgeRow key={'u' + e.from} name={byId.get(e.from)?.name ?? e.from} edge={e}
              peerP95={byId.get(e.to)?.p95_ms} onPick={() => onSelectNode(e.from)} />
          ))}
        </>
      )}

      <div className="legend-head" style={{ padding: 0, marginTop: 8 }}>下游（它调谁）· {downstream.length}</div>
      {downstream.length === 0 ? <div className="dim" style={{ fontSize: 11.5, padding: '4px 0' }}>没有下游</div> : (
        <>
          {head}
          {downstream.map(e => (
            <EdgeRow key={'d' + e.to} name={byId.get(e.to)?.name ?? e.to} edge={e}
              peerP95={byId.get(e.to)?.p95_ms} onPick={() => onSelectNode(e.to)} />
          ))}
        </>
      )}

      <div className="row" style={{ gap: 6, paddingTop: 10 }}>
        {node.kind === 'service' && (
          <button className="btn" style={{ height: 24, fontSize: 11.5 }} onClick={() => onOpenService(node.name)}>打开服务页</button>
        )}
        <button className="btn" style={{ height: 24, fontSize: 11.5 }} onClick={() => onOpenTraces(`service:${node.name}`)}>看该服务链路</button>
      </div>
    </aside>
  );
}
