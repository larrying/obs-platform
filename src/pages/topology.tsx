import { errText, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type AMap, type AMapNode } from '../data/agentApi';
import { Card, Empty, ErrorState, ms, nf, PageWrap, pct, Pill, SkeletonRows, Table, TitleRow } from '../ui';

const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];
const COL: Record<string, number> = { service: 190, tool: 520, model: 860 };
const KIND_LABEL: Record<string, string> = { service: '服务', tool: '工具', model: '模型' };

export default function Topology() {
  const nav = useNavigate();
  const [winObj, setWinObj] = useUrlState({ win: '6h' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [map, setMap] = useState<AMap | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.serviceMap(win).then(m => { if (alive) { setMap(m); setErr(''); } }).catch(e => alive && setErr(errText(e))).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win]);

  const [hoverEdge, setHoverEdge] = useState<number | null>(null);
  const [selEdge, setSelEdge] = useState<number | null>(null);
  const [selNode, setSelNode] = useState<string | null>(null);
  // 自检流量（selftest-*）与一次性服务会把地图撑成面条：默认按最小流量过滤
  const [minReq, setMinReq] = useState(10);
  const [showSelfTest, setShowSelfTest] = useState(false);
  const [q, setQ] = useState('');
  const allNodes = map?.nodes ?? [];
  const keep = (n: AMapNode) =>
    (showSelfTest || !/^selftest-/.test(n.name)) &&
    (n.requests >= minReq || (q && n.name.toLowerCase().includes(q.toLowerCase()))) &&
    (!q || n.name.toLowerCase().includes(q.toLowerCase()) || n.requests >= minReq);
  const nodes = allNodes.filter(keep);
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
  const visibleIds = new Set(nodes.map(n => n.id));
  const edges = (map?.edges ?? []).filter(e => visibleIds.has(e.from) && visibleIds.has(e.to));
  const peak = (kind: string) => Math.max(1, ...edges.filter(e => bucketOf(e.kind) === kind).map(e => e.count));
  const kindOf = (to: string) => (to.startsWith('tool:') ? 'tool' : to.startsWith('model:') ? 'model' : 'service');

  return (
    <PageWrap>
      <TitleRow title="服务地图" actions={<span className="dim" style={{ fontSize: 12 }}>{nodes.length} 个节点 · {(map?.edges ?? []).length} 条调用</span>} />
      <div className="queryrow"><div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div></div>
      <div className="queryrow">
        <input className="input" style={{ maxWidth: 220 }} value={q} onChange={e => setQ(e.target.value)} placeholder="搜索节点…" />
        <span className="dim" style={{ fontSize: 11.5 }}>最小流量</span>
        <select className="btn" style={{ height: 26 }} value={minReq} onChange={e => setMinReq(Number(e.target.value))}>
          {[1, 10, 100, 1000].map(n => <option key={n} value={n}>≥ {n} 次</option>)}
        </select>
        <label className="chk"><input type="checkbox" checked={showSelfTest} onChange={e => setShowSelfTest(e.target.checked)} />含自检流量</label>
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>{nodes.length} / {allNodes.length} 节点 · {edges.length} 条边</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {err ? <Card title="服务地图"><ErrorState msg={err} onRetry={() => setWin(win)} /></Card> : loading && <Card title="服务地图"><SkeletonRows n={6} /></Card>}
        {!loading && nodes.length === 0 && <Card title="服务地图"><Empty main="当前窗口没有调用关系" why="链路里出现跨服务调用后会自动生成" /></Card>}
        {!loading && nodes.length > 0 && (
          <>
            <Card title="调用关系" sub={map?.note ?? ''}>
              <div style={{ position: 'relative' }}>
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
                {edges.map((e, i) => {
                  const a = pos.get(e.from), b = pos.get(e.to);
                  if (!a || !b) return null;
                  const kind = kindOf(e.to);
                  const w = Math.min(5, 1 + (e.count / peak(kind)) * 4);
                  const color = e.error_rate > 10 ? '#ec354b' : e.error_rate > 3 ? '#f99d00' : '#c9cdd6';
                  // 服务↔服务同列：从左侧绕出去，否则整条边会被节点矩形遮住
                  const d = kind === 'service'
                    ? `M${a.x - 74},${a.y - 4} C${a.x - 150},${(a.y + b.y) / 2} ${b.x - 150},${(a.y + b.y) / 2} ${b.x - 74},${b.y - 4}`
                    : `M${a.x + 74},${a.y} C${(a.x + b.x) / 2},${a.y} ${(a.x + b.x) / 2},${b.y} ${b.x - 74},${b.y}`;
                  const active = hoverEdge === i || selEdge === i;
                  return (
                    <g key={i}>
                      <path d={d} fill="none" stroke={color} strokeWidth={active ? w + 1.5 : w}
                        strokeOpacity={active ? 0.95 : 0.6} markerEnd={'url(#arw-' + kind + ')'}
                        style={{ cursor: 'pointer' }}
                        onMouseEnter={() => setHoverEdge(i)}
                        onMouseLeave={() => setHoverEdge(null)}
                        onClick={() => setSelEdge(selEdge === i ? null : i)} />
                      {/* 透明粗线：细边也能悬停到 */}
                      <path d={d} fill="none" stroke="transparent" strokeWidth={Math.max(10, w + 8)}
                        onMouseEnter={() => setHoverEdge(i)} onMouseLeave={() => setHoverEdge(null)}
                        onClick={() => setSelEdge(selEdge === i ? null : i)} style={{ cursor: 'pointer' }} />
                    </g>
                  );
                })}
                {[...pos.entries()].map(([id, p]) => {
                  const n = byId.get(id);
                  if (!n) return null;
                  const tone = n.error_rate > 10 ? 'var(--bad)' : n.error_rate > 3 ? 'var(--warn)' : 'var(--ok)';
                  return (
                    <g key={id} style={{ cursor: 'pointer' }}
                      onClick={() => setSelNode(selNode === id ? null : id)}>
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
              {hoverEdge != null && edges[hoverEdge] && (() => {
                const e = edges[hoverEdge];
                return (
                  <div className="edge-tip">
                    <b className="mono">{byId.get(e.from)?.name ?? e.from} → {byId.get(e.to)?.name ?? e.to}</b>
                    <span>调用 {nf(e.count)}</span>
                    <span>错误率 {e.error_rate.toFixed(2)}%</span>
                    <span>{e.errors ? `${nf(e.errors)} 次失败` : '无错误'}</span>
                  </div>
                );
              })()}
              {selEdge != null && edges[selEdge] && (() => {
                const e = edges[selEdge];
                return (
                  <div className="edge-tip pinned">
                    <b className="mono">{byId.get(e.from)?.name ?? e.from} → {byId.get(e.to)?.name ?? e.to}</b>
                    <span>调用 {nf(e.count)} · 错误率 {e.error_rate.toFixed(2)}%</span>
                    <button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }}
                      onClick={() => nav('/traces?win=6h&query=' + encodeURIComponent(`service:${byId.get(e.from)?.name ?? e.from} service:${byId.get(e.to)?.name ?? e.to}`))}>看这条依赖的链路</button>
                    <button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }} onClick={() => setSelEdge(null)}>取消选中</button>
                  </div>
                );
              })()}
              <div className="row" style={{ gap: 16, fontSize: 11, color: 'var(--t3)', padding: '4px 8px 0' }}>
                <span>箭头 = 调用方向</span>
                <span>线宽 = 调用量（同类归—）</span>
                <span className="row" style={{ gap: 4 }}><i style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--ok)' }} />错误率 ≤3%</span>
                <span className="row" style={{ gap: 4 }}><i style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--warn)' }} />3–10%</span>
                <span className="row" style={{ gap: 4 }}><i style={{ width: 8, height: 8, borderRadius: 2, background: 'var(--bad)' }} />&gt;10%</span>
              </div>
              </div>
              {selNode && (() => {
          const n = byId.get(selNode);
          if (!n) return null;
          const ups = edges.filter(e => e.to === selNode);
          const downs = edges.filter(e => e.from === selNode);
          return (
            <div style={{ marginTop: 10 }}>
              <Card title={`${n.name} · 依赖`} sub={`${KIND_LABEL[n.kind] ?? n.kind} · ${nf(n.requests)} 次 · 错误率 ${pct(n.error_rate)} · P95 ${ms(n.p95_ms)}`}
                right={<button className="btn" onClick={() => nav('/apps/' + n.name)}>打开服务页</button>}>
                <div className="grid2">
                  <div>
                    <div className="legend-head" style={{ padding: '0 0 6px' }}>上游（谁调它）</div>
                    {ups.length === 0 ? <div className="dim" style={{ fontSize: 12 }}>没有上游</div> : ups.map((e, i) => (
                      <div key={i} className="dep-row">
                        <span className="mono">{byId.get(e.from)?.name ?? e.from}</span>
                        <span className="dim">{nf(e.count)} 次</span>
                        <span style={{ color: e.error_rate > 5 ? 'var(--bad)' : undefined }}>{e.error_rate.toFixed(1)}%</span>
                      </div>
                    ))}
                  </div>
                  <div>
                    <div className="legend-head" style={{ padding: '0 0 6px' }}>下游（它调谁）</div>
                    {downs.length === 0 ? <div className="dim" style={{ fontSize: 12 }}>没有下游</div> : downs.map((e, i) => (
                      <div key={i} className="dep-row">
                        <span className="mono">{byId.get(e.to)?.name ?? e.to}</span>
                        <span className="dim">{nf(e.count)} 次</span>
                        <span style={{ color: e.error_rate > 5 ? 'var(--bad)' : undefined }}>{e.error_rate.toFixed(1)}%</span>
                      </div>
                    ))}
                  </div>
                </div>
              </Card>
            </div>
          );
        })()}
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
              {selNode && (() => {
          const n = byId.get(selNode);
          if (!n) return null;
          const ups = edges.filter(e => e.to === selNode);
          const downs = edges.filter(e => e.from === selNode);
          return (
            <div style={{ marginTop: 10 }}>
              <Card title={`${n.name} · 依赖`} sub={`${KIND_LABEL[n.kind] ?? n.kind} · ${nf(n.requests)} 次 · 错误率 ${pct(n.error_rate)} · P95 ${ms(n.p95_ms)}`}
                right={<button className="btn" onClick={() => nav('/apps/' + n.name)}>打开服务页</button>}>
                <div className="grid2">
                  <div>
                    <div className="legend-head" style={{ padding: '0 0 6px' }}>上游（谁调它）</div>
                    {ups.length === 0 ? <div className="dim" style={{ fontSize: 12 }}>没有上游</div> : ups.map((e, i) => (
                      <div key={i} className="dep-row">
                        <span className="mono">{byId.get(e.from)?.name ?? e.from}</span>
                        <span className="dim">{nf(e.count)} 次</span>
                        <span style={{ color: e.error_rate > 5 ? 'var(--bad)' : undefined }}>{e.error_rate.toFixed(1)}%</span>
                      </div>
                    ))}
                  </div>
                  <div>
                    <div className="legend-head" style={{ padding: '0 0 6px' }}>下游（它调谁）</div>
                    {downs.length === 0 ? <div className="dim" style={{ fontSize: 12 }}>没有下游</div> : downs.map((e, i) => (
                      <div key={i} className="dep-row">
                        <span className="mono">{byId.get(e.to)?.name ?? e.to}</span>
                        <span className="dim">{nf(e.count)} 次</span>
                        <span style={{ color: e.error_rate > 5 ? 'var(--bad)' : undefined }}>{e.error_rate.toFixed(1)}%</span>
                      </div>
                    ))}
                  </div>
                </div>
              </Card>
            </div>
          );
        })()}
      </Card>
          </>
        )}
      </div>
    </PageWrap>
  );
}
