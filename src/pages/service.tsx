import { useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ds } from '../data';
import { Chart, Kpi, PageWrap, Pill, Table, TitleRow, QueryRow, TimePicker, TabRow, Card, Toolbar, TagChip, nf, pct, ms, ts } from '../ui';
import { useRange, shiftForCompare } from '../hooks';

// Datadog：每张图右上两个动作 —— ⌄ 换图型、↗ 导出到看板
function CardActions() {
  return <span className="row" style={{ gap: 2 }}>
    <button className="btn btn-ghost" style={{ height: 22, padding: '0 4px' }} title="换图型">⌄</button>
    <button className="btn btn-ghost" style={{ height: 22, padding: '0 4px' }} title="导出到看板">↗</button>
  </span>;
}

const TABS: [string, string][] = [
  ['summary', '服务概要'], ['deps', '依赖关系'], ['traces', '链路'], ['logs', '日志'],
  ['resources', '资源'], ['changes', '最近变更'], ['errors', '错误'],
];

export default function ServicePage() {
  const { name = '' } = useParams();
  const nav = useNavigate();
  const { range, setRange, compare, setCompare, minutes } = useRange();
  const [tab, setTab] = useState('summary');
  const [q, setQ] = useState('');
  const svc = ds.services().find(s => s.name === name) ?? ds.services()[0];
  // 过滤框必须真的生效（复审 A5）：链路按 id/trace 过滤，日志交给数据层过滤
  const traces = ds.traces(svc.name, 24).filter(t => !q || t.traceId.includes(q) || t.status.includes(q)).slice(0, 8);
  const logs = ds.logs({ service: svc.name, text: q, n: 40, fromMin: minutes });

  const linkScore = ['service', 'pod', 'trace_id'].filter(k =>
    svc.link.metric.includes(k) || svc.link.trace.includes(k) || svc.link.log.includes(k)).length;

  return (
    <PageWrap>
      <TitleRow
        title={<span className="row" style={{ gap: 8 }}>
          <span className="brand" style={{ fontSize: 13, marginRight: 0 }}><i style={{ width: 14, height: 14 }} /></span>
          {svc.name}
          <Pill state="plain">{svc.source === 'skywalking' ? 'SkyWalking' : 'OTel'}</Pill>
        </span>}
        crumb="应用 ›"
        actions={<><button className="btn">Service Info</button><button className="btn">Dashboards ▾</button></>}
      />
      <div className="pad" style={{ padding: '6px 16px', borderBottom: '1px solid var(--line)' }}>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <TagChip k="env" v="prod" /><TagChip k="version" v="v2.4.1" /><TagChip k="pod" v={svc.pods[0]} />
          <span className="spacer" />
          <span className="dim" style={{ fontSize: 12 }}>关联完整度 {linkScore}/3</span>
        </div>
      </div>
      <div className="statusbar">
        <span style={{ background: 'var(--bad)', width: '18%' }}>ALERT 2</span>
        <span style={{ background: 'var(--warn)', width: '22%' }}>WARN 3</span>
        <span style={{ background: 'var(--nodata)', width: '10%' }}>NO DATA 1</span>
        <span style={{ background: 'var(--ok)', flex: 1 }}>OK 44 · 监控 50</span>
      </div>
      <QueryRow value={q} onChange={setQ} placeholder="在本次服务内过滤链路 / 日志…" right={<TimePicker value={range} compare={compare} onChange={setRange} onCompare={setCompare} />} />
      <TabRow tabs={TABS.map(([k, l]) => [k, l, k === 'traces' ? traces.length : k === 'logs' ? logs.length : undefined] as [string, string, number?])} value={tab} onChange={setTab} />

      <div className="pad" style={{ overflow: 'auto' }}>
        {tab === 'summary' && (
          <>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="req/s" value={nf(svc.rps)} foot="来自 Prometheus" />
              <Kpi label="错误率" value={pct(svc.err, 2)} tone={svc.err > 1 ? 'bad' : 'warn'} foot="5xx / 总数" />
              <Kpi label="p95 延迟" value={ms(svc.p95)} foot={`窗口 ${range}`} />
              <Kpi label="Apdex" value="0.94" foot="目标 0.9" />
              <Kpi label="关联键" value={`${linkScore}/3`} foot="service · pod · trace_id" tone={linkScore < 3 ? 'warn' : 'neutral'} />
            </div>
            <div className="grid2">
              <Card title="请求数与错误" sub="堆叠柱：hits / errors（Prometheus）" right={<CardActions />}>
                <Chart height={200} series={[
                  { name: 'hits', chart: 'bar', points: ds.promQuery('nginx_requests_rate', minutes).series[0].points, color: '#006cc2' },
                  { name: 'errors', chart: 'bar', points: ds.promQuery('nginx_5xx_ratio', minutes).series[0].points.map(p => ({ ts: p.ts, value: p.value * 40 })), color: '#ec354b' },
                  ...(compare === 'off' ? [] : [{ name: 'hits（基线）', dashed: true, points: shiftForCompare(ds.promQuery('nginx_requests_rate', minutes).series[0].points, compare, minutes) }]),
                ]} />
              </Card>
              <Card title="延迟分布" sub="p50 由 p95 推算，仅示意" right={<CardActions />}>
                <Chart height={200} series={[
                  { name: 'p50', points: ds.promQuery('nginx_upstream_p95', minutes).series[0].points.map(p => ({ ts: p.ts, value: p.value * 0.25 })) },
                  { name: 'p95', points: ds.promQuery('nginx_upstream_p95', minutes).series[0].points },
                  ...(compare === 'off' ? [] : [{ name: 'p95（基线）', dashed: true, points: shiftForCompare(ds.promQuery('nginx_upstream_p95', minutes).series[0].points, compare, minutes) }]),
                ]} />
              </Card>
            </div>
          </>
        )}

        {tab === 'traces' && (
          <>
            <Toolbar><span className="dim">最近 {traces.length} 条 · 来源 {svc.source === 'skywalking' ? 'SkyWalking GraphQL' : 'OTel'}</span></Toolbar>
            <Table
              cols={[
                { key: 'traceId', label: 'trace_id', render: r => <a className="mono" onClick={() => nav('/trace/' + r.traceId)}>{String(r.traceId).slice(0, 22)}</a> },
                { key: 'spans', label: 'span', right: true, render: r => String((r.spans as unknown[]).length) },
                { key: 'duration', label: '耗时', right: true, render: r => ms(r.duration as number) },
                { key: 'status', label: '状态', render: r => <Pill state={r.status === 'ok' ? 'ok' : 'bad'}>{String(r.status)}</Pill> },
                { key: 'start', label: '开始时间', render: r => ts(r.start as number) },
                { key: 'logCount', label: '关联日志', right: true, render: r => String(r.logCount) },
              ]}
              rows={traces as unknown as Record<string, unknown>[]}
              onRow={r => nav('/trace/' + r.traceId)}
            />
          </>
        )}

        {tab === 'logs' && (
          <>
            <Toolbar><span className="dim">{logs.length} 条 · 来源 Doris / ES 双写 · 缺 trace_id 的行不可跳转</span></Toolbar>
            <Table logs
              cols={[
                { key: 'ts', label: '时间', render: r => ts(r.ts as number) },
                { key: 'level', label: '级别', render: r => <Pill state={r.level === 'ERROR' ? 'bad' : r.level === 'WARN' ? 'warn' : 'ok'}>{String(r.level)}</Pill> },
                { key: 'index', label: '来源', render: r => <Pill state="plain">{String(r.index)}</Pill> },
                { key: 'body', label: '内容' },
                { key: 'traceId', label: 'trace', render: r => r.traceId ? <a className="mono" onClick={() => nav('/trace/' + r.traceId)}>跳转</a> : <span className="dim">—</span> },
              ]}
              rows={logs as unknown as Record<string, unknown>[]}
            />
          </>
        )}

        {tab === 'deps' && (
          <Card title="依赖关系" sub="下游服务 / 中间件（来自 trace 的 parent-child 关系）">
            <Table
              cols={[{ key: 'to', label: '下游' }, { key: 'type', label: '类型' }, { key: 'calls', label: '调用数', right: true }, { key: 'err', label: '错误率', right: true }, { key: 'p95', label: 'p95', right: true }]}
              rows={[
                { to: 'mysql-order-01', type: 'db', calls: 12400, err: '0.2%', p95: '38ms' },
                { to: 'redis-cache-01', type: 'cache', calls: 22100, err: '0.0%', p95: '4ms' },
                { to: 'kafka: order-topic', type: 'mq', calls: 8300, err: '0.1%', p95: '12ms' },
                { to: 'pay-gateway', type: 'rpc', calls: 4100, err: '1.8%', p95: '640ms' },
              ]}
            />
          </Card>
        )}

        {(tab === 'resources' || tab === 'changes' || tab === 'errors') && (
          <Card title={TABS.find(t => t[0] === tab)?.[1] ?? ''} sub="本 tab 尚未实现（M1 后用真实数据填充）">
            <div className="dim" style={{ padding: '20px 4px', fontSize: 13 }}>这个 tab 的数据依赖 M2 的实体归一化，先留位。</div>
          </Card>
        )}
      </div>
    </PageWrap>
  );
}
