import { useMemo, useState } from 'react';
import { Braces, CircleAlert, Database, FileJson, Info, ListChecks, Search, X } from 'lucide-react';
import type { DashboardPanelResult } from '../../data/dashboardsApi';
import type { QuerySeries } from '../../data/metricPromApi';
import { toast } from '../../ui';
import {
  applyPanelTransformations,
  formatFieldValue,
  resolveFieldConfig,
  valueMappings,
} from './fieldConfig';
import { asArray, asRecord, asString, type DashboardPanel } from './model';

type InspectTab = 'data' | 'stats' | 'query' | 'metadata' | 'errors' | 'json' | 'help';

const TABS: Array<{ id: InspectTab; label: string; icon: React.ReactNode }> = [
  { id: 'data', label: 'Data', icon: <Database size={13} /> },
  { id: 'stats', label: 'Stats', icon: <ListChecks size={13} /> },
  { id: 'query', label: 'Query', icon: <Search size={13} /> },
  { id: 'metadata', label: 'Metadata', icon: <Info size={13} /> },
  { id: 'errors', label: 'Errors & Notices', icon: <CircleAlert size={13} /> },
  { id: 'json', label: 'JSON', icon: <FileJson size={13} /> },
  { id: 'help', label: 'Help', icon: <Braces size={13} /> },
];

export function DashboardInspectDrawer({
  panel,
  result,
  range,
  initialTab = 'data',
  onClose,
}: {
  panel: DashboardPanel;
  result?: DashboardPanelResult;
  range: { from: number; to: number };
  initialTab?: string;
  onClose: () => void;
}) {
  const normalized = normalizeTab(initialTab);
  const [tab, setTab] = useState<InspectTab>(normalized);
  const prepared = useMemo(() => result ? applyPanelTransformations(
    result.series.map(item => ({
      refId: item.refId,
      name: item.name,
      labels: item.labels,
      points: item.points.map(([ts, value]) => [Number(ts), Number(value)] as [number, number]),
    })),
    panel.transformations,
  ) : { series: [], warnings: [] }, [result, panel.transformations]);

  return (
    <aside className="dash-inspect-drawer" data-testid="dashboard-inspect-drawer" aria-label="Panel Inspect">
      <header className="dash-inspect-head">
        <div>
          <strong>{panel.title || panel.type}</strong>
          <span className="mono">{panel.pathId}</span>
        </div>
        <button type="button" className="explore-icon-btn" onClick={onClose} aria-label="关闭 Panel Inspect">
          <X size={16} />
        </button>
      </header>
      <nav className="dash-inspect-tabs" aria-label="Panel Inspect 页签">
        {TABS.map(item => (
          <button
            type="button"
            key={item.id}
            className={tab === item.id ? 'on' : ''}
            aria-selected={tab === item.id}
            onClick={() => setTab(item.id)}
          >
            {item.icon}{item.label}
          </button>
        ))}
      </nav>
      <div className="dash-inspect-body">
        {tab === 'data' ? <InspectData panel={panel} series={prepared.series} result={result} range={range} /> : null}
        {tab === 'stats' ? <InspectStats result={result} /> : null}
        {tab === 'query' ? <InspectQuery panel={panel} range={range} /> : null}
        {tab === 'metadata' ? <InspectMetadata panel={panel} /> : null}
        {tab === 'errors' ? <InspectErrors panel={panel} result={result} transformedWarnings={prepared.warnings} /> : null}
        {tab === 'json' ? <JsonBlock value={{ panel: panel.raw, result }} /> : null}
        {tab === 'help' ? <InspectHelp /> : null}
      </div>
    </aside>
  );
}

