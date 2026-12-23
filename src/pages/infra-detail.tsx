import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { Badge } from '@obs/ui';
import { useGlobalWin, useUrlState } from '../hooks';
import {
  Chart,
  Empty,
  ErrorState,
  Kpi,
  Pill,
  SkeletonRows,
  TitleRow,
  winLabel,
  winToRange,
} from '../ui';
import {
  formatComponentValue,
  type ComponentInstance,
  type ComponentMetricSpec,
  type ComponentOverview,
  type ComponentSeries,
} from '../components/infra/componentApi';
import { KIND_LABEL } from '../components/infra/format';
import type { InfraKind } from '../components/infra/infraApi';
import { RelatedDashboards } from '../components/infra/RelatedDashboards';
import {
  useInfraComponentInstances,
  useInfraComponentOverview,
  useInfraComponentSeries,
} from '../components/infra/useInfra';

const COMPONENT_OPTIONS: Record<InfraKind, Array<{ value: string; label: string }>> = {
  host: [{ value: 'linux', label: 'Linux' }],
  db: [
    { value: 'postgres', label: 'PostgreSQL' },
    { value: 'mysql', label: 'MySQL' },
  ],
  middleware: [
    { value: 'redis', label: 'Redis' },
    { value: 'kafka', label: 'Kafka' },
  ],
};

const PAGE_SIZE = 50;

