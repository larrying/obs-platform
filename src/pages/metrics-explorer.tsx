import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  BarChart3,
  Copy,
  Database,
  ExternalLink,
  FileSearch,
  Info,
  Play,
  RefreshCw,
  Save,
  Search,
  Square,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import { isApiError } from '@obs/data';
import {
  deleteMetricOverlay,
  fetchCatalog,
  fetchMetricMetadata,
  fetchMetricReferences,
  fetchMetricStats,
  inspectMetric,
  saveMetricOverlay,
  type CatalogCapabilities,
  type CatalogMetric,
  type CatalogPage,
  type MetricMetadata,
  type MetricReference,
  type PromQuery,
  type QueryResult,
  type QuerySeries,
} from '../data/metricPromApi';
import { createDashboard } from '../data/dashboardsApi';
import {
  addByLabel,
  addExactMatcher,
  defaultPromExpr,
  matcherSet,
  type ParsedMatcher,
} from '../lib/promQuery';
import { errText, useControlPermissions } from '../hooks';
import { Badge } from '@obs/ui';
import { Chart, toast } from '../ui';
import { formatMetricValue, seriesStats } from '../data/metrics';
import { metricMetadataCache } from '../lib/resourceCache';
import type { MetricSeries } from '../types';

interface MetricRow extends CatalogMetric {
  samples?: number;
  series?: number;
  last_received_ms?: number;
}

interface CatalogWithStats extends Omit<CatalogPage, 'metrics'> {
  metrics: MetricRow[];
}

export default function MetricsExplorer() {
  const { name } = useParams();
  const loc = useLocation();
  const inspectMode = /\/metrics\/[^/]+\/inspect\/?$/.test(loc.pathname);
  if (inspectMode && name) return <MetricInspectPage name={name} />;
  return <MetricSummaryPage detailName={name ?? ''} />;
}

