// 服务详情 · 日志：真实日志（POST /api/v1/query signal=logs），按 service='<name>' 过滤。
// 之前这里读的是 data/mock 的假日志，页面看起来有内容、数字却对不上任何接口；
// 现在接口没数据就如实空着，并给一个可执行的出口（去日志探索翻这个服务）。
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { queryLogs, type LogRecord } from '../../data/logs';
import { Card, Empty, ErrorState, Pill, SkeletonRows, Table, ts, winToRange } from '../../ui';

/** 行数上限：服务页只需要「最近 N 条」建立直觉，翻全量去日志探索。 */
const ROW_LIMIT = 100;

function stepFor(spanMs: number): string {
  if (spanMs <= 3600_000) return '1m';
  if (spanMs <= 6 * 3600_000) return '5m';
  if (spanMs <= 24 * 3600_000) return '15m';
  return '1h';
}

function severityState(level: string): 'ok' | 'warn' | 'bad' | 'plain' {
  if (level === 'ERROR' || level === 'FATAL') return 'bad';
  if (level === 'WARN') return 'warn';
  if (level === 'INFO' || level === 'DEBUG') return 'ok';
  return 'plain';
}

export function ServiceLogsPanel({ name, win, goTab }: { name: string; win: string; goTab: (t: string) => void }) {
  const nav = useNavigate();
  const [rows, setRows] = useState<LogRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  // 日志过滤表达式与日志探索用同一套 DSL（service='x'），深链过去结果一致
  const dsl = useMemo(() => `service='${name.replace(/'/g, '')}'`, [name]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    const { from, to } = winToRange(win);
    queryLogs({ from, to, filter: dsl, groupBy: [], step: stepFor(to - from), limit: ROW_LIMIT, requestType: 'rows' })
      .then(r => {
        if (!alive) return;
        setRows(r.type === 'rows' ? r.rows : []);
        setError('');
      })
      .catch(e => { if (alive) setError(e instanceof Error ? e.message : String(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [win, dsl, tick]);

  if (error) return <ErrorState msg={error} onRetry={() => setTick(t => t + 1)} hint="日志取自 POST /api/v1/query（signal=logs）" />;
  if (loading) return <SkeletonRows n={6} />;

  return (
    <Card
      title="该服务的日志"
      sub={`${name} · ${win} · 最多 ${ROW_LIMIT} 条（真实日志，按 timestamp 倒序）`}
      right={<button className="lnk" onClick={() => nav('/logs?filter=' + encodeURIComponent(dsl))}>在日志探索里打开<span className="nx-ar">→</span></button>}
    >
      {rows.length === 0 ? (
        <Empty
          main="这个服务在当前日志源里没有日志"
          why={`查询条件 ${dsl} 在 ${win} 内没有命中。日志源里可能还没有这个服务的日志（链路与日志是两条上报通道）。`}
          action={<div className="row" style={{ gap: 8 }}>
            <button className="btn btn-primary" onClick={() => nav('/logs?filter=' + encodeURIComponent(dsl))}>去日志探索</button>
            <button className="btn" onClick={() => goTab('traces')}>改看链路</button>
          </div>}
        />
      ) : (
        <Table<LogRecord>
          dense
          logs
          rows={rows}
          rowTone={r => (r.severity === 'ERROR' ? 'bad' : r.severity === 'WARN' ? 'warn' : 'ok')}
          onRow={r => nav('/logs?filter=' + encodeURIComponent(dsl) + '&activeId=' + encodeURIComponent(r.id))}
          cols={[
            { key: 'timestamp_ms', label: '时间', render: r => <span className="mono">{ts(r.timestamp_ms)}</span> },
            { key: 'severity', label: '级别', render: r => <Pill state={severityState(r.severity)}>{r.severity}</Pill> },
            { key: 'body', label: '内容', render: r => <span className="clamp1 mono" style={{ maxWidth: 620 }}>{r.body}</span> },
            { key: 'trace_id', label: '链路', render: r => r.trace_id ? <span className="mono">…{r.trace_id.slice(-8)}</span> : <span className="dim">—</span> },
          ]}
        />
      )}
    </Card>
  );
}