export default function InfraPage({ kind }: { kind: InfraKind }) {
  const nav = useNavigate();
  const { name: routeName } = useParams();
  const [win, setWin] = useGlobalWin('6h');
  const [rangeTick, setRangeTick] = useState(0);
  const [u, setU] = useUrlState({
    q: '',
    status: '',
    sort: '',
    dir: '',
    offset: '',
    activeId: '',
    component: '',
  });
  const componentOptions = COMPONENT_OPTIONS[kind];
  const activeComponent = componentOptions.some(option => option.value === u.component)
    ? u.component
    : componentOptions[0].value;
  const range = useMemo(() => winToRange(win), [win, rangeTick]);
  const offset = Math.max(0, Number(u.offset) || 0);
  const overview = useInfraComponentOverview(kind, activeComponent, range);
  const instances = useInfraComponentInstances(kind, activeComponent, range, {
    q: u.q.trim(),
    limit: PAGE_SIZE,
    offset,
  });

  const [qDraft, setQDraft] = useState(u.q);
  useEffect(() => setQDraft(u.q), [u.q]);
  useEffect(() => {
    if (qDraft === u.q) return;
    const timer = window.setTimeout(() => {
      setU({ q: qDraft, offset: '' });
    }, 250);
    return () => window.clearTimeout(timer);
  }, [qDraft, u.q, setU]);

  const spec = overview.data?.spec;
  const columns = spec?.instance_cols ?? [];
  const effectiveSort = columns.some(column => column.id === u.sort)
    ? u.sort
    : (columns[0]?.id ?? 'id');
  const effectiveDir = u.dir === 'asc' ? 'asc' : 'desc';
  const status = overview.data?.connected ? 'up' : '';

  const visible = useMemo(() => {
    const needle = u.q.trim().toLowerCase();
    const rows = (instances.data?.items ?? []).filter(instance => {
      if (u.status && status !== u.status) return false;
      if (!needle) return true;
      if (instance.id.toLowerCase().includes(needle)) return true;
      return Object.entries(instance.labels).some(([key, value]) =>
        key.toLowerCase().includes(needle) || value.toLowerCase().includes(needle));
    });
    return [...rows].sort((a, b) => {
      if (effectiveSort === 'id') {
        return a.id.localeCompare(b.id) * (effectiveDir === 'asc' ? 1 : -1);
      }
      const av = a.values[effectiveSort];
      const bv = b.values[effectiveSort];
      if (av == null && bv == null) return a.id.localeCompare(b.id);
      if (av == null) return 1;
      if (bv == null) return -1;
      return (av - bv) * (effectiveDir === 'asc' ? 1 : -1);
    });
  }, [instances.data?.items, u.q, u.status, status, effectiveSort, effectiveDir]);

  const activeName = u.activeId || (kind === 'host' ? routeName ?? '' : '');
  const activeInstance = activeName
    ? (instances.data?.items ?? []).find(instance => instance.id === activeName) ?? null
    : null;
  const failure = overview.error ?? instances.error;
  const source = overview.data || instances.data
    ? 'prometheus'
    : failure?.status === 503
      ? '未配置数据源'
      : failure
        ? `HTTP ${failure.status}`
        : '加载中';
  const label = KIND_LABEL[kind];
  const total = instances.data?.total ?? 0;
  const loading = overview.loading || instances.loading;
  const slow = overview.slow || instances.slow;

  const refresh = () => {
    setRangeTick(value => value + 1);
    overview.retry();
    instances.retry();
  };

  const selectComponent = (component: string) => {
    setU({
      component,
      q: '',
      offset: '',
      sort: '',
      dir: '',
      activeId: '',
    });
  };

  const closeDetail = () => {
    setU({ activeId: '' });
    if (kind === 'host' && routeName) nav('/hosts', { replace: true });
  };

  return (
    <div className="page sg-page infra-page" data-testid="infra-page">
      <TitleRow
        title={
          <span className="row sg-title" style={{ gap: 8 }}>
            {label}
            <Badge
              variant={failure?.status === 503 ? 'warn' : 'muted'}
              data-testid="infra-source-badge"
              title={`当前组件：${spec?.display_name ?? activeComponent}${failure ? ` · ${failure.message}` : ''}`}
            >
              {source}
            </Badge>
          </span>
        }
        actions={
          <RelatedDashboards
            kind={kind === 'host' ? 'host' : kind}
            component={activeComponent}
            win={win}
          />
        }
      />

      <div className="queryrow sg-toolbar infra-toolbar">
        <div className="seg infra-component-seg" role="tablist" aria-label={`${label}组件`} data-testid="infra-components">
          {componentOptions.map(option => (
            <button
              type="button"
              role="tab"
              data-testid={`infra-component-${option.value}`}
              aria-selected={activeComponent === option.value}
              className={activeComponent === option.value ? 'on' : ''}
              key={option.value}
              onClick={() => selectComponent(option.value)}
            >
              {option.label}
            </button>
          ))}
        </div>
        <input
          className="input"
          data-testid="infra-search"
          value={qDraft}
          onChange={event => setQDraft(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Escape') {
              setQDraft('');
              setU({ q: '', offset: '' });
            }
          }}
          placeholder={`搜索${label}实例或标签`}
          aria-label={`搜索${label}`}
        />
        <select
          className="input"
          data-testid="infra-status"
          aria-label={`按${label}状态筛选`}
          value={u.status}
          onChange={event => setU({ status: event.target.value, offset: '' })}
        >
          <option value="">状态：全部（{total}）</option>
          {overview.data?.connected ? <option value="up">状态：up</option> : null}
        </select>
        <button
          type="button"
          className="sg-btn"
          data-testid="infra-refresh"
          onClick={refresh}
          disabled={loading}
          title="重新查询（同时刷新概览、趋势与实例）"
        >
          {loading ? '刷新中…' : '刷新'}
        </button>
        <span className="spacer" />
        <span className="sg-sub infra-summary">
          {spec ? `${spec.display_name} · ${spec.exporter}` : `${label}组件`}
          {instances.data ? ` · ${visible.length}/${total} 个实例` : ''}
        </span>
      </div>

      <div className="infra-content" data-testid={`infra-kind-${kind}`}>
        {failure ? (
          <div data-testid="infra-error">
            <ErrorState
              msg={failure.status ? `HTTP ${failure.status} · ${failure.message}` : failure.message}
              hint={failure.status === 503 ? '请配置 OBS_PROM_URL 后重试。' : '失败时保留上一次成功结果。'}
              onRetry={() => {
                overview.retry();
                instances.retry();
              }}
            />
          </div>
        ) : null}

        {!overview.data && !instances.data && !failure ? (
          slow ? <SkeletonRows n={5} head rowH={28} /> : <div style={{ minHeight: 160 }} />
        ) : null}

        {overview.data && !overview.data.connected ? (
          <Unconnected overview={overview.data} label={label} />
        ) : null}

        {overview.data?.connected ? (
          <>
            <div className="kpis infra-kpis" data-testid="infra-kpis">
              {overview.data.kpis.map(kpi => (
                <div key={kpi.id} title={kpi.query}>
                  <Kpi
                    label={kpi.label}
                    value={formatComponentValue(kpi.value, kpi.unit)}
                    foot={kpi.value == null ? 'Prometheus 当前未返回值' : `${kpi.unit || 'number'} · ${kpi.id}`}
                  />
                </div>
              ))}
            </div>
            <OverviewCharts overview={overview.data} range={range} />
          </>
        ) : null}

        {overview.data?.connected ? (
          <section className="sg-panel infra-instance-panel">
            <header className="infra-panel-head">
              <strong>实例</strong>
              <span>{total} 个</span>
              <span className="spacer" />
              <span className="sg-sub">列由 ComponentSpec 生成 · 点击行查看逐实例时序</span>
            </header>

            {!instances.data && !failure ? (
              instances.slow ? <SkeletonRows n={4} head rowH={28} /> : <div style={{ minHeight: 120 }} />
            ) : instances.data && total === 0 ? (
              <Empty
                main={u.q.trim() ? `没有匹配“${u.q.trim()}”的实例` : `当前时间窗没有${label}实例`}
                why={u.q.trim()
                  ? '搜索由服务端按实例标签过滤，清空搜索即可返回全部。'
                  : `确认 ${overview.data?.exporter ?? 'exporter'} 正在被抓取，或扩大时间范围。`}
                action={u.q.trim()
                  ? <button className="btn" onClick={() => { setQDraft(''); setU({ q: '', offset: '' }); }}>清空搜索</button>
                  : <button className="btn" onClick={() => setWin('24h')}>查看最近 24 小时</button>}
              />
            ) : visible.length === 0 && instances.data ? (
              <Empty
                main="这一页没有匹配实例"
                why="当前筛选或分页没有返回实例；清除筛选后再查看。"
                action={<button className="btn" onClick={() => setU({ q: '', status: '', offset: '' })}>清除筛选</button>}
              />
            ) : visible.length > 0 ? (
              <ComponentInstanceTable
                rows={visible}
                columns={columns}
                sort={effectiveSort}
                dir={effectiveDir}
                activeId={activeName}
                onSort={(key) => {
                  const nextDir = effectiveSort === key && effectiveDir === 'desc' ? 'asc' : 'desc';
                  setU({ sort: key, dir: nextDir });
                }}
                onOpen={(id) => setU({ activeId: id })}
              />
            ) : null}

            {instances.data && total > PAGE_SIZE ? (
              <footer className="infra-pager">
                <button
                  type="button"
                  className="btn"
                  disabled={offset <= 0}
                  onClick={() => setU({ offset: offset - PAGE_SIZE > 0 ? String(offset - PAGE_SIZE) : '' })}
                >
                  上一页
                </button>
                <span>{offset + 1}–{Math.min(total, offset + PAGE_SIZE)} / {total}</span>
                <button
                  type="button"
                  className="btn"
                  disabled={offset + PAGE_SIZE >= total}
                  onClick={() => setU({ offset: String(offset + PAGE_SIZE) })}
                >
                  下一页
                </button>
              </footer>
            ) : null}
          </section>
        ) : null}
      </div>

      {activeName ? (
        <ComponentDrawer
          kind={kind}
          component={activeComponent}
          overview={overview.data}
          instanceId={activeName}
          instance={activeInstance}
          range={range}
          winText={winLabel(win)}
          onClose={closeDetail}
          onOpenLogs={() => nav('/logs?q=' + encodeURIComponent(activeName))}
          onOpenTraces={() => nav('/apm/traces?filter=' + encodeURIComponent(activeName))}
        />
      ) : null}
    </div>
  );
}

