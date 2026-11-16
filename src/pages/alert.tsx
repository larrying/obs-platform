// 告警详情：上下文链路 / 触发历史 / 动作（对齐 Datadog Monitor 详情）
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { agentApi, type AAlert, type AAlertRule, type ATrace } from '../data/agentApi';
import { Card, Chart, Empty, Field, Kpi, Modal, PageWrap, Pill, SkeletonRows, StatusPill, Table, TitleRow, ms, nf, toast, ts } from '../ui';

type MetricRow = { ts_ms: number; count: number; errors: number; p95: number; p99: number; tokens: number; cost_usd: number };

// 规则 metric 决定画哪条线：单位对不上阈值时就不画参考线（避免“线在画布外”的错觉）。
function metricSeries(rows: MetricRow[], metric?: string, threshold?: number) {
  const field = (m?: string): { key: keyof MetricRow; label: string } => {
    switch (m) {
      case 'p95_latency': return { key: 'p95', label: 'P95 (ms)' };
      case 'p99_latency': return { key: 'p99', label: 'P99 (ms)' };
      case 'cost': case 'cost_usd': case 'token_cost': return { key: 'cost_usd', label: '成本 (USD)' };
      case 'error_rate': case 'tool_error_rate': return { key: 'errors', label: '错误数' };
      case 'tokens': return { key: 'tokens', label: 'Token' };
      default: return { key: 'count', label: '请求数' };
    }
  };
  const f = field(metric);
  const out: { name: string; points: { ts: number; value: number }[] }[] = [
    { name: f.label, points: rows.map(r => ({ ts: r.ts_ms, value: Number(r[f.key] ?? 0) })) },
  ];
  if (threshold != null && f.key !== 'errors') {
    out.push({ name: '阈值', points: rows.map(r => ({ ts: r.ts_ms, value: threshold })) } as never);
  }
  return out as never;
}

export default function AlertPage() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const [a, setA] = useState<AAlert | null>(null);
  const [ctx, setCtx] = useState<{ traces?: ATrace[]; series?: { ts_ms: number; count: number; errors: number }[] } | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [rule, setRule] = useState<AAlertRule | null>(null);
  const [series, setSeries] = useState<{ ts_ms: number; count: number; errors: number; p95_ms?: number }[]>([]);
  const [silence, setSilence] = useState<{ open: boolean; minutes: number; reason: string }>({ open: false, minutes: 60, reason: '' });
  const [related, setRelated] = useState<{ id: string; title: string; status: string }[]>([]);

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
    // 3) 规则（拿阈值画参考线）、指标曲线、同服务的问题
    agentApi.alertRules().then(r => {
      if (!alive) return;
      const list = r.rules ?? [];
      setRule(list.find(x => x.name === (a?.rule_name ?? '')) ?? null);
    }).catch(() => {});
    agentApi.series('6h').then(sv => { if (alive) setSeries((sv.series ?? []) as never); }).catch(() => {});
    agentApi.problems('168h').then(pl => {
      if (!alive) return;
      setRelated((pl.problems ?? []).filter(x => x.status !== 'closed').slice(0, 5));
    }).catch(() => {});
    return () => { alive = false; };
  }, [id, a?.rule_name]);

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
          <button className="btn" onClick={() => setSilence({ open: true, minutes: 60, reason: '' })}>静音</button>
        </>}
      />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading && <Card title="告警"><SkeletonRows n={4} /></Card>}
        {!loading && !a && <Card title="告警"><Empty main="找不到这条告警" why="可能已被留存策略清理" /></Card>}
        {!loading && a && (
          <>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="当前值" value={a.value != null ? nf(a.value) : '—'} tone={a.status === 'open' ? 'bad' : 'neutral'} actions={false} />
              <Kpi label="级别" value={a.severity === 'critical' ? '严重' : '警告'} actions={false} />
              <Kpi label="开始" value={a.started_ms ? ts(a.started_ms) : '—'} actions={false} />
              <Kpi label="状态" value={a.status === 'open' ? '活跃' : a.status === 'ack' ? '已确认' : '已关闭'} actions={false} />
            </div>
            {series.length > 1 && (
              <div style={{ marginBottom: 10 }}>
                <Card title="指标趋势" sub={rule ? `${rule.name} · 阈值 ${rule.comparator}${nf(rule.threshold)}（${Math.round((rule.window_s ?? 300) / 60)} 分钟窗口，持续 ${rule.for_s ?? 0}s）` : '近 6 小时'}>
                  <Chart height={180} series={metricSeries(series as unknown as MetricRow[], rule?.metric, a.threshold)} />
                </Card>
              </div>
            )}
            <Card title="触发说明" sub={a.message}>
              <div className="row" style={{ gap: 18, fontSize: 12.5 }}>
                <span>规则 <b>{a.rule_name}</b></span>
                <span>当前值 <b>{a.value != null ? nf(a.value) : '—'}</b></span>
                <span>阈值 <b>{a.threshold != null ? nf(a.threshold) : rule ? nf(rule.threshold) : '—'}</b></span>
                <span>通知 {a.notified ? <Pill state="ok">已发送</Pill> : <Pill state="plain">未发送</Pill>}</span>
                {a.silenced && <Pill state="warn">静音中</Pill>}
              </div>
            </Card>
            <div style={{ height: 10 }} />
            {related.length > 0 && (
              <>
                <Card title="同期问题" sub="同一时间窗内未恢复的问题">
                  <Table<{ id: string; title: string; status: string }> dense
                    cols={[
                      { key: 'title', label: '问题' },
                      { key: 'status', label: '状态', render: r => <StatusPill status={r.status} /> },
                    ]}
                    rows={related}
                    onRow={r => nav('/problems/' + r.id)} />
                </Card>
                <div style={{ height: 10 }} />
              </>
            )}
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
        {silence.open && <Modal title="静音告警" onClose={() => setSilence(x => ({ ...x, open: false }))}
          footer={<>
            <button className="btn" onClick={() => setSilence(x => ({ ...x, open: false }))}>取消</button>
            <button className="btn btn-primary" onClick={async () => {
              try {
                await agentApi.createSilence(`rule_id=${a?.rule_id ?? ''}`, silence.minutes, silence.reason || '手动静音');
                toast(`已静音 ${silence.minutes} 分钟`);
                setSilence({ open: false, minutes: 60, reason: '' });
                setA(x => (x ? { ...x, silenced: true } : x));
              } catch (e) { toast('静音失败：' + String((e as Error).message)); }
            }}>静音</button>
          </>}>
          <Field label="时长（分钟）"><input className="input" type="number" value={silence.minutes} onChange={e => setSilence(x => ({ ...x, minutes: Number(e.target.value) || 60 }))} /></Field>
          <Field label="原因（写入审计）"><input className="input" value={silence.reason} onChange={e => setSilence(x => ({ ...x, reason: e.target.value }))} placeholder="例如：已知问题，正在修复" /></Field>
        </Modal>}
      </div>
    </PageWrap>
  );
}
