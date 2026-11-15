import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { agentApi, type ATrace, type Row, type SeriesPoint } from '../data/agentApi';
import { Card, Chart, Empty, Kpi, PageWrap, Pill, SkeletonRows, Table, TabRow, TitleRow, ms, nf, pct, ts } from '../ui';

const WINDOWS: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

export default function ServicePage() {
  const { name = '' } = useParams();
  const nav = useNavigate();
  const [win, setWin] = useState('6h');
  const [tab, setTab] = useState('traces');
  const [row, setRow] = useState<Row | null>(null);
  const [series, setSeries] = useState<SeriesPoint[]>([]);
  const [traces, setTraces] = useState<ATrace[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([
      agentApi.breakdown(win, 'service'),
      agentApi.series(win, { service: name }),
      agentApi.traceOf(win, name, 50),
    ]).then(([b, s, t]) => {
      if (!alive) return;
      setRow((b.rows ?? []).find(r => r.key === name) ?? null);
      setSeries(s.series ?? []);
      setTraces(t.traces ?? []);
      setTotal(t.total ?? 0);
    }).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [name, win]);

  const errRate = row ? (row.errors / Math.max(1, row.count)) * 100 : 0;

  return (
    <PageWrap>
      <TitleRow
        title={<span className="row" style={{ gap: 8 }}>{name}<Pill state={errRate > 12 ? 'bad' : errRate > 1 ? 'warn' : 'ok'}>{errRate > 12 ? 'ALERT' : errRate > 1 ? 'WARN' : 'OK'}</Pill></span>}
        crumb="应用 ›"
        actions={<><button className="btn" onClick={() => nav('/apps')}>返回列表</button></>}
      />
      <div className="queryrow">
        <div className="seg">{WINDOWS.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div>
      </div>
      <div className="statusbar">
        <span style={{ background: 'var(--bad)', flexGrow: Math.max(1, row?.errors ?? 0) }}>错误 {nf(row?.errors ?? 0)}</span>
        <span style={{ background: 'var(--ok)', flexGrow: Math.max(1, (row?.count ?? 1) - (row?.errors ?? 0)) }}>正常 {nf((row?.count ?? 0) - (row?.errors ?? 0))}</span>
      </div>

      <div className="pad fill" style={{ overflow: 'auto' }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="Span 数" value={row ? nf(row.count) : '—'} foot={win} actions={false} />
          <Kpi label="Span 错误率" value={row ? pct(errRate, 2) : '—'} tone={errRate > 12 ? 'bad' : 'warn'} foot={row ? `${nf(row.errors)} 条失败` : ''} actions={false} />
          <Kpi label="p95 延迟" value={row ? ms(row.p95) : '—'} foot="端到端" actions={false} />
          <Kpi label="平均延迟" value={row ? ms(row.avg_ms) : '—'} foot="全量 span" actions={false} />
          <Kpi label="成本" value={row ? `$${row.cost_usd.toFixed(2)}` : '—'} foot="按模型价目表" actions={false} />
          <Kpi label="Token" value={row ? nf(row.tokens) : '—'} foot="输入 + 输出" actions={false} />
        </div>

        <div style={{ marginBottom: 10 }}>
          <Card title="Span 流量与错误" sub={`${name} · ${win}`}>
            {loading ? <SkeletonRows n={4} /> : <Chart height={190} series={[
              { name: 'Span 数', points: series.map(p => ({ ts: p.ts_ms, value: p.count })) },
              { name: '错误 span', points: series.map(p => ({ ts: p.ts_ms, value: p.errors })) },
            ]} />}
          </Card>
        </div>

        <TabRow tabs={[['traces', '链路', nf(total)], ['errors', '失败链路', String(traces.filter(t => t.error_count > 0).length)]]} value={tab} onChange={setTab} />
        <div style={{ paddingTop: 10 }}>
          {tab === 'traces' && (
            <Card title="最近链路" sub={`${nf(total)} 条 · 点击查看瀑布`}>
              {loading ? <SkeletonRows n={8} /> : traces.length === 0 ? <Empty main="没有链路" why="换一个时间范围" /> : (
                <Table<ATrace>
                  dense
                  rowTone={r => (r.error_count ? 'bad' : 'ok')}
                  cols={[
                    { key: 'trace_id', label: '链路 ID', render: r => <span className="mono">{r.trace_id.slice(0, 16)}</span> },
                    { key: 'agent', label: 'Agent' },
                    { key: 'name', label: '入口 span' },
                    { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: r => ms(r.duration_ms) },
                    { key: 'span_count', label: 'Span', right: true, sortable: true },
                    { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `$${(r.cost_usd ?? 0).toFixed(4)}` },
                    { key: 'start_ms', label: '开始', render: r => ts(r.start_ms) },
                  ]}
                  rows={traces}
                  onRow={r => nav('/trace/' + r.trace_id)}
                />
              )}
            </Card>
          )}
          {tab === 'errors' && (
            <Card title="失败链路" sub={`最近 ${traces.filter(t => t.error_count > 0).length} 条`}>
              <Table<ATrace>
                dense
                cols={[
                  { key: 'trace_id', label: '链路 ID', render: r => <span className="mono">{r.trace_id.slice(0, 16)}</span> },
                  { key: 'agent', label: 'Agent' },
                  { key: 'error_count', label: '错误 span', right: true, render: r => <span style={{ color: 'var(--bad)', fontWeight: 700 }}>{r.error_count}</span> },
                  { key: 'duration_ms', label: '耗时', right: true, render: r => ms(r.duration_ms) },
                  { key: 'start_ms', label: '开始', render: r => ts(r.start_ms) },
                ]}
                rows={traces.filter(t => t.error_count > 0)}
                onRow={r => nav('/trace/' + r.trace_id)}
              />
            </Card>
          )}
        </div>
      </div>
    </PageWrap>
  );
}
