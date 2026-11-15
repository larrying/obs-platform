import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type AMap, type AMapNode } from '../data/agentApi';
import { Card, Empty, PageWrap, Pill, SkeletonRows, Table, TitleRow, ms, nf, pct } from '../ui';

const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];
const COL: Record<string, number> = { service: 190, tool: 520, model: 860 };
const KIND_LABEL: Record<string, string> = { service: '服务', tool: '工具', model: '模型' };

export default function Topology() {
  const nav = useNavigate();
  const [win, setWin] = useState('6h');
  const [map, setMap] = useState<AMap | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.serviceMap(win).then(m => alive && setMap(m)).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win]);

  const nodes = map?.nodes ?? [];
  const byId = new Map(nodes.map(n => [n.id, n]));
  const cols: Record<string, AMapNode[]> = { service: [], tool: [], model: [] };
  nodes.forEach(n => { (cols[n.kind] ??= []).push(n); });
  const rows = Math.max(cols.service.length, cols.tool.length, cols.model.length, 1);
  const H = rows * 46 + 40;
  const pos = new Map<string, { x: number; y: number }>();
  Object.entries(cols).forEach(([kind, list]) => {
    const x = COL[kind] ?? 500;
    list.forEach((n, i) => pos.set(n.id, { x, y: 30 + i * 46 + (rows - list.length) * 23 }));
  });
  // 每类各自归一：服务间调用是 30 分钟采样（10²），工具/模型是全窗口（10³），不能共用一把尺
  // 后端服务间边的 kind 是 "call"，归一化时要并到 service 这一档，否则峰值取 1 → 线宽爆表
  const bucketOf = (k: string) => (k === 'call' ? 'service' : k);
  const peak = (kind: string) => Math.max(1, ...(map?.edges ?? []).filter(e => bucketOf(e.kind) === kind).map(e => e.count));
  const kindOf = (to: string) => (to.startsWith('tool:') ? 'tool' : to.startsWith('model:') ? 'model' : 'service');

  return (
    <PageWrap>
      <TitleRow title="服务地图" actions={<span className="dim" style={{ fontSize: 12 }}>{nodes.length} 个节点 · {(map?.edges ?? []).length} 条调用</span>} />
      <div className="queryrow"><div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div></div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading && <Card title="服务地图"><SkeletonRows n={6} /></Card>}
        {!loading && nodes.length === 0 && <Card title="服务地图"><Empty main="当前窗口没有调用关系" why="链路里出现跨服务调用后会自动生成" /></Card>}
        {!loading && nodes.length > 0 && (
          <>
            <Card title="调用关系" sub={map?.note ?? ''}>
              <div className="row" style={{ justifyContent: 'space-between', fontSize: 11, color: 'var(--t3)', padding: '0 8px' }}>
                <span>{KIND_LABEL.service}</span><span>{KIND_LABEL.tool}</span><span>{KIND_LABEL.model}</span>
              </div>
              <svg viewBox={`0 0 1000 ${H}`} width="100%" height={H} style={{ display: 'block' }}>
                <defs>
                  {['service', 'tool', 'model'].map(k => (
                    <marker key={k} id={'arw-' + k} viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
                      <path d="M 0 0 L 10 5 L 0 10 z" fill={k === 'service' ? '#8b5cf6' : '#c9cdd6'} />
                    </marker>
                  ))}
                </defs>
                {(map?.edges ?? []).map((e, i) => {
                  const a = pos.get(e.from), b = pos.get(e.to);
                  if (!a || !b) return null;
                  const kind = kindOf(e.to);
                  const w = Math.min(5, 1 + (e.count / peak(kind)) * 4);
                  const color = e.error_rate > 10 ? '#ec354b' : e.error_rate > 3 ? '#f99d00' : '#c9cdd6';
                  // 服务↔服务同列：从左侧绕出去，否则整条边会被节点矩形遮住
                  const d = kind === 'service'
                    ? `M${a.x - 74},${a.y - 4} C${a.x - 150},${(a.y + b.y) / 2} ${b.x - 150},${(a.y + b.y) / 2} ${b.x - 74},${b.y - 4}`
                    : `M${a.x + 74},${a.y} C${(a.x + b.x) / 2},${a.y} ${(a.x + b.x) / 2},${b.y} ${b.x - 74},${b.y}`;
                  return <path key={i} d={d} fill="none" stroke={color} strokeWidth={w} strokeOpacity={0.6}
                    markerEnd={'url(#arw-' + kind + ')'} />;
                })}
                {[...pos.entries()].map(([id, p]) => {
                  const n = byId.get(id);
                  if (!n) return null;
                  const tone = n.error_rate > 10 ? 'var(--bad)' : n.error_rate > 3 ? 'var(--warn)' : 'var(--ok)';
                  return (
                    <g key={id} style={{ cursor: n.kind === 'service' ? 'pointer' : 'default' }}
                      onClick={() => n.kind === 'service' && nav('/apps/' + n.name)}>
                      <rect x={p.x - 74} y={p.y - 15} width={148} height={30} rx={4}
                        fill="#fff" stroke={tone} strokeWidth={1.4} />
                      <text x={p.x - 66} y={p.y - 3} fontSize={11} fill="#1a2932">{n.name.length > 15 ? n.name.slice(0, 14) + '…' : n.name}</text>
                      <text x={p.x - 66} y={p.y + 9} fontSize={10} fill="#8a949e">
                        {nf(n.requests)} 次 · {pct(n.error_rate)} · {ms(n.p95_ms)}
                      </text>
                      <circle cx={p.x + 66} cy={p.y - 7} r={3} fill={tone} />
                    </g>
                  );
                })}
              </svg>
              <div className="row" style={{ gap: 16, fontSize: 11, color: 'var(--t3)', padding: '4px 8px 0' }}>
                <span>箭头 = 调用方向</span>
                <span>线宽 = 调用量（同类归—）</span>
                <span className="row" style={{ gap: 4 }}><i style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--ok)' }} />错误率 ≤3%</span>
                <span className="row" style={{ gap: 4 }}><i style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--warn)' }} />3–10%</span>
                <span className="row" style={{ gap: 4 }}><i style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--bad)' }} />&gt;10%</span>
              </div>
            </Card>
            <div style={{ height: 10 }} />
            <Card title="节点明细" sub="按请求量排序">
              <Table dense
                rowTone={r => (Number(r.error_rate) > 10 ? 'bad' : Number(r.error_rate) > 3 ? 'warn' : 'ok')}
                cols={[
                  { key: 'name', label: '节点', render: r => String(r.name) },
                  { key: 'kind', label: '类型', render: r => <Pill state="plain">{KIND_LABEL[String(r.kind)] ?? String(r.kind)}</Pill> },
                  { key: 'requests', label: '请求', right: true, sortable: true, render: r => nf(Number(r.requests)) },
                  { key: 'error_rate', label: '错误率', right: true, sortable: true, render: r => pct(Number(r.error_rate)) },
                  { key: 'p95_ms', label: 'p95', right: true, sortable: true, render: r => ms(Number(r.p95_ms)) },
                  { key: 'downstream', label: '下游', right: true },
                ]}
                rows={nodes as unknown as Record<string, unknown>[]} />
            </Card>
          </>
        )}
      </div>
    </PageWrap>
  );
}
