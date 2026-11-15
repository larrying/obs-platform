import { useNavigate } from 'react-router-dom';
import { ds } from '../data';
import { Card, Chart, Kpi, PageWrap, Pill, Table, TitleRow, QueryRow, TimePicker, nf, pct, ms } from '../ui';
import { useRange } from '../hooks';

const DOMAINS: { id: string; name: string; route: string; source: string; kpi: [string, string, 'ok' | 'warn' | 'bad'][] }[] = [
  { id: 'app', name: '应用', route: '/apps', source: 'SkyWalking + OTel', kpi: [['服务', '6', 'ok'], ['p95', '182ms', 'ok'], ['错误率', '0.42%', 'warn']] },
  { id: 'middleware', name: '中间件', route: '/middleware', source: 'Prometheus exporter', kpi: [['Kafka lag', '12.4k', 'warn'], ['ES 拒绝', '6/min', 'warn'], ['Nginx 5xx', '0.8%', 'ok']] },
  { id: 'db', name: '数据库', route: '/db', source: 'mysqld / redis exporter', kpi: [['慢查询', '37/min', 'warn'], ['主从延迟', '1.8s', 'warn'], ['命中率', '96.2%', 'ok']] },
  { id: 'host', name: '主机', route: '/hosts', source: 'node_exporter', kpi: [['主机', '48', 'ok'], ['CPU 均值', '41%', 'ok'], ['磁盘>85%', '2 台', 'bad']] },
  { id: 'log', name: '日志', route: '/logs', source: 'Doris + Elasticsearch', kpi: [['双写', '是', 'ok'], ['日均', '2.4 TB', 'ok'], ['trace_id 注入率', '73%', 'warn']] },
];

export default function Overview() {
  const nav = useNavigate();
  const { range, setRange, compare, setCompare, minutes } = useRange();
  const sources = ds.sources();
  const svcs = ds.services();
  return (
    <PageWrap>
      <TitleRow title="概览" actions={<><button className="btn">导出</button><button className="btn btn-primary">新建看板</button></>} />
      <QueryRow value="" onChange={() => {}} placeholder="搜索服务、指标或日志…" right={<TimePicker value={range} compare={compare} onChange={setRange} onCompare={setCompare} />} />
      <div className="pad" style={{ overflow: 'auto' }}>
        <div className="kpis" style={{ marginBottom: 12 }}>
          <Kpi label="服务数" value={svcs.length} foot="SkyWalking 4 · OTel 2" />
          <Kpi label="请求速率" value={nf(svcs.reduce((a, s) => a + s.rps, 0))} foot="req/s 合计" />
          <Kpi label="错误率" value={pct(svcs.reduce((a, s) => a + s.err, 0) / svcs.length)} tone="warn" foot="按服务平均" />
          <Kpi label="p95 延迟" value={ms(Math.max(...svcs.map(s => s.p95)))} tone="warn" foot="最慢服务" />
          <Kpi label="数据源" value={sources.length} foot="Prom · SW · Doris · ES" />
        </div>

        <div className="grid3" style={{ marginBottom: 12 }}>
          {DOMAINS.map(d => (
            <div key={d.id} className="card" style={{ cursor: 'pointer' }} onClick={() => nav(d.route)}>
              <div className="card-head"><div className="card-title">{d.name}</div><div className="card-sub">{d.source}</div></div>
              <div className="card-body">
                {d.kpi.map(([k, v, st]) => (
                  <div className="row" key={k} style={{ justifyContent: 'space-between', padding: '3px 0' }}>
                    <span className="dim" style={{ fontSize: 12 }}>{k}</span>
                    <span className="row" style={{ gap: 6 }}>
                      <b style={{ fontVariantNumeric: 'tabular-nums' }}>{v}</b>
                      <Pill state={st}>{st === 'ok' ? 'OK' : st === 'warn' ? 'WARN' : 'ALERT'}</Pill>
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ))}
        </div>

        <div className="grid2">
          <Card title="请求速率与错误" sub={`${range} · 来自 Prometheus（查询代理）`}>
            <Chart series={[
              { name: 'req/s', points: ds.promQuery('nginx_requests_rate', minutes).series[0].points },
              { name: 'errors/s', points: ds.promQuery('nginx_5xx_ratio', minutes).series[0].points, axis: 'right' },
            ]} height={200} />
          </Card>
          <Card title="数据源状态" sub="联邦层：我们在查哪些后端">
            <Table
              cols={[
                { key: 'name', label: '数据源' },
                { key: 'role', label: '职责' },
                { key: 'mode', label: '接入方式' },
                { key: 'latency', label: '延迟', right: true, render: r => `${r.latency}ms` },
                { key: 'state', label: '状态', render: r => <Pill state={r.state === 'ok' ? 'ok' : 'warn'}>{r.state === 'ok' ? 'OK' : 'WARN'}</Pill> },
              ]}
              rows={sources as unknown as Record<string, unknown>[]}
              dense
            />
          </Card>
        </div>
      </div>
    </PageWrap>
  );
}