function OverviewCharts({
  overview,
  range,
}: {
  overview: ComponentOverview;
  range: { from: number; to: number };
}) {
  const bundles = overview.overview_series.filter(bundle =>
    bundle.data.some(item => item.points.length > 0));
  if (!bundles.length) {
    return (
      <section className="sg-panel infra-overview-empty">
        <strong>{overview.display_name} 概览趋势</strong>
        <span>当前时间窗没有返回概览序列；KPI 仍按同一组 MetricSpec 计算。</span>
      </section>
    );
  }
  return (
    <section className="sg-panel infra-overview-charts" data-testid="infra-overview-charts">
      <header className="infra-panel-head">
        <strong>概览趋势</strong>
        <span>{bundles.length} / {overview.spec.overview.length} 个指标</span>
        <span className="spacer" />
        <span className="sg-sub">与 KPI 共用 ComponentSpec.MetricSpec</span>
      </header>
      <div className="infra-chart-grid">
        {bundles.map(bundle => {
          const chartSeries = bundle.data
            .filter(item => item.points.length > 0)
            .map((item, index) => ({
              name: seriesLabel(item.labels, bundle, index),
              labels: item.labels,
              points: item.points.map(point => ({ ts: point.ts, value: point.value })),
            }));
          return (
            <article className="infra-chart-card" key={bundle.id}>
              <header>
                <strong>{bundle.label}</strong>
                <span>{bundle.unit || 'number'}</span>
              </header>
              <Chart
                height={138}
                range={range}
                series={chartSeries}
                valueFmt={value => formatComponentValue(value, bundle.unit)}
              />
            </article>
          );
        })}
      </div>
    </section>
  );
}

