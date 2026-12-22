import { useCallback, useMemo, useState } from 'react';
import { AlertTriangle, Braces, RotateCcw, Table2 } from 'lucide-react';
import { Chart } from '../../ui';
import type { PromQuery, QuerySeries } from '../../data/metricPromApi';
import { formatMetricValue, seriesStats } from '../../data/metrics';
import type { MetricSeries } from '../../types';
import type { ResultCell } from './types';

const PALETTE = ['#5794f2', '#73bf69', '#f2cc0c', '#ff9830', '#f2495c', '#b877d9', '#8ab8ff', '#6edff6'];

export function ExploreResults({
  paneId,
  queries,
  cells,
  range,
  slow,
  onRetry,
  onInspect,
  onTimeRangeSelect,
}: {
  paneId: string;
  queries: PromQuery[];
  cells: Record<string, ResultCell>;
  range: { from: number; to: number };
  slow: boolean;
  onRetry: (query: PromQuery) => void;
  onInspect: (query: PromQuery) => void;
  onTimeRangeSelect: (from: number, to: number) => void;
}) {
  const visible = queries.filter(q => !q.disabled && !q.hide);
  if (!visible.length) {
    return (
      <div className="explore-results-empty" data-testid={`explore-results-${paneId}`}>
        <strong>还没有可显示的查询</strong>
        <span>添加查询并运行，或从左侧指标浏览器选择一个指标。</span>
      </div>
    );
  }
  return (
    <div className="explore-results" data-testid={`explore-results-${paneId}`}>
      {visible.map(query => (
        <ResultCard
          key={query.refId}
          query={query}
          cell={cells[query.refId]}
          range={range}
          slow={slow}
          onRetry={() => onRetry(query)}
          onInspect={() => onInspect(query)}
          onTimeRangeSelect={onTimeRangeSelect}
        />
      ))}
    </div>
  );
}

function ResultCard({
  query,
  cell,
  range,
  slow,
  onRetry,
  onInspect,
  onTimeRangeSelect,
}: {
  query: PromQuery;
  cell?: ResultCell;
  range: { from: number; to: number };
  slow: boolean;
  onRetry: () => void;
  onInspect: () => void;
  onTimeRangeSelect: (from: number, to: number) => void;
}) {
  const [view, setView] = useState<'chart' | 'table' | 'json'>('chart');
  const [hidden, setHidden] = useState<Set<string>>(() => new Set());
  const [solo, setSolo] = useState<string | null>(null);
  const [visibleSeries, setVisibleSeries] = useState(50);
  const result = cell?.last ?? cell?.current;
  const series = result?.series ?? [];
  const usingLastSuccess = Boolean(cell?.error && cell?.last);
  const graphSeries = useMemo<MetricSeries[]>(() => {
    return (result?.series ?? []).map((s, index) => ({
      name: s.name || seriesName(s, index),
      points: (s.points ?? []).map(([ts, value]) => ({ ts: Number(ts), value: Number(value) })),
      color: PALETTE[index % PALETTE.length],
      chart: 'line',
    }));
  }, [result]);
  const shown = graphSeries.filter(s => !hidden.has(s.name) && (!solo || solo === s.name));
  const selectRange = useCallback((from: number, to: number) => {
    if (to - from >= 1000) onTimeRangeSelect(from, to);
  }, [onTimeRangeSelect]);

  return (
    <section
      className={'explore-result-card' + (cell?.refreshing ? ' is-refreshing' : '')}
      data-testid={`explore-result-${query.refId}`}
    >
      <header className="explore-result-head">
        <span className="explore-result-ref">{query.refId}</span>
        <code title={query.expression || query.expr}>{query.expression || query.expr || '未填写表达式'}</code>
        <span className="explore-result-spacer" />
        {cell?.cancelled ? <span className="explore-state warn">已取消</span> : null}
        {usingLastSuccess ? (
          <span className="explore-state warn" title="本次刷新失败，图表保留上一次成功结果">结果来自上次成功运行</span>
        ) : null}
        {cell?.loading || cell?.refreshing ? (
          <span className="explore-state live">{cell.refreshing ? '刷新中' : '查询中'}</span>
        ) : null}
        {result && (
          <span className="explore-result-meta">
            {result.meta.seriesReturned} series · {stepText(result.meta.effectiveStepMs)} · {result.meta.durationMs} ms
          </span>
        )}
        <div className="explore-view-seg" role="group" aria-label="结果视图">
          <button type="button" className={view === 'chart' ? 'on' : ''} onClick={() => setView('chart')} title="图表"><span aria-hidden>∿</span></button>
          <button type="button" className={view === 'table' ? 'on' : ''} onClick={() => setView('table')} title="表格"><Table2 size={13} /></button>
          <button type="button" className={view === 'json' ? 'on' : ''} onClick={() => setView('json')} title="JSON"><Braces size={13} /></button>
        </div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={onInspect}>Inspect</button>
      </header>

      {cell?.error ? (
        <div className="explore-result-error" role="alert">
          <AlertTriangle size={14} />
          <span>
            {cell.error.status ? `HTTP ${cell.error.status} · ` : ''}{cell.error.message}
          </span>
          <button type="button" onClick={onRetry}><RotateCcw size={12} /> 重试</button>
        </div>
      ) : null}

      {!result && cell?.cancelled ? (
        <div className="explore-result-cancelled">
          <span>已取消，点击重试重新获取</span>
          <button type="button" onClick={onRetry}>重新运行</button>
        </div>
      ) : null}

      {!result && !cell?.cancelled ? (
        <div className={'explore-result-loading' + (cell?.loading && slow ? ' show' : '')}>
          {cell?.loading && slow ? '正在查询数据…' : ''}
        </div>
      ) : null}

      {result && result.state === 'empty' && series.length === 0 ? (
        <div className="explore-result-empty">
          <strong>查询成功，但当前时间窗没有返回数据</strong>
          <span>可以放宽时间范围、检查标签值，或确认指标仍在抓取。</span>
        </div>
      ) : null}

      {result && series.length > 0 && view === 'chart' ? (
        <>
          <div className="explore-chart-wrap">
            <Chart
              series={shown}
              height={280}
              range={range}
              valueFmt={formatMetricValue}
              onTimeRangeSelect={selectRange}
            />
            {result.meta.truncated ? (
              <span className="explore-truncated">结果超过 {result.meta.seriesLimit} series，已截断</span>
            ) : null}
          </div>
          <div className="explore-legend" data-testid={`explore-legend-${query.refId}`}>
            {graphSeries.map((s, index) => {
              const raw = series[index];
              const stats = seriesStats((raw?.points ?? []).map(([ts, value]) => [Number(ts), Number(value)] as [number, number]));
              const active = !hidden.has(s.name) && (!solo || solo === s.name);
              return (
                <div className={'explore-legend-row' + (active ? '' : ' is-hidden')} key={`${s.name}-${index}`}>
                  <button
                    type="button"
                    className="explore-legend-marker"
                    aria-label={hidden.has(s.name) ? `显示 ${s.name}` : `隐藏 ${s.name}`}
                    aria-pressed={!hidden.has(s.name)}
                    style={{ background: s.color }}
                    onClick={() => {
                      const next = new Set(hidden);
                      if (next.has(s.name)) next.delete(s.name);
                      else next.add(s.name);
                      setHidden(next);
                    }}
                  />
                  <button
                    type="button"
                    className="explore-legend-name"
                    title={solo === s.name ? '恢复全部系列' : `只看 ${s.name}`}
                    onClick={() => setSolo(v => v === s.name ? null : s.name)}
                  >
                    {s.name}
                  </button>
                  <span className="explore-legend-stats">
                    {stats ? `avg ${formatMetricValue(stats.avg)} · min ${formatMetricValue(stats.min)} · max ${formatMetricValue(stats.max)} · last ${formatMetricValue(stats.last)}` : '—'}
                  </span>
                </div>
              );
            })}
          </div>
        </>
      ) : null}

      {result && series.length > 0 && view === 'table' ? (
        <ResultTable series={series} visible={visibleSeries} onMore={() => setVisibleSeries(v => v + 50)} />
      ) : null}

      {result && view === 'json' ? (
        <pre className="explore-json-view">{JSON.stringify({ query, result }, null, 2)}</pre>
      ) : null}
    </section>
  );
}

