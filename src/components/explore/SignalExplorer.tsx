import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Database, RefreshCw, Search, Star } from 'lucide-react';
import type { CatalogMetric, MetricMetadata, PromQuery } from '../../data/metricPromApi';
import { fetchCatalog, fetchMetricMetadata, queryPrometheusBatch } from '../../data/metricPromApi';
import {
  addByLabel,
  addExactMatcher,
  defaultPromExpr,
  metricFromExpr,
} from '../../lib/promQuery';
import { metricCatalogCache, metricMetadataCache } from '../../lib/resourceCache';
import { errText } from '../../hooks';


function escapePromRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function fetchRemoteMetricNames(term: string): Promise<CatalogMetric[]> {
  const regex = escapePromRegex(term.trim());
  if (!regex) return [];
  const now = Date.now();
  const response = await queryPrometheusBatch({
    from: now - 5 * 60_000,
    to: now,
    maxDataPoints: 50,
    targets: [{
      refId: 'A',
      datasource: { type: 'prometheus', uid: 'prometheus' },
      expr: `count by (__name__) ({__name__=~".*${regex}.*"})`,
      range: true,
    }],
  });
  const result = response.results?.A;
  if (!result || result.state === 'error') return [];
  const names = new Map<string, CatalogMetric>();
  for (const series of result.series ?? []) {
    const name = series.labels?.__name__ || '';
    if (!name || names.has(name)) continue;
    names.set(name, { name, type: 'unknown', help: '来自 __name__ 远端搜索', unit: '' });
  }
  return [...names.values()];
}

const PAGE_SIZE = 50;

const RECENT_KEY = 'obs:explore:recent-metrics';
const FAVORITE_KEY = 'obs:explore:favorite-metrics';

function readMetricList(key: string): CatalogMetric[] {
  try {
    const raw = localStorage.getItem(key);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter(item => item && typeof item.name === 'string').slice(0, 8) : [];
  } catch { return []; }
}

function writeMetricList(key: string, value: CatalogMetric[]) {
  try { localStorage.setItem(key, JSON.stringify(value.slice(0, 8))); } catch { /* ignore */ }
}

