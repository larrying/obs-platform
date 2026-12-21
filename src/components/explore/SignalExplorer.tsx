import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Database, RefreshCw, Search } from 'lucide-react';
import type { CatalogMetric, MetricMetadata, PromQuery } from '../../data/metricPromApi';
import { fetchCatalog, fetchMetricMetadata } from '../../data/metricPromApi';
import {
  addByLabel,
  addExactMatcher,
  defaultPromExpr,
  metricFromExpr,
} from '../../lib/promQuery';
import { metricCatalogCache, metricMetadataCache } from '../../lib/resourceCache';
import { errText } from '../../hooks';

const PAGE_SIZE = 50;

export function SignalExplorer({
  query,
  generation,
  onSelectMetric,
  onChangeExpr,
}: {
  query: PromQuery;
  generation: number;
  onSelectMetric: (metric: CatalogMetric) => void;
  onChangeExpr: (expr: string) => void;
}) {
  const [q, setQ] = useState('');
  const [debouncedQ, setDebouncedQ] = useState('');
  const [metrics, setMetrics] = useState<CatalogMetric[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [expanded, setExpanded] = useState('');
  const [expandedLabel, setExpandedLabel] = useState('');
  const [metadata, setMetadata] = useState<MetricMetadata | null>(null);
  const [metaLoading, setMetaLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const requestToken = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQ(q.trim());
      setExpanded('');
      setExpandedLabel('');
    }, 300);
    return () => window.clearTimeout(timer);
  }, [q]);

  useEffect(() => {
    let alive = true;
    const token = ++requestToken.current;
    setLoading(true);
    setError('');
    const key = `catalog:${generation}:${debouncedQ}:0:${PAGE_SIZE}`;
    metricCatalogCache.load(key, () => fetchCatalog({ q: debouncedQ, limit: PAGE_SIZE, offset: 0 }))
      .then((page) => {
        if (!alive || token !== requestToken.current) return;
        setMetrics(page.metrics ?? []);
        setTotal(page.total ?? page.metrics?.length ?? 0);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!alive || isAbort(err) || token !== requestToken.current) return;
        setError(errText(err));
        setLoading(false);
      });
    return () => { alive = false; };
  }, [debouncedQ, generation, tick]);

  const loadMore = async () => {
    if (loading || metrics.length >= total) return;
    const token = ++requestToken.current;
    const offset = metrics.length;
    setLoading(true);
    setError('');
    try {
      const page = await metricCatalogCache.load(
        `catalog:${generation}:${debouncedQ}:${offset}:${PAGE_SIZE}`,
        () => fetchCatalog({ q: debouncedQ, limit: PAGE_SIZE, offset }),
      );
      if (token !== requestToken.current) return;
      setMetrics(prev => {
        const seen = new Set(prev.map(m => m.name));
        return [...prev, ...(page.metrics ?? []).filter(m => !seen.has(m.name))];
      });
      setTotal(page.total ?? metrics.length + (page.metrics?.length ?? 0));
    } catch (err) {
      if (!isAbort(err)) setError(errText(err));
    } finally {
      if (token === requestToken.current) setLoading(false);
    }
  };

  const activeMetric = metricFromExpr(query.expr);
  const openMetric = (metric: CatalogMetric) => {
    const same = expanded === metric.name;
    setExpanded(same ? '' : metric.name);
    setExpandedLabel('');
    if (same) return;
    setMetaLoading(true);
    setMetadata(null);
    metricMetadataCache.load(
      `metadata:${metric.name}`,
      () => fetchMetricMetadata(metric.name),
    )
      .then((meta) => setMetadata(meta))
      .catch(() => setMetadata({
        name: metric.name, type: metric.type, help: metric.help, unit: metric.unit,
        labels: [],
        source: { type: metric.type, help: metric.help, unit: metric.unit },
        effective: { type: metric.type, help: metric.help, unit: metric.unit },
      }))
      .finally(() => setMetaLoading(false));
  };

  const useMetric = (metric: CatalogMetric) => {
    const expr = defaultPromExpr(metric);
    onSelectMetric(metric);
    onChangeExpr(expr);
    setExpanded(metric.name);
    setExpandedLabel('');
    if (expanded !== metric.name) {
      setMetaLoading(true);
      metricMetadataCache.load(
        `metadata:${metric.name}`,
        () => fetchMetricMetadata(metric.name),
      )
        .then(setMetadata)
        .catch(() => setMetadata(null))
        .finally(() => setMetaLoading(false));
    }
  };

  const labelCount = useMemo(
    () => metadata?.labels.reduce((n, l) => n + l.values.length, 0) ?? 0,
    [metadata],
  );

  return (
    <section className="explore-signal" data-testid="signal-explorer">
      <div className="explore-side-head">
        <span>数据源浏览器</span>
        <span className="explore-live" role="status" aria-live="polite">
          {loading ? '加载中…' : `已显示 ${metrics.length} / 共 ${total}`}
        </span>
      </div>
      <label className="explore-search">
        <Search size={14} aria-hidden />
        <input
          value={q}
          onChange={e => setQ(e.target.value)}
          placeholder="搜索指标名或说明"
          aria-label="搜索指标"
          data-testid="explore-metric-search"
        />
        {loading ? <RefreshCw size={13} className="is-spinning" aria-hidden /> : null}
      </label>
      {error ? (
        <div className="explore-side-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setTick(v => v + 1)}>重试</button>
        </div>
      ) : null}
      <div className="explore-metrics" role="list" data-testid="explore-metric-list">
        {metrics.map((metric) => {
          const open = expanded === metric.name;
          return (
            <div className={'explore-metric' + (open ? ' open' : '')} key={metric.name} role="listitem">
              <div className="explore-metric-row">
                <button
                  type="button"
                  className="explore-metric-expand"
                  aria-label={open ? `收起 ${metric.name}` : `展开 ${metric.name}`}
                  onClick={() => openMetric(metric)}
                >
                  {open ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                </button>
                <button
                  type="button"
                  className={'explore-metric-main' + (activeMetric === metric.name ? ' on' : '')}
                  onClick={() => useMetric(metric)}
                  title={metric.help || metric.name}
                  data-testid={`explore-metric-${metric.name}`}
                >
                  <Database size={12} aria-hidden />
                  <span className="explore-metric-name">{metric.name}</span>
                  <span className="explore-metric-type">{metric.type || 'unknown'}</span>
                  {metric.unit ? <span className="explore-metric-unit">{metric.unit}</span> : null}
                </button>
              </div>
              {open ? (
                <div className="explore-metric-detail">
                  {metric.help ? <p>{metric.help}</p> : null}
                  {metaLoading ? <div className="explore-muted">读取标签…</div> : null}
                  {!metaLoading && metadata?.labels.length === 0 ? (
                    <div className="explore-muted">该指标没有可浏览的标签</div>
                  ) : null}
                  {metadata?.labels.map(label => (
                    <div className="explore-label" key={label.name}>
                      <div className="explore-label-head">
                        <button
                          type="button"
                          onClick={() => onChangeExpr(addByLabel(query.expr, label.name))}
                          title={`按 ${label.name} 分组`}
                        >
                          {label.name}
                        </button>
                        <span>{label.values.length >= 50 ? '50+ 值' : `${label.values.length} 值`}</span>
                        <button
                          type="button"
                          className="explore-label-toggle"
                          onClick={() => setExpandedLabel(v => v === label.name ? '' : label.name)}
                        >
                          {expandedLabel === label.name ? '收起' : '展开'}
                        </button>
                      </div>
                      {expandedLabel === label.name ? (
                        <div className="explore-label-values">
                          {label.values.slice(0, 50).map(value => (
                            <button
                              type="button"
                              key={value}
                              onClick={() => onChangeExpr(addExactMatcher(query.expr, label.name, value))}
                              title={`${label.name}="${value}"`}
                            >
                              {value}
                            </button>
                          ))}
                          {label.values.length >= 50 ? (
                            <span title="目录响应只返回前 50 个值；继续输入标签 matcher 可精确筛选">
                              还有更多值
                            </span>
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  ))}
                  {!metaLoading && labelCount === 0 && metadata?.help ? (
                    <div className="explore-muted">说明：{metadata.help}</div>
                  ) : null}
                </div>
              ) : null}
            </div>
          );
        })}
        {!loading && metrics.length === 0 && !error ? (
          <div className="explore-side-empty">
            没有匹配「{debouncedQ}」的指标
          </div>
        ) : null}
      </div>
      {metrics.length < total ? (
        <button type="button" className="explore-load-more" onClick={loadMore} disabled={loading}>
          {loading ? '加载中…' : `加载更多（${metrics.length}/${total}）`}
        </button>
      ) : null}
    </section>
  );
}

function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

