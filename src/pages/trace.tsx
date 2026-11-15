import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { agentApi, type ATraceDetail } from '../data/agentApi';
import { Card, Empty, PageWrap, Pill, SkeletonRows, Table, TabRow, TagChip, TitleRow, Waterfall, ms, ts, tsFull } from '../ui';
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
  const nav = useNavigate();
  const [d, setD] = useState<ATraceDetail | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  const [view, setView] = useState('waterfall');
  const [sel, setSel] = useState<Span | null>(null);
  const [q, setQ] = useState('');
  const [onlyErr, setOnlyErr] = useState(false);


  useEffect(() => {
    let alive = true;
    setLoading(true); setErr(null);
    agentApi.trace(id).then(x => alive && setD(x)).catch(e => alive && setErr(String(e.message ?? e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [id]);

  const spans: Span[] = useMemo(() => (d?.spans ?? []).map(s => ({
    spanId: s.span_id, parentSpanId: s.parent_span_id,
    name: s.tool_name ? `${s.name} · ${s.tool_name}` : s.name,
    service: s.service,
    kind: (KIND_OK.includes(s.kind) ? s.kind : 'internal') as Span['kind'],
    start: s.start_ms, duration: s.duration_ms, status: s.status === 'error' ? 'error' : 'ok', source: 'obs',
    attrs: { model: s.model ?? '', tool: s.tool_name ?? '', tokens: `${s.input_tokens ?? 0}/${s.output_tokens ?? 0}`, cost: s.cost_usd ?? 0, ...(s.error_msg ? { error: s.error_msg } : {}) },
  })), [d]);

  const shown = spans.filter(s => (!q || s.name.toLowerCase().includes(q.toLowerCase()) || s.service.includes(q)) && (!onlyErr || s.status === 'error'));
  const selfTime = (sp: Span) => Math.max(0, sp.duration - spans.filter(c => c.parentSpanId === sp.spanId).reduce((a, c) => a + c.duration, 0));
  const total = spans.length ? Math.max(...spans.map(s => s.start + s.duration)) - spans[0].start : 0;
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
          {sm && <><TagChip k="agent" v={sm.agent || '—'} /><TagChip k="service" v={sm.service} /><TagChip k="span" v={String(sm.span_count)} /><TagChip k="开始" v={tsFull(sm.start_ms)} /></>}
        </div>
      </div>

      {err && <div className="pad"><Card title="加载失败"><span style={{ color: 'var(--bad)' }}>{err}</span></Card></div>}
      {loading && <div className="pad"><SkeletonRows n={8} /></div>}

      {!loading && !err && (
        <>
          <div className="Toolbar toolbar" style={{ gap: 8 }}>
        <input className="btn" style={{ width: 240, textAlign: 'left' }} placeholder="搜索 span 名称 / 服务" value={q} onChange={e => setQ(e.target.value)} />
        <button className={'btn' + (onlyErr ? ' btn-primary' : '')} onClick={() => setOnlyErr(v => !v)}>只看错误</button>
        <span className="dim" style={{ fontSize: 12 }}>{shown.length} / {spans.length} span</span>
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 12 }}>总耗时 {ms(total)}</span>
      </div>
      <TabRow tabs={[['waterfall', '瀑布'], ['list', 'Span 列表', spans.length]]} value={view} onChange={setView} />
          {view === 'waterfall' && (
            <div className="trace-split">
              <div className="trace-main">
                <div className="wf-wrap-head">
                  <span className="wf-head-name">span</span>
                  <div className="wf-head-ruler"><Ruler total={total} /></div>
                  <span className="wf-head-dur">{ms(total)}</span>
                </div>
                <Waterfall spans={shown} onSelect={setSel} bare />
                {sel && (
                  <div className="pad" style={{ borderTop: '1px solid var(--line)' }}>
                    <Card title={`span · ${sel.name}`} sub={`${sel.kind} · ${ms(sel.duration)}`} right={<button className="btn btn-ghost" onClick={() => setSel(null)}>收起</button>}>
                      <dl className="kv">
                        <dt>span_id</dt><dd className="mono">{sel.spanId}</dd>
                        <dt>父 span</dt><dd className="mono">{sel.parentSpanId || '—'}</dd>
                        <dt>服务</dt><dd>{sel.service}</dd>
                        <dt>类型</dt><dd>{sel.kind}</dd>
                        <dt>耗时</dt><dd>{ms(sel.duration)}</dd>
                        <dt>自身耗时</dt><dd>{ms(selfTime(sel))}</dd>
                        {Object.entries(sel.attrs).filter(([, v]) => v !== '' && v !== undefined).map(([k, v]) => (<div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd className="mono">{String(v)}</dd></div>))}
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
                <div className="legend-head">span<span className="spacer" />耗时</div>
                {spans.map(s => (
                  <div className="legend-row" key={s.spanId}>
                    <span className="legend-dot" />
                    <span className="legend-name">{s.name}</span>
                    <span className="legend-pct">{ms(s.duration)}</span>
                    <span className="legend-bar"><i style={{ width: `${(s.duration / Math.max(1, total)) * 100}%` }} /></span>
                  </div>
                ))}
              </aside>
            </div>
          )}
          {view === 'list' && (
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
                      { key: 'self', label: '自身耗时', right: true, render: r => ms(selfTime(r as Span)) },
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
