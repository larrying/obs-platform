// 问题详情：症状 → 根因链 → 影响面 → 证据 → 动作（对齐 Datadog Issue 页）
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { agentApi, type AProblemContext, type ATrace, type ARootCause } from '../data/agentApi';
import { Card, Chart, Empty, Kpi, PageWrap, Pill, SkeletonRows, StatusPill, Table, TabRow, TitleRow, ms, nf, toast, ts } from '../ui';

function fmtHM(ms?: number) { if (!ms) return '—'; const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; }

const CAT: Record<string, string> = {
  errors: '错误', latency: '延迟', cost: '成本', quality: '质量', traffic: '流量', saturation: '饱和',
};

export default function ProblemPage() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const [ctx, setCtx] = useState<AProblemContext | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<'服务' | '模型' | '工具'>('服务');
  const [impact, setImpact] = useState<AProblemContext['impact']>([]);
  const [comment, setComment] = useState('');
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState('');

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    agentApi.problemContext(id)
      .then(c => { if (alive) { setCtx(c); setImpact(c.impact ?? []); } })
      .catch(e => { if (alive) setErr(String((e as Error).message ?? e)); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [id]);

  // 影响面切换维度：沿用问题自己的窗口，不要把用户带回“全局 6h”。
  useEffect(() => {
    if (!ctx) return;
    const field = tab === '服务' ? 'service' : tab === '模型' ? 'model' : 'tool';
    const span = ctx.window ? Math.max(1, Math.round((ctx.window.to_ms - ctx.window.from_ms) / 3_600_000)) : 6;
    const from = `${Math.min(168, Math.max(1, span))}h`;
    let alive = true;
    agentApi.breakdown(from, field)
      .then(r => {
        if (!alive) return;
        setImpact((r.rows ?? []).map(x => ({
          key: String(x.key ?? ''), count: Number(x.count ?? 0), errors: Number(x.errors ?? 0),
          avg_ms: Number(x.avg_ms ?? 0), p95: Number(x.p95 ?? 0), tokens: Number(x.tokens ?? 0),
          cost_usd: Number(x.cost_usd ?? 0), share: 0,
        })));
      }).catch(() => { /* 保留服务维度结果 */ });
    return () => { alive = false; };
  }, [tab, ctx?.problem.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const p = ctx?.problem;
  const rc: ARootCause = ctx?.root_cause ?? {};
  const series = useMemo(() => {
    const eq = (k: 'count' | 'errors') => (ctx?.series ?? []).map(s => ({ ts: s.ts_ms, value: Number(s[k] ?? 0) }));
    const out = [
      { name: '错误数', points: eq('errors') },
      { name: '请求数', points: eq('count') },
    ];
    const b = rc.baseline;
    if (b?.current?.length) out.push({ name: '本期错误', points: b.current.map(x => ({ ts: x.ts_ms, value: x.v })) });
    if (b?.baseline?.length) out.push({ name: '上期基线', points: b.baseline.map(x => ({ ts: x.ts_ms, value: x.v })) });
    return out.filter(x => x.points.length > 0);
  }, [ctx, rc.baseline]);

  const chain = (rc.path ?? []).filter(n => n && n.name);

  return (
    <PageWrap>
      <TitleRow
        crumb={<button className="btn btn-ghost" onClick={() => nav('/problems')}>问题 ›</button>}
        title={<span className="row" style={{ gap: 8 }}>{p ? p.title : '问题详情'}{p && <StatusPill status={p.status} />}
          {p && rc.summary && <span className="dim" style={{ fontSize: 12, fontWeight: 400, marginLeft: 4 }}>{CAT[rc.category ?? ''] ?? rc.category} · {rc.summary}</span>}
        </span>}
          actions={p && <>
          <button className="btn" onClick={() => nav(`/traces?query=${encodeURIComponent(ctx?.queries.errors ?? 'status:error')}`)}>看错误链路</button>
          <button className="btn" disabled={busy} onClick={async () => {
            setBusy(true);
            try { await agentApi.ackProblem(p.id); toast('已确认'); setCtx(c => (c ? { ...c, problem: { ...c.problem, status: 'ack' } } : c)); }
            catch (e) { toast('确认失败：' + String((e as Error).message)); }
            finally { setBusy(false); }
          }}>确认</button>
          <button className="btn btn-primary" disabled={busy} onClick={async () => {
            setBusy(true);
            try { await agentApi.closeProblem(p.id); toast('已关闭'); setCtx(c => (c ? { ...c, problem: { ...c.problem, status: 'closed' } } : c)); }
            catch (e) { toast('关闭失败：' + String((e as Error).message)); }
            finally { setBusy(false); }
          }}>关闭</button>
        </>}
      />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading && <Card title="问题"><SkeletonRows n={5} /></Card>}
        {!loading && err && <Card title="加载失败"><Empty main={err} why="接口可能超时，可重试" action={<button className="btn" onClick={() => location.reload()}>重试</button>} /></Card>}
        {!loading && !err && !p && <Card title="问题"><Empty main="找不到这个问题" why="它可能已被关闭并清理" action={<button className="btn" onClick={() => nav('/problems')}>返回列表</button>} /></Card>}
        {!loading && p && ctx && (
          <>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="级别" value={p.severity === 'critical' ? '严重' : '警告'} tone={p.severity === 'critical' ? 'bad' : 'warn'} actions={false} />
              <Kpi label="症状" value={CAT[rc.category ?? ''] ?? rc.category ?? '—'} foot={rc.symptom ?? ''} actions={false} />
              <Kpi label="影响面" value={rc.root_entity?.name ?? p.service ?? '—'} foot={rc.root_entity ? `根因在 ${rc.root_entity.type}` : '未定位到实体'} actions={false} />
              <Kpi label="窗口" value={fmtHM(ctx.window?.from_ms)} foot={`至 ${fmtHM(ctx.window?.to_ms)} · ${nf(rc.requests ?? 0)} 请求 / ${nf(rc.errors ?? 0)} 失败`} actions={false} />
            </div>

            {series.length > 1 && (
              <div style={{ marginBottom: 10 }}>
                <Card title="症状曲线" sub={(rc.symptom ?? '') + ' · 本期 vs 上期基线'}>
                  <Chart height={160} series={series} />
                </Card>
              </div>
            )}

            <div className="grid2" style={{ marginBottom: 10 }}>
              <Card title="根因判断" sub={rc.confidence != null ? `置信度 ${(rc.confidence * 100).toFixed(0)}%` : ''}>
                <div style={{ fontSize: 13, lineHeight: 1.65, marginBottom: 10 }}>{rc.summary ?? p.root_cause ?? '暂无根因分析'}</div>
                {chain.length > 0 && (
                  <div className="rc-chain">
                    {chain.map((n, i) => (
                      <div key={i} className={'rc-node' + (n.state === 'root' ? ' root' : n.state === 'impacted' ? ' bad' : '')}>
                        <span className="rc-type">{n.type}</span>
                        <span className="rc-name mono">{n.name}</span>
                        {n.errors ? <span className="rc-meta">{n.errors} 错误</span> : null}
                        {n.ms ? <span className="rc-meta">{ms(n.ms)}</span> : null}
                        {n.state === 'root' && <Pill state="bad">根因</Pill>}
                      </div>
                    ))}
                  </div>
                )}
              </Card>
              <Card title="证据" sub="问题窗口内的异常观测">
                {Array.isArray(rc.evidence) && rc.evidence.length > 0 ? (
                  <ul className="rc-evidence">
                    {(rc.evidence as string[]).map((e, i) => <li key={i}>{e}</li>)}
                  </ul>
                ) : (
                  <dl className="kv" style={{ padding: 0 }}>
                    <div style={{ display: 'contents' }}><dt>窗口错误数</dt><dd className="mono">{nf((ctx.errors ?? []).reduce((a, e) => a + e.count, 0))}</dd></div>
                    <div style={{ display: 'contents' }}><dt>异常类型</dt><dd className="mono">{(ctx.exceptions ?? []).length}</dd></div>
                    <div style={{ display: 'contents' }}><dt>采样链路</dt><dd className="mono">{(ctx.traces ?? []).length}</dd></div>
                    <div style={{ display: 'contents' }}><dt>P95</dt><dd className="mono">{ms((ctx.impact ?? [])[0]?.p95 ?? 0)}</dd></div>
                  </dl>
                )}
                <div className="row" style={{ gap: 6, marginTop: 10, flexWrap: 'wrap' }}>
                  {(rc.drills ?? Object.entries(ctx.queries ?? {}).map(([k, q]) => ({ label: k, query: q }))).map(d => (
                    <button key={d.label} className="btn btn-ghost" style={{ height: 24, fontSize: 11.5 }}
                      onClick={() => nav(`/traces?query=${encodeURIComponent(d.query)}`)}>
                      {d.label} · <span className="mono">{d.query}</span>
                    </button>
                  ))}
                </div>
              </Card>
            </div>

            {(rc.hypotheses ?? []).length > 0 && (
              <div style={{ marginBottom: 10 }}>
                <Card title="根因候选" sub="按置信度排序，每项可下钻验证">
                  {rc.hypotheses!.map(h => (
                    <div key={h.rank} className="hyp">
                      <div className="hyp-head">
                        <span className="hyp-rank">{h.rank}</span>
                        <span className="hyp-title">{h.title}</span>
                        <span className="hyp-conf" title="置信度">
                          <i style={{ width: `${Math.round((h.confidence ?? 0) * 100)}%` }} />
                          <b>{((h.confidence ?? 0) * 100).toFixed(0)}%</b>
                        </span>
                      </div>
                      <div className="hyp-detail">{h.detail}</div>
                      <div className="row" style={{ gap: 6, marginTop: 6 }}>
                        {h.trace_id && <button className="btn btn-ghost" style={{ height: 24, fontSize: 11.5 }} onClick={() => nav('/trace/' + h.trace_id + (h.span_id ? '?span=' + h.span_id : ''))}>看样例链路</button>}
                        {h.query && <button className="btn btn-ghost" style={{ height: 24, fontSize: 11.5 }} onClick={() => nav('/traces?query=' + encodeURIComponent(h.query!))}>下钻 <span className="mono">{h.query}</span></button>}
                      </div>
                    </div>
                  ))}
                </Card>
              </div>
            )}

            <div style={{ marginBottom: 10 }}>
              <Card title="影响面" sub="按维度拆分，点行可下钻" right={
                <TabRow tabs={[['服务', '服务'], ['模型', '模型'], ['工具', '工具']]} value={tab} onChange={v => setTab(v as '服务' | '模型' | '工具')} />
              }>
                <Table<AProblemContext['impact'][number]> dense
                  rowTone={r => (r.errors ? 'bad' : 'ok') as 'bad' | 'ok'}
                  cols={[
                    { key: 'key', label: tab === '服务' ? '服务' : tab === '模型' ? '模型' : '工具', render: (r: any) => <span className="row" style={{ gap: 6 }}><span className="mono">{r.key || r.name || '—'}</span>{r.is_root && <Pill state="bad">根因</Pill>}{r.issue && <span className="dim" style={{ fontSize: 11 }}>{r.issue}</span>}</span> },
                    { key: 'count', label: '请求', right: true, sortable: true, render: r => nf(r.count) },
                    { key: 'errors', label: '错误', right: true, sortable: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{nf(r.errors)}</span> : '0') },
                    { key: 'p95', label: 'P95', right: true, sortable: true, render: r => ms(r.p95) },
                    { key: 'rate', label: '错误率', right: true, render: (r: any) => (r.count ? `${((r.errors / r.count) * 100).toFixed(1)}%` : '—') },
                  ]}
                  rows={((rc.impact?.length
                    ? rc.impact.filter(r => r.type === (tab === '服务' ? 'service' : tab === '模型' ? 'model' : 'tool'))
                      .map(r => ({ key: r.name, count: r.requests, errors: r.errors, p95: r.p95_ms, is_root: r.is_root, issue: r.issue }))
                    : impact) as never)}
                  onRow={r => nav(`/traces?query=${encodeURIComponent(`${tab === '服务' ? 'service' : tab === '模型' ? 'model' : 'tool'}:${r.key}`)}`)} />
              </Card>
            </div>

            {(ctx.exceptions ?? []).length > 0 && (
              <div style={{ marginBottom: 10 }}>
                <Card title="异常聚类" sub={`${ctx.exceptions.length} 类 · 点行看对应链路`}>
                  <Table<AProblemContext['exceptions'][number]> dense
                    rowTone={() => 'bad' as const}
                    cols={[
                      { key: 'type', label: '类型', render: r => <span className="mono">{r.type}</span> },
                      { key: 'message', label: '信息', render: r => <span className="clamp1" style={{ maxWidth: 520 }}>{r.message}</span> },
                      { key: 'service', label: '服务' },
                      { key: 'count', label: '次数', right: true, sortable: true, render: r => nf(r.count) },
                      { key: 'last_ms', label: '最近', right: true, render: r => ts(r.last_ms).slice(11, 19) },
                    ]}
                    rows={ctx.exceptions}
                    onRow={r => r.trace_id && nav('/trace/' + r.trace_id)} />
                </Card>
              </div>
            )}

            {rc.first_bad && (
              <div style={{ marginBottom: 10 }}>
                <div className="first-bad">
                  <span>首个异常 span</span>
                  <span className="mono">{rc.first_bad.error_type}</span>
                  <span className="mono">{rc.first_bad.service}</span>
                  <span className="dim">{fmtHM(rc.first_bad.start_ms)}</span>
                  <button className="btn btn-ghost" style={{ height: 24, fontSize: 11.5 }} onClick={() => nav('/trace/' + rc.first_bad!.trace_id + '?span=' + (rc.first_bad!.span_id ?? ''))}>跳到出事的那一步</button>
                </div>
              </div>
            )}
            <Card title="关联链路" sub={`窗口内 ${(ctx.traces ?? []).length} 条采样，可下钻验证`} right={
              <button className="btn btn-ghost" onClick={() => nav('/problems/compare?ids=' + p.id)}>对比其它问题</button>
            }>
              <Table<ATrace> dense
                rowTone={r => (r.error_count ? 'bad' : 'ok') as 'bad' | 'ok'}
                cols={[
                  { key: 'trace_id', label: '链路 ID', render: r => <span className="mono">{r.trace_id.slice(0, 16)}</span> },
                  { key: 'service', label: '服务' },
                  { key: 'agent', label: 'Agent' },
                  { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: r => ms(r.duration_ms) },
                  { key: 'error_count', label: '错误', right: true, render: r => (r.error_count ? <span style={{ color: 'var(--bad)' }}>{r.error_count}</span> : '0') },
                  { key: 'cost_usd', label: '成本', right: true, render: r => (r.cost_usd ? `$${r.cost_usd.toFixed(4)}` : '—') },
                ]}
                rows={(ctx.traces ?? []).slice(0, 10)}
                onRow={r => nav('/trace/' + r.trace_id)} />
            </Card>

            <div style={{ height: 10 }} />
            <Card title="备注" sub="处理过程会写审计">
              <div className="row" style={{ gap: 8 }}>
                <input className="input" value={comment} onChange={e => setComment(e.target.value)} placeholder="记录处理结论…" />
                <button className="btn btn-primary" disabled={!comment.trim() || busy} onClick={async () => {
                  setBusy(true);
                  try { await agentApi.commentProblem(p.id, comment.trim()); toast('已提交'); setComment(''); }
                  catch (e) { toast('提交失败：' + String((e as Error).message)); }
                  finally { setBusy(false); }
                }}>提交</button>
              </div>
            </Card>
          </>
        )}
      </div>
    </PageWrap>
  );
}