function ComponentInstanceTable({
  rows,
  columns,
  sort,
  dir,
  activeId,
  onSort,
  onOpen,
}: {
  rows: ComponentInstance[];
  columns: ComponentMetricSpec[];
  sort: string;
  dir: 'asc' | 'desc';
  activeId: string;
  onSort: (key: string) => void;
  onOpen: (id: string) => void;
}) {
  const metricWidth = Math.max(10, Math.floor(62 / Math.max(1, columns.length)));
  return (
    <div className="tbl-wrap infra-component-table" data-testid="infra-table">
      <table className="tbl dense sg-table" style={{ tableLayout: 'fixed' }}>
        <colgroup>
          <col style={{ width: '24%' }} />
          <col style={{ width: '14%' }} />
          {columns.map(column => <col key={column.id} style={{ width: `${metricWidth}%` }} />)}
        </colgroup>
        <thead>
          <tr>
            <SortableHead label="实例" active={sort === 'id'} dir={dir} onClick={() => onSort('id')} />
            <th className="sg-th" style={{ height: 32, padding: '0 8px' }}>状态</th>
            {columns.map(column => (
              <SortableHead
                key={column.id}
                label={column.label}
                right
                active={sort === column.id}
                dir={dir}
                title={column.query}
                onClick={() => onSort(column.id)}
              />
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map(instance => (
            <tr
              key={instance.id}
              data-testid={`infra-row-${instance.id}`}
              className={'clickable sg-row' + (instance.id === activeId ? ' active-row on' : '')}
              onClick={() => onOpen(instance.id)}
            >
              <td className="sg-td mono" style={{ height: 28, padding: '0 8px' }} title={formatLabels(instance.labels)}>
                {instance.id}
              </td>
              <td className="sg-td" style={{ height: 28, padding: '0 8px' }}>
                <Pill state="ok">up</Pill>
              </td>
              {columns.map(column => (
                <td key={column.id} className="sg-td num sg-num tnum" style={{ height: 28, padding: '0 8px' }}>
                  {formatComponentValue(instance.values[column.id], column.unit)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function SortableHead({
  label,
  active,
  dir,
  right,
  title,
  onClick,
}: {
  label: string;
  active?: boolean;
  dir: 'asc' | 'desc';
  right?: boolean;
  title?: string;
  onClick: () => void;
}) {
  return (
    <th
      className={'sg-th sortable' + (right ? ' num sg-num tnum' : '')}
      style={{ height: 32, padding: '0 8px' }}
      aria-sort={active ? (dir === 'asc' ? 'ascending' : 'descending') : undefined}
      title={title ? `${title} · 本页排序` : '本页排序'}
      onClick={onClick}
    >
      {label}
      <span className="sort-ind">{active ? (dir === 'asc' ? '↑' : '↓') : '⇅'}</span>
    </th>
  );
}

function Unconnected({ overview, label }: { overview: ComponentOverview; label: string }) {
  return (
    <section className="sg-panel infra-unconnected" data-testid="infra-unconnected">
      <Empty
        main={`未检测到 ${overview.display_name} 指标`}
        why={`Prometheus 当前没有返回 ${overview.spec.presence_query}。页面不会用 0 或示例数据填充${label}。`}
      />
      <div className="infra-unconnected-steps">
        <strong>接入步骤</strong>
        <ol>
          <li>部署并配置 <code>{overview.exporter}</code>。</li>
          <li>在 Prometheus 增加该 exporter 的 scrape job，确认目标是 UP。</li>
          <li>验证查询 <code>{overview.spec.presence_query}</code> 返回至少一条实例序列。</li>
        </ol>
      </div>
    </section>
  );
}

function ComponentDrawer({
  kind,
  component,
  overview,
  instanceId,
  instance,
  range,
  winText,
  onClose,
  onOpenLogs,
  onOpenTraces,
}: {
  kind: InfraKind;
  component: string;
  overview: ComponentOverview | null;
  instanceId: string;
  instance: ComponentInstance | null;
  range: { from: number; to: number };
  winText: string;
  onClose: () => void;
  onOpenLogs: () => void;
  onOpenTraces: () => void;
}) {
  const series = useInfraComponentSeries(kind, component, instanceId, range);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  return (
    <>
      <div className="drawer-mask" onClick={onClose} />
      <aside className="drawer infra-component-drawer" data-testid="infra-detail" aria-label={`${instanceId} 详情`}>
        <div className="drawer-head">
          <span className="mono infra-drawer-name">{instanceId}</span>
          <Pill state="ok">up</Pill>
          <span className="spacer" />
          <button
            type="button"
            className="btn btn-ghost"
            data-testid="infra-close"
            onClick={onClose}
            title="关闭（Esc）"
          >
            ✕
          </button>
        </div>
        <div className="drawer-body infra-component-drawer-body">
          <div className="infra-drawer-meta">
            <strong>{overview?.display_name || component}</strong>
            <span>{winText}</span>
            <span className="spacer" />
            <span className="mono">{component}</span>
          </div>

          {series.error ? (
            <div data-testid="infra-detail-error">
              <ErrorState
                msg={`HTTP ${series.error.status} · ${series.error.message}`}
                hint="逐实例时序失败不会影响上方的实例列表。"
                onRetry={series.retry}
              />
            </div>
          ) : null}
          {!series.data && !series.error ? (
            series.slow ? <SkeletonRows n={3} /> : <div className="infra-drawer-loading">正在查询逐实例时序…</div>
          ) : null}
          {series.data ? <InstanceSeriesCharts result={series.data.series} range={range} /> : null}

          <section className="infra-drawer-section">
            <header>
              <strong>标签与当前值</strong>
              <span>{instance ? `${Object.keys(instance.labels).length} 个标签` : '实例不在当前页'}</span>
            </header>
            {instance ? (
              <dl className="infra-kv">
                {(overview?.spec.instance_cols ?? []).map(column => (
                  <div key={column.id}>
                    <dt>{column.label}</dt>
                    <dd>{formatComponentValue(instance.values[column.id], column.unit)}</dd>
                  </div>
                ))}
                {Object.entries(instance.labels).map(([key, value]) => (
                  <div key={`label-${key}`}>
                    <dt className="mono">{key}</dt>
                    <dd className="mono">{value}</dd>
                  </div>
                ))}
              </dl>
            ) : (
              <div className="infra-drawer-loading">该实例不在当前分页，但逐实例时序仍按 URL 中的实例名查询。</div>
            )}
          </section>

          <div className="infra-drawer-actions">
            <button className="btn" onClick={onOpenLogs}>查看日志</button>
            <button className="btn" onClick={onOpenTraces}>查看链路</button>
          </div>
        </div>
      </aside>
    </>
  );
}

function InstanceSeriesCharts({
  result,
  range,
}: {
  result: ComponentSeries[];
  range: { from: number; to: number };
}) {
  const bundles = result.filter(bundle => bundle.data.some(item => item.points.length > 0));
  if (!bundles.length) {
    return (
      <Empty
        main="没有逐实例时序"
        why="这个时间窗内实例存在，但 ComponentSpec 的 InstanceSeries 查询没有返回点。"
      />
    );
  }
  return (
    <div className="infra-drawer-charts">
      {bundles.map(bundle => (
        <article className="infra-chart-card" key={bundle.id} title={bundle.query}>
          <header>
            <strong>{bundle.label}</strong>
            <span>{bundle.unit || 'number'}</span>
          </header>
          <Chart
            height={150}
            range={range}
            series={bundle.data
              .filter(item => item.points.length > 0)
              .map((item, index) => ({
                name: seriesLabel(item.labels, bundle, index),
                labels: item.labels,
                points: item.points.map(point => ({ ts: point.ts, value: point.value })),
              }))}
            valueFmt={value => formatComponentValue(value, bundle.unit)}
          />
        </article>
      ))}
    </div>
  );
}

function seriesLabel(
  labels: Record<string, string>,
  bundle: ComponentSeries,
  index: number,
): string {
  const preferred = labels.instance || labels.container || labels.pod || labels.node;
  if (preferred) return preferred;
  const entries = Object.entries(labels);
  if (entries.length) return entries.map(([key, value]) => `${key}=${value}`).join(', ');
  return `${bundle.label} ${index + 1}`;
}

function formatLabels(labels: Record<string, string>): string {
  return Object.entries(labels).map(([key, value]) => `${key}=${value}`).join(', ');
}
