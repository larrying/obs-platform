// 数据源：内部系统只对接 5 类（指标 Prometheus / 链路 SkyWalking+OTel / 日志 Doris+ES），
// 与 Datadog 的“上百种集成”故意不同 —— 这里的每个卡片都对应真实会接的东西。
import { useState } from 'react';
import { Card, Kpi, PageWrap, Pill, Table, TimeRange, TitleRow, nf, toast } from '../ui';

interface Source {
  kind: '指标' | '链路' | '日志';
  name: string;
  proto: string;
  endpoint: string;
  status: 'connected' | 'planned' | 'error';
  signals: string[];
  lastSync: string;
  coverage: number;
  note: string;
}

const SOURCES: Source[] = [
  { kind: '指标', name: 'Prometheus', proto: 'HTTP / PromQL', endpoint: 'http://prometheus.monitoring:9090', status: 'planned', signals: ['node_*', 'process_*', 'http_*'], lastSync: '—', coverage: 0, note: '中间件/数据库/主机三页的指标来源（M1 接入）' },
  { kind: '链路', name: 'OpenTelemetry', proto: 'OTLP/HTTP :14320 · OTLP/gRPC :14321', endpoint: '/v1/traces', status: 'connected', signals: ['spans', 'span events', 'resource attrs'], lastSync: '实时', coverage: 100, note: 'LLM 链路的主通道（gen_ai.* 语义约定）' },
  { kind: '链路', name: 'SkyWalking', proto: 'OAP GraphQL / OTLP 兼容', endpoint: 'http://skywalking-oap:12800', status: 'planned', signals: ['traces', 'service map'], lastSync: '—', coverage: 0, note: '存量 Java 服务走 SkyWalking，接入后合并进服务地图' },
  { kind: '日志', name: 'Doris', proto: 'MySQL 协议', endpoint: 'doris-fe:9030 / logs.*', status: 'planned', signals: ['app logs', 'access logs'], lastSync: '—', coverage: 0, note: '高吞吐日志主库，按天分区' },
  { kind: '日志', name: 'Elasticsearch', proto: 'HTTP / _search', endpoint: 'http://es:9200/logs-*', status: 'planned', signals: ['app logs'], lastSync: '—', coverage: 0, note: '存量索引，只读查询' },
];

const STATUS: Record<Source['status'], { label: string; state: 'ok' | 'warn' | 'plain' }> = {
  connected: { label: '已接入', state: 'ok' },
  planned: { label: '待接入', state: 'plain' },
  error: { label: '异常', state: 'warn' },
};

export default function DataSources() {
  const [win, setWin] = useState('24h');
  const [kind, setKind] = useState<'全部' | Source['kind']>('全部');
  const rows = kind === '全部' ? SOURCES : SOURCES.filter(s => s.kind === kind);

  return (
    <PageWrap>
      <TitleRow title="数据源" actions={<>
        <button className="btn" onClick={() => toast('示例：新增数据源表单')}>+ 添加数据源</button>
        <span className="dim" style={{ fontSize: 12 }}>内部系统只用 5 类，不追求 Datadog 的集成数量</span>
      </>} />
      <div className="queryrow">
        <div className="seg">
          {(['全部', '指标', '链路', '日志'] as const).map(k => (
            <button key={k} className={kind === k ? 'on' : ''} onClick={() => setKind(k)}>{k}</button>
          ))}
        </div>
        <TimeRange value={win} onChange={setWin} />
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>健康检查每 30s 一次</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="已接入" value={String(SOURCES.filter(s => s.status === 'connected').length)} foot={`共 ${SOURCES.length} 个`} actions={false} />
          <Kpi label="信号覆盖" value="1 / 3" foot="链路已通，指标与日志待接" actions={false} />
          <Kpi label="最近同步" value="实时" foot="OTLP 推送" actions={false} />
          <Kpi label="采集延迟" value="< 1s" foot="p95 入库延迟" actions={false} />
        </div>

        <Card title="接入清单">
          <Table<Source> dense
            rowTone={r => (r.status === 'connected' ? 'ok' : r.status === 'error' ? 'warn' : undefined)}
            cols={[
              { key: 'kind', label: '类型', render: r => <Pill state="plain">{r.kind}</Pill> },
              { key: 'name', label: '数据源', render: r => <b>{r.name}</b> },
              { key: 'proto', label: '协议', render: r => <span className="mono dim">{r.proto}</span> },
              { key: 'endpoint', label: '端点', render: r => <span className="mono">{r.endpoint}</span> },
              { key: 'signals', label: '采集信号', render: r => <span className="dim">{r.signals.join(' · ')}</span> },
              { key: 'coverage', label: '覆盖率', right: true, render: r => `${r.coverage}%` },
              { key: 'lastSync', label: '最近同步', right: true },
              { key: 'status', label: '状态', render: r => <Pill state={STATUS[r.status].state}>{STATUS[r.status].label}</Pill> },
            ]}
            rows={rows} />
        </Card>

        <div style={{ height: 10 }} />
        <div className="grid2">
          {rows.map(s => (
            <Card key={s.name} title={s.name} sub={s.note}
              right={<Pill state={STATUS[s.status].state}>{STATUS[s.status].label}</Pill>}>
              <dl className="kv" style={{ padding: 0 }}>
                <div style={{ display: 'contents' }}><dt>协议</dt><dd className="mono">{s.proto}</dd></div>
                <div style={{ display: 'contents' }}><dt>端点</dt><dd className="mono">{s.endpoint}</dd></div>
                <div style={{ display: 'contents' }}><dt>信号</dt><dd>{s.signals.join('、')}</dd></div>
                <div style={{ display: 'contents' }}><dt>覆盖率</dt><dd>{nf(s.coverage)}%</dd></div>
              </dl>
              <div className="row" style={{ gap: 8, marginTop: 8 }}>
                <button className="btn btn-ghost" style={{ height: 24, fontSize: 11.5 }} onClick={() => toast('示例：测试连接')}>测试连接</button>
                <button className="btn btn-ghost" style={{ height: 24, fontSize: 11.5 }} onClick={() => toast('示例：查看最近 100 条原始数据')}>看原始数据</button>
              </div>
            </Card>
          ))}
        </div>
      </div>
    </PageWrap>
  );
}
