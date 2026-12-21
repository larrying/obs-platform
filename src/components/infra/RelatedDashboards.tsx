import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { ExternalLink, LayoutDashboard, TriangleAlert } from 'lucide-react';
import { isApiError } from '@obs/data';
import { Badge } from '@obs/ui';
import {
  listRelatedDashboards,
  type DashboardComponentLink,
  type RelatedDashboard,
} from '../../data/dashboardsApi';
import { errText } from '../../hooks';
import { Drawer, EmptyBlock, FailureLine } from '../../ui';
import { componentKindLabel, componentLabel } from '../dashboards/labels';

interface RelatedFailure {
  status: number;
  message: string;
}

export function RelatedDashboards({
  kind,
  component,
  win,
  label,
}: {
  kind: DashboardComponentLink['kind'];
  component?: string;
  win: string;
  label?: string;
}) {
  const [items, setItems] = useState<RelatedDashboard[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<RelatedFailure | null>(null);
  const [open, setOpen] = useState(false);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    setError(null);
    setItems(null);
    listRelatedDashboards(kind, component ?? '', ctrl.signal)
      .then((res) => {
        if (!alive) return;
        setItems(res.items ?? []);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!alive || isAbort(err)) return;
        setError(toFailure(err));
        setLoading(false);
      });
    return () => {
      alive = false;
      ctrl.abort();
    };
  }, [kind, component, tick]);

  const title = label || (component ? componentLabel(kind, component) : componentKindLabel(kind));
  const count = items?.length;
  const rows = useMemo(() => items ?? [], [items]);

  return (
    <>
      <button
        type="button"
        className="sg-btn dash-related-trigger"
        data-testid={`related-dashboards-${kind}`}
        onClick={() => setOpen(true)}
        title={`查看 ${title} 相关仪表盘`}
      >
        <LayoutDashboard size={13} />
        <span>相关仪表盘</span>
        {count !== undefined ? <span className="dash-related-count">{count}</span> : null}
        {loading && items === null ? <span className="dash-related-loading" aria-hidden /> : null}
      </button>
      {open ? (
        <Drawer title={`相关仪表盘 · ${title}`} onClose={() => setOpen(false)} width={420}>
          <div className="dash-related-drawer">
            <div className="dash-related-head">
              <span className="sg-sub">{count !== undefined ? `${count} 个仪表盘` : '加载中…'}</span>
              <Link to="/platform/dashboards" className="dash-related-all" onClick={() => setOpen(false)}>
                全部仪表盘
              </Link>
            </div>
            {error ? (
              <FailureLine
                failure={error}
                subject="相关仪表盘查询"
                endpoint="GET /api/v1/platform/dashboards/related"
                onRetry={() => setTick(value => value + 1)}
                testId="related-dashboards-error"
              />
            ) : null}
            {!error && loading && !items ? <div className="dash-related-loading-block">加载中…</div> : null}
            {!error && items && rows.length === 0 ? (
              <EmptyBlock title="暂无相关仪表盘" testId="related-dashboards-empty" />
            ) : null}
            {rows.length > 0 ? (
              <div className="dash-related-list">
                {rows.map(item => (
                  <RelatedRow
                    key={item.uid}
                    item={item}
                    kind={kind}
                    component={component}
                    win={win}
                    onOpen={() => setOpen(false)}
                  />
                ))}
              </div>
            ) : null}
          </div>
        </Drawer>
      ) : null}
    </>
  );
}

function RelatedRow({
  item,
  kind,
  component,
  win,
  onOpen,
}: {
  item: RelatedDashboard;
  kind: DashboardComponentLink['kind'];
  component?: string;
  win: string;
  onOpen: () => void;
}) {
  const targetComponent = component
    || item.components.find(link => link.kind === kind)?.component
    || item.components[0]?.component
    || '';
  const params = new URLSearchParams();
  if (win) params.set('win', win);
  if (targetComponent) params.set('from', `components/${kind}/${targetComponent}`);
  const query = params.toString();
  const href = `/platform/dashboards/${encodeURIComponent(item.uid)}${query ? `?${query}` : ''}`;

  return (
    <Link
      className="dash-related-row"
      data-testid={`related-dashboard-${item.uid}`}
      to={href}
      onClick={onOpen}
    >
      <div className="dash-related-main">
        <div className="dash-related-title" title={item.title}>{item.title}</div>
        <div className="dash-related-meta">
          v{item.version}
          {item.updated_ms ? ` · ${formatTime(item.updated_ms)}` : ''}
          {item.warning_count > 0 ? (
            <span className="dash-warning-count" title={`${item.warning_count} 条导入警告`}>
              <TriangleAlert size={11} /> {item.warning_count}
            </span>
          ) : null}
        </div>
        {item.description ? <div className="dash-related-desc">{item.description}</div> : null}
      </div>
      <div className="dash-related-side">
        {item.is_default ? <Badge variant="default">默认</Badge> : null}
        {item.imported_from ? <Badge variant="muted">Grafana</Badge> : null}
        <ExternalLink size={13} aria-hidden />
      </div>
    </Link>
  );
}

function toFailure(err: unknown): RelatedFailure {
  if (isApiError(err)) return { status: err.status, message: err.message };
  return { status: 0, message: errText(err) };
}

function isAbort(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as { name?: unknown }).name === 'AbortError';
}

function formatTime(ms: number): string {
  return new Date(ms).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
}
