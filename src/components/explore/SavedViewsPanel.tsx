import { useEffect, useState } from 'react';
import { Copy, Link2, Plus, RefreshCw, Save, Search, Star, Trash2 } from 'lucide-react';
import {
  cloneSavedView,
  createSavedView,
  deleteSavedView,
  listSavedViews,
  setSavedViewStar,
  updateSavedView,
  type PromQuery,
  type SavedView,
} from '../../data/metricPromApi';
import { errText, useControlPermissions } from '../../hooks';
import { toast } from '../../ui';

export function SavedViewsPanel({
  currentQueries,
  currentTime,
  activeViewId = '',
  onOpen,
}: {
  currentQueries: PromQuery[];
  currentTime: Record<string, unknown>;
  activeViewId?: string;
  onOpen: (view: SavedView) => void;
}) {
  const permissions = useControlPermissions();
  const canWrite = permissions.can('saved_view:write');
  const canShare = permissions.can('saved_view:share');
  const [tab, setTab] = useState<'mine' | 'shared'>('mine');
  const [q, setQ] = useState('');
  const [items, setItems] = useState<SavedView[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [tick, setTick] = useState(0);
  const [creating, setCreating] = useState(false);
  const [name, setName] = useState('');
  const [tags, setTags] = useState('');
  const [visibility, setVisibility] = useState<'private' | 'shared'>('private');
  const [saving, setSaving] = useState(false);
  const [openedId, setOpenedId] = useState(activeViewId);

  useEffect(() => {
    if (activeViewId) setOpenedId(activeViewId);
  }, [activeViewId]);

  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    const timer = window.setTimeout(() => {
      setLoading(true);
      setError('');
      listSavedViews({ source: 'metrics', scope: tab, q: q.trim(), limit: 100 }, ctrl.signal)
        .then((res) => {
          if (!alive) return;
          setItems(res.items ?? []);
          setLoading(false);
        })
        .catch((err: unknown) => {
          if (!alive || isAbort(err)) return;
          setError(errText(err));
          setLoading(false);
        });
    }, q.trim() ? 250 : 0);
    return () => {
      alive = false;
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [tab, q, tick]);

  const submit = async () => {
    if (!name.trim() || saving || !canWrite) return;
    setSaving(true);
    setError('');
    try {
      const view = await createSavedView({
        name: name.trim(),
        source: 'metrics',
        visibility: visibility === 'shared' && canShare ? 'shared' : 'private',
        query_payload: { queries: currentQueries },
        time_settings: currentTime,
        tags: tags.split(',').map(v => v.trim()).filter(Boolean),
      }).then(res => res.view);
      setItems(prev => [view, ...prev]);
      setCreating(false);
      setName('');
      setTags('');
      toast('Saved View 已保存');
    } catch (err) {
      setError(errText(err));
    } finally {
      setSaving(false);
    }
  };

  const update = async (view: SavedView) => {
    if (!canWrite) return;
    setSaving(true);
    setError('');
    try {
      const result = await updateSavedView(view.id, {
        name: view.name,
        source: view.source || 'metrics',
        visibility: view.visibility,
        query_payload: { ...view.query_payload, queries: currentQueries },
        time_settings: currentTime,
        tags: view.tags,
        version: view.version,
      });
      setItems(prev => prev.map(item => item.id === view.id ? result.view : item));
      setOpenedId(view.id);
      toast('Saved View 已更新');
    } catch (err) {
      setError(errText(err));
    } finally {
      setSaving(false);
    }
  };

  const copyLink = (view: SavedView) => {
    const params = new URLSearchParams();
    params.set('view', view.id);
    const time = currentTime as { win?: unknown; from?: unknown; to?: unknown };
    if (typeof time.win === 'string' && time.win) params.set('win', time.win);
    if (typeof time.from === 'number' && typeof time.to === 'number' && time.to > time.from) {
      params.delete('win');
      params.set('from', String(time.from));
      params.set('to', String(time.to));
    }
    const url = `${window.location.origin}${window.location.pathname}#/explore?${params.toString()}`;
    void navigator.clipboard?.writeText(url);
    toast('已复制 Saved View 链接');
  };

  return (
    <section className="explore-saved" data-testid="saved-views-panel">
      <div className="explore-side-head">
        <span>Saved Views</span>
        <button
          type="button"
          className="explore-mini-btn"
          onClick={() => setCreating(v => !v)}
          data-testid="saved-view-new"
          disabled={!canWrite}
          title={canWrite ? '新建 Saved View' : '缺少 saved_view:write 权限'}
        >
          <Plus size={12} /> 新建
        </button>
      </div>
      <div className="saved-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === 'mine'} className={tab === 'mine' ? 'on' : ''} onClick={() => setTab('mine')}>
          我创建的
        </button>
        <button type="button" role="tab" aria-selected={tab === 'shared'} className={tab === 'shared' ? 'on' : ''} onClick={() => setTab('shared')}>
          共享给我的
        </button>
      </div>
      {creating ? (
        <div className="saved-create">
          <input
            value={name}
            onChange={e => setName(e.target.value)}
            placeholder="视图名称"
            aria-label="Saved View 名称"
            data-testid="saved-view-name"
          />
          <input value={tags} onChange={e => setTags(e.target.value)} placeholder="标签，逗号分隔" />
          <select value={visibility} onChange={e => setVisibility(e.target.value as 'private' | 'shared')}>
            <option value="private">私有</option>
            <option value="shared" disabled={!canShare}>{canShare ? '共享' : '共享（需要 saved_view:share）'}</option>
          </select>
          <button type="button" className="explore-mini-btn" disabled={saving || !name.trim() || !canWrite} onClick={() => void submit()} data-testid="saved-view-submit">
            {saving ? '保存中…' : '保存当前查询'}
          </button>
        </div>
      ) : null}
      <label className="explore-search">
        <Search size={14} aria-hidden />
        <input value={q} onChange={e => setQ(e.target.value)} placeholder="搜索名称、标签或创建人" />
        {loading ? <RefreshCw size={13} className="is-spinning" /> : null}
      </label>
      {error ? <div className="explore-side-error"><span>{error}</span><button type="button" onClick={() => setTick(v => v + 1)}>重试</button></div> : null}
      <div className="saved-list">
        {items.map(view => (
          <article className="saved-card" key={view.id} data-testid={`saved-view-${view.id}`}>
            <button type="button" className="saved-card-main" onClick={() => {
              setOpenedId(view.id);
              onOpen(view);
            }}>
              <strong>{view.name}</strong>
              <span>{view.created_by} · v{view.version} · {new Date(view.updated_ms).toLocaleString('zh-CN', { hour12: false })}</span>
              {view.tags.length ? <small>{view.tags.map(tag => `#${tag}`).join(' ')}</small> : null}
              {openedId === view.id &&
                (JSON.stringify(view.query_payload?.queries ?? []) !== JSON.stringify(currentQueries) ||
                  JSON.stringify(view.time_settings ?? {}) !== JSON.stringify(currentTime)) ? (
                  <em className="saved-card-dirty">当前查询已偏离此视图</em>
                ) : null}
            </button>
            <div className="saved-card-actions">
              <button
                type="button"
                title="复制链接"
                data-testid={`saved-view-copy-${view.id}`}
                onClick={() => copyLink(view)}
              >
                <Link2 size={12} />
              </button>
              <button
                type="button"
                className={view.starred ? 'on' : ''}
                title={view.starred ? '取消收藏' : '收藏'}
                onClick={async () => {
                  const res = await setSavedViewStar(view.id, !view.starred);
                  setItems(prev => prev.map(v => v.id === view.id ? { ...v, starred: res.starred } : v));
                }}
              >
                <Star size={12} fill={view.starred ? 'currentColor' : 'none'} />
              </button>
              <button
                type="button"
                title="复制为自己的视图"
                disabled={!canWrite}
                onClick={async () => {
                  try {
                    const res = await cloneSavedView(view.id);
                    setItems(prev => [res.view, ...prev]);
                    toast('已复制为私有视图');
                  } catch (err) { toast('复制失败：' + errText(err)); }
                }}
              >
                <Copy size={12} />
              </button>
              {view.created_by === '' || view.created_by === 'local' ? null : null}
              {tab === 'mine' ? (
                <button
                  type="button"
                  title="用当前查询更新"
                  disabled={saving || !canWrite}
                  onClick={() => void update(view)}
                >
                  <Save size={12} />
                </button>
              ) : null}
              {tab === 'mine' ? (
                <button
                  type="button"
                  title={canWrite ? '删除' : '缺少 saved_view:write 权限'}
                  disabled={!canWrite}
                  onClick={async () => {
                    if (!window.confirm(`删除 Saved View「${view.name}」？`)) return;
                    try {
                      await deleteSavedView(view.id);
                      setItems(prev => prev.filter(v => v.id !== view.id));
                    } catch (err) { toast('删除失败：' + errText(err)); }
                  }}
                >
                  <Trash2 size={12} />
                </button>
              ) : null}
            </div>
          </article>
        ))}
        {!loading && !items.length && !error ? (
          <div className="explore-side-empty">还没有 Saved Views。</div>
        ) : null}
      </div>
    </section>
  );
}

function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

