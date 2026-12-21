import { useEffect, useMemo, useState } from 'react';
import { History, RotateCcw, X } from 'lucide-react';
import {
  getDashboardVersion,
  listDashboardVersions,
  restoreDashboardVersion,
  type DashboardRecord,
  type DashboardVersionRecord,
  type DashboardVersionSummary,
} from '../../data/dashboardsApi';
import { errText } from '../../hooks';
import { toast } from '../../ui';
import { diffDashboardDocs, formatChangeValue } from './docDiff';

export function VersionHistory({
  uid,
  currentVersion,
  readOnly = false,
  onClose,
  onRestored,
}: {
  uid: string;
  currentVersion: number;
  readOnly?: boolean;
  onClose: () => void;
  onRestored: (dashboard: DashboardRecord) => void;
}) {
  const [items, setItems] = useState<DashboardVersionSummary[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [selected, setSelected] = useState<number[]>([]);
  const [records, setRecords] = useState<Record<number, DashboardVersionRecord>>({});
  const [restoring, setRestoring] = useState<number | null>(null);

  const load = (offset = 0) => {
    setLoading(true);
    setError('');
    listDashboardVersions(uid, 50, offset)
      .then((res) => {
        setItems(prev => offset === 0 ? res.items : [...prev, ...res.items]);
        setTotal(res.total);
        setLoading(false);
      })
      .catch((err: unknown) => {
        setError(errText(err));
        setLoading(false);
      });
  };

  useEffect(() => { load(0); }, [uid]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    for (const version of selected) {
      if (records[version]) continue;
      getDashboardVersion(uid, version)
        .then(res => setRecords(prev => ({ ...prev, [version]: res.version })))
        .catch(() => { /* The table still works if a detail request fails. */ });
    }
  }, [selected, records, uid]);

  const selectedRecords = useMemo(
    () => selected.map(version => records[version]).filter(Boolean).sort((a, b) => a.version - b.version),
    [selected, records],
  );

  const toggle = (version: number) => {
    setSelected((prev) => {
      if (prev.includes(version)) return prev.filter(item => item !== version);
      if (prev.length >= 2) return [prev[prev.length - 1], version];
      return [...prev, version];
    });
  };

  const restore = async (version: number) => {
    if (!window.confirm(`恢复到 v${version}？恢复会创建新的版本，不删除更新历史。`)) return;
    setRestoring(version);
    setError('');
    try {
      const res = await restoreDashboardVersion(uid, version, currentVersion);
      toast(`已恢复到 v${version} 的内容，当前为 v${res.dashboard.version}`);
      onRestored(res.dashboard);
    } catch (err) {
      setError(errText(err));
    } finally {
      setRestoring(null);
    }
  };

  return (
    <div className="dash-version-layer" role="dialog" aria-modal="true" aria-label="Version history">
      <button type="button" className="dash-version-mask" onClick={onClose} aria-label="关闭版本历史" />
      <aside className="dash-version-drawer" data-testid="dashboard-version-history">
        <header>
          <History size={16} />
          <div>
            <strong>Version history</strong>
            <span>{uid}</span>
          </div>
          <button type="button" className="explore-icon-btn" onClick={onClose} aria-label="关闭"><X size={16} /></button>
        </header>
        {error ? <div className="dash-version-error" role="alert">{error}</div> : null}
        <div className="dash-version-layout">
          <div className="dash-version-list">
            <div className="dash-version-list-head">
              <span>选择两个版本可比较</span>
              <span>{total} versions</span>
            </div>
            <table className="tbl dash-version-table">
              <thead>
                <tr><th /><th>Version</th><th>Date</th><th>Updated by</th><th>Notes</th><th /></tr>
              </thead>
              <tbody>
                {items.map((item) => (
                  <tr key={item.version} className={selected.includes(item.version) ? 'selected' : ''}>
                    <td>
                      <input
                        type="checkbox"
                        checked={selected.includes(item.version)}
                        onChange={() => toggle(item.version)}
                        aria-label={`选择版本 ${item.version}`}
                      />
                    </td>
                    <td>
                      <strong>v{item.version}</strong>
                      {item.version === currentVersion ? <span className="dash-version-latest">Latest</span> : null}
                    </td>
                    <td title={formatTime(item.created_ms)}>{formatTime(item.created_ms)}</td>
                    <td>{item.created_by || '—'}</td>
                    <td title={item.message}>{item.message || '—'}</td>
                    <td>
                      <button
                        type="button"
                        className="dash-version-restore"
                        disabled={readOnly || restoring !== null || item.version === currentVersion}
                        onClick={() => void restore(item.version)}
                        title={readOnly
                          ? '缺少 dashboard:write 权限'
                          : item.version === currentVersion ? '这是当前版本' : `恢复到 v${item.version}`}
                      >
                        <RotateCcw size={12} /> {restoring === item.version ? '恢复中…' : 'Restore'}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {items.length < total ? (
              <button type="button" className="dash-version-more" disabled={loading} onClick={() => load(items.length)}>
                {loading ? '加载中…' : `加载更多（${items.length}/${total}）`}
              </button>
            ) : null}
            {!loading && !items.length ? <div className="dash-version-empty">还没有历史版本。</div> : null}
          </div>
          <div className="dash-version-compare">
            {selectedRecords.length === 2 ? (
              <VersionComparison older={selectedRecords[0]} newer={selectedRecords[1]} />
            ) : selectedRecords.length === 1 ? (
              <VersionDetail record={selectedRecords[0]} />
            ) : (
              <div className="dash-version-empty">
                选择两个版本查看字段级变化与 JSON diff。
              </div>
            )}
          </div>
        </div>
      </aside>
    </div>
  );
}

function VersionComparison({
  older,
  newer,
}: {
  older: DashboardVersionRecord;
  newer: DashboardVersionRecord;
}) {
  const changes = useMemo(() => diffDashboardDocs(older.doc, newer.doc), [older, newer]);
  return (
    <div className="dash-version-comparison">
      <div className="dash-version-compare-head">
        <div><strong>v{older.version}</strong><span>{older.message || '—'}</span></div>
        <i>→</i>
        <div><strong>v{newer.version}</strong><span>{newer.message || '—'}</span></div>
      </div>
      <div className="dash-version-change-count">{changes.length} changes</div>
      <div className="dash-version-changes">
        {changes.slice(0, 80).map(change => (
          <div key={change.path}>
            <code>{change.path}</code>
            <span>{formatChangeValue(change.before)}</span>
            <i>→</i>
            <strong>{formatChangeValue(change.after)}</strong>
          </div>
        ))}
      </div>
      <details>
        <summary>JSON diff</summary>
        <pre>{lineDiff(older.doc, newer.doc)}</pre>
      </details>
    </div>
  );
}

function VersionDetail({ record }: { record: DashboardVersionRecord }) {
  return (
    <div className="dash-version-comparison">
      <div className="dash-version-compare-head">
        <div><strong>v{record.version}</strong><span>{record.title}</span></div>
      </div>
      <div className="dash-inspect-kv">
        <span>Description</span><code>{record.description || '—'}</code>
        <span>Tags</span><code>{record.tags.join(', ') || '—'}</code>
        <span>Updated by</span><code>{record.created_by || '—'}</code>
        <span>Created</span><code>{formatTime(record.created_ms)}</code>
      </div>
      <pre>{JSON.stringify(record.doc, null, 2)}</pre>
    </div>
  );
}

function lineDiff(before: unknown, after: unknown): string {
  const left = JSON.stringify(before, null, 2).split('\n');
  const right = JSON.stringify(after, null, 2).split('\n');
  const max = Math.max(left.length, right.length);
  const out: string[] = [];
  for (let i = 0; i < max; i++) {
    if (left[i] === right[i]) {
      if (left[i] !== undefined) out.push(`  ${left[i]}`);
    } else {
      if (left[i] !== undefined) out.push(`- ${left[i]}`);
      if (right[i] !== undefined) out.push(`+ ${right[i]}`);
    }
  }
  return out.join('\n');
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', { hour12: false });
}

