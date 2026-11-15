// 告警详情：上下文链路 / 触发历史 / 动作（对齐 Datadog Monitor 详情）
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { agentApi, type AAlert, type ATrace } from '../data/agentApi';
import { Card, Empty, Kpi, PageWrap, SkeletonRows, StatusPill, Table, TitleRow, ms, toast, ts } from '../ui';

export default function AlertPage() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const [a, setA] = useState<AAlert | null>(null);
  const [ctx, setCtx] = useState<{ traces?: ATrace[]; series?: { ts_ms: number; count: number; errors: number }[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    // 1) 先拿告警本体，页面立刻可用（/context 在老实现里要扫 15s，不能挡首屏）
    agentApi.alerts('168h')
      .then(list => { if (!alive) return; setA((list.alerts ?? []).find(x => x.id === id) ?? null); })
      .finally(() => alive && setLoading(false));
    // 2) 上下文链路改用轻量的 traces 查询（<=20 条，毫秒级）
    agentApi.tracesQuery('1h', '', 20)
      .then(t => { if (!alive) return; setCtx({ traces: t.traces ?? [] }); })
      .catch(() => {});
    return () => { alive = false; };
  }, [id]);

  const act = async (action: 'ack' | 'close' | 'reopen') => {
    setBusy(true);
    try {
      await agentApi.alertAction(id, action);
      toast(action === 'ack' ? '已确认' : action === 'close' ? '已关闭' : '已重新打开');
      setA(x => (x ? { ...x, status: action === 'ack' ? 'ack' : action === 'close' ? 'closed' : 'open' } : x));
    } finally { setBusy(false); }
  };

  return (
    <PageWrap>
      <TitleRow
        crumb={<button className="btn btn-ghost" onClick={() => nav('/alerts')}>告警 ›</button>}
        title={<span className="row" style={{ gap: 8 }}>{a ? a.rule_name : '告警详情'}{a && <StatusPill status={a.status} />}</span>}
        actions={a && <>
          {a.status !== 'ack' && a.status !== 'closed' && <button className="btn" disabled={busy} onClick={() => act('ack')}>确认</button>}
          {a.status !== 'closed' && <button className="btn btn-primary" disabled={busy} onClick={() => act('close')}>关闭</button>}
          {a.status === 'closed' && <button className="btn" disabled={busy} onClick={() => act('reopen')}>重新打开</button>}
        </>}
      />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading && <Card title="告警"><SkeletonRows n={4} /></Card>}
        {!loading && !a && <Card title="告警"><Empty main="找不到这条告警" why="可能已被留存策略清理" /></Card>}
        {!loading && a && (
          <>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="当前值" value={a.value != null ? String(a.value) : '—'} tone={a.status === 'open' ? 'bad' : 'neutral'} actions={false} />
              <Kpi label="级别" value={a.severity === 'critical' ? '严重' : '警告'} actions={false} />
              <Kpi label="开始" value={a.started_ms ? ts(a.started_ms) : '—'} actions={false} />
              <Kpi label="状态" value={a.status === 'open' ? '活跃' : a.status === 'ack' ? '已确认' : '已关闭'} actions={false} />
            </div>
            <Card title="触发说明" sub={a.message} />
            <div style={{ height: 10 }} />
            <Card title="上下文链路" sub="告警窗口内最慢的链路">
              {!ctx?.traces || ctx.traces.length === 0 ? <Empty main="没有关联链路" why="窗口内没有可下钻的链路" /> : (
                <Table<ATrace> dense
                  rowTone={r => (r.error_count ? 'bad' : 'ok')}
                  cols={[
                    { key: 'trace_id', label: '链路 ID', render: r => <span className="mono">{r.trace_id.slice(0, 16)}</span> },
                    { key: 'service', label: '服务' },
                    { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: r => ms(r.duration_ms) },
                    { key: 'error_count', label: '错误', right: true, render: r => (r.error_count ? <span style={{ color: 'var(--bad)' }}>{r.error_count}</span> : '0') },
                  ]}
                  rows={ctx.traces}
                  onRow={r => nav('/trace/' + r.trace_id)} />
              )}
            </Card>
          </>
        )}
      </div>
    </PageWrap>
  );
}
