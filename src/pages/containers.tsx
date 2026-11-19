// 容器：Datadog Containers 的最小等价（mock；等 Prometheus/cAdvisor 接入后替换）
import { useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { series } from '../data/mock';
import { Card, Chart, Facets, Kpi, PageWrap, Pill, Table, TabRow, TimeRange, TitleRow, nf, pct } from '../ui';

import { CTRS, type Ctr } from '../data/mock';
import { AskAI } from '../components/AskAI';

export default function Containers() {
  const { name } = useParams();
  const nav = useNavigate();
  const [win, setWin] = useState('6h');
  const pts = useMemo(() => series('ctr_cpu', win, 46, 18, [0, 100], '%'), [win]);
  const [facets, setFacets] = useState<Record<string, string[]>>({});
  const [tab, setTab] = useState('overview');
  const rows = CTRS.filter(c => Object.entries(facets).every(([g, vs]) => !vs.length || (g === '节点' ? vs.includes(c.node) : g === '状态' ? vs.includes(c.status) : g === '镜像' ? vs.includes(c.image) : true)));

  if (name) {
    const c = CTRS.find(x => x.name === name);
    if (!c) return <PageWrap><TitleRow title="容器" /><div className="pad">找不到容器 {name}</div></PageWrap>;
    const cpu = series('ctr_' + c.name + '_cpu', win, c.cpu, 12, [0, 100], '%');
    const mem = series('ctr_' + c.name + '_mem', win, c.mem, 8, [0, 100], '%');
    return (
      <PageWrap>
        <TitleRow crumb={<button className="btn btn-ghost" onClick={() => nav('/containers')}>容器 ›</button>}
          title={<span className="row" style={{ gap: 8 }}><span className="mono">{c.name}</span><Pill state={c.status === 'crash' ? 'bad' : 'ok'}>{c.status}</Pill></span>}
          actions={<TimeRange value={win} onChange={setWin} />} />
        <div className="queryrow">
          <TabRow tabs={[['overview', '概览'], ['cpu', 'CPU'], ['mem', '内存'], ['proc', '进程'], ['logs', '日志']]} value={tab} onChange={setTab} />
          <span className="spacer" />
          <AskAI label="问这个容器" entity={{ kind: '容器', label: c.name, to: '/containers/' + encodeURIComponent(c.name) }} prompt={`容器 ${c.name}（镜像 ${c.image}，节点 ${c.node}）CPU ${c.cpu}% 内存 ${c.mem}% 重启 ${c.restarts} 次，状态 ${c.status}。有异常吗？该看什么？`}
            facts={{ chips: [c.status, `${c.cpu}% CPU`] }} />
          <a className="mono" onClick={() => nav('/hosts/' + encodeURIComponent(c.node))}>所在主机 {c.node} →</a>
          <span className="dim" style={{ fontSize: 11.5 }}>示例数据（待接 cAdvisor / Prometheus）</span>
        </div>
        <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
          {tab === 'overview' && (
            <>
              <div className="kpis" style={{ marginBottom: 10 }}>
                <Kpi label="CPU" value={pct(c.cpu, 0)} actions={false} />
                <Kpi label="内存" value={pct(c.mem, 0)} actions={false} />
                <Kpi label="重启" value={String(c.restarts)} tone={c.restarts ? 'warn' : 'neutral'} actions={false} />
                <Kpi label="节点" value={c.node} actions={false} />
              </div>
              <Card title="镜像与标签" sub={c.image}>
                <dl className="kv" style={{ padding: 0 }}>
                  <div style={{ display: 'contents' }}><dt>镜像</dt><dd className="mono">{c.image}</dd></div>
                  <div style={{ display: 'contents' }}><dt>节点</dt><dd className="mono">{c.node}</dd></div>
                  <div style={{ display: 'contents' }}><dt>状态</dt><dd>{c.status}</dd></div>
                  <div style={{ display: 'contents' }}><dt>重启</dt><dd>{c.restarts}</dd></div>
                </dl>
              </Card>
            </>
          )}
          {tab === 'cpu' && <Card title="CPU 使用率"><Chart height={240} series={[{ name: 'CPU %', color: '#632ca6', points: cpu.map(p => ({ ts: p.ts, value: p.value })) }]} /></Card>}
          {tab === 'mem' && <Card title="内存使用率"><Chart height={240} series={[{ name: '内存 %', color: '#006cc2', points: mem.map(p => ({ ts: p.ts, value: p.value })) }]} /></Card>}
          {tab === 'proc' && <Card title="进程"><Table dense cols={[{ key: 'pid', label: 'PID' }, { key: 'cmd', label: '命令' }, { key: 'cpu', label: 'CPU', right: true }, { key: 'mem', label: '内存', right: true }]}
            rows={[{ pid: 1, cmd: 'node server.js', cpu: '62%', mem: '71%' }, { pid: 27, cmd: 'otel-collector', cpu: '4%', mem: '6%' }]} /></Card>}
          {tab === 'logs' && (
            <Card title="容器日志" sub="示例数据：接入 Doris/ES 后按容器名过滤真实日志">
              <div className="dim" style={{ marginBottom: 8 }}>当前数据源未接入，下面是该容器在日志探索里的入口。</div>
              <button className="btn" onClick={() => nav('/logs?q=' + encodeURIComponent(c.name))}>在日志探索里搜 {c.name}</button>
            </Card>
          )}
        </div>
      </PageWrap>
    );
  }
  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>容器<Pill state="plain">示例数据</Pill></span>} />
      <div className="queryrow"><TimeRange value={win} onChange={setWin} />
        <span className="spacer" /><span className="dim" style={{ fontSize: 11.5 }}>待接入 cAdvisor / Prometheus kubelet 指标</span>
      </div>
      <div className="split" style={{ flex: 1, minHeight: 0, display: 'flex', gap: 10, padding: '0 12px 12px' }}>
        <Facets unit="个容器" groups={[
          { title: '节点', items: [...new Set(CTRS.map(c => c.node))].map(n => ({ label: n, count: CTRS.filter(c => c.node === n).length, on: (facets['节点'] ?? []).includes(n) })) },
          { title: '状态', items: [...new Set(CTRS.map(c => c.status))].map(v => ({ label: v, count: CTRS.filter(c => c.status === v).length, on: (facets['状态'] ?? []).includes(v) })) },
          { title: '镜像', items: [...new Set(CTRS.map(c => c.image))].map(v => ({ label: v, count: CTRS.filter(c => c.image === v).length, on: (facets['镜像'] ?? []).includes(v) })) },
        ]} onToggle={(g, v) => setFacets(f => { const cur = f[g] ?? []; return { ...f, [g]: cur.includes(v) ? cur.filter(x => x !== v) : [...cur, v] }; })} />
        <div style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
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
              { key: 'node', label: '节点', render: r => (
                // 节点名与主机页统一（node-prod-0x），可直接跳主机详情
                <a className="mono" onClick={e => { e.stopPropagation(); nav('/hosts/' + encodeURIComponent(r.node)); }}>{r.node}</a>
              ) },
              { key: 'cpu', label: 'CPU', right: true, sortable: true, render: r => pct(r.cpu, 0) },
              { key: 'mem', label: '内存', right: true, sortable: true, render: r => pct(r.mem, 0) },
              { key: 'restarts', label: '重启', right: true, render: r => (r.restarts ? <span style={{ color: 'var(--warn)' }}>{r.restarts}</span> : '0') },
              { key: 'status', label: '状态', render: r => <Pill state={r.status === 'crash' ? 'bad' : r.status === 'pending' ? 'warn' : 'ok'}>{r.status}</Pill> },
            ]}
            rows={rows} onRow={r => nav('/containers/' + r.name)} />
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
      </div>
    </PageWrap>
  );
}
