// 会话详情：多轮时间轴 + 每轮链路 + 成本/错误（对标 Datadog Session View）
import { useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { agentApi, type ATrace, type ASession } from '../data/agentApi';
import { EntityChip } from '../components/EntityChip';
import { Card, Empty, Kpi, ms, nf, PageWrap, Pill, SkeletonRows, Table, TagChip, TitleRow, ts, tsFull, usd } from '../ui';
import { decodeDisplayText } from '../lib/displayText';

export default function SessionPage() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const [s, setS] = useState<ASession | null>(null);
  const [traces, setTraces] = useState<ATrace[]>([]);
  const [loading, setLoading] = useState(true);
  const [scores, setScores] = useState<Record<string, { evaluator: string; score: number; label: string; threshold?: number }[]>>({});
  const [onlyBad, setOnlyBad] = useState(false);
  const [showTranscript, setShowTranscript] = useState(true);

  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.session(id).then(d => {
      if (!alive) return;
      const pv = (d as unknown as { previews?: Record<string, { in?: string; out?: string }> }).previews ?? {};
      const ts = (d.traces ?? []).map(t => ({
        ...t,
        preview_in: pv[t.trace_id]?.in ?? '',
        preview_out: pv[t.trace_id]?.out ?? '',
      }));
      setScores((d as unknown as { scores?: typeof scores }).scores ?? {});
      // 后端只回 {session_id, traces}，摘要由链路推导（首/末时间、轮次、成本、错误）
      const first = ts.length ? Math.min(...ts.map(t => t.start_ms)) : 0;
      const last = ts.length ? Math.max(...ts.map(t => t.end_ms)) : 0;
      setS({
        session_id: d.session_id ?? id, user_id: ts[0]?.user_id ?? '', agent: ts[0]?.agent ?? '',
        start_ms: first, end_ms: last, turns: ts.length, traces: ts.length,
        error_count: ts.reduce((a, t) => a + t.error_count, 0),
        input_tokens: ts.reduce((a, t) => a + t.input_tokens, 0),
        output_tokens: ts.reduce((a, t) => a + t.output_tokens, 0),
        cost_usd: ts.reduce((a, t) => a + (t.cost_usd ?? 0), 0),
        satisfaction: -1,
      });
      setTraces(ts);
    })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [id]);

  const worstOf = (id: string) => {
    const list = scores[id];
    if (!list || !list.length) return null;
    return list.reduce((a, b) => (b.score < a.score ? b : a));
  };
  const allTurns = [...traces].sort((a, b) => a.start_ms - b.start_ms);
  const badCount = allTurns.filter(t => t.error_count > 0 || (worstOf(t.trace_id)?.score ?? 1) < 0.7).length;
  const turns = onlyBad ? allTurns.filter(t => t.error_count > 0 || (worstOf(t.trace_id)?.score ?? 1) < 0.7) : allTurns;
  // 顶部 KPI 是「整个会话」的口径：打开「只看异常轮次」只筛下面的时间轴/明细，不能把总成本/Token/错误数跟着改小
  const allCost = allTurns.reduce((a, t) => a + (t.cost_usd ?? 0), 0);
  const allTokens = allTurns.reduce((a, t) => a + t.input_tokens + t.output_tokens, 0);
  const allErrors = allTurns.reduce((a, t) => a + t.error_count, 0);

  return (
    <PageWrap>
      <TitleRow
        crumb={<EntityChip kind="session" id={s?.session_id ?? id} />}
        title={<span className="row" style={{ gap: 8 }}>
          会话
          {s ? <Pill state={s.error_count ? 'warn' : 'ok'}>{s.error_count ? s.error_count + ' 错误' : '正常'}</Pill> : null}
        </span>}
        actions={<button className="btn" onClick={() => nav('/sessions')}>返回列表</button>}
      />
      <div className="pad" style={{ padding: '6px 16px', borderBottom: '1px solid var(--line)' }}>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 6 }}>
          <button className={'btn' + (showTranscript ? ' btn-primary' : '')} style={{ height: 24 }} onClick={() => setShowTranscript(v => !v)}>对话视图</button>
          <button className={'btn' + (onlyBad ? ' btn-primary' : '')} style={{ height: 24 }} onClick={() => setOnlyBad(v => !v)}>
            只看异常轮次（{badCount}）
          </button>
          <span className="dim" style={{ fontSize: 11.5 }}>异常 = 有错误 span 或任一评估器不通过</span>
        </div>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {s && <><TagChip k="用户" v={s.user_id || '—'} /><TagChip k="智能体" v={s.agent || '—'} /><TagChip k="轮次" v={String(s.turns)} /><TagChip k="开始" v={s.start_ms ? tsFull(s.start_ms) : '—'} /></>}
        </div>
      </div>
      <div className="pad fill" style={{ overflow: 'auto' }}>
        {loading && <Card title="会话"><SkeletonRows n={6} /></Card>}
        {!loading && turns.length === 0 && (
          <Card title="会话"><Empty
            main={allTurns.length ? '没有异常轮次' : '没有轮次'}
            why={allTurns.length ? '当前开启了「只看异常轮次」，关闭后查看全部轮次' : '该会话可能已被留存策略清理'}
            action={allTurns.length ? <button className="btn" onClick={() => setOnlyBad(false)}>关闭只看异常轮次</button> : undefined} />
          </Card>
        )}
        {!loading && turns.length > 0 && (
          <>
            <div className="kpis session-kpis" style={{ marginBottom: 10 }}>
              <Kpi label="轮次" value={allTurns.length} foot={onlyBad ? `仅看异常 ${turns.length} 轮` : `共 ${allTurns.length} 条链路`} />
              <Kpi label="评估覆盖" value={`${Object.keys(scores).length}/${allTurns.length}`} foot="有评分的轮次" />
              <Kpi label="总成本" value={`${usd(allCost)}`} />
              <Kpi label="Token" value={nf(allTokens)} />
              <Kpi label="错误" value={allErrors} tone={allErrors > 0 ? 'warn' : 'neutral'} />
              <Kpi label="时长" value={s?.start_ms && s?.end_ms ? ms(s.end_ms - s.start_ms) : '—'} foot="会话跨度" />
            </div>
            {turns.some(t => t.error_count > 0) && (
              <div style={{ marginBottom: 10 }}>
                <Card title="失败轮次" sub={`${turns.filter(t => t.error_count > 0).length} 轮有错误`} right={
                  <button className="btn btn-ghost" onClick={() => window.dispatchEvent(new CustomEvent('copilot:open', { detail: { prompt: `会话 ${id} 的失败轮次为什么失败？请给出根因与修复建议` } }))}>问 AI 助手</button>
                }>
                  {turns.filter(t => t.error_count > 0).map(t => (
                    <div key={t.trace_id} className="row row-link" role="link" tabIndex={0} aria-label={`查看链路 ${t.trace_id}`}
                      style={{ gap: 10, padding: '6px 6px', borderBottom: '1px solid var(--line)' }}
                      onClick={() => nav('/llm/traces/' + encodeURIComponent(t.trace_id))}
                      onKeyDown={e => { if (e.target === e.currentTarget && e.key === 'Enter') { e.preventDefault(); nav('/llm/traces/' + encodeURIComponent(t.trace_id)); } }}>
                      <Pill state="bad">{t.error_count} 错</Pill>
                      {/* 芯片 stopPropagation：点芯片走芯片自己的 href（带作用域/时间窗），点行其余位置仍是原来的跳转 */}
                      <span onClick={e => e.stopPropagation()}><EntityChip kind="trace" id={t.trace_id} /></span>
                      <span className="spacer" />
                      <span className="dim" style={{ fontSize: 12 }}>{ms(t.duration_ms)}</span>
                    </div>
                  ))}
                </Card>
              </div>
            )}
            <Card title="轮次时间轴" sub="按时间顺序，点击进入瀑布">
              <div>
                {turns.map((t, i) => (
                  <div key={t.trace_id} className="row row-link" role="link" tabIndex={0} aria-label={`查看链路 ${t.trace_id}`}
                    style={{ gap: 10, padding: '10px 6px', borderBottom: '1px solid var(--line)' }}
                    onClick={() => nav('/llm/traces/' + encodeURIComponent(t.trace_id))}
                    onKeyDown={e => { if (e.target === e.currentTarget && e.key === 'Enter') { e.preventDefault(); nav('/llm/traces/' + encodeURIComponent(t.trace_id)); } }}>
                    <span className="dim mono" style={{ width: 28 }}>#{i + 1}</span>
                    <span className="dim" style={{ width: 66, fontSize: 12 }}>{ts(t.start_ms)}</span>
                    <span style={{ flex: 1, minWidth: 0 }}>
                      {showTranscript && (t.preview_in || t.preview_out) ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                          <span className="clamp1" style={{ fontSize: 12.5 }}><span className="dim">问 </span>{t.preview_in ? decodeDisplayText(t.preview_in) : '—'}</span>
                          <span className="clamp1 dim" style={{ fontSize: 11.5 }}><span className="dim">答 </span>{t.preview_out ? decodeDisplayText(t.preview_out) : '—'}</span>
                        </div>
                      ) : <span className="clamp1">{t.name}</span>}
                    </span>
                    {/* 每轮的评估徽标：LLMObs 会话视图必须能一眼看出哪一轮被判失败 */}
                    {(() => {
                      const w = worstOf(t.trace_id);
                      if (!w) return <span className="dim" style={{ width: 56, textAlign: 'right', fontSize: 11 }}>未评估</span>;
                      return (
                        <span style={{ flexShrink: 0, maxWidth: 240, display: 'inline-flex', justifyContent: 'flex-end' }}
                          title={`${w.evaluator} ${w.score.toFixed(2)}`}>
                          <Pill state={w.score >= (w.threshold ?? 0.7) ? 'ok' : 'bad'}>{w.evaluator} {w.score.toFixed(2)}</Pill>
                        </span>
                      );
                    })()}
                    <Pill state={t.error_count ? 'bad' : 'ok'}>{t.error_count ? `${t.error_count} 错误` : 'ok'}</Pill>
                    <span className="dim tnum" style={{ width: 70, textAlign: 'right' }}>{ms(t.duration_ms)}</span>
                    <span className="dim tnum" style={{ width: 80, textAlign: 'right' }}>{usd(t.cost_usd ?? 0)}</span>
                  </div>
                ))}
              </div>
            </Card>
            <div style={{ height: 10 }} />
            <Card title="链路明细" sub={onlyBad ? `异常 ${turns.length} / 共 ${allTurns.length} 条` : `${turns.length} 条`}>
              <Table<ATrace> dense cols={[
                { key: 'trace_id', label: '链路 ID', render: r => (
                  <span onClick={e => e.stopPropagation()}><EntityChip kind="trace" id={r.trace_id} /></span>
                ) },
                { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: r => ms(r.duration_ms) },
                { key: 'span_count', label: 'Span', right: true },
                { key: 'error_count', label: '错误', right: true },
                { key: 'cost_usd', label: '成本', right: true, render: r => `${usd((r.cost_usd ?? 0))}` },
                { key: 'eval', label: '评估', render: r => {
                  const list = scores[r.trace_id] ?? [];
                  if (!list.length) return <span className="dim">—</span>;
                  return <span className="row" style={{ gap: 4 }} title={list.map(x => `${x.evaluator} ${x.score.toFixed(2)}`).join('\n')}>
                    {list.slice(0, 2).map(x => (
                      <Pill key={x.evaluator} state={x.score >= (x.threshold ?? 0.7) ? 'ok' : 'bad'}>{x.evaluator} {x.score.toFixed(2)}</Pill>
                    ))}
                    {list.length > 2 && <Pill state="plain">+{list.length - 2}</Pill>}
                  </span>;
                } },
              ]} rows={turns} onRow={r => nav('/llm/traces/' + encodeURIComponent(r.trace_id))} />
            </Card>
          </>
        )}
      </div>
    </PageWrap>
  );
}
