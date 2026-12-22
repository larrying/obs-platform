import { useEffect, useMemo, useState } from 'react';
import {
  Clock,
  Copy,
  Link2,
  LayoutDashboard,
  Play,
  Save,
  Search,
  Star,
  Trash2,
} from 'lucide-react';
import type { HistoryRun } from './types';

const FILTER_KEY = 'obs:explore:history-filters';

export function HistoryPanel({
  entries,
  onRerun,
  onStar,
  onDelete,
  onCopyLink,
  onAddToDashboard,
  onSaveAsView,
  onComment,
  canAddToDashboard = true,
  canSaveAsView = true,
}: {
  entries: HistoryRun[];
  onRerun: (entry: HistoryRun) => void;
  onStar: (id: string, starred: boolean) => void;
  onDelete: (id: string) => void;
  onCopyLink: (entry: HistoryRun) => void;
  onAddToDashboard: (entry: HistoryRun) => void;
  onSaveAsView?: (entry: HistoryRun, name: string, visibility: 'private' | 'shared') => Promise<void> | void;
  onComment: (id: string, comment: string) => void;
  canAddToDashboard?: boolean;
  canSaveAsView?: boolean;
}) {
  const remembered = useMemo(readFilters, []);
  const [q, setQ] = useState(remembered.q);
  const [age, setAge] = useState(remembered.age);
  const [starred, setStarred] = useState(remembered.starred);
  const [sort, setSort] = useState(remembered.sort);
  const [remember, setRemember] = useState(true);
  const [limit, setLimit] = useState(20);
  const [savingId, setSavingId] = useState('');
  const [viewName, setViewName] = useState('');
  const [viewVisibility, setViewVisibility] = useState<'private' | 'shared'>('private');
  const [savingView, setSavingView] = useState(false);

  useEffect(() => {
    if (!remember) return;
    try { localStorage.setItem(FILTER_KEY, JSON.stringify({ q, age, starred, sort })); } catch { /* ignore */ }
  }, [remember, q, age, starred, sort]);

  const filtered = useMemo(() => {
    const now = Date.now();
    const ageMs = age === '1h' ? 3600_000 : age === '24h' ? 86400_000 : age === '7d' ? 7 * 86400_000 : 0;
    const needle = q.trim().toLowerCase();
    const out = entries.filter((entry) => {
      if (starred && !entry.starred) return false;
      if (ageMs && now - entry.ranAt > ageMs) return false;
      if (!needle) return true;
      return entry.queries.some(query =>
        `${query.expr} ${query.expression ?? ''} ${query.legendFormat ?? ''}`.toLowerCase().includes(needle),
      );
    });
    out.sort((a, b) => {
      if (sort === 'oldest') return a.ranAt - b.ranAt;
      if (sort === 'slowest') return b.durationMs - a.durationMs;
      return b.ranAt - a.ranAt;
    });
    return out;
  }, [entries, q, age, starred, sort]);

  const persist = (nextRemember: boolean) => {
    setRemember(nextRemember);
    if (!nextRemember) {
      try { localStorage.removeItem(FILTER_KEY); } catch { /* ignore */ }
      return;
    }
    try {
      localStorage.setItem(FILTER_KEY, JSON.stringify({ q, age, starred, sort }));
    } catch { /* ignore */ }
  };

  return (
    <section className="explore-history" data-testid="explore-history">
      <div className="explore-side-head">
        <span>查询历史</span>
        <small>{entries.length} 条</small>
      </div>
      <label className="explore-search">
        <Search size={14} aria-hidden />
        <input
          value={q}
          onChange={e => setQ(e.target.value)}
          placeholder="搜索 PromQL / 图例"
          aria-label="搜索查询历史"
        />
      </label>
      <div className="history-filters">
        <select value={age} onChange={e => setAge(e.target.value)} aria-label="历史时间范围">
          <option value="all">全部时间</option>
          <option value="1h">最近 1 小时</option>
          <option value="24h">最近 24 小时</option>
          <option value="7d">最近 7 天</option>
        </select>
        <select value={sort} onChange={e => setSort(e.target.value)} aria-label="历史排序">
          <option value="newest">最新优先</option>
          <option value="oldest">最早优先</option>
          <option value="slowest">最慢优先</option>
        </select>
        <label className="history-starred">
          <input type="checkbox" checked={starred} onChange={e => setStarred(e.target.checked)} />
          仅收藏
        </label>
      </div>
      <label className="history-remember">
        <input
          type="checkbox"
          checked={remember}
          onChange={e => persist(e.target.checked)}
        />
        记住筛选
      </label>
      <div className="history-list">
        {filtered.slice(0, limit).map(entry => (
          <article className="history-card" key={entry.id}>
            <header>
              <Clock size={12} />
              <time title={new Date(entry.ranAt).toLocaleString('zh-CN', { hour12: false })}>
                {relativeTime(entry.ranAt)}
              </time>
              <span>{entry.durationMs} ms</span>
              <span>{entry.seriesCount} series</span>
              <button
                type="button"
                className={'explore-icon-btn' + (entry.starred ? ' is-starred' : '')}
                title={entry.starred ? '取消收藏' : '收藏此运行'}
                aria-label={entry.starred ? '取消收藏' : '收藏此运行'}
                onClick={() => onStar(entry.id, !entry.starred)}
              >
                <Star size={13} fill={entry.starred ? 'currentColor' : 'none'} />
              </button>
            </header>
            <div className="history-query">
              {entry.queries.map(query => (
                <code key={query.refId} title={query.expr}>
                  {query.refId}: {query.expr || query.expression || '—'}
                </code>
              ))}
            </div>
            <input
              className="history-comment"
              value={entry.comment ?? ''}
              onChange={event => onComment(entry.id, event.target.value)}
              placeholder="添加备注"
              aria-label="查询历史备注"
            />
            <footer>
              <span>{new Date(entry.from).toLocaleString('zh-CN', { hour12: false })} → {new Date(entry.to).toLocaleTimeString('zh-CN', { hour12: false })}</span>
              <span className="spacer" />
              <button type="button" title="重新运行" onClick={() => onRerun(entry)}><Play size={12} /> 运行</button>
              <button type="button" title="复制查询" onClick={() => copyQueries(entry)}><Copy size={12} /></button>
              <button type="button" title="复制可复现链接" onClick={() => onCopyLink(entry)}><Link2 size={12} /></button>
              <button
                type="button"
                title={canAddToDashboard ? '加入仪表盘' : '缺少 dashboard:write 权限'}
                disabled={!canAddToDashboard}
                onClick={() => onAddToDashboard(entry)}
              >
                <LayoutDashboard size={12} />
              </button>
              <button
                type="button"
                title={canSaveAsView && onSaveAsView ? '保存为 Saved View' : '缺少 saved_view:write 权限'}
                disabled={!canSaveAsView || !onSaveAsView}
                onClick={() => {
                  setSavingId(entry.id);
                  setViewName(`历史查询 ${new Date(entry.ranAt).toLocaleString('zh-CN', { hour12: false })}`);
                  setViewVisibility('private');
                }}
              >
                <Save size={12} />
              </button>
              <button
                type="button"
                title={entry.starred ? '删除收藏记录' : '删除历史'}
                onClick={() => {
                  if (entry.starred && !window.confirm('删除收藏的查询历史？')) return;
                  onDelete(entry.id);
                }}
              >
                <Trash2 size={12} />
              </button>
            </footer>
            {savingId === entry.id ? (
              <div className="history-view-form" data-testid={`history-save-view-${entry.id}`}>
                <input
                  value={viewName}
                  onChange={e => setViewName(e.target.value)}
                  placeholder="Saved View 名称"
                  aria-label="Saved View 名称"
                />
                <select value={viewVisibility} onChange={e => setViewVisibility(e.target.value as 'private' | 'shared')} aria-label="Saved View 可见性">
                  <option value="private">私有</option>
                  <option value="shared">共享</option>
                </select>
                <button
                  type="button"
                  className="explore-mini-btn"
                  disabled={savingView || !viewName.trim()}
                  onClick={async () => {
                    if (!onSaveAsView || !viewName.trim()) return;
                    setSavingView(true);
                    try {
                      await onSaveAsView(entry, viewName.trim(), viewVisibility);
                      setSavingId('');
                    } finally {
                      setSavingView(false);
                    }
                  }}
                >
                  {savingView ? '保存中…' : '保存'}
                </button>
                <button type="button" className="explore-mini-btn" onClick={() => setSavingId('')}>取消</button>
              </div>
            ) : null}
          </article>
        ))}
        {!filtered.length ? <div className="explore-side-empty">没有符合条件的查询历史。</div> : null}
      </div>
      {filtered.length > limit ? (
        <button type="button" className="explore-load-more" onClick={() => setLimit(v => v + 20)}>
          加载更多（{Math.min(limit, filtered.length)}/{filtered.length}）
        </button>
      ) : null}
    </section>
  );
}

function readFilters(): { q: string; age: string; starred: boolean; sort: string } {
  try {
    const raw = localStorage.getItem(FILTER_KEY);
    if (raw) {
      const v = JSON.parse(raw) as Record<string, unknown>;
      return {
        q: typeof v.q === 'string' ? v.q : '',
        age: typeof v.age === 'string' ? v.age : 'all',
        starred: v.starred === true,
        sort: typeof v.sort === 'string' ? v.sort : 'newest',
      };
    }
  } catch { /* ignore */ }
  return { q: '', age: 'all', starred: false, sort: 'newest' };
}

function relativeTime(ts: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (seconds < 60) return `${seconds} 秒前`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分钟前`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)} 小时前`;
  return `${Math.floor(seconds / 86400)} 天前`;
}

function copyQueries(entry: HistoryRun) {
  void navigator.clipboard?.writeText(JSON.stringify(entry.queries, null, 2));
}

