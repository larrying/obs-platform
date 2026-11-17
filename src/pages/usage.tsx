// 用量：内部计费/容量视角（Datadog Usage & Cost 的最小等价）
import { useMemo, useState } from 'react';
import { Card, Chart, Kpi, PageWrap, Pill, Table, TimeRange, TitleRow, nf, pct, usd } from '../ui';
import { useNavigate } from 'react-router-dom';
import { series } from '../data/mock';

interface RowUsage { key: string; unit: string; volume: number; cost: number; share: number }

const SOURCES: RowUsage[] = [
  { key: '链路 Span（OTel/SkyWalking）', unit: '万条', volume: 8620, cost: 0, share: 62 },
  { key: '日志（Doris）', unit: 'GB', volume: 1340, cost: 0, share: 24 },
  { key: '指标（Prometheus）', unit: '万点', volume: 960, cost: 0, share: 9 },
  { key: 'LLM 调用（Token）', unit: '百万', volume: 342, cost: 1582.34, share: 5 },
];

const AGENTS: RowUsage[] = [
  { key: 'SupportAgent', unit: '次', volume: 561797, cost: 790.85, share: 50.7 },
  { key: 'CodeReviewer', unit: '次', volume: 359910, cost: 524.93, share: 32.5 },
  { key: 'SalesCopilot', unit: '次', volume: 186686, cost: 266.44, share: 16.8 },
];

export default function Usage() {
  const nav = useNavigate();
  const [win, setWin] = useState('24h');
  const pts = useMemo(() => series('usage_cost', win, 1.4, 0.5), [win]);
  return (
    <PageWrap>
      <TitleRow title="用量" actions={<Pill state="plain">示例数据</Pill>} />
      <div className="queryrow"><TimeRange value={win} onChange={setWin} />
        <span className="spacer" /><span className="dim" style={{ fontSize: 11.5 }}>按数据源与 Agent 拆分；LLM 成本来自模型价目表</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="LLM 成本" value={usd(1582.34)} foot="近 24 小时" actions={false} />
          <Kpi label="Span 量" value={`${nf(8620)} 万`} foot="链路存储" actions={false} />
          <Kpi label="日志量" value="1,340 GB" foot="Doris 分区" actions={false} />
          <Kpi label="存储占用" value="182 MB" foot="3 小时保留窗口" actions={false} />
        </div>
        <Card title="成本趋势" sub={`${win} · 示例序列`}>
          <Chart height={170} series={[{ name: '成本 (USD)', points: pts.map(p => ({ ts: p.ts, value: p.value })) }]} />
        </Card>
        <div style={{ height: 10 }} />
        <div className="grid2">
          <Card title="按数据源" sub="接入量与成本">
            <Table<RowUsage> dense
              cols={[
                { key: 'key', label: '数据源' },
                { key: 'volume', label: '量', right: true, render: r => `${nf(r.volume)} ${r.unit}` },
                { key: 'cost', label: '成本', right: true, render: r => (r.cost ? usd(r.cost) : '—') },
                { key: 'share', label: '占比', right: true, render: r => pct(r.share, 1) },
              ]}
              rows={SOURCES} onRow={r => nav(r.key.includes('日志') ? '/logs' : r.key.includes('指标') ? '/metrics' : '/traces')} />
          </Card>
          <Card title="按 Agent" sub="LLM 成本拆分">
            <Table<RowUsage> dense
              cols={[
                { key: 'key', label: 'Agent' },
                { key: 'volume', label: '调用', right: true, render: r => nf(r.volume) },
                { key: 'cost', label: '成本', right: true, render: r => usd(r.cost) },
                { key: 'share', label: '占比', right: true, render: r => pct(r.share, 1) },
              ]}
              rows={AGENTS} onRow={() => nav('/llm/traces')} />
          </Card>
        </div>
      </div>
    </PageWrap>
  );
}