export function SignalExplorer({
  query,
  generation,
  search,
  onSearchChange,
  onSelectMetric,
  onChangeExpr,
}: {
  query: PromQuery;
  generation: number;
  search?: string;
  onSearchChange?: (value: string) => void;
  onSelectMetric: (metric: CatalogMetric) => void;
  onChangeExpr: (expr: string) => void;
}) {
  const [q, setQ] = useState(search ?? '');
  const [debouncedQ, setDebouncedQ] = useState((search ?? '').trim());
  const [recent, setRecent] = useState<CatalogMetric[]>(() => readMetricList(RECENT_KEY));
  const [favorites, setFavorites] = useState<CatalogMetric[]>(() => readMetricList(FAVORITE_KEY));
  const [truncated, setTruncated] = useState(false);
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
  const loadMoreRef = useRef<() => Promise<void>>(async () => {});
  const pendingFocusIndex = useRef<number | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (search !== undefined && search !== q) setQ(search);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [search]);

  useEffect(() => {
    const timer = window.setTimeout(() => {
      setDebouncedQ(q.trim());
      onSearchChange?.(q);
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
        setTruncated(Boolean(page.truncated));
        setLoading(false);
        if (page.truncated && debouncedQ) {
          void fetchRemoteMetricNames(debouncedQ).then((extra) => {
            if (!alive || token !== requestToken.current || !extra.length) return;
            setMetrics(prev => {
              const seen = new Set(prev.map(m => m.name));
              const merged = [...prev, ...extra.filter(m => !seen.has(m.name))];
              setTotal(totalPrev => Math.max(totalPrev, merged.length));
              return merged;
            });
          }).catch(() => { /* best-effort fallback; catalog page remains usable */ });
        }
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
    pendingFocusIndex.current = offset;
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

  loadMoreRef.current = loadMore;
  useEffect(() => {
    const el = sentinelRef.current;
    if (!el || metrics.length >= total) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some(entry => entry.isIntersecting)) void loadMoreRef.current();
    }, { rootMargin: '120px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, [metrics.length, total, loading, debouncedQ, generation]);

  useEffect(() => {
    if (pendingFocusIndex.current == null || metrics.length <= pendingFocusIndex.current) return;
    const row = document.querySelector(`[data-testid="explore-metric-list"] [data-index="${pendingFocusIndex.current}"] .explore-metric-main`);
    (row as HTMLElement | null)?.focus();
    pendingFocusIndex.current = null;
  }, [metrics.length]);

  const activeMetric = metricFromExpr(query.expr);
  const rememberMetric = (metric: CatalogMetric, favorite = false) => {
    if (favorite) {
      const exists = favorites.some(item => item.name === metric.name);
      const next = exists ? favorites.filter(item => item.name !== metric.name) : [metric, ...favorites].slice(0, 8);
      setFavorites(next);
      writeMetricList(FAVORITE_KEY, next);
      return;
    }
    if (recent[0]?.name === metric.name) return;
    const next = [metric, ...recent.filter(item => item.name !== metric.name)].slice(0, 8);
    setRecent(next);
    writeMetricList(RECENT_KEY, next);
  };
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
    rememberMetric(metric);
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
          {loading ? '加载中…' : `已显示 ${metrics.length} / ${truncated ? '至少 ' : '共 '}${total}`}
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
      {recent.length || favorites.length ? (
        <div className="explore-quick-metrics" data-testid="signal-quick-metrics">
          {favorites.length ? (
            <div>
              <span>收藏</span>
              {favorites.map(metric => (
                <button type="button" key={`fav-${metric.name}`} onClick={() => useMetric(metric)} title={metric.help || metric.name}>
                  <Star size={10} fill="currentColor" /> {metric.name}
                </button>
              ))}
            </div>
          ) : null}
          {recent.length ? (
            <div>
              <span>最近</span>
              {recent.map(metric => (
                <button type="button" key={`recent-${metric.name}`} onClick={() => useMetric(metric)} title={metric.help || metric.name}>
                  {metric.name}
                </button>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
      {error ? (
        <div className="explore-side-error" role="alert">
          <span>{error}</span>
          <button type="button" onClick={() => setTick(v => v + 1)}>重试</button>
        </div>
      ) : null}
      <div className="explore-metrics" role="list" data-testid="explore-metric-list">
        {metrics.map((metric, index) => {
          const open = expanded === metric.name;
          const favorite = favorites.some(item => item.name === metric.name);
          return (
            <div className={'explore-metric' + (open ? ' open' : '')} key={metric.name} role="listitem" data-index={index}>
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
                <button
                  type="button"
                  className={'explore-metric-fav' + (favorite ? ' on' : '')}
                  title={favorite ? '取消收藏' : '收藏指标'}
                  aria-label={favorite ? `取消收藏 ${metric.name}` : `收藏 ${metric.name}`}
                  data-testid={`explore-fav-${metric.name}`}
                  onClick={() => rememberMetric(metric, true)}
                >
                  <Star size={12} fill={favorite ? 'currentColor' : 'none'} />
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
                        <span>{label.value_count && label.value_count > label.values.length ? `${label.values.length}/${label.value_count} 值` : `${label.values.length} 值`}</span>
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
                          {label.values.slice(0, 100).map(value => (
                            <button
                              type="button"
                              key={value}
                              onClick={() => onChangeExpr(addExactMatcher(query.expr, label.name, value))}
                              title={`${label.name}="${value}"`}
                            >
                              {value}
                            </button>
                          ))}
                          {(label.value_count ?? label.values.length) > label.values.length ? (
                            <span title="目录响应最多返回前 100 个值；继续输入标签 matcher 可精确筛选">
                              显示前 {label.values.length} / 共 {label.value_count}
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
        <>
          <div ref={sentinelRef} data-testid="signal-load-sentinel" aria-hidden />
          <button type="button" className="explore-load-more" onClick={loadMore} disabled={loading}>
            {loading ? '加载中…' : `加载更多（${metrics.length}/${total}）`}
          </button>
        </>
      ) : null}
    </section>
  );
}

function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

