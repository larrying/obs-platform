import { useEffect, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { apmApi, type ApmExceptionEvent } from '../data/apmApi';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, SkeletonRows, TitleRow } from '../ui';

export default function ApmExceptionDetailPage() {
  const { groupId = '' } = useParams();
  const [sp] = useSearchParams();
  const nav = useNavigate();
  const errorId = sp.get('errorId') || '';
  const timestamp = sp.get('timestamp') || '';
  const [event, setEvent] = useState<ApmExceptionEvent | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [neighbors, setNeighbors] = useState<{ prev_error_id?: string; prev_timestamp_ms?: number; next_error_id?: string; next_timestamp_ms?: number } | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr(''); setNeighbors(null);
    apmApi.exceptionGroup(groupId, errorId || undefined, timestamp || undefined)
      .then(ev => {
        if (!alive) return;
        setEvent(ev);
        apmApi.exceptionNeighbors(ev.error_id, ev.group_id, ev.timestamp_ms)
          .then(n => { if (alive) setNeighbors(n); })
          .catch(() => {});
      })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [groupId, errorId, timestamp, tick]);

  const goNeighbor = (id?: string, ts?: number) => {
    if (!id) return;
    const next = new URLSearchParams();
    next.set('errorId', id);
    if (ts) next.set('timestamp', String(ts));
    nav(`/apm/exceptions/${encodeURIComponent(groupId)}?${next.toString()}`);
  };

  return (
    <div className="page sg-page" data-testid="apm-exception-detail-page">
      <TitleRow
        title={<span className="sg-title">{event?.exception_type || '异常详情'}</span>}
        actions={<span className="row" style={{ gap: 8 }}>
          <button type="button" className="btn btn-ghost" onClick={() => nav('/apm/exceptions')}>返回列表</button>
          <button type="button" className="btn" disabled={!neighbors?.prev_error_id} onClick={() => goNeighbor(neighbors?.prev_error_id, neighbors?.prev_timestamp_ms)} data-testid="exception-prev">上一处</button>
          <button type="button" className="btn" disabled={!neighbors?.next_error_id} onClick={() => goNeighbor(neighbors?.next_error_id, neighbors?.next_timestamp_ms)} data-testid="exception-next">下一处</button>
        </span>}
      />
      <div className="pad fill" style={{ overflow: 'auto' }}>
        {loading ? <SkeletonRows n={8} /> : err ? (
          <ErrorState msg={err} onRetry={() => setTick(t => t + 1)} hint="GET /api/v1/apm/exceptions/groups/{groupId}" />
        ) : !event ? <Empty main="找不到异常" why="可能已过保留期或链接参数不正确" /> : (
          <>
            <Card title={event.exception_message} sub={`${event.service}${event.span_name ? ' / ' + event.span_name : ''} · ${new Date(event.timestamp_ms).toLocaleString('zh-CN', { hour12: false })}`}>
              <div className="row" style={{ gap: 8, marginBottom: 8, flexWrap: 'wrap' }}>
                <span className="pill plain">group {event.group_id}</span>
                <span className="pill plain">event {event.error_id}</span>
                {event.status ? <span className="pill plain">{event.status}</span> : null}
                <button type="button" className="btn btn-primary" data-testid="exception-open-trace"
                  onClick={() => nav(`/apm/traces/${encodeURIComponent(event.trace_id)}?spanId=${encodeURIComponent(event.span_id)}`)}>打开关联链路</button>
              </div>
              <pre className="mono" style={{ whiteSpace: 'pre-wrap', maxHeight: 260, overflow: 'auto' }} data-testid="exception-stacktrace">
                {event.stack_trace || '该异常没有堆栈信息'}
              </pre>
            </Card>
            <div style={{ height: 10 }} />
            {(event.events?.length ?? 0) > 0 && (
              <>
                <div data-testid="exception-events"><Card title="事件" sub={`${event.events?.length ?? 0} 条异常事件`}>
                  <table className="tbl dense">
                    <thead><tr><th>时间</th><th>名称</th><th>属性</th></tr></thead>
                    <tbody>
                      {(event.events ?? []).map((ev: Record<string, unknown>, i: number) => (
                        <tr key={i}>
                          <td className="mono">{ev.time_ms || ev.ts_ms ? new Date(Number(ev.time_ms ?? ev.ts_ms)).toLocaleString('zh-CN', { hour12: false }) : '—'}</td>
                          <td className="mono">{String(ev.name ?? '')}</td>
                          <td className="mono">{JSON.stringify(ev.attributes ?? ev.attrs ?? {})}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </Card></div>
                <div style={{ height: 10 }} />
              </>
            )}
            <Card title="属性" sub={`${Object.keys(event.attributes ?? {}).length} 个属性`}>
              <table className="tbl dense" data-testid="exception-attributes">
                <thead><tr><th>Key</th><th>Value</th></tr></thead>
                <tbody>
                  {Object.entries(event.attributes ?? {}).map(([k, v]) => (
                    <tr key={k}><td className="mono">{k}</td><td className="mono">{typeof v === 'string' ? v : JSON.stringify(v)}</td></tr>
                  ))}
                </tbody>
              </table>
            </Card>
            <div style={{ height: 10 }} />
            <div data-testid="exception-resource-attrs"><Card title="Resource attributes" sub="资源级属性（trace/span 归属与环境）">
              {(() => {
                const entries = Object.entries(event.attributes ?? {}).filter(([k]) => /^(resource\.|service\.|k8s\.|host\.|deployment\.)/.test(k));
                return entries.length ? (
                  <table className="tbl dense"><thead><tr><th>Key</th><th>Value</th></tr></thead><tbody>
                    {entries.map(([k, v]) => <tr key={k}><td className="mono">{k}</td><td className="mono">{typeof v === 'string' ? v : JSON.stringify(v)}</td></tr>)}
                  </tbody></table>
                ) : <div className="dim">该事件未上报 resource 级属性；span 属性见上方。</div>;
              })()}
            </Card></div>
          </>
        )}
      </div>
    </div>
  );
}
