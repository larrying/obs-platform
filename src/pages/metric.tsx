import { useEffect, useMemo, useState } from 'react';
import { ds } from '../data';
import { Card, Chart, Kpi, PageWrap, Table, TitleRow, QueryRow, TimePicker, TabRow, Toolbar, nf } from '../ui';
import { useRange } from '../hooks';

const TABS: Record<string, [string, string][]> = {
  middleware: [['kafka', 'Kafka'], ['es', 'Elasticsearch'], ['nginx', 'Nginx']],
  db: [['mysql', 'MySQL'], ['redis', 'Redis']],
  host: [['host', '主机']],
};

export default function MetricPage({ kind }: { kind: 'middleware' | 'db' | 'host' }) {
  const { range, setRange, compare, setCompare, minutes } = useRange();
  const [tab, setTab] = useState(TABS[kind][0][0]);
  const [q, setQ] = useState('');
  // 同一组件被 /middleware /db /hosts 复用，必须随 kind 重置到该领域的第一个 tab
  useEffect(() => { setTab(TABS[kind][0][0]); }, [kind]);
  const cat = useMemo(() => ds.catalog(TABS[kind].some(([k]) => k === tab) ? tab : TABS[kind][0][0]), [tab, kind]);
  const series = useMemo(() => cat.series.map(s => ({
    name: s.name,
    points: ds.promQuery(s.k, minutes).series[0]?.points ?? [],
    axis: s.axis,
  })), [cat, minutes]);

  return (
    <PageWrap>
      <TitleRow
        title={kind === 'middleware' ? '中间件' : kind === 'db' ? '数据库' : '主机'}
        crumb={cat.exporter}
        actions={<><button className="btn">建 Monitors</button><button className="btn btn-primary">+ 加入看板</button></>}
      />
      <QueryRow value={q} onChange={setQ} placeholder="过滤实例：instance:mysql-order-01" right={<TimePicker value={range} compare={compare} onChange={setRange} onCompare={setCompare} />} />
      <TabRow tabs={TABS[kind]} value={tab} onChange={setTab} />
      <Toolbar>
        <span className="dim">数据源 Prometheus（查询代理，不落库）· exporter {cat.exporter}</span>
        <span className="spacer" />
        <span className="dim">指标命名沿用 exporter 原名，接真库时 PromQL 不用改</span>
      </Toolbar>

      <div className="pad" style={{ overflow: 'auto' }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          {cat.kpis.map(k => (
            <Kpi key={k.k} label={k.name} value={nf(k.base)} foot={`${k.unit}${k.bad ? ` · 阈值 ${nf(k.bad)}` : ''}`} tone={k.bad && k.base >= k.bad ? 'bad' : 'neutral'} />
          ))}
        </div>
        <div style={{ marginBottom: 10 }}>
          <Card title={`${cat.label} 趋势`} sub={`${range} · 左右双轴`}>
            <Chart height={220} series={series} />
          </Card>
        </div>
        <Card title="实例明细" sub="点击行下钻（M1 接真实后端）">
          <Table
            cols={cat.table.cols.map(c => ({ key: c.key, label: c.label, right: !['topic', 'group', 'node', 'host', 'instance', 'role', 'zone', 'ip'].includes(c.key) }))}
            rows={cat.table.rows}
          />
        </Card>
      </div>
    </PageWrap>
  );
}