function InspectData({
  panel,
  series,
  result,
  range,
}: {
  panel: DashboardPanel;
  series: QuerySeries[];
  result?: DashboardPanelResult;
  range: { from: number; to: number };
}) {
  const fieldConfig = asRecord(panel.fieldConfig);
  if (!result) return <div className="dash-inspect-empty">还没有查询结果。</div>;
  if (!series.length) return <div className="dash-inspect-empty">查询成功，但当前时间窗没有数据。</div>;
  return (
    <div className="dash-inspect-section">
      <div className="dash-inspect-range">
        {new Date(range.from).toLocaleString('zh-CN', { hour12: false })} → {new Date(range.to).toLocaleString('zh-CN', { hour12: false })}
      </div>
      <table className="tbl dash-inspect-table">
        <thead>
          <tr><th>Series</th><th>Labels</th><th className="num">Last raw</th><th className="num">Last formatted</th><th className="num">Points</th></tr>
        </thead>
        <tbody>
          {series.map((item, index) => {
            const value = item.points.length ? Number(item.points[item.points.length - 1][1]) : null;
            const resolved = resolveFieldConfig(fieldConfig, {
              name: item.name || `series ${index + 1}`,
              labels: item.labels ?? {},
              refId: item.refId,
              frameIndex: 0,
              seriesIndex: index,
              panelType: panel.type,
            }).config;
            const formatted = value == null ? resolved.noValue || '—' : formatFieldValue(value, resolved, valueMappings(resolved, value));
            return (
              <tr key={`${item.name}-${index}`}>
                <td>{item.name || `series ${index + 1}`}</td>
                <td className="mono">{Object.entries(item.labels ?? {}).map(([k, v]) => `${k}=${v}`).join(', ') || '—'}</td>
                <td className="num">{value == null ? '—' : String(value)}</td>
                <td className="num">{String(formatted || '—')}</td>
                <td className="num">{item.points.length}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

function InspectStats({ result }: { result?: DashboardPanelResult }) {
  if (!result) return <div className="dash-inspect-empty">没有可统计的查询结果。</div>;
  const entries: Array<[string, string]> = [
    ['State', result.state],
    ['Duration', `${result.meta.durationMs} ms`],
    ['Effective step', result.meta.effectiveStepMs ? `${result.meta.effectiveStepMs / 1000}s` : '—'],
    ['Series returned', String(result.meta.seriesReturned)],
    ['Series limit', String(result.meta.seriesLimit)],
    ['Truncated', result.meta.truncated ? 'true' : 'false'],
    ['Deduped', result.meta.deduped ? 'true' : 'false'],
  ];
  return (
    <div className="dash-inspect-section dash-inspect-stats">
      {entries.map(([label, value]) => (
        <div key={label}><span>{label}</span><strong>{value}</strong></div>
      ))}
    </div>
  );
}

function InspectQuery({ panel, range }: { panel: DashboardPanel; range: { from: number; to: number } }) {
  const targets = asArray(panel.raw.targets).map(asRecord);
  return (
    <div className="dash-inspect-section">
      <div className="dash-inspect-range">
        {new Date(range.from).toLocaleString('zh-CN', { hour12: false })} → {new Date(range.to).toLocaleString('zh-CN', { hour12: false })}
      </div>
      {targets.length ? targets.map((target, index) => (
        <article className="dash-inspect-query-card" key={`${asString(target.refId)}-${index}`}>
          <header>
            <strong>{asString(target.refId) || String.fromCharCode(65 + index)}</strong>
            <span>{asString(asRecord(target.datasource).type) || asString(asRecord(panel.raw.datasource).type) || 'prometheus'}</span>
          </header>
          <pre>{asString(target.expression) || asString(target.expr) || '—'}</pre>
          <dl>
            <dt>Legend</dt><dd>{asString(target.legendFormat) || '—'}</dd>
            <dt>Mode</dt><dd>{asString(target.editorMode) || 'builder'}</dd>
            <dt>Interval</dt><dd>{asString(target.interval) || asString(panel.raw.interval) || 'auto'}</dd>
          </dl>
        </article>
      )) : <div className="dash-inspect-empty">该面板没有查询 targets。</div>}
    </div>
  );
}

function InspectMetadata({ panel }: { panel: DashboardPanel }) {
  return (
    <div className="dash-inspect-section">
      <div className="dash-inspect-kv">
        <span>Panel type</span><code>{panel.type}</code>
        <span>Datasource</span><code>{JSON.stringify(panel.raw.datasource ?? { type: 'prometheus', uid: 'prometheus' })}</code>
        <span>Transformations</span><code>{panel.transformations.map(item => asString(item.id)).join(', ') || '—'}</code>
        <span>Field defaults</span><code>{JSON.stringify(asRecord(panel.fieldConfig.defaults))}</code>
        <span>Overrides</span><code>{String(asArray(panel.fieldConfig.overrides).length)} rules</code>
        <span>Data source semantic type</span><code>只读；由数据源 metadata 提供</code>
      </div>
    </div>
  );
}

function InspectErrors({
  panel,
  result,
  transformedWarnings,
}: {
  panel: DashboardPanel;
  result?: DashboardPanelResult;
  transformedWarnings: string[];
}) {
  const notices = [
    ...(result?.warnings ?? []),
    ...transformedWarnings,
    ...(result?.error ? [`HTTP ${result.error.status}: ${result.error.message}`] : []),
  ];
  return (
    <div className="dash-inspect-section">
      {notices.length ? notices.map((notice, index) => (
        <div className="dash-inspect-notice" key={index}><CircleAlert size={13} /><span>{notice}</span></div>
      )) : <div className="dash-inspect-empty">没有错误或提示。</div>}
      {panel.transformations.some(item => asString(item.id) === 'calculateField') ? (
        <div className="dash-inspect-notice"><Info size={13} /><span>calculateField transformation 当前保留原始序列；请在查询表达式中计算。</span></div>
      ) : null}
    </div>
  );
}

function JsonBlock({ value }: { value: unknown }) {
  const text = JSON.stringify(value, null, 2);
  return (
    <div className="dash-inspect-section">
      <button type="button" className="btn btn-ghost btn-sm" onClick={() => {
        void navigator.clipboard?.writeText(text);
        toast('已复制 JSON');
      }}>复制 JSON</button>
      <pre className="dash-inspect-json dash-json">{text}</pre>
    </div>
  );
}

function InspectHelp() {
  return (
    <div className="dash-inspect-section dash-inspect-help">
      <h4>Data</h4><p>查看 fieldConfig 处理后的值与原始值，便于核对单位、decimals、mapping 和 threshold。</p>
      <h4>Stats</h4><p>显示这次批量查询的耗时、步长、返回序列数、截断和去重状态。</p>
      <h4>Query</h4><p>查看实际保存的 Grafana PromQuery targets；Builder 与 Code 共用同一个 expr。</p>
      <h4>Errors &amp; Notices</h4><p>失败面板与其他面板隔离。4xx 不会自动重试，取消也不会显示为错误。</p>
    </div>
  );
}

function normalizeTab(raw: string): InspectTab {
  switch (raw) {
    case 'stats': return 'stats';
    case 'query': return 'query';
    case 'metadata': return 'metadata';
    case 'errors':
    case 'error': return 'errors';
    case 'json': return 'json';
    case 'help': return 'help';
    default: return 'data';
  }
}