function ResultTable({
  series,
  visible,
  onMore,
}: {
  series: QuerySeries[];
  visible: number;
  onMore: () => void;
}) {
  return (
    <div className="explore-data-table-wrap">
      <table className="tbl explore-data-table">
        <thead>
          <tr>
            <th>Series</th>
            <th>Labels</th>
            <th className="num">Last</th>
            <th className="num">Min</th>
            <th className="num">Max</th>
            <th className="num">Points</th>
          </tr>
        </thead>
        <tbody>
          {series.slice(0, visible).map((s, i) => {
            const stats = seriesStats(s.points.map(([ts, v]) => [Number(ts), Number(v)] as [number, number]));
            const labels = Object.entries(s.labels ?? {}).map(([k, v]) => `${k}=${v}`).join(', ');
            return (
              <tr key={`${s.name ?? ''}-${i}`}>
                <td title={s.name}>{s.name || `series ${i + 1}`}</td>
                <td className="mono" title={labels}>{labels || '—'}</td>
                <td className="num">{stats ? formatMetricValue(stats.last) : '—'}</td>
                <td className="num">{stats ? formatMetricValue(stats.min) : '—'}</td>
                <td className="num">{stats ? formatMetricValue(stats.max) : '—'}</td>
                <td className="num">{s.points?.length ?? 0}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      {series.length > visible ? (
        <button type="button" className="explore-load-more" onClick={onMore}>
          显示更多（{visible}/{series.length}）
        </button>
      ) : null}
    </div>
  );
}

function seriesName(s: QuerySeries, index: number): string {
  const labels = Object.entries(s.labels ?? {}).map(([k, v]) => `${k}=${v}`).join(', ');
  return labels ? `{${labels}}` : `series ${index + 1}`;
}

function stepText(ms?: number): string {
  if (!ms) return 'step —';
  if (ms % 3_600_000 === 0) return `step ${ms / 3_600_000}h`;
  if (ms % 60_000 === 0) return `step ${ms / 60_000}m`;
  return `step ${Math.round(ms / 1000)}s`;
}

