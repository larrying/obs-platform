import { useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  Copy,
  Download,
  Grid2X2,
  List,
  Plus,
  RefreshCw,
  Search,
  Star,
  Trash2,
  TriangleAlert,
  Upload,
} from 'lucide-react';
import { isApiError } from '@obs/data';
import {
  cloneDashboard,
  createDashboard,
  deleteDashboard,
  listDashboards,
  setDashboardStar,
  type DashboardListQuery,
  type DashboardSummary,
} from '../data/dashboardsApi';
import { errText, useControlPermissions } from '../hooks';
import { EmptyBlock, FailureLine, Modal, toast } from '../ui';
import { DashboardImportModal } from '../components/dashboards/DashboardImportModal';
import { downloadDashboardJSON } from '../components/dashboards/download';

const RECENT_KEY = 'obs:dashboards:recent';
const VIEW_KEY = 'obs:dashboards:view';

interface RecentEntry {
  uid: string;
  title: string;
  at: number;
}

export default function Dashboards() {
  const nav = useNavigate();
  const permissions = useControlPermissions();
  const canWrite = permissions.can('dashboard:write');
  const canImport = permissions.can('dashboard:import');
  const canExport = permissions.can('dashboard:export');
  const [sp, setSp] = useSearchParams();
  const [qDraft, setQDraft] = useState(sp.get('q') ?? '');
  const [items, setItems] = useState<DashboardSummary[] | null>(null);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<{ status: number; message: string } | null>(null);
  const [tick, setTick] = useState(0);
  const [facets, setFacets] = useState<{
    tags: string[];
    datasources: string[];
    panelTypes: string[];
    creators: string[];
  }>({ tags: [], datasources: [], panelTypes: [], creators: [] });
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [view, setView] = useState<'list' | 'compact'>(() => {
    try { return localStorage.getItem(VIEW_KEY) === 'compact' ? 'compact' : 'list'; } catch { return 'list'; }
  });
  const [recent, setRecent] = useState<RecentEntry[]>(readRecent);
  const [importOpen, setImportOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const [createTitle, setCreateTitle] = useState('');
  const [createDesc, setCreateDesc] = useState('');
  const [createTags, setCreateTags] = useState('');
  const [createBusy, setCreateBusy] = useState(false);
  const [createError, setCreateError] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const scrollRef = useRef<HTMLDivElement>(null);

  const query = useMemo<DashboardListQuery>(() => ({
    q: sp.get('q') ?? '',
    tag: sp.get('tag') ?? '',
    starred: sp.get('starred') === '1',
    datasource_type: sp.get('datasource_type') ?? '',
    panel_type: sp.get('panel_type') ?? '',
    created_by: sp.get('created_by') ?? '',
    sort: sp.get('sort') ?? 'updated',
    order: sp.get('order') === 'asc' ? 'asc' : 'desc',
    limit: clamp(Number(sp.get('limit') ?? 50) || 50, 25, 100),
    offset: Math.max(0, Number(sp.get('offset') ?? 0) || 0),
  }), [sp]);

  useEffect(() => setQDraft(query.q ?? ''), [query.q]);

  useEffect(() => {
    const next = qDraft.trim();
    if (next === (query.q ?? '')) return;
    const timer = window.setTimeout(() => {
      setParam(sp, setSp, { q: next || null, offset: null });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [qDraft, query.q, sp, setSp]);

  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    setError(null);
    listDashboards(query, ctrl.signal)
      .then((res) => {
        if (!alive) return;
        setItems(res.items ?? []);
        setTotal(res.total ?? 0);
        setSelected(prev => new Set([...prev].filter(uid => res.items.some(item => item.uid === uid))));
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
  }, [
    query.q, query.tag, query.starred, query.datasource_type, query.panel_type,
    query.created_by, query.sort, query.order, query.limit, query.offset, tick,
  ]);

  useEffect(() => {
    if (!loading) {
      setSlow(false);
      return;
    }
    const timer = window.setTimeout(() => setSlow(true), 800);
    return () => window.clearTimeout(timer);
  }, [loading]);

  useEffect(() => {
    const ctrl = new AbortController();
    listDashboards({ limit: 100 }, ctrl.signal)
      .then((res) => {
        const tags = new Set<string>();
        const ds = new Set<string>();
        const panels = new Set<string>();
        const creators = new Set<string>();
        for (const item of res.items ?? []) {
          for (const tag of item.tags ?? []) tags.add(tag);
          for (const value of item.datasources ?? []) ds.add(value);
          for (const value of item.panel_types ?? []) panels.add(value);
          if (item.created_by) creators.add(item.created_by);
        }
        setFacets({
          tags: [...tags].sort(),
          datasources: [...ds].sort(),
          panelTypes: [...panels].sort(),
          creators: [...creators].sort(),
        });
      })
      .catch(() => { /* Filters still work with manually typed/current values. */ });
    return () => ctrl.abort();
  }, [tick]);

  const rows = items ?? [];
  const rowVirtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => view === 'compact' ? 32 : 38,
    overscan: 8,
  });

  const activeFilters = Boolean(
    query.q || query.tag || query.starred || query.datasource_type
      || query.panel_type || query.created_by,
  );
  const pageFrom = total ? query.offset! + 1 : 0;
  const pageTo = Math.min(total, query.offset! + rows.length);

  const runRowAction = async (action: () => Promise<void>) => {
    try {
      await action();
    } catch (err) {
      toast(errText(err));
    }
  };

  const openRow = (row: DashboardSummary, newTab = false) => {
    rememberRecent(row, setRecent);
    const href = `${window.location.pathname}${window.location.search}#/platform/dashboards/${encodeURIComponent(row.uid)}`;
    if (newTab) window.open(href, '_blank', 'noopener');
    else nav(`/platform/dashboards/${encodeURIComponent(row.uid)}`);
  };

  const toggleStar = (row: DashboardSummary) => {
    void runRowAction(async () => {
      const res = await setDashboardStar(row.uid, !row.starred);
      setItems(prev => (prev ?? []).map(item =>
        item.uid === row.uid ? { ...item, starred: res.starred } : item,
      ));
    });
  };

  const removeRow = (row: DashboardSummary) => {
    if (!window.confirm(`删除仪表盘「${row.title}」？此操作不可恢复。`)) return;
    void runRowAction(async () => {
      await deleteDashboard(row.uid);
      toast('已删除仪表盘');
      removeRecent(row.uid, setRecent);
      setTick(v => v + 1);
    });
  };

  const duplicateRow = (row: DashboardSummary) => {
    void runRowAction(async () => {
      const res = await cloneDashboard(row.uid);
      toast('已创建副本');
      nav(`/platform/dashboards/${encodeURIComponent(res.dashboard.uid)}`);
    });
  };

  const exportRow = (row: DashboardSummary) => {
    void runRowAction(async () => {
      const filename = await downloadDashboardJSON(row.uid, row.title);
      toast(`已导出 ${filename}`);
    });
  };

  const submitCreate = async () => {
    const title = createTitle.trim();
    if (!title) {
      setCreateError('请输入仪表盘标题');
      return;
    }
    setCreateBusy(true);
    setCreateError('');
    try {
      const res = await createDashboard({
        title,
        description: createDesc.trim(),
        tags: createTags.split(',').map(v => v.trim()).filter(Boolean),
        doc: {
          uid: `dash_${Date.now().toString(36)}`,
          title,
          description: createDesc.trim(),
          tags: createTags.split(',').map(v => v.trim()).filter(Boolean),
          schemaVersion: 42,
          editable: true,
          panels: [],
          templating: { list: [] },
        },
      });
      setCreateOpen(false);
      setCreateTitle('');
      setCreateDesc('');
      setCreateTags('');
      nav(`/platform/dashboards/${encodeURIComponent(res.dashboard.uid)}?edit=1`);
    } catch (err) {
      setCreateError(errText(err));
    } finally {
      setCreateBusy(false);
    }
  };

  const bulkDelete = async () => {
    if (!selected.size) return;
    if (!window.confirm(`删除选中的 ${selected.size} 个仪表盘？此操作不可恢复。`)) return;
    setBulkBusy(true);
    const ids = [...selected];
    const results = await Promise.allSettled(ids.map(uid => deleteDashboard(uid)));
    const failed = results.filter(result => result.status === 'rejected').length;
    setSelected(new Set());
    setBulkBusy(false);
    setTick(v => v + 1);
    toast(failed ? `已删除 ${ids.length - failed} 个，${failed} 个失败` : `已删除 ${ids.length} 个仪表盘`);
  };

  const bulkExport = async () => {
    const picked = rows.filter(row => selected.has(row.uid));
    if (!picked.length) return;
    setBulkBusy(true);
    let failed = 0;
    for (const row of picked) {
      try { await downloadDashboardJSON(row.uid, row.title); } catch { failed++; }
    }
    setBulkBusy(false);
    toast(failed ? `导出完成，${failed} 个失败` : `已导出 ${picked.length} 个仪表盘`);
  };

  const setViewMode = (mode: 'list' | 'compact') => {
    setView(mode);
    try { localStorage.setItem(VIEW_KEY, mode); } catch { /* ignore */ }
  };

  return (
    <div className="dash-browse-page" data-testid="dashboards-page">
      <header className="dash-browse-head">
        <div>
          <span className="dash-browse-kicker">平台</span>
          <h1>仪表盘</h1>
        </div>
        <span className="dash-browse-count">
          {items ? `${pageFrom}–${pageTo} / ${total}` : loading ? '加载中…' : '0'}
        </span>
        <span className="spacer" />
        <button type="button" className="btn btn-ghost" onClick={() => setTick(v => v + 1)} disabled={loading}>
          <RefreshCw size={14} className={loading ? 'is-spinning' : ''} /> 刷新
        </button>
        <button type="button" className="btn" onClick={() => {
          setCreateError('');
          setCreateOpen(true);
        }} disabled={!canWrite} title={canWrite ? '新建仪表盘' : '缺少 dashboard:write 权限'}>
          <Plus size={14} /> 新建
        </button>
        <button
          type="button"
          className="btn btn-primary"
          data-testid="dashboards-import"
          onClick={() => setImportOpen(true)}
          disabled={!canImport}
          title={canImport ? '导入 Grafana JSON' : '缺少 dashboard:import 权限'}
        >
          <Upload size={14} /> 导入 JSON
        </button>
      </header>

      <section className="dash-browse-filters">
        <label className="dash-browse-search">
          <Search size={14} />
          <input
            data-testid="dashboards-search"
            value={qDraft}
            onChange={e => setQDraft(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape') {
                setQDraft('');
                setParam(sp, setSp, { q: null, offset: null });
              }
            }}
            placeholder="搜索标题、说明、标签或面板"
            aria-label="搜索仪表盘"
          />
        </label>
        <select
          value={query.tag}
          aria-label="标签筛选"
          onChange={e => setParam(sp, setSp, { tag: e.target.value || null, offset: null })}
        >
          <option value="">标签：全部</option>
          {mergeOptions(facets.tags, query.tag ?? '').map(value => <option value={value} key={value}>{value}</option>)}
        </select>
        <select
          value={query.datasource_type}
          aria-label="数据源类型筛选"
          onChange={e => setParam(sp, setSp, { datasource_type: e.target.value || null, offset: null })}
        >
          <option value="">数据源：全部</option>
          {mergeOptions(facets.datasources, query.datasource_type ?? '').map(value => <option value={value} key={value}>{value}</option>)}
        </select>
        <select
          value={query.panel_type}
          aria-label="面板类型筛选"
          onChange={e => setParam(sp, setSp, { panel_type: e.target.value || null, offset: null })}
        >
          <option value="">面板：全部</option>
          {mergeOptions(facets.panelTypes, query.panel_type ?? '').map(value => <option value={value} key={value}>{value}</option>)}
        </select>
        <select
          value={query.created_by}
          aria-label="创建人筛选"
          onChange={e => setParam(sp, setSp, { created_by: e.target.value || null, offset: null })}
        >
          <option value="">创建人：全部</option>
          {mergeOptions(facets.creators, query.created_by ?? '').map(value => <option value={value} key={value}>{value}</option>)}
        </select>
        <label className="dash-browse-check">
          <input
            type="checkbox"
            checked={query.starred}
            onChange={e => setParam(sp, setSp, { starred: e.target.checked ? '1' : null, offset: null })}
          />
          仅收藏
        </label>
        {activeFilters ? (
          <button type="button" className="btn btn-ghost btn-sm" onClick={clearDashboardFilters(sp, setSp)}>
            清除筛选
          </button>
        ) : null}
      </section>

      {recent.length ? (
        <section className="dash-recent" aria-label="最近访问">
          <span>最近访问</span>
          {recent.slice(0, 6).map(entry => (
            <button
              type="button"
              key={entry.uid}
              onClick={() => nav(`/platform/dashboards/${encodeURIComponent(entry.uid)}`)}
              title={`${entry.title} · ${new Date(entry.at).toLocaleString('zh-CN', { hour12: false })}`}
            >
              {entry.title}
            </button>
          ))}
          <button type="button" className="dash-recent-clear" onClick={() => {
            setRecent([]);
            try { localStorage.removeItem(RECENT_KEY); } catch { /* ignore */ }
          }}>
            清空
          </button>
        </section>
      ) : null}

      <div className="dash-browse-toolbar">
        <div className="dash-view-seg">
          <button type="button" className={view === 'list' ? 'on' : ''} onClick={() => setViewMode('list')} title="标准列表">
            <List size={14} />
          </button>
          <button type="button" className={view === 'compact' ? 'on' : ''} onClick={() => setViewMode('compact')} title="紧凑列表">
            <Grid2X2 size={13} />
          </button>
        </div>
        <span className="spacer" />
        <label className="dash-sort">
          排序
          <select
            value={`${query.sort}:${query.order}`}
            onChange={e => {
              const [sort, order] = e.target.value.split(':');
              setParam(sp, setSp, { sort, order, offset: null });
            }}
          >
            <option value="updated:desc">最近更新</option>
            <option value="updated:asc">最早更新</option>
            <option value="title:asc">名称 A–Z</option>
            <option value="title:desc">名称 Z–A</option>
            <option value="created:desc">最近创建</option>
            <option value="starred:desc">收藏优先</option>
          </select>
        </label>
      </div>

      <main className="dash-browse-content">
        {error ? (
          <FailureLine
            failure={error}
            subject="仪表盘列表查询"
            endpoint="GET /api/v1/platform/dashboards"
            onRetry={() => setTick(v => v + 1)}
            testId="dashboards-error"
          />
        ) : null}
        {!items && loading && slow ? <div className="dash-browse-skeleton" aria-label="加载仪表盘" /> : null}
        {items && rows.length === 0 && !error ? (
          <EmptyBlock
            title={activeFilters ? '没有匹配的仪表盘' : '还没有仪表盘'}
            desc={activeFilters ? '调整筛选条件，或清除筛选查看全部。' : '可以导入 Grafana 经典 JSON，或新建空白仪表盘。'}
            testId="dashboards-empty"
            action={activeFilters
              ? <button type="button" className="btn" onClick={clearDashboardFilters(sp, setSp)}>清除筛选</button>
              : <button type="button" className="btn btn-primary" disabled={!canImport} onClick={() => setImportOpen(true)}><Upload size={14} /> 导入 JSON</button>}
          />
        ) : null}
        {items && rows.length > 0 ? (
          <section className={'dash-browse-table ' + view} role="table" aria-label="仪表盘列表">
            <div className="dbv-head" role="row">
              <span className="dbv-check"><input
                type="checkbox"
                aria-label="选择当前页全部仪表盘"
                checked={rows.length > 0 && rows.every(row => selected.has(row.uid))}
                onChange={e => setSelected(e.target.checked ? new Set(rows.map(row => row.uid)) : new Set())}
              /></span>
              <span />
              <button type="button" className="dbv-sort-btn" onClick={() => toggleSort(sp, setSp, 'title')}>名称</button>
              <span>标签</span>
              <span>面板</span>
              <span>版本</span>
              <span>创建人</span>
              <button type="button" className="dbv-sort-btn" onClick={() => toggleSort(sp, setSp, 'updated')}>更新时间</button>
              <span />
            </div>
            <div ref={scrollRef} className="dbv-scroll">
              <div style={{ height: rowVirtualizer.getTotalSize(), position: 'relative' }}>
                {rowVirtualizer.getVirtualItems().map(virtual => {
                  const row = rows[virtual.index];
                  return (
                    <div
                      key={row.uid}
                      className={'dbv-row' + (selected.has(row.uid) ? ' selected' : '')}
                      role="row"
                      ref={rowVirtualizer.measureElement}
                      data-index={virtual.index}
                      data-testid={`dashboard-row-${row.uid}`}
                      style={{
                        position: 'absolute',
                        top: 0,
                        left: 0,
                        width: '100%',
                        transform: `translateY(${virtual.start}px)`,
                      }}
                      onDoubleClick={() => openRow(row)}
                    >
                      <span className="dbv-check">
                        <input
                          type="checkbox"
                          aria-label={`选择 ${row.title}`}
                          checked={selected.has(row.uid)}
                          onChange={e => {
                            const next = new Set(selected);
                            if (e.target.checked) next.add(row.uid); else next.delete(row.uid);
                            setSelected(next);
                          }}
                        />
                      </span>
                      <button
                        type="button"
                        className={'dbv-star' + (row.starred ? ' on' : '')}
                        title={row.starred ? '取消收藏' : '收藏'}
                        aria-label={row.starred ? `取消收藏 ${row.title}` : `收藏 ${row.title}`}
                        onClick={() => toggleStar(row)}
                      >
                        <Star size={14} fill={row.starred ? 'currentColor' : 'none'} />
                      </button>
                      <button
                        type="button"
                        className="dbv-main"
                        onClick={e => openRow(row, e.metaKey || e.ctrlKey)}
                        title={row.description || row.title}
                      >
                        <strong>{row.title}</strong>
                        {row.description ? <span>{row.description}</span> : null}
                        {row.warning_count ? (
                          <small className="dbv-warning" title={`${row.warning_count} 条导入警告`}>
                            <TriangleAlert size={11} /> {row.warning_count}
                          </small>
                        ) : null}
                      </button>
                      <div className="dbv-tags">
                        {(row.tags ?? []).slice(0, 2).map(tag => <span key={tag}>{tag}</span>)}
                        {(row.tags ?? []).length > 2 ? <span>+{row.tags.length - 2}</span> : null}
                      </div>
                      <span>{row.panel_count}</span>
                      <span>v{row.version}</span>
                      <span title={row.created_by}>{row.created_by || '—'}</span>
                      <time title={formatTime(row.updated_ms)}>{relativeTime(row.updated_ms)}</time>
                      <span className="dbv-actions">
                        <button type="button" title={canWrite ? '复制仪表盘' : '缺少 dashboard:write 权限'} disabled={!canWrite} onClick={() => duplicateRow(row)}><Copy size={13} /></button>
                        <button type="button" title={canExport ? '导出 Grafana JSON' : '缺少 dashboard:export 权限'} disabled={!canExport} onClick={() => exportRow(row)}><Download size={13} /></button>
                        <button type="button" title={canWrite ? '删除仪表盘' : '缺少 dashboard:write 权限'} disabled={!canWrite} onClick={() => removeRow(row)}><Trash2 size={13} /></button>
                      </span>
                    </div>
                  );
                })}
              </div>
            </div>
          </section>
        ) : null}
      </main>

      {items ? (
        <footer className="dash-browse-pager">
          <button
            type="button"
            disabled={(query.offset ?? 0) <= 0}
            onClick={() => setParam(sp, setSp, { offset: String(Math.max(0, (query.offset ?? 0) - query.limit!)) })}
          >
            上一页
          </button>
          <button
            type="button"
            disabled={(query.offset ?? 0) + query.limit! >= total}
            onClick={() => setParam(sp, setSp, { offset: String((query.offset ?? 0) + query.limit!) })}
          >
            下一页
          </button>
          <label>
            每页
            <select
              value={query.limit}
              onChange={e => setParam(sp, setSp, { limit: e.target.value, offset: null })}
            >
              {[25, 50, 100].map(n => <option value={n} key={n}>{n}</option>)}
            </select>
          </label>
          <span className="spacer" />
          <span>{pageFrom}–{pageTo} / {total}</span>
        </footer>
      ) : null}

      {selected.size ? (
        <div className="dash-bulkbar" role="toolbar" aria-label="批量操作">
          <strong>已选 {selected.size} 项</strong>
          <button type="button" onClick={() => setSelected(new Set())}>取消选择</button>
          <span className="spacer" />
          <button type="button" onClick={() => void bulkExport()} disabled={bulkBusy || !canExport} title={canExport ? '批量导出' : '缺少 dashboard:export 权限'}>
            <Download size={13} /> 批量导出
          </button>
          <button type="button" className="danger" onClick={() => void bulkDelete()} disabled={bulkBusy || !canWrite} title={canWrite ? '批量删除' : '缺少 dashboard:write 权限'}>
            <Trash2 size={13} /> 批量删除
          </button>
        </div>
      ) : null}

      {importOpen ? (
        <DashboardImportModal
          onClose={() => setImportOpen(false)}
          onImported={(uid) => {
            setImportOpen(false);
            nav(`/platform/dashboards/${encodeURIComponent(uid)}`);
          }}
        />
      ) : null}

      {createOpen ? (
        <Modal
          title="新建仪表盘"
          onClose={() => setCreateOpen(false)}
          footer={
            <>
              <button type="button" className="btn" onClick={() => setCreateOpen(false)}>取消</button>
              <button type="button" className="btn btn-primary" disabled={createBusy} onClick={() => void submitCreate()}>
                {createBusy ? '创建中…' : '创建并编辑'}
              </button>
            </>
          }
        >
          <label className="field">
            <span className="field-label"><span className="field-name">标题</span></span>
            <input className="input" value={createTitle} onChange={e => setCreateTitle(e.target.value)} autoFocus />
          </label>
          <label className="field">
            <span className="field-label"><span className="field-name">说明</span></span>
            <textarea className="input" value={createDesc} onChange={e => setCreateDesc(e.target.value)} />
          </label>
          <label className="field">
            <span className="field-label"><span className="field-name">标签</span><span className="field-hint">逗号分隔</span></span>
            <input className="input" value={createTags} onChange={e => setCreateTags(e.target.value)} />
          </label>
          {createError ? <div className="field-error">{createError}</div> : null}
        </Modal>
      ) : null}
    </div>
  );
}

function setParam(
  sp: URLSearchParams,
  setSp: ReturnType<typeof useSearchParams>[1],
  patch: Record<string, string | null>,
) {
  const next = new URLSearchParams(sp);
  for (const [key, value] of Object.entries(patch)) {
    if (value === null || value === '') next.delete(key);
    else next.set(key, value);
  }
  setSp(next, { replace: true });
}

function toggleSort(
  sp: URLSearchParams,
  setSp: ReturnType<typeof useSearchParams>[1],
  field: string,
) {
  const current = sp.get('sort') || 'updated';
  const currentOrder = sp.get('order') === 'asc' ? 'asc' : 'desc';
  setParam(sp, setSp, {
    sort: field,
    order: current === field && currentOrder === 'asc' ? 'desc' : 'asc',
    offset: null,
  });
}

function clearDashboardFilters(
  sp: URLSearchParams,
  setSp: ReturnType<typeof useSearchParams>[1],
) {
  return () => {
    const next = new URLSearchParams(sp);
    for (const key of ['q', 'tag', 'starred', 'datasource_type', 'panel_type', 'created_by', 'offset']) {
      next.delete(key);
    }
    setSp(next, { replace: true });
  };
}

function mergeOptions(values: string[], current: string): string[] {
  return [...new Set([...values, ...(current ? [current] : [])])].sort();
}

function readRecent(): RecentEntry[] {
  try {
    const raw = localStorage.getItem(RECENT_KEY);
    const data = raw ? JSON.parse(raw) : [];
    return Array.isArray(data)
      ? data.filter(item => item && typeof item.uid === 'string').slice(0, 12)
      : [];
  } catch { return []; }
}

function rememberRecent(
  row: DashboardSummary,
  setRecent: React.Dispatch<React.SetStateAction<RecentEntry[]>>,
) {
  setRecent(prev => {
    const next = [{ uid: row.uid, title: row.title, at: Date.now() }, ...prev.filter(item => item.uid !== row.uid)].slice(0, 12);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  });
}

function removeRecent(
  uid: string,
  setRecent: React.Dispatch<React.SetStateAction<RecentEntry[]>>,
) {
  setRecent(prev => {
    const next = prev.filter(item => item.uid !== uid);
    try { localStorage.setItem(RECENT_KEY, JSON.stringify(next)); } catch { /* ignore */ }
    return next;
  });
}

function relativeTime(ms: number): string {
  const diff = Math.max(0, Date.now() - ms);
  if (diff < 60_000) return '刚刚';
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  if (diff < 7 * 86_400_000) return `${Math.floor(diff / 86_400_000)} 天前`;
  return new Date(ms).toLocaleDateString('zh-CN');
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

