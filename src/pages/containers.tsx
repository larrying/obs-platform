// 容器：Datadog Containers 的最小等价（mock；等 Prometheus/cAdvisor 接入后替换）
import { useMemo, useState } from 'react';
import { series } from '../data/mock';
import { Card, Chart, Kpi, PageWrap, Pill, Table, TimeRange, TitleRow, nf, pct } from '../ui';

interface Ctr { name: string; image: string; node: string; cpu: number; mem: number; restarts: number; status: 'running' | 'crash' | 'pending' }

const CTRS: Ctr[] = [
  { name: 'cs-agent-7d9f', image: 'obs/cs-agent:v1.42', node: 'node-3', cpu: 62, mem: 71, restarts: 0, status: 'running' },
  { name: 'dev-assistant-2b1c', image: 'obs/dev-assistant:v0.9', node: 'node-1', cpu: 38, mem: 55, restarts: 2, status: 'running' },
  { name: 'sales-copilot-88ae', image: 'obs/sales-copilot:v2.0', node: 'node-2', cpu: 84, mem: 78, restarts: 0, status: 'running' },
  { name: 'judge-worker-4f0d', image: 'obs/judge:v1.1', node: 'node-2', cpu: 12, mem: 34, restarts: 5, status: 'crash' },
  { name: 'doris-fe-0', image: 'apache/doris:2.1', node: 'node-4', cpu: 55, mem: 66, restarts: 1, status: 'running' },
];

export default function Containers() {
  const [win, setWin] = useState('6h');
  const pts = useMemo(() => series('ctr_cpu', win, 46, 18, [0, 100], '%'), [win]);
  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>容器<Pill state="plain">示例数据</Pill></span>} />
      <div className="queryrow"><TimeRange value={win} onChange={setWin} />
        <span className="spacer" /><span className="dim" style={{ fontSize: 11.5 }}>待接入 cAdvisor / Prometheus kubelet 指标</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="运行中" value={String(CTRS.filter(c => c.status === 'running').length)} foot={`共 ${CTRS.length} 个`} actions={false} />
          <Kpi label="重启次数" value={String(CTRS.reduce((a, c) => a + c.restarts, 0))} tone="warn" foot="近 6 小时" actions={false} />
          <Kpi label="平均 CPU" value={pct(CTRS.reduce((a, c) => a + c.cpu, 0) / CTRS.length, 1)} actions={false} />
          <Kpi label="平均内存" value={pct(CTRS.reduce((a, c) => a + c.mem, 0) / CTRS.length, 1)} actions={false} />
        </div>
        <Card title="容器 CPU" sub={`${win} · 示例序列`}>
          <Chart height={180} series={[{ name: 'CPU %', points: pts.map(p => ({ ts: p.ts, value: p.value })) }]} />
        </Card>
        <div style={{ height: 10 }} />
        <Card title="容器列表">
          <Table<Ctr> dense
            rowTone={r => (r.status === 'crash' ? 'bad' : r.status === 'pending' ? 'warn' : 'ok')}
            cols={[
              { key: 'name', label: '容器', render: r => <span className="mono">{r.name}</span> },
              { key: 'image', label: '镜像', render: r => <span className="mono dim">{r.image}</span> },
              { key: 'node', label: '节点' },
              { key: 'cpu', label: 'CPU', right: true, sortable: true, render: r => pct(r.cpu, 0) },
              { key: 'mem', label: '内存', right: true, sortable: true, render: r => pct(r.mem, 0) },
              { key: 'restarts', label: '重启', right: true, render: r => (r.restarts ? <span style={{ color: 'var(--warn)' }}>{r.restarts}</span> : '0') },
              { key: 'status', label: '状态', render: r => <Pill state={r.status === 'crash' ? 'bad' : r.status === 'pending' ? 'warn' : 'ok'}>{r.status}</Pill> },
            ]}
            rows={CTRS} />
        </Card>
        <div style={{ height: 10 }} />
        <Card title="节点分布" sub="按宿主节点汇总">
          <div className="toplist">
            {Object.entries(CTRS.reduce<Record<string, number>>((acc, c) => ({ ...acc, [c.node]: (acc[c.node] ?? 0) + 1 }), {})).map(([node, n]) => (
              <div key={node} className="tl-item">
                <span className="tl-key mono">{node}</span>
                <span className="tl-bar"><i style={{ width: `${(n / CTRS.length) * 100}%` }} /></span>
                <span className="tl-val">{nf(n)} 个</span>
              </div>
            ))}
          </div>
          <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>示例数据；接入 Prometheus 后显示真实节点与容器 CPU/内存/网络</div>
        </Card>
      </div>
    </PageWrap>
  );
}