function MetricSummaryPage({ detailName }: { detailName: string }) {
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const [draftQ, setDraftQ] = useState(sp.get('q') ?? '');
  const [draftType, setDraftType] = useState(sp.get('type') ?? '');
  const [draftUnit, setDraftUnit] = useState(sp.get('unit') ?? '');
  const [data, setData] = useState<CatalogWithStats | null>(null);
  const [loading, setLoading] = useState(true);
  const [slow, setSlow] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [error, setError] = useState<{ status: number; message: string } | null>(null);
  const [tick, setTick] = useState(0);
  const [view, setView] = useState<'table' | 'treemap'>('table');
  const ctrlRef = useRef<AbortController | null>(null);

  const appliedQ = sp.get('q') ?? '';
  const appliedType = sp.get('type') ?? '';
  const appliedUnit = sp.get('unit') ?? '';
  const sort = sp.get('sort') ?? 'name';
  const order = sp.get('order') === 'desc' ? 'desc' : 'asc';
  const limit = clamp(Number(sp.get('limit') ?? 50), 1, 100);
  const offset = Math.max(0, Number(sp.get('offset') ?? 0) || 0);

  useEffect(() => {
    const next = new URLSearchParams(sp);
    let changed = false;
    for (const key of [...next.keys()]) {
      if (!new Set(['q', 'type', 'unit', 'sort', 'order', 'limit', 'offset', 'win', 'from', 'to']).has(key)) {
        next.delete(key);
        changed = true;
      }
    }
    if (changed) {
      setSp(next, { replace: true });
      toast('链接包含无效参数，已移除');
    }
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    setDraftQ(appliedQ);
    setDraftType(appliedType);
    setDraftUnit(appliedUnit);
  }, [appliedQ, appliedType, appliedUnit]);

  useEffect(() => {
    const ctrl = new AbortController();
    ctrlRef.current?.abort();
    ctrlRef.current = ctrl;
    let alive = true;
    setLoading(true);
    setCancelled(false);
    setError(null);
    fetchCatalog({ q: appliedQ, type: appliedType, unit: appliedUnit, sort, order, limit, offset }, ctrl.signal)
      .then((page) => {
        if (!alive) return;
        setData(page as CatalogWithStats);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!alive || isAbort(err)) return;
        setError(isApiError(err)
          ? { status: err.status, message: err.message }
          : { status: 0, message: errText(err) });
        setLoading(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [appliedQ, appliedType, appliedUnit, sort, order, limit, offset, tick]);

  useEffect(() => {
    if (!loading) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), 800);
    return () => window.clearTimeout(timer);
  }, [loading]);

  const run = () => {
    if (loading) {
      ctrlRef.current?.abort();
      setLoading(false);
      setCancelled(true);
      return;
    }
    const next = new URLSearchParams(sp);
    setOrDelete(next, 'q', draftQ.trim());
    setOrDelete(next, 'type', draftType);
    setOrDelete(next, 'unit', draftUnit);
    next.delete('offset');
    setSp(next, { replace: true });
    setTick(v => v + 1);
  };

  const patchParam = (key: string, value: string, resetOffset = true) => {
    const next = new URLSearchParams(sp);
    setOrDelete(next, key, value);
    if (resetOffset) next.delete('offset');
    setSp(next, { replace: true });
  };

  const changeSort = (key: string) => {
    const next = new URLSearchParams(sp);
    next.set('sort', key);
    next.set('order', sort === key && order === 'asc' ? 'desc' : 'asc');
    next.delete('offset');
    setSp(next, { replace: true });
  };

  const openMetric = (metric: string, newTab = false) => {
    const qs = sp.toString();
    const href = `#/metrics/${encodeURIComponent(metric)}${qs ? `?${qs}` : ''}`;
    if (newTab) window.open(href, '_blank', 'noopener');
    else nav(`/metrics/${encodeURIComponent(metric)}${qs ? `?${qs}` : ''}`);
  };

  const closeDetail = () => {
    const next = new URLSearchParams(sp);
    const q = next.toString();
    nav(`/metrics${q ? `?${q}` : ''}`);
  };

  const rows = data?.metrics ?? [];
  const caps: CatalogCapabilities = data?.capabilities ?? {
    search: true, stats: false, temporality: false,
  };
  const hasStats = rows.some(row => typeof row.samples === 'number' || typeof row.series === 'number');
  const activeTreemap = view === 'treemap' && caps.stats && hasStats;
  const total = data?.total ?? 0;
  const pageFrom = total === 0 ? 0 : offset + 1;
  const pageTo = Math.min(total, offset + rows.length);

  return (
    <div className="metric-center" data-testid="metrics-page">
      <header className="metric-page-head">
        <div>
          <span className="metric-kicker">指标中心</span>
          <h1>Metrics</h1>
        </div>
        <span className="metric-source-chip">
          <Database size={13} /> {data?.source || 'prometheus'}
        </span>
        <span className="metric-capability-chip" title="目录搜索由服务端执行">
          Search {caps.search ? 'on' : 'off'}
        </span>
        <span
          className="metric-capability-chip"
          title={caps.stats ? '数据源提供 samples / series 统计' : '数据源不支持 samples / series 统计'}
        >
          Stats {caps.stats ? 'on' : 'off'}
        </span>
        <span className="spacer" />
        <span className="metric-page-note">
          平台只读数据源事实；展示覆盖层仅修改平台展示字段
        </span>
      </header>

      <section className="metric-querybar" aria-label="指标目录查询">
        <label className="metric-search">
          <Search size={14} aria-hidden />
          <input
            value={draftQ}
            onChange={e => setDraftQ(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Enter') run();
            }}
            placeholder="搜索指标名或说明"
            aria-label="搜索指标目录"
            data-testid="metrics-search"
          />
        </label>
        <select
          value={draftType}
          onChange={e => setDraftType(e.target.value)}
          aria-label="指标类型"
          data-testid="metrics-type"
        >
          <option value="">全部类型</option>
          <option value="counter">Counter</option>
          <option value="gauge">Gauge</option>
          <option value="histogram">Histogram</option>
          <option value="summary">Summary</option>
        </select>
        <select
          value={draftUnit}
          onChange={e => setDraftUnit(e.target.value)}
          aria-label="指标单位"
          data-testid="metrics-unit"
        >
          <option value="">全部单位</option>
          {(data?.units ?? []).map(unit => <option value={unit} key={unit}>{unit}</option>)}
          {draftUnit && !(data?.units ?? []).includes(draftUnit) ? <option value={draftUnit}>{draftUnit}</option> : null}
        </select>
        <button
          type="button"
          className={'metric-run-btn' + (loading ? ' is-cancel' : '')}
          onClick={run}
          data-testid="metrics-run"
        >
          {loading ? <Square size={12} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
          {loading ? 'Cancel' : 'Run'}
        </button>
        {appliedQ || appliedType || appliedUnit ? (
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              setDraftQ('');
              setDraftType('');
              setDraftUnit('');
              const next = new URLSearchParams(sp);
              next.delete('q');
              next.delete('type');
              next.delete('unit');
              next.delete('offset');
              setSp(next, { replace: true });
              setTick(v => v + 1);
            }}
          >
            清除已应用筛选
          </button>
        ) : null}
        <span className="spacer" />
        {draftQ.trim() !== appliedQ || draftType !== appliedType || draftUnit !== appliedUnit ? (
          <span className="metric-draft-flag">草稿未运行</span>
        ) : null}
        <span className="metric-paging-label">
          {total ? `${pageFrom}–${pageTo} / ${total}` : loading ? '加载中…' : '0 个指标'}
        </span>
      </section>

      <div className="metric-layout">
        <main className="metric-summary-pane">
          {error ? (
            <div className="metric-error-line" role="alert">
              <Info size={14} />
              <span>
                {error.status ? `HTTP ${error.status} · ` : ''}{error.message}
              </span>
              <button type="button" onClick={() => setTick(v => v + 1)}>重试</button>
            </div>
          ) : null}
          {cancelled ? (
            <div className="metric-cancelled-line" role="status">
              <Square size={12} />
              <span>已取消当前目录请求，点击 Run 重新获取。</span>
            </div>
          ) : null}

          <div className="metric-summary-toolbar">
            <span>Summary</span>
            {caps.stats && hasStats ? (
              <div className="metric-view-seg">
                <button type="button" className={!activeTreemap ? 'on' : ''} onClick={() => setView('table')}>
                  <Table2 size={13} /> 列表
                </button>
                <button type="button" className={activeTreemap ? 'on' : ''} onClick={() => setView('treemap')}>
                  <BarChart3 size={13} /> 占比
                </button>
              </div>
            ) : null}
            <span className="spacer" />
            {loading && data ? <RefreshCw size={13} className="is-spinning" aria-label="刷新中" /> : null}
            <span className="metric-sort-note" data-testid="metrics-sort-note"
              title={caps.stats ? '点击表头排序；排序和分页均由服务端执行' : 'Prometheus 不提供 samples / series 统计，排序自动回退为名称'}>
              {caps.stats ? '服务端分页 · 排序' : 'Prometheus 无 stats 统计，当前按名称排序'}
            </span>
          </div>

          {!data && loading && slow ? (
            <div className="metric-skeleton-list" aria-label="加载指标目录">
              {Array.from({ length: 8 }).map((_, i) => <span key={i} />)}
            </div>
          ) : null}

          {data && activeTreemap ? (
            <MetricTreemap rows={rows} onOpen={openMetric} />
          ) : null}

          {data && !activeTreemap ? (
            rows.length ? (
              <div className="metric-table-shell">
                <table className="metric-table" data-testid="metrics-table">
                  <thead>
                    <tr>
                      <SortableHead label="指标名" field="name" sort={sort} order={order} onSort={changeSort} />
                      <SortableHead label="类型" field="type" sort={sort} order={order} onSort={changeSort} />
                      <SortableHead label="单位" field="unit" sort={sort} order={order} onSort={changeSort} />
                      <SortableHead label="说明" field="help" sort={sort} order={order} onSort={changeSort} />
                      <th className="num" title="Prometheus 标准 API 不提供 samples 统计">Samples</th>
                      <th className="num" title="Prometheus 标准 API 不提供 timeseries 统计">Series</th>
                      <th title="Prometheus 标准 API 不提供 last received 统计">Last received</th>
                      <th aria-label="操作" />
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map(metric => (
                      <tr
                        key={metric.name}
                        className="clickable"
                        data-testid={`metric-row-${metric.name}`}
                        onClick={(event) => {
                          openMetric(metric.name, event.metaKey || event.ctrlKey || event.button === 1);
                        }}
                      >
                        <td>
                          <button
                            type="button"
                            className="metric-name-link"
                            onClick={(event) => {
                              event.stopPropagation();
                              openMetric(metric.name, event.metaKey || event.ctrlKey);
                            }}
                          >
                            {metric.name}
                          </button>
                        </td>
                        <td><TypeBadge type={metric.type} /></td>
                        <td>{metric.unit || '—'}</td>
                        <td className="metric-help-cell" title={metric.help}>{metric.help || '—'}</td>
                        <td className="num" title={caps.stats ? undefined : '数据源不支持 samples 统计'}>
                          {caps.stats && metric.samples != null ? metric.samples.toLocaleString('zh-CN') : '—'}
                        </td>
                        <td className="num" title={caps.stats ? undefined : '数据源不支持 timeseries 统计'}>
                          {caps.stats && metric.series != null ? metric.series.toLocaleString('zh-CN') : '—'}
                        </td>
                        <td title={caps.stats ? undefined : '数据源不支持 last received 统计'}>
                          {caps.stats && metric.last_received_ms ? new Date(metric.last_received_ms).toLocaleString('zh-CN', { hour12: false }) : '—'}
                        </td>
                        <td className="metric-row-open">
                          <span title="打开指标详情">→</span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <div className="metric-empty">
                <FileSearch size={28} />
                <strong>{appliedQ || appliedType ? '没有匹配的指标' : '当前数据源没有指标'}</strong>
                <span>
                  {appliedQ || appliedType
                    ? '调整搜索词或类型后重新 Run。'
                    : '确认 Prometheus 元数据与指标抓取正常。'}
                </span>
              </div>
            )
          ) : null}

          {data ? (
            <footer className="metric-pagination">
              <div>
                <button
                  type="button"
                  disabled={offset <= 0}
                  onClick={() => patchParam('offset', String(Math.max(0, offset - limit)), false)}
                >
                  上一页
                </button>
                <button
                  type="button"
                  disabled={offset + limit >= total}
                  onClick={() => patchParam('offset', String(offset + limit), false)}
                >
                  下一页
                </button>
              </div>
              <label>
                每页
                <select
                  value={limit}
                  onChange={e => {
                    const next = new URLSearchParams(sp);
                    next.set('limit', e.target.value);
                    next.delete('offset');
                    setSp(next, { replace: true });
                  }}
                >
                  {[25, 50, 100].map(n => <option value={n} key={n}>{n}</option>)}
                </select>
              </label>
              <span className="spacer" />
              <span>{offset + 1}–{Math.min(total, offset + rows.length)} / {total}</span>
            </footer>
          ) : null}
        </main>

        {detailName ? (
          <MetricDetailDrawer
            name={detailName}
            listParams={sp}
            onClose={closeDetail}
          />
        ) : null}
      </div>
    </div>
  );
}

function SortableHead({
  label,
  field,
  sort,
  order,
  onSort,
}: {
  label: string;
  field: string;
  sort: string;
  order: 'asc' | 'desc';
  onSort: (field: string) => void;
}) {
  return (
    <th>
      <button
        type="button"
        className={'metric-sort-head' + (sort === field ? ' on' : '')}
        onClick={() => onSort(field)}
        aria-label={`${label} 排序`}
      >
        {label}
        {sort === field ? <span>{order === 'asc' ? '↑' : '↓'}</span> : null}
      </button>
    </th>
  );
}

function TypeBadge({ type }: { type: string }) {
  const t = (type || 'unknown').toLowerCase();
  return <Badge variant="muted" className={'metric-type metric-type-' + (t || 'unknown')}>{t || 'unknown'}</Badge>;
}

function MetricTreemap({ rows, onOpen }: { rows: MetricRow[]; onOpen: (name: string) => void }) {
  const weighted = rows
    .map(row => ({ ...row, weight: Number(row.samples ?? row.series ?? 0) }))
    .filter(row => row.weight > 0)
    .sort((a, b) => b.weight - a.weight);
  const total = weighted.reduce((sum, row) => sum + row.weight, 0);
  if (!weighted.length || total <= 0) {
    return <div className="metric-empty"><strong>没有可用的统计权重</strong></div>;
  }
  return (
    <div className="metric-treemap" role="list" aria-label="指标样本占比">
      {weighted.slice(0, 100).map(row => {
        const pct = row.weight / total;
        return (
          <button
            type="button"
            key={row.name}
            role="listitem"
            style={{ flexGrow: Math.max(1, pct * 100) }}
            onClick={() => onOpen(row.name)}
            title={`${row.name} · ${(pct * 100).toFixed(1)}% · ${row.weight}`}
          >
            <strong>{row.name}</strong>
            <span>{(pct * 100).toFixed(1)}%</span>
          </button>
        );
      })}
    </div>
  );
}

function formatCount(value?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return value.toLocaleString('zh-CN');
}

function formatTimestamp(value?: number): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return '—';
  return new Date(value).toLocaleString('zh-CN', { hour12: false });
}

function MetricDetailDrawer({
  name,
  listParams,
  onClose,
}: {
  name: string;
  listParams: URLSearchParams;
  onClose: () => void;
}) {
  const nav = useNavigate();
  const permissions = useControlPermissions();
  const canOverlay = permissions.can('metric_overlay:write');
  const [meta, setMeta] = useState<MetricMetadata | null>(null);
  const [stats, setStats] = useState<{
    supported: boolean;
    reason: string;
    samples?: number;
    series?: number;
    last_received_ms?: number;
    capabilities: CatalogCapabilities;
  } | null>(null);
  const [refs, setRefs] = useState<{ dashboards: MetricReference[]; alerts: Array<{ id: string; name: string; kind: string; enabled: boolean }>; truncated: boolean } | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [description, setDescription] = useState('');
  const [unit, setUnit] = useState('');
  const [alias, setAlias] = useState('');
  const [viz, setViz] = useState('');
  const [saving, setSaving] = useState(false);
  const [expandedLabels, setExpandedLabels] = useState<Set<string>>(() => new Set());

  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    setError('');
    Promise.all([
      fetchMetricMetadata(name, ctrl.signal),
      fetchMetricStats(name, ctrl.signal),
      fetchMetricReferences(name, ctrl.signal),
    ])
      .then(([m, s, r]) => {
        if (!alive) return;
        setMeta(m);
        setStats(s);
        setRefs(r);
        setDescription(m.overlay?.description ?? '');
        setUnit(m.overlay?.unit ?? '');
        setAlias(m.overlay?.alias ?? '');
        setViz(m.overlay?.preferred_visualization ?? '');
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!alive || isAbort(err)) return;
        setError(errText(err));
        setLoading(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [name, tick]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const exploreHref = (expr?: string) => buildExploreHref(
    name,
    expr ?? (meta ? defaultPromExpr(meta) : `avg(${name})`),
    listParams.get('win') || '6h',
  );

  const saveOverlay = async () => {
    if (saving) return;
    setSaving(true);
    try {
      await saveMetricOverlay(name, {
        description: description.trim() || undefined,
        unit: unit.trim() || undefined,
        alias: alias.trim() || undefined,
        preferred_visualization: viz.trim() || undefined,
      });
      metricMetadataCache.clear('metadata:');
      toast('指标显示覆盖层已保存');
      setTick(v => v + 1);
    } catch (err) {
      toast('保存失败：' + errText(err));
    } finally {
      setSaving(false);
    }
  };

  const removeOverlay = async () => {
    if (!meta?.overlay) return;
    setSaving(true);
    try {
      await deleteMetricOverlay(name);
      metricMetadataCache.clear('metadata:');
      toast('已删除显示覆盖层');
      setTick(v => v + 1);
    } catch (err) {
      toast('删除失败：' + errText(err));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="metric-drawer-layer" role="dialog" aria-modal="true" aria-label={`${name} 指标详情`}>
      <button type="button" className="metric-drawer-mask" aria-label="关闭指标详情" onClick={onClose} />
      <aside className="metric-detail-drawer" data-testid="metric-detail-drawer">
        <header className="metric-drawer-head">
          <div className="metric-drawer-title">
            <h2>{name}</h2>
            {meta ? <TypeBadge type={meta.type} /> : null}
            <span className="metric-source-chip">source metadata</span>
          </div>
          <button type="button" className="explore-icon-btn" onClick={onClose} aria-label="关闭指标详情">
            <X size={17} />
          </button>
        </header>

        {loading ? <div className="metric-drawer-loading">读取指标元数据…</div> : null}
        {error ? <div className="metric-error-line"><Info size={14} /><span>{error}</span><button type="button" onClick={() => setTick(v => v + 1)}>重试</button></div> : null}

        {meta ? (
          <div className="metric-drawer-body">
            <section className="metric-highlights" data-testid="metric-highlights">
              <div>
                <span>Samples</span>
                <strong data-testid="metric-highlight-samples" title={stats?.supported ? undefined : stats?.reason}>
                  {stats?.supported ? formatCount(stats.samples) : '—'}
                </strong>
                <small title={stats?.supported ? undefined : stats?.reason}>{stats?.supported ? 'source provided' : '数据源不支持'}</small>
              </div>
              <div>
                <span>Active series</span>
                <strong data-testid="metric-highlight-series" title={stats?.supported ? undefined : stats?.reason}>
                  {stats?.supported ? formatCount(stats.series) : '—'}
                </strong>
                <small title={stats?.supported ? undefined : stats?.reason}>{stats?.supported ? 'source provided' : '数据源不支持'}</small>
              </div>
              <div>
                <span>Last received</span>
                <strong data-testid="metric-highlight-last-received" title={stats?.supported ? undefined : stats?.reason}>
                  {stats?.supported ? formatTimestamp(stats.last_received_ms) : '—'}
                </strong>
                <small title={stats?.supported ? undefined : stats?.reason}>{stats?.supported ? 'source provided' : '数据源不支持'}</small>
              </div>
            </section>

            <section className="metric-detail-actions">
              <Link className="metric-primary-action" to={exploreHref()}>
                <ExternalLink size={14} /> 在 Explore 打开
              </Link>
              <Link
                className="btn"
                to={`/metrics/${encodeURIComponent(name)}/inspect?ref=metrics${listParams.get('win') ? `&win=${encodeURIComponent(listParams.get('win')!)}` : ''}`}
              >
                <FileSearch size={14} /> Inspect
              </Link>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  void navigator.clipboard?.writeText(window.location.href);
                  toast('已复制指标定位 URL');
                }}
              >
                <Copy size={14} /> 复制 URL
              </button>
            </section>

            <section className="metric-detail-section">
              <h3>Metadata</h3>
              <div className="metric-readonly-grid">
                <span>数据源类型</span><code>{meta.source.type || '未知'}</code>
                <span>数据源单位</span><code>{meta.source.unit || '—'}</code>
                <span>数据源说明</span><code>{meta.source.help || '—'}</code>
                <span>语义字段</span>
                <code>type / temporality / monotonicity 只读，不允许改数据源事实</code>
              </div>
            </section>

            <section className="metric-detail-section">
              <h3>平台显示覆盖层</h3>
              <div className="metric-overlay-form">
                <label>
                  <span>Description</span>
                  <textarea value={description} onChange={e => setDescription(e.target.value)} placeholder={meta.source.help || '补充业务含义'} />
                </label>
                <div>
                  <label>
                    <span>Unit</span>
                    <input value={unit} onChange={e => setUnit(e.target.value)} placeholder={meta.source.unit || '例如 percent'} />
                  </label>
                  <label>
                    <span>Alias</span>
                    <input value={alias} onChange={e => setAlias(e.target.value)} placeholder="短名称" />
                  </label>
                  <label>
                    <span>Preferred visualization</span>
                    <select value={viz} onChange={e => setViz(e.target.value)}>
                      <option value="">跟随查询</option>
                      <option value="timeseries">Timeseries</option>
                      <option value="stat">Stat</option>
                      <option value="table">Table</option>
                    </select>
                  </label>
                </div>
                <div className="metric-overlay-actions">
                  <button type="button" className="btn btn-primary" onClick={() => void saveOverlay()} disabled={saving || !canOverlay} title={canOverlay ? '保存覆盖层' : '缺少 metric_overlay:write 权限'}>
                    <Save size={13} /> 保存覆盖层
                  </button>
                  {meta.overlay ? (
                    <button type="button" className="btn btn-ghost" onClick={() => void removeOverlay()} disabled={saving || !canOverlay} title={canOverlay ? '删除覆盖层' : '缺少 metric_overlay:write 权限'}>
                      <Trash2 size={13} /> 删除覆盖层
                    </button>
                  ) : null}
                  <span>只影响本平台展示，不写回 Prometheus。</span>
                </div>
              </div>
            </section>

            <section className="metric-detail-section">
              <h3>引用</h3>
              {refs?.dashboards.length || refs?.alerts.length ? (
                <div className="metric-reference-list">
                  {refs.dashboards.map(ref => (
                    <button
                      type="button"
                      key={ref.uid}
                      onClick={() => nav(`/platform/dashboards/${encodeURIComponent(ref.uid)}${listParams.get('win') ? `?win=${encodeURIComponent(listParams.get('win')!)}` : ''}`)}
                    >
                      <strong>{ref.title}</strong><span>Dashboard · v{ref.version}</span>
                    </button>
                  ))}
                  {refs.alerts.map(ref => (
                    <span className="metric-reference-alert" key={ref.id}>
                      <strong>{ref.name}</strong><span>监控 · {ref.enabled ? 'enabled' : 'disabled'}</span>
                    </span>
                  ))}
                </div>
              ) : <div className="metric-muted">没有 Dashboard 或指标监控引用。</div>}
            </section>

            <section className="metric-detail-section" data-testid="metric-cardinality">
              <h3>基数观察（只读）</h3>
              <div className="metric-readonly-grid">
                <span>Label key 数</span><code>{meta.labels.length}</code>
                <span>属性值合计</span><code>{formatCount(meta.labels.reduce((sum, label) => sum + (label.value_count ?? label.values.length), 0))}</code>
                <span>高基数标签</span><code>{meta.labels.filter(label => (label.value_count ?? label.values.length) > 50).length}</code>
                <span>Series / Samples</span>
                <code>{stats?.supported ? `${formatCount(stats.series)} / ${formatCount(stats.samples)}` : '—（数据源不支持）'}</code>
              </div>
              <small className="metric-muted">只读观察：不提供 Volume Control 写入式缩减规则，高基数 label 最多展示前 100 个值。</small>
            </section>

            <section className="metric-detail-section">
              <h3>属性</h3>
              {meta.labels.length ? (
                <div className="metric-attributes">
                  {meta.labels.map(label => {
                    const total = label.value_count ?? label.values.length;
                    const expanded = expandedLabels.has(label.name);
                    const shown = expanded ? label.values : label.values.slice(0, 8);
                    return (
                      <div className="metric-attribute" key={label.name}>
                        <div className="metric-attribute-head">
                          <button
                            type="button"
                            onClick={() => nav(exploreHref(addByLabel(defaultPromExpr(meta), label.name)))}
                            title={`在 Explore 按 ${label.name} 分组`}
                          >
                            {label.name}
                          </button>
                          <span data-testid={`metric-label-count-${label.name}`}>
                            {total > label.values.length ? `显示前 ${label.values.length} / 共 ${total}` : `${total} 值`}
                          </span>
                          <small title="高基数标签默认最多读取 100 个值">只读基数观察</small>
                        </div>
                        <div className="metric-attribute-values">
                          {shown.map(value => (
                            <button
                              type="button"
                              key={value}
                              onClick={() => nav(exploreHref(addExactMatcher(defaultPromExpr(meta), label.name, value)))}
                              title={`${label.name}="${value}"`}
                            >
                              {value}
                            </button>
                          ))}
                          {label.values.length > 8 ? (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              onClick={() => setExpandedLabels(prev => {
                                const next = new Set(prev);
                                if (next.has(label.name)) next.delete(label.name);
                                else next.add(label.name);
                                return next;
                              })}
                            >
                              {expanded ? '收起' : `显示全部 ${label.values.length} 个`}
                            </button>
                          ) : null}
                        </div>
                      </div>
                    );
                  })}
                </div>
              ) : <div className="metric-muted">没有可列出的标签。</div>}
            </section>
          </div>
        ) : null}
      </aside>
    </div>
  );
}

function MetricInspectPage({ name }: { name: string }) {
  const nav = useNavigate();
  const permissions = useControlPermissions();
  const canCreateDashboard = permissions.can('dashboard:write');
  const [sp, setSp] = useSearchParams();
  const [meta, setMeta] = useState<MetricMetadata | null>(null);
  const [metaError, setMetaError] = useState('');
  const [initialInspect] = useState(() => readInspectState(sp));
  const [matchers, setMatchers] = useState<ParsedMatcher[]>(initialInspect.matchers);
  const [matcherLabel, setMatcherLabel] = useState('');
  const [matcherOp, setMatcherOp] = useState<ParsedMatcher['op']>('=');
  const [matcherValue, setMatcherValue] = useState('');
  const [draft, setDraft] = useState<InspectOptions>(initialInspect.options);
  const [applied, setApplied] = useState<InspectOptions>(initialInspect.options);
  const [raw, setRaw] = useState<QueryResult | null>(null);
  const [last, setLast] = useState<QueryResult | null>(null);
  const [loading, setLoading] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  const [error, setError] = useState('');
  const [range, setRange] = useState(initialInspect.range);
  const [urlWarning, setUrlWarning] = useState(initialInspect.warning);
  const ctrlRef = useRef<AbortController | null>(null);
  const generation = useRef(0);

  useEffect(() => {
    const ctrl = new AbortController();
    fetchMetricMetadata(name, ctrl.signal)
      .then(setMeta)
      .catch((err: unknown) => {
        if (!isAbort(err)) setMetaError(errText(err));
      });
    return () => ctrl.abort();
  }, [name]);

  const selector = useMemo(
    () => `${name}${matcherSet(matchers)}`,
    [name, matchers],
  );

  const runInspect = useCallback((
    timeRange = range,
    opts: InspectOptions = draft,
    activeMatchers: ParsedMatcher[] = matchers,
  ) => {
    ctrlRef.current?.abort();
    const ctrl = new AbortController();
    ctrlRef.current = ctrl;
    const gen = ++generation.current;
    setRange(timeRange);
    setLoading(true);
    setCancelled(false);
    setError('');
    setApplied({ ...opts });
    const expr = `${name}${matcherSet(activeMatchers)}`;
    const target: PromQuery = {
      refId: 'I',
      datasource: { type: 'prometheus', uid: 'prometheus' },
      expr,
      editorMode: 'builder',
      range: true,
    };
    inspectMetric({ target, from: timeRange.from, to: timeRange.to }, ctrl.signal)
      .then((res) => {
        if (generation.current !== gen) return;
        setRaw(res.result);
        setLast(res.result);
        setLoading(false);
        const next = new URLSearchParams(sp);
        next.set('from', String(timeRange.from));
        next.set('to', String(timeRange.to));
        next.set('matchers', JSON.stringify(activeMatchers));
        next.set('it', opts.timeFn);
        next.set('ib', opts.bucket);
        next.set('is', opts.spaceFn);
        setOrDelete(next, 'iby', opts.by.join(','));
        setSp(next, { replace: true });
      })
      .catch((err: unknown) => {
        if (generation.current !== gen || isAbort(err)) return;
        setError(errText(err));
        setLoading(false);
      });
  }, [draft, matchers, name, range, setSp, sp]);

  const cancelInspect = () => {
    generation.current++;
    ctrlRef.current?.abort();
    setLoading(false);
    setCancelled(true);
  };

  useEffect(() => () => {
    generation.current++;
    ctrlRef.current?.abort();
  }, []);

  const initialRan = useRef(false);
  useEffect(() => {
    if (initialRan.current || !meta) return;
    initialRan.current = true;
    runInspect(initialInspect.range, initialInspect.options, initialInspect.matchers);
  }, [meta]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const onPop = () => {
      const hash = window.location.hash;
      const query = hash.includes('?') ? hash.slice(hash.indexOf('?') + 1) : '';
      const next = readInspectState(new URLSearchParams(query));
      setMatchers(next.matchers);
      setDraft(next.options);
      setUrlWarning(next.warning);
      runInspect(next.range, next.options, next.matchers);
    };
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, [runInspect]);

  const computed = useMemo(() => {
    const source = raw ?? last;
    if (!source) return null;
    return computeInspectResult(source, applied);
  }, [raw, last, applied]);

  const equivalentPromQL = useMemo(() => {
    if (!meta) return selector;
    return compileInspectEquivalent(meta, matchers, applied);
  }, [meta, matchers, applied, selector]);

  const exploreHref = buildExploreHref(name, equivalentPromQL, '30m');
  const chartSeries: MetricSeries[] = (computed?.series ?? []).map((series, index) => ({
    name: series.name || `group ${index + 1}`,
    points: series.points.map(([ts, value]) => ({ ts: Number(ts), value: Number(value) })),
    color: INSPECT_PALETTE[index % INSPECT_PALETTE.length],
    axis: 'left',
  }));

  const addMatcher = () => {
    const label = matcherLabel.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(label)) return;
    setMatchers(prev => [...prev, { label, op: matcherOp, value: matcherValue.trim() }]);
    setMatcherValue('');
  };

  const addPanel = async () => {
    try {
      const res = await createDashboard({
        title: `${meta?.overlay?.alias || name} Inspect`,
        description: '由指标 Inspect 创建',
        tags: ['inspect', 'metrics'],
        doc: {
          schemaVersion: 42,
          editable: true,
          time: { from: 'now-30m', to: 'now' },
          templating: { list: [] },
          panels: [{
            id: 1,
            type: 'timeseries',
            title: meta?.overlay?.alias || name,
            gridPos: { x: 0, y: 0, w: 24, h: 10 },
            datasource: { type: 'prometheus', uid: 'prometheus' },
            targets: [{
              refId: 'A',
              datasource: { type: 'prometheus', uid: 'prometheus' },
              expr: equivalentPromQL,
              legendFormat: '',
              editorMode: 'builder',
              range: true,
            }],
            fieldConfig: { defaults: { unit: meta?.effective.unit || '' }, overrides: [] },
            options: {},
          }],
        },
      });
      nav(`/platform/dashboards/${encodeURIComponent(res.dashboard.uid)}?edit=1&editPanel=timeseries-1-0`);
    } catch (err) {
      toast('创建仪表盘失败：' + errText(err));
    }
  };

  return (
    <div className="metric-inspect-page" data-testid="metric-inspect-page">
      <header className="metric-page-head">
        <button type="button" className="btn btn-ghost" onClick={() => nav(`/metrics/${encodeURIComponent(name)}`)}>
          <ArrowLeft size={14} /> 指标详情
        </button>
        <div>
          <span className="metric-kicker">Metric Inspect</span>
          <h1>{name}</h1>
        </div>
        {meta ? <TypeBadge type={meta.type} /> : null}
        <span className="metric-source-chip">固定 30 分钟 · 最多 50 series</span>
        <span className="spacer" />
        <code className="metric-inspect-range" data-testid="metric-inspect-range">{formatRange(range)}</code>
      </header>

      {metaError ? <div className="metric-error-line"><Info size={14} /><span>{metaError}</span></div> : null}
      {urlWarning ? <div className="metric-cancelled-line" data-testid="metric-inspect-url-warning"><Info size={14} /><span>{urlWarning}</span></div> : null}

      <div className="metric-inspect-layout">
        <aside className="metric-inspect-options">
          <section>
            <h3>过滤条件</h3>
            <div className="metric-inspect-matchers">
              {matchers.map((matcher, index) => (
                <span key={`${matcher.label}-${matcher.op}-${matcher.value}-${index}`}>
                  <code>{matcher.label}{matcher.op}"{matcher.value}"</code>
                  <button
                    type="button"
                    aria-label={`移除 ${matcher.label}`}
                    onClick={() => setMatchers(prev => prev.filter((_, i) => i !== index))}
                  >
                    <X size={11} />
                  </button>
                </span>
              ))}
            </div>
            <div className="metric-inspect-add-matcher">
              <select value={matcherLabel} onChange={e => setMatcherLabel(e.target.value)} aria-label="过滤标签">
                <option value="">标签</option>
                {(meta?.labels ?? []).map(label => <option value={label.name} key={label.name}>{label.name}</option>)}
              </select>
              <select value={matcherOp} onChange={e => setMatcherOp(e.target.value as ParsedMatcher['op'])} aria-label="过滤操作符">
                {['=', '!=', '=~', '!~'].map(op => <option value={op} key={op}>{op}</option>)}
              </select>
              <input value={matcherValue} onChange={e => setMatcherValue(e.target.value)} placeholder="值" aria-label="过滤值" />
              <button type="button" onClick={addMatcher}>添加</button>
            </div>
          </section>

          <section>
            <h3>时间桶聚合</h3>
            <label>
              <span>函数</span>
              <select data-testid="metric-inspect-time-fn" value={draft.timeFn} onChange={e => setDraft(d => ({ ...d, timeFn: e.target.value as InspectOptions['timeFn'] }))}>
                {INSPECT_TIME_FNS.map(fn => <option value={fn} key={fn}>{fn}</option>)}
              </select>
            </label>
            <label>
              <span>桶大小</span>
              <select data-testid="metric-inspect-bucket" value={draft.bucket} onChange={e => setDraft(d => ({ ...d, bucket: e.target.value }))}>
                {INSPECT_BUCKETS.map(v => <option value={v} key={v}>{v}</option>)}
              </select>
            </label>
          </section>

          <section>
            <h3>空间聚合</h3>
            <label>
              <span>函数</span>
              <select data-testid="metric-inspect-space-fn" value={draft.spaceFn} onChange={e => setDraft(d => ({ ...d, spaceFn: e.target.value as InspectOptions['spaceFn'] }))}>
                {INSPECT_SPACE_FNS.map(fn => <option value={fn} key={fn}>{fn}</option>)}
              </select>
            </label>
            <label>
              <span>按标签</span>
              <select
                data-testid="metric-inspect-by"
                multiple
                size={Math.min(5, Math.max(2, meta?.labels.length ?? 2))}
                value={draft.by}
                onChange={e => setDraft(d => ({ ...d, by: Array.from(e.target.selectedOptions).map(o => o.value) }))}
              >
                {(meta?.labels ?? []).map(label => <option value={label.name} key={label.name}>{label.name}</option>)}
              </select>
            </label>
          </section>

          <button
            type="button"
            className={'metric-run-btn metric-inspect-run' + (loading ? ' is-cancel' : '')}
            onClick={() => loading ? cancelInspect() : runInspect()}
            data-testid="metric-inspect-run"
          >
            {loading ? <Square size={12} fill="currentColor" /> : <Play size={13} fill="currentColor" />}
            {loading ? 'Cancel' : 'Run'}
          </button>
          <div className="metric-inspect-applied">
            <span>Applied</span>
            <code data-testid="metric-inspect-applied">{applied.timeFn} · {applied.bucket} · {applied.spaceFn}{applied.by.length ? ` by ${applied.by.join(', ')}` : ''}</code>
          </div>
        </aside>

        <main className="metric-inspect-main">
          {error ? <div className="metric-error-line"><Info size={14} /><span>{error}</span><button type="button" onClick={() => runInspect()}>重试</button></div> : null}
          {cancelled ? <div className="metric-cancelled-line">已取消；上一次成功结果仍保留在下方。</div> : null}
          <section className="metric-inspect-card">
            <header>
              <div>
                <strong>Inspect</strong>
                <code title={selector}>{selector}</code>
              </div>
              <span className="spacer" />
              {computed ? <span>{computed.series.length} series · {computed.points} points</span> : null}
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
                void navigator.clipboard?.writeText(equivalentPromQL);
                toast('已复制 PromQL');
              }}><Copy size={12} /> PromQL</button>
            </header>
            {chartSeries.length ? (
              <Chart
                series={chartSeries}
                height={370}
                range={range}
                valueFmt={formatMetricValue}
              />
            ) : loading && raw == null ? (
              <div className="metric-inspect-placeholder">正在读取有界原始序列…</div>
            ) : (
              <div className="metric-inspect-placeholder">
                {raw?.state === 'empty' ? '当前过滤与时间窗没有数据。' : '点击 Run 查看分阶段聚合结果。'}
              </div>
            )}
            {computed?.series.length ? (
              <div className="metric-inspect-table">
                <table className="tbl">
                  <thead><tr><th>Series</th><th>Labels</th><th className="num">Last</th><th className="num">Avg</th><th className="num">Max</th></tr></thead>
                  <tbody>
                    {computed.series.slice(0, 50).map((series, index) => (
                      <tr key={`${series.name}-${index}`}>
                        <td>{series.name || `group ${index + 1}`}</td>
                        <td className="mono">{Object.entries(series.labels).map(([k, v]) => `${k}=${v}`).join(', ') || '—'}</td>
                        <td className="num">{lastValueText(series)}</td>
                        <td className="num">{seriesAvgText(series)}</td>
                        <td className="num">{seriesMaxText(series)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : null}
          </section>

          <section className="metric-inspect-explain">
            <div>
              <span>当前语义</span>
              <strong>
                {draft.timeFn} over {draft.bucket} buckets · {draft.spaceFn}
                {draft.by.length ? ` by ${draft.by.join(', ')}` : ''}
              </strong>
            </div>
            <div className="metric-inspect-promql">
              <span>等价 PromQL</span>
              <code>{equivalentPromQL}</code>
              <button type="button" onClick={() => {
                void navigator.clipboard?.writeText(equivalentPromQL);
                toast('已复制 PromQL');
              }}><Copy size={12} /></button>
            </div>
            <div className="metric-inspect-links">
              <Link className="btn btn-primary" to={exploreHref}><ExternalLink size={13} /> 在 Explore 打开</Link>
              <button type="button" className="btn" onClick={() => void addPanel()} disabled={!canCreateDashboard} title={canCreateDashboard ? '加到仪表盘' : '缺少 dashboard:write 权限'}><BarChart3 size={13} /> 加到仪表盘</button>
              <Link className="btn btn-ghost" to={`/metrics/${encodeURIComponent(name)}`}><ArrowLeft size={13} /> 指标详情</Link>
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}

const INSPECT_TIME_FNS = ['latest', 'sum', 'avg', 'min', 'max', 'count', 'rate'] as const;
const INSPECT_BUCKETS = ['30s', '1m', '5m'] as const;
const INSPECT_SPACE_FNS = ['avg', 'sum', 'min', 'max'] as const;

interface InspectOptions {
  timeFn: typeof INSPECT_TIME_FNS[number];
  bucket: string;
  spaceFn: typeof INSPECT_SPACE_FNS[number];
  by: string[];
}

function readInspectState(sp: URLSearchParams): {
  matchers: ParsedMatcher[];
  options: InspectOptions;
  range: { from: number; to: number };
  warning: string;
} {
  let warning = '';
  let matchers: ParsedMatcher[] = [];
  const rawMatchers = sp.get('matchers');
  if (rawMatchers) {
    try {
      const parsed: unknown = JSON.parse(rawMatchers);
      if (Array.isArray(parsed)) matchers = parsed.filter(isMatcher);
      else warning = 'Inspect 链接中的 matchers 无效，已忽略。';
    } catch {
      warning = 'Inspect 链接中的 matchers 无效，已忽略。';
    }
  }

  const fallbackRange = inspectRange();
  let range = fallbackRange;
  const rawFrom = sp.get('from');
  const rawTo = sp.get('to');
  if (rawFrom || rawTo) {
    const from = Number(rawFrom);
    const to = Number(rawTo);
    if (Number.isFinite(from) && Number.isFinite(to) && to > from && to - from <= 30 * 60_000) {
      range = { from, to };
    } else {
      warning = warning || 'Inspect 链接中的时间窗无效或超过 30 分钟，已回退默认 30 分钟。';
    }
  }

  const rawTime = sp.get('it');
  const rawBucket = sp.get('ib');
  const rawSpace = sp.get('is');
  const timeFn = rawTime && (INSPECT_TIME_FNS as readonly string[]).includes(rawTime)
    ? rawTime as InspectOptions['timeFn'] : 'avg';
  const bucket = rawBucket && (INSPECT_BUCKETS as readonly string[]).includes(rawBucket) ? rawBucket : '1m';
  const spaceFn = rawSpace && (INSPECT_SPACE_FNS as readonly string[]).includes(rawSpace)
    ? rawSpace as InspectOptions['spaceFn'] : 'avg';
  const by = (sp.get('iby') ?? '').split(',').map(v => v.trim()).filter(v => /^[A-Za-z_][A-Za-z0-9_]*$/.test(v));
  if ((rawTime && timeFn !== rawTime) || (rawBucket && bucket !== rawBucket) || (rawSpace && spaceFn !== rawSpace)) {
    warning = warning || 'Inspect 链接中的聚合选项无效，已回退默认值。';
  }
  return { matchers, options: { timeFn, bucket, spaceFn, by }, range, warning };
}

const INSPECT_PALETTE = ['#5794f2', '#73bf69', '#f2cc0c', '#ff9830', '#f2495c', '#b877d9', '#8ab8ff', '#6edff6'];

function computeInspectResult(result: QueryResult, opts: InspectOptions): { series: QuerySeries[]; points: number } {
  const bucketMs = durationMs(opts.bucket);
  const bucketed = result.series.map((series) => {
    const byBucket = new Map<number, [number, number][]>();
    for (const [rawTs, rawVal] of series.points) {
      const ts = Number(rawTs);
      const value = Number(rawVal);
      if (!Number.isFinite(ts) || !Number.isFinite(value)) continue;
      const bucket = Math.floor(ts / bucketMs) * bucketMs;
      const list = byBucket.get(bucket) ?? [];
      list.push([ts, value]);
      byBucket.set(bucket, list);
    }
    const points: [number, number][] = [];
    for (const [bucket, values] of [...byBucket.entries()].sort((a, b) => a[0] - b[0])) {
      const v = aggregateTime(values, opts.timeFn);
      if (v != null && Number.isFinite(v)) points.push([bucket, v]);
    }
    return { ...series, points };
  });

  if (!opts.by.length) {
    return {
      series: bucketed
        .filter(series => series.points.length)
        .map((series, index) => ({
          ...series,
          name: series.name || seriesDisplayName(series, index),
        })),
      points: bucketed.reduce((sum, series) => sum + series.points.length, 0),
    };
  }

  const groups = new Map<string, Map<number, number[]>>();
  const groupLabels = new Map<string, Record<string, string>>();
  for (const series of bucketed) {
    const labels: Record<string, string> = {};
    for (const label of opts.by) labels[label] = series.labels[label] || '';
    const key = JSON.stringify(opts.by.map(label => labels[label]));
    const map = groups.get(key) ?? new Map<number, number[]>();
    groupLabels.set(key, labels);
    for (const [ts, value] of series.points) {
      const list = map.get(ts) ?? [];
      list.push(value);
      map.set(ts, list);
    }
    groups.set(key, map);
  }
  const out: QuerySeries[] = [];
  for (const [key, map] of groups) {
    const points: [number, number][] = [];
    for (const [ts, values] of [...map.entries()].sort((a, b) => a[0] - b[0])) {
      const v = aggregateSpace(values, opts.spaceFn);
      if (v != null && Number.isFinite(v)) points.push([ts, v]);
    }
    if (points.length) {
      const labels = groupLabels.get(key) ?? {};
      const suffix = opts.by.map(label => `${label}=${labels[label] || '（未设置）'}`).join(', ');
      out.push({ name: suffix, labels, points });
    }
  }
  return { series: out, points: out.reduce((sum, series) => sum + series.points.length, 0) };
}

function aggregateTime(points: [number, number][], fn: InspectOptions['timeFn']): number | null {
  if (!points.length) return null;
  const values = points.map(p => p[1]);
  switch (fn) {
    case 'latest': return values[values.length - 1];
    case 'sum': return values.reduce((a, b) => a + b, 0);
    case 'avg': return values.reduce((a, b) => a + b, 0) / values.length;
    case 'min': return Math.min(...values);
    case 'max': return Math.max(...values);
    case 'count': return values.length;
    case 'rate': {
      if (points.length < 2) return null;
      const seconds = (points[points.length - 1][0] - points[0][0]) / 1000;
      if (seconds <= 0) return null;
      let delta = points[points.length - 1][1] - points[0][1];
      if (delta < 0) {
        for (let i = 1; i < points.length; i++) {
          if (points[i][1] >= points[i - 1][1]) delta += points[i][1] - points[i - 1][1];
        }
      }
      return delta / seconds;
    }
  }
}

function aggregateSpace(values: number[], fn: InspectOptions['spaceFn']): number | null {
  if (!values.length) return null;
  switch (fn) {
    case 'sum': return values.reduce((a, b) => a + b, 0);
    case 'avg': return values.reduce((a, b) => a + b, 0) / values.length;
    case 'min': return Math.min(...values);
    case 'max': return Math.max(...values);
  }
}

function compileInspectEquivalent(meta: MetricMetadata, matchers: ParsedMatcher[], opts: InspectOptions): string {
  const selector = `${meta.name}${matcherSet(matchers)}`;
  const inner = opts.timeFn === 'rate'
    ? `rate(${selector}[${opts.bucket}])`
    : opts.timeFn === 'latest'
      ? selector
      : `${opts.timeFn}_over_time(${selector}[${opts.bucket}])`;
  const byClause = opts.by.length ? ` by (${opts.by.join(', ')})` : '';
  if (meta.type === 'histogram' && opts.spaceFn !== 'sum') {
    const group = ['le', ...opts.by].join(', ');
    return `histogram_quantile(0.9, sum by (${group}) (rate(${meta.name}_bucket${matcherSet(matchers)}[${opts.bucket}])))`;
  }
  return `${opts.spaceFn}${byClause} (${inner})`;
}

function seriesDisplayName(series: QuerySeries, index: number): string {
  const labels = Object.entries(series.labels ?? {}).map(([k, v]) => `${k}=${v}`).join(', ');
  return labels ? `{${labels}}` : `series ${index + 1}`;
}

function lastValueText(series: QuerySeries): string {
  const v = series.points[series.points.length - 1]?.[1];
  return v == null ? '—' : formatMetricValue(Number(v));
}
function seriesAvgText(series: QuerySeries): string {
  const stats = seriesStats(series.points.map(([ts, v]) => [Number(ts), Number(v)] as [number, number]));
  return stats ? formatMetricValue(stats.avg) : '—';
}
function seriesMaxText(series: QuerySeries): string {
  const stats = seriesStats(series.points.map(([ts, v]) => [Number(ts), Number(v)] as [number, number]));
  return stats ? formatMetricValue(stats.max) : '—';
}

function inspectRange(): { from: number; to: number } {
  const to = Math.ceil(Date.now() / 60_000) * 60_000;
  return { from: to - 30 * 60_000, to };
}

function durationMs(raw: string): number {
  const m = /^(\d+)(ms|s|m|h)$/.exec(raw);
  if (!m) return 60_000;
  const n = Number(m[1]);
  return n * (m[2] === 'ms' ? 1 : m[2] === 's' ? 1000 : m[2] === 'm' ? 60_000 : 3_600_000);
}

function formatRange(range: { from: number; to: number }): string {
  const fmt = (ts: number) => new Date(ts).toLocaleTimeString('zh-CN', { hour12: false });
  return `${fmt(range.from)} → ${fmt(range.to)}`;
}

function buildExploreHref(metric: string, expr: string, win: string): string {
  const query: PromQuery = {
    refId: 'A',
    datasource: { type: 'prometheus', uid: 'prometheus' },
    expr,
    legendFormat: '',
    editorMode: 'builder',
    range: true,
  };
  const params = new URLSearchParams();
  params.set('queries', JSON.stringify([query]));
  params.set('win', win || '6h');
  return `/explore?${params.toString()}`;
}

function setOrDelete(params: URLSearchParams, key: string, value: string) {
  if (value) params.set(key, value);
  else params.delete(key);
}

function isMatcher(value: unknown): value is ParsedMatcher {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return typeof v.label === 'string' && typeof v.value === 'string'
    && (v.op === '=' || v.op === '!=' || v.op === '=~' || v.op === '!~');
}

function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

function clamp(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}
