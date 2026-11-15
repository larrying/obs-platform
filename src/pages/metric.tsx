import { useEffect, useMemo, useState } from 'react';
import { ds } from '../data';
import { Card, Chart, Kpi, PageWrap, Pill, Table, TitleRow, QueryRow, TimePicker, TabRow, Toolbar, nf } from '../ui';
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
  const series = useMemo(() => {
    const rows = cat.series.map(s => ({
      name: s.name,
      points: ds.promQuery(s.k, minutes).series[0]?.points ?? [],
      axis: s.axis,
    }));
    // 量级差 >10 倍的序列不能共用一根 y 轴（否则小量级会被压成贴底直线）
    const peak = rows.map(r => Math.max(...r.points.map(p => p.value), 1));
    const max = Math.max(...peak), min = Math.min(...peak);
    if (max / min > 10) {
      rows.forEach((r, i) => { if (r.axis == null && peak[i] < max / 10) r.axis = 'right'; });
    }
    // 再差 50 倍以上的（如主从延迟 1.8s vs QPS 3200）画上去只会是贴底直线，直接不画
    return rows.filter((_, i) => peak[i] > max / 50);
  }, [cat, minutes]);

  return (
    <PageWrap>
      <TitleRow
        title={kind === 'middleware' ? '中间件' : kind === 'db' ? '数据库' : '主机'}
        crumb={cat.exporter}
        actions={<><button className="btn">建 Monitors</button><button className="btn btn-primary">+ 加入看板</button></>}
      />
      <QueryRow value={q} onChange={setQ} placeholder={kind === 'host' ? '过滤主机：host:node-prod-01' : kind === 'db' ? '过滤实例：instance:mysql-order-01' : '过滤：topic:order-topic 或 group:group-order'} right={<TimePicker value={range} compare={compare} onChange={setRange} onCompare={setCompare} />} />
      <TabRow tabs={TABS[kind]} value={tab} onChange={setTab} />
      <Toolbar>
        <span className="dim">数据源 · Prometheus</span>
        <span className="spacer" />
        <span className="dim">{cat.exporter}</span>
      </Toolbar>

      <div className="pad fill" style={{ overflow: 'auto' }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          {cat.kpis.map(k => (
            <Kpi key={k.k} label={k.name} value={nf(k.base)} foot={`${k.unit}${k.bad ? ` · 阈值 ${nf(k.bad)}` : ''}`} tone={k.bad && k.base >= k.bad ? 'bad' : 'neutral'} />
          ))}
        </div>
        <div style={{ marginBottom: 10 }}>
          <Card title={`${cat.label} 趋势`} sub={range}>
            <Chart height={220} series={series} />
          </Card>
        </div>
        <Card title="实例明细" sub={`${cat.table.rows.length} 个实例`}>
          <Table
            cols={cat.table.cols.map(c => c.key === 'state'
              ? { key: c.key, label: '状态', render: (r: Record<string, unknown>) => {
                  const v = String(r.state);
                  return <Pill state={v === 'ok' ? 'ok' : v === 'warn' ? 'warn' : 'bad'}>{v === 'ok' ? 'OK' : v === 'warn' ? 'WARN' : 'ALERT'}</Pill>;
                } }
              : { key: c.key, label: c.label, right: !['topic', 'group', 'node', 'host', 'instance', 'role', 'zone', 'ip'].includes(c.key) })}
            rows={cat.table.rows}
          />
        </Card>
      </div>
    </PageWrap>
  );
}
