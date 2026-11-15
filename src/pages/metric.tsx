import { useMemo, useState } from 'react';
import { DOMAINS, avg, peak, series } from '../data/mock';
import { Card, Chart, Kpi, PageWrap, Pill, Table, TitleRow, Toolbar } from '../ui';

const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时']];

export default function MetricPage({ kind }: { kind: 'middleware' | 'db' | 'host' }) {
  const [win, setWin] = useState('6h');
  const spec = DOMAINS[kind];
  // KPI 与图表来自同一批序列：KPI 取窗口均值，图表画同一批点
  const charts = useMemo(() => spec.charts.map(c => ({ ...c, pts: series(c.key, win, c.base, c.amp, c.cap, c.unit) })), [spec, win]);
  const kpis = useMemo(() => spec.kpis.map(k => {
    const pts = series(k.key, win, k.base, k.amp, k.cap, k.unit);
    const v = k.key.includes('hit') || k.key.includes('mem') || k.key.includes('cpu') || k.key.includes('disk') ? avg(pts) : peak(pts);
    const isAvg = ['hit', 'mem', 'cpu', 'disk'].some(x => k.key.includes(x));
    return { ...k, value: v, agg: isAvg ? '均值' : '峰值' };
  }), [spec, win]);

  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>{spec.label}<Pill state="plain">示例数据</Pill></span>} actions={<button className="btn" disabled title="接入真实数据源后开放">新建告警</button>} />
      <div className="queryrow"><div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div></div>
      <Toolbar><span className="row" style={{ gap: 8 }}><Pill state="plain">示例数据</Pill><span className="dim">待接入 Prometheus</span></span></Toolbar>
      <div className="pad fill" style={{ overflow: 'auto' }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          {kpis.map(k => (
            <Kpi key={k.key} label={k.label} value={`${k.value.toFixed(k.unit === '%' ? 1 : 0)}${k.unit}`}
              tone={k.bad && k.value >= k.bad ? 'bad' : 'neutral'} foot={`${k.agg} · ${k.bad ? `阈值 ${k.bad}${k.unit}` : win}`} actions={false} />
          ))}
        </div>
        <div className="grid2" style={{ marginBottom: 10 }}>
          {charts.map(c => (
            <Card key={c.key} title={c.label} sub={win}>
              <Chart height={190} series={[{ name: c.label, points: c.pts }]} />
            </Card>
          ))}
        </div>
        <Card title="实例" sub={`${spec.rows.length} 个`}>
          <Table dense cols={spec.cols.map(c => c.key === 'state'
            ? { key: c.key, label: c.label, render: (r: Record<string, unknown>) => { const v = String(r.state); return <Pill state={v === 'ok' ? 'ok' : v === 'warn' ? 'warn' : 'bad'}>{v === 'ok' ? 'OK' : v === 'warn' ? 'WARN' : 'ALERT'}</Pill>; } }
            : { key: c.key, label: c.label, right: c.right })} rows={spec.rows} />
        </Card>
      </div>
    </PageWrap>
  );
}
