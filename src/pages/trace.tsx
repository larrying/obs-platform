import { useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { ds } from '../data';
import { Card, PageWrap, Pill, Table, TitleRow, TabRow, Waterfall, TagChip, LevelText, ms, ts, tsFull } from '../ui';
import type { Span } from '../types';

function Ruler({ total }: { total: number }) {
  // 刻度由 nice() 动态决定段数
  // 刻度取整到 1/2/5×10^n，避免 0.00ms / 12ms 这种既丑又难读的标注
  const nice = (v: number) => {
    if (!(v > 0)) return 1;
    const mag = Math.pow(10, Math.floor(Math.log10(v)));
    const n = v / mag;
    return (n <= 1 ? 1 : n <= 2 ? 2 : n <= 5 ? 5 : 10) * mag;
  };
  const span = nice(total / 5);
  return (
    <div className="wf-ruler">
      {Array.from({ length: Math.floor(total / span) + 1 }).map((_, i) => (
        <span key={i} style={{ left: `${(i * span / total) * 100}%`, transform: i === 0 ? 'none' : 'translateX(-50%)' }}>
          {i * span}{i === Math.floor(total / span) ? ' ms' : ''}
        </span>
      ))}
    </div>
  );
}

export default function TracePage() {
  const { id = '' } = useParams();
  const nav = useNavigate();
  const trace = ds.traceById(id);
  const [view, setView] = useState('waterfall');
  const [sel, setSel] = useState<Span | null>(null);
  const [tab, setTab] = useState('info');

  // 右侧图例列：按服务汇总耗时占比（Datadog 的 Service / % Exec Time）
  const byService = useMemo(() => {
    const m = new Map<string, number>();
    trace.spans.forEach(s => m.set(s.service, (m.get(s.service) ?? 0) + s.duration));
    const total = [...m.values()].reduce((a, b) => a + b, 0) || 1;
    return [...m.entries()].map(([service, dur]) => ({ service, dur, pct: (dur / total) * 100 })).sort((a, b) => b.dur - a.dur);
  }, [trace]);
  const totalMs = Math.max(...trace.spans.map(s => s.start + s.duration)) - trace.spans[0].start;
  const logs = ds.logs({ service: trace.service, traceId: trace.traceId, n: 12, fromMin: 1440 });
  const fallbackLogs = logs.length ? logs : ds.logs({ service: trace.service, n: 6, fromMin: 1440 });

  return (
    <PageWrap>
      <TitleRow
        crumb={<span className="mono" style={{ fontSize: 12 }}>{trace.service} › {trace.spans[0]?.name} › {id.slice(0, 14)}…</span>}
        title={<span className="row" style={{ gap: 8 }}>
          <Pill state={trace.status === 'ok' ? 'ok' : 'bad'}>{trace.status}</Pill>
          <span style={{ fontSize: 15, fontVariantNumeric: 'tabular-nums' }}>{ms(trace.duration)}</span>
          <Pill state="plain">{trace.source === 'skywalking' ? 'SkyWalking' : trace.source === 'otel' ? 'OTel' : 'agentobs'}</Pill>
        </span>}
        actions={<><button className="btn" onClick={() => nav('/apps/' + trace.service)}>服务页 ↗</button><button className="btn btn-primary" onClick={() => navigator.clipboard?.writeText(location.href)}>复制链接</button></>}
      />
      <div className="pad" style={{ padding: '6px 16px', borderBottom: '1px solid var(--line)' }}>
        <div className="row" style={{ gap: 6, flexWrap: 'wrap' }}>
          <TagChip k="service" v={trace.service} />
          <TagChip k="span" v={String(trace.spans.length)} />
          <TagChip k="开始" v={tsFull(trace.start)} />
          {trace.reconstructed && <span title="该 trace_id 不在现有数据中，已按同服务重建" style={{ color: "var(--t3)", fontSize: 12 }}>重建</span>}
          <span className="spacer" />
          <span className="dim" style={{ fontSize: 12 }}>{fallbackLogs.length} 条日志</span>
        </div>
      </div>
      <TabRow tabs={[['waterfall', '瀑布'], ['list', 'Span 列表', trace.spans.length], ['flame', '火焰图'], ['map', '调用图']]} value={view} onChange={setView} />

      {view === 'waterfall' && (
        <div className="trace-split">
          <div className="trace-main">
            <div className="wf-wrap-head">
              <span className="wf-head-name">span</span>
              <div className="wf-head-ruler"><Ruler total={totalMs} /></div>
              <span className="wf-head-dur">{ms(totalMs)}</span>
            </div>
            <Waterfall spans={trace.spans} onSelect={setSel} bare />
            {sel && (
              <div className="pad" style={{ borderTop: '1px solid var(--line)' }}>
                <Card title={`span 详情 · ${sel.name}`} sub={`${sel.kind} · ${ms(sel.duration)}`} right={<button className="btn btn-ghost" onClick={() => setSel(null)}>收起</button>}>
                  <TabRow tabs={[['info', '概览'], ['attrs', '属性'], ['logs', `日志 ${logs.length}`], ['metrics', '指标']]} value={tab} onChange={setTab} />
                  {tab === 'info' && (
                    <dl className="kv">
                      <dt>span_id</dt><dd className="mono">{sel.spanId}</dd>
                      <dt>parent</dt><dd className="mono">{sel.parentSpanId || '—'}</dd>
                      <dt>service</dt><dd>{sel.service}</dd>
                      <dt>kind</dt><dd>{sel.kind}</dd>
                      <dt>耗时</dt><dd>{ms(sel.duration)}</dd>
                      <dt>状态</dt><dd>{sel.status}</dd>
                    </dl>
                  )}
                  {tab === 'attrs' && (
                    <dl className="kv">
                      {Object.entries(sel.attrs).map(([k, v]) => (<div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd className="mono">{String(v)}</dd></div>))}
                    </dl>
                  )}
                  {tab === 'logs' && (
                    <Table logs cols={[
                      { key: 'ts', label: '时间', render: r => ts(r.ts as number) },
                      { key: 'level', label: '级别', render: r => <LevelText level={r.level as 'INFO' | 'WARN' | 'ERROR'} /> },
                      { key: 'body', label: '内容' },
                    ]} rows={fallbackLogs} />
                  )}
                  {tab === 'metrics' && <div className="dim" style={{ padding: 12, fontSize: 12 }}>该 span 时刻的指标（M1 接 Prometheus 后填充）</div>}
                </Card>
              </div>
            )}
          </div>
          <aside className="legend-col">
            <div className="legend-head">服务<span className="spacer" />% 执行时间</div>
            {byService.map(s => (
              <div className="legend-row" key={s.service}>
                <span className="legend-dot" />
                <span className="legend-name">{s.service}</span>
                <span className="legend-pct">{s.pct.toFixed(1)}%</span>
                <span className="legend-bar"><i style={{ width: s.pct + '%' }} /></span>
              </div>
            ))}
            <div className="legend-foot" title="按 span 自身耗时汇总，不含子 span">占比按自身耗时</div>
          </aside>
        </div>
      )}

      {view === 'list' && (
        <div className="pad">
          <Card title="Span 列表" sub="按开始时间排序，点行看详情">
            <Table
              initialSort={{ key: 'start', dir: 'asc' }}
              cols={[
                { key: 'name', label: 'span' },
                { key: 'kind', label: 'kind', render: r => <Pill state="plain">{(r as Span).kind}</Pill> },
                { key: 'service', label: '服务' },
                { key: 'duration', label: '耗时', right: true, sortable: true, render: r => ms((r as Span).duration) },
                { key: 'status', label: '状态', render: r => <Pill state={(r as Span).status === 'ok' ? 'ok' : 'bad'}>{(r as Span).status}</Pill> },
                { key: 'start', label: '开始', sortable: true, render: r => ts((r as Span).start) },
              ]}
              rows={trace.spans}
              onRow={r => { setSel(r); setView('waterfall'); }}
            />
          </Card>
        </div>
      )}

      {(view === 'flame' || view === 'map') && (
        <div className="pad">
          <Card title={view === 'flame' ? '火焰图' : '调用图'} sub="M0 未实现（数据已具备，M1 补）">
            <div className="dim" style={{ padding: 20, fontSize: 13 }}>瀑布已覆盖排障主路径；这两种视图排到 M1 之后。</div>
          </Card>
        </div>
      )}
    </PageWrap>
  );
}
