import { useMemo, useState } from 'react';
import { Braces, CircleAlert, Copy, Database, FileJson, Info, X } from 'lucide-react';
import { toast } from '../../ui';
import type { PromQuery } from '../../data/metricPromApi';
import { formatMetricValue, seriesStats } from '../../data/metrics';
import type { ResultCell } from './types';

type InspectorTab = 'data' | 'query' | 'stats' | 'json' | 'error';

export function QueryInspector({
  query,
  cell,
  from,
  to,
  onClose,
}: {
  query: PromQuery;
  cell?: ResultCell;
  from: number;
  to: number;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<InspectorTab>(cell?.error ? 'error' : 'data');
  const result = cell?.current ?? cell?.last;
  const tabs: Array<{ id: InspectorTab; label: string; icon: React.ReactNode }> = [
    { id: 'data', label: 'Data', icon: <Database size={13} /> },
    { id: 'query', label: 'Query', icon: <Info size={13} /> },
    { id: 'stats', label: 'Stats', icon: <FileJson size={13} /> },
    { id: 'json', label: 'JSON', icon: <Braces size={13} /> },
  ];
  if (cell?.error) tabs.push({ id: 'error', label: 'Error', icon: <CircleAlert size={13} /> });

  const scope = useMemo(() => ({
    refId: query.refId,
    datasource: query.datasource,
    expr: query.expr,
    from,
    to,
    interval: query.interval,
    intervalMs: query.intervalMs,
    maxDataPoints: query.maxDataPoints,
  }), [query, from, to]);

  return (
    <aside className="explore-inspector" data-testid="query-inspector" aria-label="Query Inspector">
      <header className="explore-inspector-head">
        <strong>Query Inspector</strong>
        <span className="explore-refid">{query.refId}</span>
        <button type="button" className="explore-icon-btn" onClick={onClose} aria-label="关闭 Query Inspector">
          <X size={16} />
        </button>
      </header>
      <nav className="explore-inspector-tabs" aria-label="Query Inspector 页签">
        {tabs.map(item => (
          <button
            type="button"
            key={item.id}
            className={tab === item.id ? 'on' : ''}
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
          >
            {item.icon}{item.label}
          </button>
        ))}
      </nav>
      <div className="explore-inspector-body">
        {tab === 'data' ? <DataTab cell={cell} /> : null}
        {tab === 'query' ? <QueryTab scope={scope} /> : null}
        {tab === 'stats' ? <StatsTab cell={cell} /> : null}
        {tab === 'json' ? (
          <JsonBlock value={{ query, request: cell?.request, error: cell?.error, result }} />
        ) : null}
        {tab === 'error' && cell?.error ? <ErrorTab error={cell.error} /> : null}
      </div>
    </aside>
  );
}

function DataTab({ cell }: { cell?: ResultCell }) {
  const result = cell?.current ?? cell?.last;
  if (!result) return <EmptyInspector text="还没有查询结果。" />;
  if (result.series.length === 0) return <EmptyInspector text="查询成功，但没有返回 series。" />;
  return (
    <div className="inspector-table-wrap">
      <table className="tbl inspector-table">
        <thead>
          <tr><th>Series</th><th className="num">Points</th><th className="num">Last</th><th className="num">Avg</th></tr>
        </thead>
        <tbody>
          {result.series.map((s, index) => {
            const stats = seriesStats(s.points.map(([ts, value]) => [Number(ts), Number(value)] as [number, number]));
            const labels = Object.entries(s.labels ?? {}).map(([k, v]) => `${k}=${v}`).join(', ');
            return (
              <tr key={`${s.name ?? ''}-${index}`}>
                <td>
                  <strong>{s.name || `series ${index + 1}`}</strong>
                  <span className="mono">{labels || '{}'}</span>
                </td>
                <td className="num">{s.points.length}</td>
                <td className="num">{stats ? formatMetricValue(stats.last) : '—'}</td>
                <td className="num">{stats ? formatMetricValue(stats.avg) : '—'}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function QueryTab({ scope }: { scope: Record<string, unknown> }) {
  return (
    <div className="inspector-section">
      <div className="inspector-kv">
        <span>Expression</span><code>{String(scope.expr || '—')}</code>
        <span>Time range</span><code>{new Date(Number(scope.from)).toLocaleString('zh-CN', { hour12: false })} → {new Date(Number(scope.to)).toLocaleString('zh-CN', { hour12: false })}</code>
        <span>Interval</span><code>{String(scope.interval || scope.intervalMs || 'auto')}</code>
        <span>Max data points</span><code>{String(scope.maxDataPoints ?? 500)}</code>
        <span>Datasource</span><code>{JSON.stringify(scope.datasource ?? { type: 'prometheus' })}</code>
      </div>
      <CopyButton text={String(scope.expr || '')} />
    </div>
  );
}

function StatsTab({ cell }: { cell?: ResultCell }) {
  const result = cell?.current ?? cell?.last;
  if (!result) return <EmptyInspector text="还没有可统计的结果。" />;
  return (
    <div className="inspector-section">
      <div className="inspector-stat-grid">
        <Stat label="Duration" value={`${result.meta.durationMs} ms`} />
        <Stat label="Effective step" value={stepText(result.meta.effectiveStepMs)} />
        <Stat label="Series returned" value={String(result.meta.seriesReturned)} />
        <Stat label="Series limit" value={String(result.meta.seriesLimit)} />
        <Stat label="Data points" value={String(result.meta.dataPoints)} />
        <Stat label="Truncated" value={result.meta.truncated ? 'true' : 'false'} />
        <Stat label="Deduped" value={result.meta.deduped ? 'true' : 'false'} />
        <Stat label="Source" value={result.meta.source || 'prometheus'} />
      </div>
      <div className="inspector-note">
        查询预算由服务端统一计算，耗时包含 Prometheus 往返和结果规范化。
      </div>
    </div>
  );
}

function ErrorTab({ error }: { error: NonNullable<ResultCell['error']> }) {
  const advice = error.status === 400
    ? '检查 PromQL 语法、指标名和标签 matcher；4xx 不会自动重试。'
    : error.status === 502
      ? 'Prometheus 返回上游错误，确认数据源健康后手动重试。'
      : error.status === 503
        ? 'Prometheus 数据源尚未配置，请先在部署配置中设置 OBS_PROM_URL。'
        : error.status === 504
          ? '查询超过预算，请缩小时间窗、增加 step 或减少标签基数。'
          : '可以手动重试；取消不是错误，也不会写入历史。';
  return (
    <div className="inspector-error">
      <CircleAlert size={18} />
      <strong>HTTP {error.status || 'network'}</strong>
      <p>{error.message}</p>
      <div className="inspector-note">{advice}</div>
    </div>
  );
}

function JsonBlock({ value }: { value: unknown }) {
  const text = JSON.stringify(value, null, 2);
  return (
    <div className="inspector-section">
      <CopyButton text={text} />
      <pre className="inspector-json">{text}</pre>
    </div>
  );
}

function CopyButton({ text }: { text: string }) {
  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm"
      disabled={!text}
      onClick={() => {
        void navigator.clipboard?.writeText(text);
        toast('已复制');
      }}
    >
      <Copy size={12} /> 复制
    </button>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="inspector-stat">
      <span>{label}</span>
      <strong>{value}</strong>
    </div>
  );
}

function EmptyInspector({ text }: { text: string }) {
  return <div className="inspector-empty">{text}</div>;
}

function stepText(ms?: number): string {
  if (!ms) return '—';
  if (ms % 3_600_000 === 0) return `${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `${ms / 60_000}m`;
  return `${Math.round(ms / 1000)}s`;
}

