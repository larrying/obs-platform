// 问题详情：影响面 / 根因 / 证据 / 关联链路 / 动作（对齐 Datadog Issue 页）
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { agentApi, type AProblem, type ATrace } from '../data/agentApi';
import { Card, Empty, Kpi, PageWrap, SkeletonRows, StatusPill, Table, TitleRow, ms, nf, toast } from '../ui';

export default function ProblemPage() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const [p, setP] = useState<AProblem | null>(null);
  const [traces, setTraces] = useState<ATrace[]>([]);
  const [loading, setLoading] = useState(true);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true; setLoading(true);
    Promise.all([agentApi.problems('168h'), agentApi.tracesQuery('6h', '', 20)])
      .then(([pr, tr]) => {
        if (!alive) return;
        setP((pr.problems ?? []).find(x => x.id === id) ?? null);
        // 问题详情页展示窗口内最慢的链路作为证据
        const list = (tr.traces ?? []).slice().sort((a, b) => b.duration_ms - a.duration_ms);
        setTraces(list.slice(0, 8));
      }).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [id]);

  const ev = (() => { try { return p?.evidence ? JSON.parse(p.evidence) : {}; } catch { return {}; } })();

  return (
    <PageWrap>
      <TitleRow
        crumb={<button className="btn btn-ghost" onClick={() => nav('/problems')}>问题 ›</button>}
        title={<span className="row" style={{ gap: 8 }}>{p ? p.title : '问题详情'}{p && <StatusPill status={p.status} />}</span>}
        actions={p && <>
          <button className="btn" disabled={busy} onClick={async () => { setBusy(true); try { await agentApi.ackProblem(p.id); toast('已确认'); setP({ ...p, status: 'ack' }); } finally { setBusy(false); } }}>确认</button>
          <button className="btn btn-primary" disabled={busy} onClick={async () => { setBusy(true); try { await agentApi.closeProblem(p.id); toast('已关闭'); setP({ ...p, status: 'closed' }); } finally { setBusy(false); } }}>关闭</button>
        </>}
      />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading && <Card title="问题"><SkeletonRows n={4} /></Card>}
        {!loading && !p && <Card title="问题"><Empty main="找不到这个问题" why="它可能已被关闭并清理" action={<button className="btn" onClick={() => nav('/problems')}>返回列表</button>} /></Card>}
        {!loading && p && (
          <>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="级别" value={p.severity === 'critical' ? '严重' : '警告'} tone={p.severity === 'critical' ? 'bad' : 'warn'} actions={false} />
              <Kpi label="对象" value={p.service || '—'} actions={false} />
              <Kpi label="影响" value={
                ev.cost_now != null ? `$${Number(ev.cost_prev ?? 0).toFixed(2)} → $${Number(ev.cost_now).toFixed(2)}`
                  : ev.error_rate != null ? `${Number(ev.error_rate).toFixed(1)}%`
                    : '—'
              } foot={ev.error_count != null ? `${nf(Number(ev.error_count))} 次失败` : ev.cost_now != null ? '成本变化' : ''} actions={false} />
              <Kpi label="窗口" value="30 分钟" foot="规则评估窗口" actions={false} />
            </div>

            <div className="grid2" style={{ marginBottom: 10 }}>
              <Card title="根因" sub={ev.error_type ? `错误类型 ${ev.error_type}` : ''}>
                <div style={{ fontSize: 13, lineHeight: 1.6 }}>{p.root_cause || '暂无根因分析'}</div>
              </Card>
              <Card title="证据" sub={`${Object.keys(ev).length} 个字段`}>
                <dl className="kv" style={{ padding: 0 }}>
                  {Object.entries(ev).map(([k, v]) => (<div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd className="mono">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd></div>))}
                </dl>
              </Card>
            </div>

            <Card title="关联链路" sub={`窗口内最慢 ${traces.length} 条，可下钻验证`} right={
              <button className="btn btn-ghost" onClick={() => nav('/problems/compare?left=' + p.id)}>与另一窗口对比</button>
            }>
              <Table<ATrace> dense
                rowTone={r => (r.error_count ? 'bad' : 'ok')}
                cols={[
                  { key: 'trace_id', label: '链路 ID', render: r => <span className="mono">{r.trace_id.slice(0, 16)}</span> },
                  { key: 'service', label: '服务' },
                  { key: 'agent', label: 'Agent' },
                  { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: r => ms(r.duration_ms) },
                  { key: 'error_count', label: '错误', right: true, render: r => (r.error_count ? <span style={{ color: 'var(--bad)' }}>{r.error_count}</span> : '0') },
                  { key: 'cost_usd', label: '成本', right: true, render: r => (r.cost_usd ? `$${r.cost_usd.toFixed(4)}` : '—') },
                ]}
                rows={traces}
                onRow={r => nav('/trace/' + r.trace_id)} />
            </Card>

            <div style={{ height: 10 }} />
            <Card title="备注" sub="处理过程会写审计">
              <div className="row" style={{ gap: 8 }}>
                <input className="input" value={comment} onChange={e => setComment(e.target.value)} placeholder="记录处理结论…" />
                <button className="btn btn-primary" disabled={!comment.trim() || busy} onClick={async () => {
                  setBusy(true);
                  try { await agentApi.commentProblem(p.id, comment.trim()); toast('已提交'); setComment(''); } finally { setBusy(false); }
                }}>提交</button>
              </div>
            </Card>
          </>
        )}
      </div>
    </PageWrap>
  );
}
