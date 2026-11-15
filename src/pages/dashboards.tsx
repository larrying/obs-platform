import { useState } from 'react';
import { DOMAINS, series } from '../data/mock';
import { Card, Chart, PageWrap, Pill, TitleRow, nf, pct } from '../ui';

const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时']];

export default function Dashboards() {
  const [win, setWin] = useState('6h');
  const domains = Object.values(DOMAINS);
  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>看板<Pill state="plain">示例数据</Pill></span>} actions={<><button className="btn" disabled>编辑</button><button className="btn btn-primary" disabled>+ 添加图表</button></>} />
      <div className="queryrow">
        <div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div>
      </div>
      <div className="pad fill" style={{ overflow: 'auto' }}>
        <div className="grid2">
          {domains.flatMap(d => d.charts.slice(0, 2).map(c => (
            <Card key={d.id + c.key} title={`${d.label} · ${c.label}`} sub={`${win} · ${c.unit}`}>
              <Chart height={180} series={[{ name: c.label, points: series(c.key, win, c.base, c.amp, c.cap, c.unit) }]} />
            </Card>
          )))}
        </div>
        <div style={{ height: 10 }} />
        <Card title="汇总" sub="各领域当前值">
          <div className="kpis">
            {domains.flatMap(d => d.kpis.slice(0, 2).map(k => {
              const pts = series(k.key, win, k.base, k.amp, k.cap, k.unit);
              const v = pts.length ? pts[pts.length - 1].value : 0;
              return <div key={d.id + k.key} className="kpi"><div className="kpi-label">{d.label} · {k.label}</div><div className="kpi-value">{k.unit === '%' ? pct(v) : nf(v)}</div><div className="kpi-foot">{win}</div></div>;
            }))}
          </div>
        </Card>
      </div>
    </PageWrap>
  );
}
