import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { agentApi, type ATraceDetail } from '../data/agentApi';
import { Card, Empty, PageWrap, Pill, SkeletonRows, Table, TabRow, TagChip, TitleRow, Waterfall, ms, nf, toast, ts, tsFull } from '../ui';
import type { Span } from '../types';

const KIND_OK = ['llm', 'tool', 'agent', 'chain', 'db', 'cache', 'mq', 'rpc', 'entry'];

function Ruler({ total }: { total: number }) {
  const nice = (v: number) => {
    if (!(v > 0)) return 1;
    const mag = Math.pow(10, Math.floor(Math.log10(v)));
    const n = v / mag;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
  };
  const step = nice(total / 5);
  return (
    <div className="wf-ruler">
      {Array.from({ length: Math.floor(total / step) + 1 }).map((_, i) => (
        <span key={i} style={{ left: `${(i * step / total) * 100}%`, transform: i === 0 ? 'none' : 'translateX(-50%)' }}>
          {i * step}{i === Math.floor(total / step) ? ' ms' : ''}
        </span>
      ))}
    </div>
  );
}

export default function TracePage() {
  const { id = '' } = useParams();
  const [sp, setSp] = useSearchParams();
  const nav = useNavigate();
  const [d, setD] = useState<ATraceDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [view, setView] = useState('waterfall');
  const [evals, setEvals] = useState<{ evaluator: string; score: number; label: string; reasoning?: string }[]>([]);
  const [base, setBase] = useState<Record<string, unknown> | null>(null);
  const [sel, setSel] = useState<Span | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [flat, setFlat] = useState(false);
  const [zoom, setZoom] = useState<[number, number] | null>(null);
  const [rootCause, setRootCause] = useState<Set<string>>(new Set());

  const [q, setQ] = useState('');
  const [onlyErr, setOnlyErr] = useState(false);
  const [onlyCritical, setOnlyCritical] = useState(false);


  useEffect(() => {
    let alive = true;
    setLoading(true); setErr(null);
    agentApi.trace(id).then(x => alive && setD(x)).catch(e => alive && setErr(String(e.message ?? e)))
      .finally(() => alive && setLoading(false));
    agentApi.traceEvals(id).then(x => alive && setEvals((x.scores ?? []) as unknown as { evaluator: string; score: number; label: string; reasoning?: string }[])).catch(() => {});
    agentApi.trace(id).then(x => {
      if (!alive) return;
      // 后端在 trace 详情里已经给出 bottleneck（span_id）；用它做根因高亮
      const b = (x as unknown as { bottleneck?: string }).bottleneck;
      if (b) setRootCause(new Set([b]));
    }).catch(() => {});
    agentApi.baseline(id).then(x => alive && setBase(x)).catch(() => {});
    return () => { alive = false; };
  }, [id]);

  const spans: Span[] = useMemo(() => (d?.spans ?? []).map(s => ({
    spanId: s.span_id, parentSpanId: s.parent_span_id,
    name: s.tool_name ? `${s.name} · ${s.tool_name}` : s.name,
    service: s.service,
    kind: (KIND_OK.includes(s.kind) ? s.kind : 'internal') as Span['kind'],
    start: s.start_ms, duration: s.duration_ms, status: (s.status === 'error' ? 'error' : 'ok') as Span['status'], source: 'obs' as Span['source'],
    attrs: { model: s.model ?? '', tool: s.tool_name ?? '', tokens: `${s.input_tokens ?? 0}/${s.output_tokens ?? 0}`, cost: s.cost_usd ?? 0, ...(s.error_msg ? { error: s.error_msg } : {}) },
  })).map(sp => ({
    ...sp,
    self_ms: (d as unknown as { self_time_ms?: Record<string, number> })?.self_time_ms?.[sp.spanId],
    crossService: (() => {
      const parent = (d?.spans ?? []).find(x => x.span_id === sp.parentSpanId);
      return !!parent && parent.service !== sp.service;
    })(),
  })), [d]);



  // 自身耗时优先用后端并行归并后的值（前端求和会在子 span 重叠时重复计）
  const selfTimeOf = (x: Span) => {
    const fromBackend = (d as unknown as { self_time_ms?: Record<string, number> })?.self_time_ms?.[x.spanId];
    if (typeof fromBackend === 'number') return fromBackend;
    return Math.max(0, x.duration - spans.filter(c => c.parentSpanId === x.spanId).reduce((a, c) => a + c.duration, 0));
  };
  const total = spans.length ? Math.max(...spans.map(s => s.start + s.duration)) - spans[0].start : 0;
  // 搜索只做高亮（保留祖先与层级），「只看错误/关键路径」才是过滤
  const shown = spans.filter(s => {
    if (onlyErr && s.status !== 'error') return false;
    const critical = (d as unknown as { critical_path_ms?: number })?.critical_path_ms;
    if (onlyCritical) return critical ? selfTimeOf(s) >= critical * 0.3 : selfTimeOf(s) >= total * 0.35;
    return true;
  });
    const byService = useMemo(() => {
    const m = new Map<string, number>();
    spans.forEach(x => m.set(x.service, (m.get(x.service) ?? 0) + x.duration));
    const total = [...m.values()].reduce((a, b) => a + b, 0) || 1;
    return [...m.entries()].map(([service, dur]) => ({ service, dur, pct: (dur / total) * 100 })).sort((a, b) => b.dur - a.dur);
  }, [spans]);
  const picked = useRef(false);
  useEffect(() => {
    if (picked.current || spans.length === 0) return;
    picked.current = true;
    const want = sp.get('span');
    const target = want ? spans.find(x => x.spanId === want) : (spans.find(x => x.status === 'error') ?? null);
    if (target) {
      setSel(target);
      if (!want) { sp.set('span', target.spanId); setSp(sp, { replace: true }); }
    }
  }, [spans]); // eslint-disable-line react-hooks/exhaustive-deps

  const sm = d?.summary;

  return (
    <PageWrap>
      <TitleRow
        crumb={<span className="mono" style={{ fontSize: 12 }}>{sm?.service} › {sm?.name}</span>}
        title={<span className="row" style={{ gap: 8 }}>
          <Pill state={sm?.error_count ? 'bad' : 'ok'}>{sm?.error_count ? 'error' : 'ok'}</Pill>
          <span style={{ fontSize: 15, fontVariantNumeric: 'tabular-nums' }}>{sm ? ms(sm.duration_ms) : '—'}</span>
        </span>}
        actions={<><button className="btn" onClick={() => nav('/apps/' + (sm?.service ?? ''))}>服务页</button><button className="btn btn-primary" onClick={() => navigator.clipboard?.writeText(location.href)}>复制链接</button></>}
      />
      <div className="pad" style={{ padding: '6px 16px', borderBottom: '1px solid var(--line)' }}>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          {rootCause.size > 0 && <Pill state="bad">根因 span 已高亮</Pill>}
          {sm && <><TagChip k="agent" v={sm.agent || '—'} /><TagChip k="service" v={sm.service} /><TagChip k="span" v={String(sm.span_count)} /><TagChip k="开始" v={tsFull(sm.start_ms)} /></>}
        </div>
      </div>

      {err && <div className="pad"><Card title="加载失败"><span style={{ color: 'var(--bad)' }}>{err}</span></Card></div>}
      {loading && <div className="pad"><SkeletonRows n={8} /></div>}

      {!loading && !err && (
        <>
          <div className="Toolbar toolbar" style={{ gap: 8 }}>
        <button className="btn btn-ghost" onClick={() => document.getElementById('span-search')?.focus()} title="聚焦搜索（/）">/</button>
        <input id="span-search" className="btn" style={{ width: 240, textAlign: 'left' }} placeholder="搜索 span（按 / 聚焦）" value={q} onChange={e => setQ(e.target.value)} />
        <button className={'btn' + (onlyErr ? ' btn-primary' : '')} onClick={() => setOnlyErr(v => !v)}>只看错误</button>
        <button className={'btn' + (onlyCritical ? ' btn-primary' : '')} onClick={() => setOnlyCritical(v => !v)} title="自身耗时 ≥ 总耗时 35%">只看关键路径</button>
        <button className="btn" onClick={() => setCollapsed(new Set(spans.filter(x => spans.some(c => c.parentSpanId === x.spanId)).map(x => x.spanId)))}>折叠全部</button>
        <button className="btn" onClick={() => setCollapsed(new Set())}>展开全部</button>
        <button className={'btn' + (flat ? ' btn-primary' : '')} onClick={() => setFlat(v => !v)} title="按时间平铺，忽略层级">时间线</button>
        {zoom && <button className="btn" onClick={() => setZoom(null)}>取消缩放</button>}
        <span className="dim" style={{ fontSize: 12 }}>{shown.length} / {spans.length} span</span>
      </div>
      {rootCause.size > 0 && (() => {
        const rc = spans.find(x => rootCause.has(x.spanId));
        if (!rc) return null;
        return (
          <div className="viewsbar" style={{ background: '#fdecee', borderBottom: '1px solid #f5c2c7' }}>
            <span style={{ fontSize: 12, color: 'var(--bad)', fontWeight: 600 }}>疑似根因</span>
            <span className="mono" style={{ fontSize: 12 }}>{rc.name}</span>
            <span className="dim" style={{ fontSize: 11 }}>{rc.service} · {ms(rc.duration)}</span>
            <span className="spacer" />
            <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => setSel(rc)}>定位 span</button>
            <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => nav(`/traces?query=${encodeURIComponent('service:' + rc.service + ' status:error')}`)}>看该服务的错误</button>
          </div>
        );
      })()}
      <TabRow tabs={[['waterfall', '瀑布'], ['span', 'Span 列表', spans.length], ['evals', '评估', evals.length], ['baseline', '健康基线']]} value={view} onChange={setView} />
          {view === 'waterfall' && (
            <div className="trace-split">
              <div className="trace-main">
                <div className="wf-wrap-head">
                  <span className="wf-head-name">span</span>
                  <div className="wf-head-ruler"><Ruler total={total} /></div>
                  <span className="wf-head-dur">{ms(total)}</span>
                </div>
                <Waterfall spans={shown} bare
                  collapsed={collapsed} onToggle={(id) => setCollapsed(prev => { const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n; })}
                  onSelect={x => { setSel(x); const next = new URLSearchParams(sp); next.set('span', x.spanId); setSp(next, { replace: true }); }}
                  zoom={zoom} onZoom={setZoom} flat={flat} rootCause={rootCause} selectedId={sel?.spanId} search={q} />
                {sel && (
                  <div className="pad" style={{ borderTop: '1px solid var(--line)' }}>
                    <Card title={`span · ${sel.name}`} sub={`${sel.kind} · ${ms(sel.duration)}`} right={<button className="btn btn-ghost" onClick={() => setSel(null)}>收起</button>}>
                      <dl className="kv">
                        <dt>span_id</dt><dd className="mono">{sel.spanId}</dd>
                        <dt>父 span</dt><dd className="mono">{sel.parentSpanId || '—'}</dd>
                        <dt>服务</dt><dd>{sel.service}</dd>
                        <dt>类型</dt><dd>{sel.kind}</dd>
                        <dt>耗时</dt><dd>{ms(sel.duration)}</dd>
                        <dt>自身耗时</dt><dd>{ms(selfTimeOf(sel))}</dd>
                        {Object.entries(sel.attrs).filter(([, v]) => v !== '' && v !== undefined).map(([k, v]) => (<div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd className="mono">{String(v)}</dd></div>))}
                        <dt>该 span 的错误</dt>
                        <dd>{sel.status === 'error' ? <span style={{ color: 'var(--bad)' }}>{String(sel.attrs.error ?? 'error')}</span> : <span className="dim">无</span>}</dd>
                        <dt>该 span 的评估</dt>
                        <dd>{(() => {
                          const mine = evals.filter(e => (e as unknown as { span_id?: string }).span_id === sel.spanId);
                          if (mine.length) return mine.map(e => `${e.evaluator}:${e.label}(${e.score.toFixed(2)})`).join(' · ');
                          return evals.length ? <span className="dim">该 span 无专属评分；本链路有 {evals.length} 条（见「评估」tab）</span> : <span className="dim">无</span>;
                        })()}</dd>
                        <dt>属性 JSON</dt>
                        <dd>
                          <pre className="mono" style={{ margin: 0, fontSize: 11, whiteSpace: 'pre-wrap', background: 'var(--surface-2)', padding: 8, borderRadius: 4 }}>
{JSON.stringify({ ...sel.attrs, span_id: sel.spanId, parent: sel.parentSpanId, service: sel.service, kind: sel.kind, duration_ms: sel.duration, status: sel.status }, null, 2)}
                          </pre>
                          <button className="btn btn-ghost" style={{ height: 24, marginTop: 4 }} onClick={() => { navigator.clipboard?.writeText(JSON.stringify(sel.attrs, null, 2)); toast('已复制属性'); }}>复制 JSON</button>
                        </dd>
                        {(d?.spans ?? []).filter(x => x.span_id === sel.spanId).map(x => (
                          <div key="io" style={{ display: 'contents' }}>
                            <dt>输入</dt><dd className="mono" style={{ whiteSpace: 'pre-wrap' }}>{(x as unknown as { input_preview?: string }).input_preview || '—'}</dd>
                            <dt>输出</dt><dd className="mono" style={{ whiteSpace: 'pre-wrap' }}>{(x as unknown as { output_preview?: string }).output_preview || '—'}</dd>
                            <dt>错误</dt><dd className="mono" style={{ color: 'var(--bad)' }}>{x.error_msg || '—'}</dd>
                          </div>
                        ))}
                      </dl>
                    </Card>
                  </div>
                )}
              </div>
              <aside className="legend-col">
                <div className="legend-head">服务<span className="spacer" />% 执行时间</div>
                {byService.map(x => (
                  <div className="legend-row" key={x.service}>
                    <span className="legend-dot" />
                    <span className="legend-name">{x.service}</span>
                    <span className="legend-pct">{x.pct.toFixed(1)}%</span>
                    <span className="legend-bar"><i style={{ width: x.pct + '%' }} /></span>
                  </div>
                ))}
                <div className="legend-foot">
                  自身耗时合计 {ms([...byService].reduce((a, b) => a + b.dur, 0))}<br />
                  点击左侧 span 查看详情
                </div>
              </aside>
            </div>
          )}
          {view === 'evals' && (
            <div className="pad">
              <Card title="评估结果" sub={`${evals.length} 条`}>
                {evals.length === 0 ? <Empty main="还没有评估" why="在质量页跑一次评估，或在 worker 覆盖窗口内等待" /> : (
                  <Table dense cols={[
                    { key: 'evaluator', label: '评估器' },
                    { key: 'label', label: '结论', render: r => <Pill state={Number(r.score) >= 0.8 ? 'ok' : Number(r.score) >= 0.5 ? 'warn' : 'bad'}>{String(r.label)}</Pill> },
                    { key: 'score', label: '得分', right: true, render: r => Number(r.score).toFixed(2) },
                    { key: 'reasoning', label: '理由' },
                  ]} rows={evals as unknown as Record<string, unknown>[]} />
                )}
              </Card>
            </div>
          )}
          {view === 'baseline' && (
            <div className="pad">
              <Card title="与健康链路对比" sub={(base as { note?: string })?.note ?? '同服务、同入口的健康基线窗口'}>
                {!base ? <Empty main="没有基线数据" why="该服务窗口内没有足够健康样本" /> : (() => {
                  const cur = (base as { current?: Record<string, number | string> }).current ?? {};
                  const hea = (base as { healthy?: Record<string, number | string> }).healthy ?? {};
                  const keys = ['duration_ms', 'span_count', 'error_count', 'input_tokens', 'output_tokens', 'cost_usd'];
                  return (
                    <table className="tbl">
                      <thead><tr><th>指标</th><th className="num">本次</th><th className="num">健康基线</th><th className="num">差值</th></tr></thead>
                      <tbody>
                        {keys.map(k => {
                          const a = Number(cur[k] ?? 0), b = Number(hea[k] ?? 0);
                          const d = b ? ((a - b) / b) * 100 : 0;
                          return (
                            <tr key={k}>
                              <td>{k}</td>
                              <td className="num">{k.endsWith('ms') ? ms(a) : nf(a)}</td>
                              <td className="num">{k.endsWith('ms') ? ms(b) : nf(b)}</td>
                              <td className="num" style={{ color: d > 0 ? 'var(--bad)' : d < 0 ? 'var(--ok)' : 'var(--t3)' }}>{b ? (d > 0 ? '+' : '') + d.toFixed(1) + '%' : '—'}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  );
                })()}
              </Card>
            </div>
          )}
          {view === 'span' && (
            <div className="pad">
              <Card title="Span 列表" sub={`${spans.length} 个 · 按开始时间`}>
                {spans.length === 0 ? <Empty main="没有 span" why="该链路可能已被清理" /> : (
                  <Table
                    initialSort={{ key: 'start', dir: 'asc' }}
                    cols={[
                      { key: 'name', label: 'span' },
                      { key: 'kind', label: '类型', render: r => <Pill state="plain">{(r as Span).kind}</Pill> },
                      { key: 'service', label: '服务' },
                      { key: 'duration', label: '耗时', right: true, sortable: true, render: r => ms((r as Span).duration) },
                      { key: 'self', label: '自身耗时', right: true, render: r => ms(selfTimeOf(r as Span)) },
                      { key: 'status', label: '状态', render: r => <Pill state={(r as Span).status === 'ok' ? 'ok' : 'bad'}>{(r as Span).status}</Pill> },
                      { key: 'start', label: '开始', sortable: true, render: r => ts((r as Span).start) },
                    ]}
                    rows={shown}
                    onRow={r => { setSel(r); setView('waterfall'); }}
                  />
                )}
              </Card>
            </div>
          )}
        </>
      )}
    </PageWrap>
  );
}
