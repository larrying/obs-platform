import { useEffect, useState } from 'react';
import { agentApi, type AMap } from '../data/agentApi';
import { Card, Empty, PageWrap, Pill, SkeletonRows, Table, TitleRow, ms, nf, pct } from '../ui';

const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

export default function Topology() {
  const [win, setWin] = useState('6h');
  const [map, setMap] = useState<AMap | null>(null);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.serviceMap(win).then(m => alive && setMap(m)).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win]);
  const nodes = (map?.nodes ?? []).slice().sort((a, b) => b.requests - a.requests);
  const tiers = [...new Set(nodes.map(n => n.tier))].sort((a, b) => a - b);

  return (
    <PageWrap>
      <TitleRow title="服务地图" actions={<span className="dim" style={{ fontSize: 12 }}>{nodes.length} 个节点</span>} />
      <div className="queryrow"><div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div></div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading && <Card title="服务地图"><SkeletonRows n={6} /></Card>}
        {!loading && nodes.length === 0 && <Card title="服务地图"><Empty main="当前窗口没有调用关系" why="链路里出现跨服务调用后会自动生成" /></Card>}
        {!loading && nodes.length > 0 && (
          <>
            {tiers.map(t => (
              <div key={t} style={{ marginBottom: 10 }}>
                <div className="eyebrow" style={{ fontSize: 11, color: 'var(--t3)', margin: '0 0 6px 2px' }}>层级 {t}</div>
                <div className="grid3">
                  {nodes.filter(n => n.tier === t).map(n => (
                    <Card key={n.id} title={n.name} sub={`${n.kind} · 下游 ${n.downstream}`} right={
                      <Pill state={n.error_rate > 10 ? 'bad' : n.error_rate > 3 ? 'warn' : 'ok'}>{pct(n.error_rate)}</Pill>
                    }>
                      <div className="row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
                        <span className="dim">请求</span><b>{nf(n.requests)}</b>
                      </div>
                      <div className="row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
                        <span className="dim">p95</span><b>{ms(n.p95_ms)}</b>
                      </div>
                      <div className="row" style={{ justifyContent: 'space-between', fontSize: 12 }}>
                        <span className="dim">成本</span><b>${n.cost_usd.toFixed(2)}</b>
                      </div>
                    </Card>
                  ))}
                </div>
              </div>
            ))}
            <Card title="节点明细" sub="按请求量排序">
              <Table dense
                rowTone={r => (Number(r.error_rate) > 10 ? 'bad' : Number(r.error_rate) > 3 ? 'warn' : 'ok')}
                cols={[
                  { key: 'name', label: '节点' },
                  { key: 'kind', label: '类型', render: r => <Pill state="plain">{String(r.kind)}</Pill> },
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
