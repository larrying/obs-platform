import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import * as echarts from 'echarts';
import {
  Braces,
  ChevronDown,
  ChevronRight,
  Clock3,
  Copy,
  ExternalLink,
  Info,
  MoreHorizontal,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import type { DashboardPanelResult } from '../../data/dashboardsApi';
import type { QuerySeries } from '../../data/metricPromApi';
import type { MetricSeries } from '../../types';
import { Chart, useTheme } from '../../ui';
import { Md } from '../Md';
import {
  applyPanelTransformations,
  computeFieldDisplay,
  formatFieldValue,
  formatUnit,
  isSafeLink,
  numericRange,
  type FieldDisplay,
} from './fieldConfig';
import {
  asArray,
  asBool,
  asNumber,
  asRecord,
  asString,
  interpolateDashboardText,
  panelUnsupportedReason,
  type DashboardPanel,
} from './model';
import { panelTimeSummary, resolvePanelTime } from './timeRange';
import { heatmapMatrix, histogramBuckets, panelReduceCalc, reduceSeriesValue } from './panelData';

export interface PanelActionHandlers {
  editable?: boolean;
  collapsed?: boolean;
  selected?: boolean;
  onToggleRow?: () => void;
  onInspect?: (panel: DashboardPanel, tab?: string) => void;
  onTimeRange?: (panel: DashboardPanel) => void;
  onEdit?: (panel: DashboardPanel) => void;
  onExplore?: (panel: DashboardPanel) => void;
  onCopy?: (panel: DashboardPanel) => void;
  onDuplicate?: (panel: DashboardPanel) => void;
  onDelete?: (panel: DashboardPanel) => void;
  onView?: (panel: DashboardPanel) => void;
  onSelect?: (panel: DashboardPanel) => void;
  legendVisible?: boolean | ((panel: DashboardPanel) => boolean);
  onToggleLegend?: (panel: DashboardPanel) => void;
  parentIsRelative?: boolean;
  onCopyStyle?: (panel: DashboardPanel) => void;
  onPasteStyle?: (panel: DashboardPanel) => void;
  hasCopiedStyle?: boolean;
  onPastePanel?: () => void;
}

export function DashboardPanelCard({
  panel,
  result,
  loading,
  slow,
  timeRange,
  variables,
  actions = {},
}: {
  panel: DashboardPanel;
  result?: DashboardPanelResult;
  loading: boolean;
  slow: boolean;
  timeRange?: { from: number; to: number };
  variables?: Record<string, string | string[]>;
  actions?: PanelActionHandlers;
}) {
  const [localLegend, setLocalLegend] = useState(true);
  const legendSetting = typeof actions.legendVisible === 'function'
    ? actions.legendVisible(panel)
    : actions.legendVisible;
  const showLegend = legendSetting ?? localLegend;
  const toggleLegend = actions.onToggleLegend
    ? () => actions.onToggleLegend?.(panel)
    : () => setLocalLegend(v => !v);
  const parentRange = timeRange ?? { from: Date.now() - 6 * 3600_000, to: Date.now() };
  const timing = resolvePanelTime(panel.raw, parentRange, actions.parentIsRelative ?? true);
  const range = { from: timing.from, to: timing.to };
  const prepared = useMemo(
    () => result ? applyPanelTransformations(
      result.series.map(toQuerySeries),
      panel.transformations,
    ) : { series: [], warnings: [] },
    [result, panel.transformations],
  );
  const warnings = [...(result?.warnings ?? []), ...prepared.warnings, ...timing.warnings];
  const panelLinks = asArray(panel.raw.links).map(asRecord).map((link) => {
    let href = interpolateDashboardText(asString(link.url), variables, range);
    if (!href || !isSafeLink(href)) return null;
    const title = interpolateDashboardText(asString(link.title) || href, variables, range);
    return { title, href, targetBlank: asBool(link.targetBlank) };
  }).filter((link): link is { title: string; href: string; targetBlank: boolean } => Boolean(link));

  if (panel.type === 'row') {
    const collapsed = Boolean(actions.collapsed);
    return (
      <div
        className={'dash-panel is-row' + (actions.selected ? ' is-selected' : '')}
        data-panel-type="row"
        data-testid={`dash-panel-${panel.id}`}
        style={{ gridColumn: '1 / span 24', gridRow: `${panel.gridPos.y + 1} / span 1` }}
        onClick={() => actions.onSelect?.(panel)}
      >
        <div className="dash-panel-inner is-row">
          <button
            type="button"
            className="dash-row"
            aria-expanded={!collapsed}
            onClick={actions.onToggleRow}
            data-testid={`dashboard-row-toggle-${panel.pathId}`}
          >
            {collapsed ? <ChevronRight size={14} /> : <ChevronDown size={14} />}
            <span className="dash-row-title">{panel.title || '分组'}</span>
            <span className="dash-row-count">
              {Array.isArray(panel.raw.panels) ? panel.raw.panels.length : 0} panels
            </span>
          </button>
          <PanelMenu
            panel={panel}
            editable={actions.editable}
            showLegend={showLegend}
            onToggleLegend={toggleLegend}
            actions={actions}
          />
        </div>
      </div>
    );
  }

  const unsupported = panelUnsupportedReason(panel);
  const state = unsupported ? 'error' : queryVisualState(result, loading);

  return (
    <article
      className={'dash-panel' + (actions.selected ? ' is-selected' : '')}
      data-panel-type={panel.type}
      data-testid={`dash-panel-${panel.id}`}
      style={{
        gridColumn: `${panel.gridPos.x + 1} / span ${panel.gridPos.w}`,
        gridRow: `${panel.gridPos.y + 1} / span ${panel.gridPos.h}`,
      }}
      onMouseDown={() => actions.onSelect?.(panel)}
    >
      <div className={'dash-panel-inner' + (state === 'error' ? ' is-error' : '')}>
        <header className="dash-panel-head">
          <span className="dash-panel-title" title={panel.title || panel.type}>{panel.title || 'Panel'}</span>
          {panel.description ? (
            <span className="dash-panel-desc" title={panel.description} aria-label={panel.description}><Info size={13} /></span>
          ) : null}
          {timing.overridden && !timing.hideTimeOverride ? (
            <span
              className="dash-panel-desc dash-time-override"
              title={`${panelTimeSummary(timing)} · ${new Date(range.from).toLocaleString('zh-CN', { hour12: false })} → ${new Date(range.to).toLocaleString('zh-CN', { hour12: false })}`}
              aria-label={panelTimeSummary(timing)}
            >
              <Clock3 size={13} />
            </span>
          ) : null}
          {warnings.length > 0 ? (
            <span className="dash-panel-desc" title={warnings.join('\n')} aria-label="面板警告">
              <TriangleAlert size={13} />
            </span>
          ) : null}
          {panelLinks.length ? (
            <span className="dash-panel-links">
              {panelLinks.map((link, index) => (
                <a
                  key={`${link.title}-${index}`}
                  href={link.href}
                  target={link.targetBlank ? '_blank' : undefined}
                  rel={link.targetBlank ? 'noopener noreferrer' : undefined}
                  title={link.title}
                  data-testid={`panel-link-${panel.id}-${index}`}
                  onClick={event => event.stopPropagation()}
                >
                  {link.title}
                </a>
              ))}
            </span>
          ) : null}
          <span className="dash-panel-spacer" />
          <span className={`dash-panel-state ${state}`} title={stateLabel(state)} />
          <PanelMenu
            panel={panel}
            editable={actions.editable}
            showLegend={showLegend}
            onToggleLegend={toggleLegend}
            actions={actions}
          />
        </header>
        <div className={'dash-panel-body' + (panel.type === 'text' ? '' : ' pad')}>
          {unsupported ? (
            <div className="dash-panel-error">
              <strong>当前版本不会执行该面板</strong>
              <span>{unsupported}</span>
              <pre className="dash-unsupported">{JSON.stringify(panel.raw, null, 2).slice(0, 1800)}</pre>
            </div>
          ) : panel.type === 'text' ? (
            <div className="dash-text-panel">
              <Md text={asString(asRecord(panel.raw.options).content) || asString(panel.raw.content)} />
            </div>
          ) : state === 'loading' ? (
            slow ? <div className="dash-loading" role="status"><span className="dash-loading-dot" />查询中…</div> : null
          ) : state === 'error' ? (
            <div className="dash-panel-error" role="alert">
              <strong>{result?.error?.status ? `HTTP ${result.error.status}` : '查询失败'}</strong>
              <span>{result?.error?.message || '没有返回查询结果'}</span>
              {warnings.length > 0 ? <span>{warnings.slice(0, 3).join('；')}</span> : null}
            </div>
          ) : state === 'empty' ? (
            <div className="dash-panel-empty">
              <span>{asString(asRecord(asRecord(panel.fieldConfig.defaults)).noValue) || 'No data'}</span>
            </div>
          ) : (
            <PanelVisualization
              panel={panel}
              series={prepared.series}
              result={result!}
              range={range}
              variables={variables}
              showLegend={showLegend}
              onInspect={actions.onInspect}
            />
          )}
          {state === 'done' && warnings.length ? (
            <div className="dash-panel-warning" title={warnings.join('\n')}>
              <TriangleAlert size={12} /> {warnings[0]}
              {warnings.length > 1 ? ` (+${warnings.length - 1})` : null}
            </div>
          ) : null}
        </div>
      </div>
    </article>
  );
}

function PanelMenu({
  panel,
  editable,
  showLegend,
  onToggleLegend,
  actions,
}: {
  panel: DashboardPanel;
  editable?: boolean;
  showLegend: boolean;
  onToggleLegend: () => void;
  actions: PanelActionHandlers;
}) {
  const [open, setOpen] = useState(false);
  const menuRef = useRef<HTMLDetailsElement>(null);
  const rawItems: Array<{
    id: string;
    label: string;
    shortcut?: string;
    icon?: ReactNode;
    disabled?: boolean;
    reason?: string;
    danger?: boolean;
    run?: () => void;
  }> = [
    { id: 'view', label: '查看', shortcut: 'v', run: () => actions.onView?.(panel) },
    {
      id: 'edit', label: '编辑', shortcut: 'e', disabled: !editable || !actions.onEdit,
      reason: !editable ? '当前仪表盘不可编辑' : '没有编辑处理函数', run: () => actions.onEdit?.(panel),
    },
    {
      id: 'explore', label: '在 Explore 打开', shortcut: 'p x', disabled: !actions.onExplore,
      reason: '当前面板没有可打开的 Explore 处理函数', run: () => actions.onExplore?.(panel),
    },
    {
      id: 'inspect', label: 'Inspect · Data', shortcut: 'i', run: () => actions.onInspect?.(panel, 'data'),
    },
    {
      id: 'inspect-json', label: '查看 Panel JSON', icon: <Braces size={13} />,
      run: () => actions.onInspect?.(panel, 'json'),
    },
    {
      id: 'time-range',
      label: '时间设置',
      icon: <Clock3 size={13} />,
      disabled: !actions.onTimeRange,
      reason: '当前视图不能修改面板时间范围',
      run: () => actions.onTimeRange?.(panel),
    },
    {
      id: 'copy', label: '复制面板', shortcut: 'p c', icon: <Copy size={13} />,
      disabled: !actions.onCopy, run: () => actions.onCopy?.(panel),
    },
    {
      id: 'duplicate', label: '创建副本', shortcut: 'p d',
      disabled: !editable || !actions.onDuplicate, reason: '需要在桌面端布局编辑模式',
      run: () => actions.onDuplicate?.(panel),
    },
    {
      id: 'paste', label: '粘贴面板', shortcut: 'p v',
      disabled: !editable || !actions.onPastePanel, reason: '需要在桌面端布局编辑模式',
      run: () => actions.onPastePanel?.(),
    },
    {
      id: 'copy-style', label: '复制样式', icon: <Copy size={13} />,
      disabled: !actions.onCopyStyle, run: () => actions.onCopyStyle?.(panel),
    },
    {
      id: 'paste-style', label: '粘贴样式',
      disabled: !editable || !actions.onPasteStyle || !actions.hasCopiedStyle,
      reason: !actions.hasCopiedStyle ? '还没有复制面板样式' : '需要在桌面端布局编辑模式',
      run: () => actions.onPasteStyle?.(panel),
    },
    {
      id: 'help', label: 'Help', icon: <Info size={13} />,
      run: () => actions.onInspect?.(panel, 'help'),
    },
    {
      id: 'legend', label: showLegend ? '隐藏图例' : '显示图例', shortcut: 'p l',
      run: onToggleLegend,
    },
    {
      id: 'delete', label: '删除面板', shortcut: 'p r', icon: <Trash2 size={13} />, danger: true,
      disabled: !editable || !actions.onDelete, reason: '当前仪表盘不可编辑',
      run: () => actions.onDelete?.(panel),
    },
  ];
  const seen = new Set<string>();
  const items = rawItems.filter(item => {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return true;
  });

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown, true);
    return () => document.removeEventListener('mousedown', onDown, true);
  }, [open]);

  return (
    <details className="dash-menu" ref={menuRef} open={open} onToggle={e => setOpen(e.currentTarget.open)}>
      <summary aria-label="面板菜单"><MoreHorizontal size={15} /></summary>
      <div
        className="dash-menu-popover"
        role="menu"
        onKeyDown={(event) => {
          const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
          if (!buttons.length) return;
          const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
          if (event.key === 'Escape') {
            event.preventDefault();
            setOpen(false);
          } else if (event.key === 'ArrowDown') {
            event.preventDefault();
            buttons[(current + 1) % buttons.length]?.focus();
          } else if (event.key === 'ArrowUp') {
            event.preventDefault();
            buttons[(current - 1 + buttons.length) % buttons.length]?.focus();
          } else if (event.key === 'Home') {
            event.preventDefault();
            buttons[0]?.focus();
          } else if (event.key === 'End') {
            event.preventDefault();
            buttons[buttons.length - 1]?.focus();
          }
        }}
      >
        {items.map(item => (
          <button
            type="button"
            role="menuitem"
            key={item.id}
            data-action-id={item.id}
            disabled={item.disabled}
            title={item.disabled ? item.reason : undefined}
            className={item.danger ? 'danger' : undefined}
            onClick={(event) => {
              event.stopPropagation();
              setOpen(false);
              item.run?.();
            }}
          >
            {item.icon}
            <span>{item.label}</span>
            {item.shortcut ? <kbd>{item.shortcut}</kbd> : null}
          </button>
        ))}
      </div>
    </details>
  );
}

function PanelVisualization({
  panel,
  series,
  result,
  range,
  variables,
  showLegend,
  onInspect,
}: {
  panel: DashboardPanel;
  series: QuerySeries[];
  result: DashboardPanelResult;
  range: { from: number; to: number };
  variables?: Record<string, string | string[]>;
  showLegend: boolean;
  onInspect?: (panel: DashboardPanel, tab?: string) => void;
}) {
  const values = series.flatMap(item => item.points.map(([, v]) => Number(v))).filter(Number.isFinite);
  const globalRange = numericRange(values);
  if (panel.type === 'stat') {
    return <StatPanel panel={panel} series={series} range={range} variables={variables} />;
  }
  if (panel.type === 'table') {
    return <TablePanel panel={panel} series={series} range={range} variables={variables} />;
  }
  if (panel.type === 'gauge') {
    return <GaugePanel panel={panel} series={series} range={range} variables={variables} globalRange={globalRange} />;
  }
  if (panel.type === 'bargauge') {
    return <BarGaugePanel panel={panel} series={series} range={range} variables={variables} globalRange={globalRange} />;
  }
  if (panel.type === 'piechart') {
    return <PiePanel panel={panel} series={series} range={range} variables={variables} showLegend={showLegend} />;
  }
  if (panel.type === 'barchart' || panel.type === 'histogram' || panel.type === 'heatmap') {
    return <CategoricalPanel panel={panel} series={series} range={range} variables={variables} showLegend={showLegend} />;
  }
  return (
    <TimeseriesPanel
      panel={panel}
      series={series}
      range={range}
      variables={variables}
      showLegend={showLegend}
      onInspect={onInspect}
    />
  );
}

function TimeseriesPanel({
  panel,
  series,
  range,
  variables,
  showLegend,
  onInspect,
}: {
  panel: DashboardPanel;
  series: QuerySeries[];
  range: { from: number; to: number };
  variables?: Record<string, string | string[]>;
  showLegend: boolean;
  onInspect?: (panel: DashboardPanel, tab?: string) => void;
}) {
  const theme = useTheme();
  const nav = useNavigate();
  const ref = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const clickRef = useRef<(params: unknown) => void>(() => {});
  const values = series.flatMap(item => item.points.map(([, v]) => Number(v))).filter(Number.isFinite);
  const nr = numericRange(values);
  const fieldConfig = asRecord(panel.fieldConfig);
  const custom = asRecord(asRecord(fieldConfig.defaults).custom);
  const drawStyle = asString(custom.drawStyle);
  const chartType: 'line' | 'bar' | 'area' = drawStyle === 'bars'
    ? 'bar'
    : drawStyle === 'line' && asNumber(custom.fillOpacity, 0) > 0 ? 'area' : 'line';
  const height = Math.max(78, panel.gridPos.h * 30 + Math.max(0, panel.gridPos.h - 1) * 8 - 48);

  useEffect(() => {
    if (!ref.current) return;
    chart.current = echarts.init(ref.current);
    chart.current.on('click', (params: unknown) => clickRef.current(params));
    const ro = new ResizeObserver(() => chart.current?.resize());
    ro.observe(ref.current);
    return () => {
      ro.disconnect();
      chart.current?.dispose();
      chart.current = null;
    };
  }, []);

  useEffect(() => {
    if (!chart.current) return;
    const displays = series.map((item, index) => {
      const name = item.name || seriesName(item, index);
      const last = lastNumericValue(item);
      const display = computeFieldDisplay({
        value: last,
        fieldConfig,
        ctx: {
          name,
          labels: item.labels ?? {},
          refId: item.refId,
          frameIndex: 0,
          seriesIndex: index,
          panelType: panel.type,
          allValues: values,
          fieldMin: nr.min,
          fieldMax: nr.max,
        },
        timeRange: range,
        variables,
      });
      return { item, name, last, display };
    });
    const thresholds = asArray(asRecord(asRecord(fieldConfig.defaults).thresholds).steps).map(asRecord);
    const axisColor = css('--t3', '#6b7785');
    const lineColor = css('--line', '#e3e5ed');
    const formatted = (value: number) => formatFieldValue(value, asRecord(fieldConfig.defaults));
    const colorMode = asString(asRecord(panel.raw.timeCompare).colorMode) || 'standard';
    const seriesColors = displays.map((entry) => {
      const refId = entry.item.refId ?? '';
      const baseRef = refId.endsWith('__compare') ? refId.slice(0, -'__compare'.length) : '';
      const base = baseRef
        ? displays.find(item =>
          item.item.refId === baseRef && sameLabelSet(item.item.labels ?? {}, entry.item.labels ?? {}))
        : undefined;
      return cssColor(
        base?.display.color ?? entry.display.color,
        paletteColor(entry.item.labels ?? {}, base?.name ?? entry.name),
      ) ?? '#5794f2';
    });

    chart.current.setOption({
      animation: false,
      backgroundColor: 'transparent',
      color: seriesColors,
      grid: { left: 52, right: 18, top: 12, bottom: showLegend ? 45 : 24, containLabel: false },
      legend: showLegend ? {
        type: 'scroll',
        bottom: 3,
        left: 48,
        right: 12,
        icon: 'roundRect',
        textStyle: { color: axisColor, fontSize: 10 },
      } : { show: false },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'line' },
        formatter: (params: unknown) => tooltipHtml(params, displays, formatted, colorMode),
      },
      xAxis: {
        type: 'time',
        min: range.from,
        max: range.to,
        axisLine: { lineStyle: { color: lineColor } },
        axisLabel: { color: axisColor, fontSize: 10, hideOverlap: true },
        splitLine: { show: false },
      },
      yAxis: {
        type: 'value',
        splitNumber: 4,
        axisLabel: { color: axisColor, fontSize: 10, formatter: (value: number) => compactAxis(value, asRecord(fieldConfig.defaults)) },
        splitLine: { lineStyle: { color: css('--line-soft', '#f0f2f5') } },
      },
      series: displays.map(({ item, name, display }, seriesIndex) => {
        const compare = (item.refId ?? '').endsWith('__compare');
        return {
        name,
        type: chartType === 'bar' ? 'bar' : 'line',
        sampling: chartType === 'bar' ? undefined : 'lttb',
        showSymbol: item.points.length <= 1,
        symbolSize: 7,
        smooth: false,
        barMaxWidth: 18,
        lineStyle: { width: 1.7, type: compare ? 'dashed' : 'solid' },
        areaStyle: chartType === 'area' ? { opacity: 0.18 } : undefined,
        itemStyle: { color: seriesColors[seriesIndex] || cssColor(display.color, undefined) || undefined },
        data: item.points.map(([ts, value]) => [Number(ts), Number(value)]),
        markLine: thresholds.length ? {
          silent: true,
          symbol: 'none',
          label: { show: false },
          lineStyle: { type: 'dashed', width: 1 },
          data: thresholds
            .filter(step => step.value != null)
            .map((step, index) => ({
              yAxis: Number(step.value),
              lineStyle: { color: cssColor(asString(step.color), paletteColor({}, String(index))) ?? '#5794f2' },
            })),
        } : undefined,
        };
      }),
    }, true);
    clickRef.current = (raw) => {
      const params = raw as { seriesName?: string; value?: [number, number]; componentType?: string };
      if (params.componentType !== 'series') return;
      const found = displays.find(item => item.name === params.seriesName);
      if (!found) return;
      const display = computeFieldDisplay({
        value: params.value?.[1],
        fieldConfig,
        ctx: {
          name: found.name,
          labels: found.item.labels ?? {},
          refId: found.item.refId,
          frameIndex: 0,
          seriesIndex: displays.indexOf(found),
          panelType: panel.type,
          fieldMin: nr.min,
          fieldMax: nr.max,
        },
        timeRange: { from: range.from, to: params.value?.[0] ?? range.to },
        variables,
        calc: 'last',
      });
      const link = display.links[0];
      if (link) {
        if (link.href.startsWith('#/')) nav(link.href.slice(1));
        else if (link.targetBlank) window.open(link.href, '_blank', 'noopener');
        else window.location.href = link.href;
      }
    };
  }, [panel, series, range.from, range.to, variables, showLegend, theme, values, nav]);

  return <div ref={ref} className="dash-echart" style={{ height, width: '100%' }} />;
}

function StatPanel({
  panel,
  series,
  range,
  variables,
}: {
  panel: DashboardPanel;
  series: QuerySeries[];
  range: { from: number; to: number };
  variables?: Record<string, string | string[]>;
}) {
  const allValues = series.flatMap(item => item.points.map(([, value]) => Number(value))).filter(Number.isFinite);
  const nr = numericRange(allValues);
  const first = series[0];
  const value = first ? reduceSeriesValue(first, panelReduceCalc(panel)) : null;
  const display = computeFieldDisplay({
    value,
    fieldConfig: asRecord(panel.fieldConfig),
    ctx: {
      name: first?.name || panel.title,
      labels: first?.labels ?? {},
      refId: first?.refId,
      frameIndex: 0,
      seriesIndex: 0,
      panelType: panel.type,
      allValues,
      fieldMin: nr.min,
      fieldMax: nr.max,
    },
    timeRange: range,
    variables,
  });
  const sparkline = first ? seriesToMetricSeries(first, paletteColor(first.labels ?? {}, first.name || 'stat')) : null;
  return (
    <div className="dash-stat-panel">
      <span
        className="dash-stat-value"
        style={display.color ? { color: cssColor(display.color, undefined) } : undefined}
        title={display.text}
      >
        {display.text || asString(asRecord(asRecord(panel.fieldConfig.defaults)).noValue) || 'No data'}
      </span>
      {sparkline && first.points.length > 1 ? (
        <div className="dash-stat-spark">
          <Chart series={[sparkline]} height={Math.max(34, panel.gridPos.h * 14)} range={range} />
        </div>
      ) : null}
      <DataLinks display={display} />
    </div>
  );
}

function TablePanel({
  panel,
  series,
  range,
  variables,
}: {
  panel: DashboardPanel;
  series: QuerySeries[];
  range: { from: number; to: number };
  variables?: Record<string, string | string[]>;
}) {
  const [sort, setSort] = useState<{ key: string; dir: 'asc' | 'desc' } | null>(null);
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(10);
  const allValues = series.flatMap(item => item.points.map(([, value]) => Number(value))).filter(Number.isFinite);
  const nr = numericRange(allValues);
  const rows = series.map((item, index) => {
    const values = item.points.map(([, value]) => Number(value)).filter(Number.isFinite);
    const last = item.points.length ? Number(item.points[item.points.length - 1][1]) : null;
    const avg = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
    const min = values.length ? Math.min(...values) : null;
    const max = values.length ? Math.max(...values) : null;
    const name = item.name || seriesName(item, index);
    return { item, index, name, last, avg, min, max };
  });
  const labels = [...new Set(rows.flatMap(row => Object.keys(row.item.labels ?? {})))].sort();
  const columns: Array<{ key: string; label: string; numeric?: boolean; value: (row: typeof rows[number]) => string | number | null }> = [
    { key: 'Series', label: 'Series', value: row => row.name },
    ...labels.map(label => ({
      key: `label:${label}`, label, value: (row: typeof rows[number]) => row.item.labels?.[label] ?? '—',
    })),
    { key: 'Last', label: 'Last', numeric: true, value: row => row.last },
    { key: 'Avg', label: 'Avg', numeric: true, value: row => row.avg },
    { key: 'Min', label: 'Min', numeric: true, value: row => row.min },
    { key: 'Max', label: 'Max', numeric: true, value: row => row.max },
  ];
  const sortedRows = useMemo(() => {
    if (!sort) return rows;
    const col = columns.find(column => column.key === sort.key);
    if (!col) return rows;
    return [...rows].sort((a, b) => {
      const av = col.value(a);
      const bv = col.value(b);
      let cmp = 0;
      if (typeof av === 'number' && typeof bv === 'number') cmp = av - bv;
      else if (av == null && bv == null) cmp = 0;
      else if (av == null) cmp = 1;
      else if (bv == null) cmp = -1;
      else cmp = String(av).localeCompare(String(bv), 'zh-CN');
      return sort.dir === 'asc' ? cmp : -cmp;
    });
  }, [rows, columns, sort]);
  useEffect(() => { setPage(0); }, [series, sort, pageSize]);
  const totalPages = Math.max(1, Math.ceil(sortedRows.length / pageSize));
  const currentPage = Math.min(page, totalPages - 1);
  const pagedRows = sortedRows.slice(currentPage * pageSize, currentPage * pageSize + pageSize);
  const toggleSort = (key: string) => {
    setSort(prev => {
      if (!prev || prev.key !== key) return { key, dir: 'asc' };
      if (prev.dir === 'asc') return { key, dir: 'desc' };
      return null;
    });
  };
  const cellDisplay = (row: typeof rows[number], columnKey: string, value: number | null) => {
    const display = computeFieldDisplay({
      value,
      fieldConfig: asRecord(panel.fieldConfig),
      ctx: {
        name: columnKey,
        labels: row.item.labels ?? {},
        refId: row.item.refId,
        frameIndex: 0,
        seriesIndex: row.index,
        panelType: panel.type,
        allValues,
        fieldMin: nr.min,
        fieldMax: nr.max,
      },
      timeRange: range,
      variables,
    });
    return display;
  };
  const config = asRecord(asRecord(panel.fieldConfig.defaults).custom);
  const footer = Array.isArray(config.footer) ? config.footer.map(asRecord) : [];
  const totals = footer.filter(item => item.show !== false).length > 0;
  return (
    <div className="dash-table-wrap" data-testid={`dash-table-${panel.id}`}>
      <table className="dash-table dash-field-table">
        <thead>
          <tr>
            {columns.map(column => (
              <th key={column.key} className={column.numeric ? 'num' : undefined}>
                <button
                  type="button"
                  className="dash-table-sort"
                  onClick={() => toggleSort(column.key)}
                  title={`排序 ${column.label}`}
                  data-testid={`table-sort-${panel.id}-${column.key}`}
                >
                  {column.label}
                  {sort?.key === column.key ? (sort.dir === 'asc' ? ' ↑' : ' ↓') : ''}
                </button>
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {pagedRows.map(row => (
            <tr key={`${row.name}-${row.index}`}>
              {columns.map(column => {
                const value = column.value(row);
                if (!column.numeric) {
                  return (
                    <td key={column.key} className={column.key.startsWith('label:') ? 'mono' : undefined} title={String(value ?? '')}>
                      {value ?? '—'}
                    </td>
                  );
                }
                const numeric = typeof value === 'number' ? value : null;
                const display = cellDisplay(row, column.key, numeric);
                const firstLink = display.links[0];
                return (
                  <td
                    key={column.key}
                    className="num"
                    style={display.color ? { color: cssColor(display.color, undefined) } : undefined}
                    title={display.warnings.join('；') || display.text}
                  >
                    {firstLink && isSafeLink(firstLink.href) ? (
                      <a
                        href={firstLink.href}
                        target={firstLink.targetBlank ? '_blank' : undefined}
                        rel={firstLink.targetBlank ? 'noopener noreferrer' : undefined}
                        onClick={event => event.stopPropagation()}
                      >
                        {display.text || '—'}
                      </a>
                    ) : (display.text || '—')}
                  </td>
                );
              })}
            </tr>
          ))}
          {totals ? (
            <tr className="dash-table-total">
              <td>Total</td>
              {columns.slice(1).map(column => {
                if (!column.numeric) return <td key={column.key} />;
                const sum = sortedRows.reduce((acc, row) => {
                  const value = column.value(row);
                  return acc + (typeof value === 'number' ? value : 0);
                }, 0);
                const display = cellDisplay(rows[0] ?? { item: { refId: '', labels: {} } as QuerySeries, index: 0, name: '', last: null, avg: null, min: null, max: null }, column.key, sum);
                return <td key={column.key} className="num">{display.text || '—'}</td>;
              })}
            </tr>
          ) : null}
        </tbody>
      </table>
      <div className="dash-table-pager" data-testid={`table-pager-${panel.id}`}>
        <span>{sortedRows.length ? `${currentPage * pageSize + 1}–${Math.min(sortedRows.length, (currentPage + 1) * pageSize)} / ${sortedRows.length}` : '0 rows'}</span>
        <button type="button" disabled={currentPage <= 0} onClick={() => setPage(p => Math.max(0, p - 1))}>上一页</button>
        <button type="button" disabled={currentPage >= totalPages - 1} onClick={() => setPage(p => Math.min(totalPages - 1, p + 1))}>下一页</button>
        <select value={pageSize} onChange={e => setPageSize(Number(e.target.value))} aria-label="每页行数">
          {[10, 25, 50].map(size => <option value={size} key={size}>{size} / 页</option>)}
        </select>
      </div>
    </div>
  );
}

function GaugePanel({
  panel,
  series,
  range,
  variables,
  globalRange,
}: {
  panel: DashboardPanel;
  series: QuerySeries[];
  range: { from: number; to: number };
  variables?: Record<string, string | string[]>;
  globalRange: { min?: number; max?: number };
}) {
  const theme = useTheme();
  const ref = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const first = series[0];
  const value = first ? reduceSeriesValue(first, panelReduceCalc(panel)) : null;
  const display = computeFieldDisplay({
    value,
    fieldConfig: asRecord(panel.fieldConfig),
    ctx: {
      name: first?.name || panel.title, labels: first?.labels ?? {},
      refId: first?.refId, frameIndex: 0, seriesIndex: 0, panelType: panel.type,
      fieldMin: globalRange.min, fieldMax: globalRange.max,
    },
    timeRange: range,
    variables,
  });
  const min = asNumber(asRecord(asRecord(panel.fieldConfig.defaults).min), globalRange.min ?? 0);
  const max = asNumber(asRecord(asRecord(panel.fieldConfig.defaults).max), Math.max(globalRange.max ?? 100, min + 1));
  const height = Math.max(90, panel.gridPos.h * 30 + Math.max(0, panel.gridPos.h - 1) * 8 - 54);
  useEffect(() => {
    if (!ref.current) return;
    chart.current = echarts.init(ref.current);
    const ro = new ResizeObserver(() => chart.current?.resize());
    ro.observe(ref.current);
    return () => { ro.disconnect(); chart.current?.dispose(); chart.current = null; };
  }, []);
  useEffect(() => {
    if (!chart.current) return;
    const steps = asArray(asRecord(asRecord(panel.fieldConfig.defaults).thresholds).steps).map(asRecord);
    const colors = steps.length
      ? steps.map(step => cssColor(asString(step.color), '#5794f2') ?? '#5794f2')
      : ['#5794f2'];
    chart.current.setOption({
      animation: false,
      series: [{
        type: 'gauge',
        min, max,
        progress: { show: true, width: 12, itemStyle: { color: cssColor(display.color, '#5794f2') } },
        axisLine: { lineStyle: { width: 12, color: colors.length > 1 ? colors.map((c, i) => [i / (colors.length - 1), c]) : [[1, colors[0]]] } },
        axisTick: { show: false },
        splitLine: { show: false },
        axisLabel: { distance: 14, color: css('--t3', '#6b7785'), fontSize: 9 },
        pointer: { show: false },
        detail: {
          valueAnimation: false,
          offsetCenter: [0, '12%'],
          color: display.color ? cssColor(display.color, undefined) : css('--t1', '#1a2932'),
          fontSize: Math.min(26, Math.max(14, panel.gridPos.h * 2.2)),
          formatter: () => display.text || '—',
        },
        data: [{ value: value ?? min }],
      }],
    }, true);
  }, [display.text, display.color, min, max, value, theme, panel.fieldConfig]);
  return <div ref={ref} className="dash-echart" style={{ height, width: '100%' }} />;
}

function BarGaugePanel({
  panel,
  series,
  range,
  variables,
  globalRange,
}: {
  panel: DashboardPanel;
  series: QuerySeries[];
  range: { from: number; to: number };
  variables?: Record<string, string | string[]>;
  globalRange: { min?: number; max?: number };
}) {
  const max = Math.max(globalRange.max ?? 1, 1e-9);
  const min = globalRange.min ?? 0;
  return (
    <div className="dash-bargauge">
      {series.slice(0, 12).map((item, index) => {
        const value = reduceSeriesValue(item, panelReduceCalc(panel));
        const display = computeFieldDisplay({
          value,
          fieldConfig: asRecord(panel.fieldConfig),
          ctx: {
            name: item.name || seriesName(item, index), labels: item.labels ?? {},
            refId: item.refId, frameIndex: 0, seriesIndex: index, panelType: panel.type,
            fieldMin: globalRange.min, fieldMax: globalRange.max,
          },
          timeRange: range,
          variables,
        });
        const pct = value == null ? 0 : Math.max(0, Math.min(100, ((value - min) / (max - min || 1)) * 100));
        return (
          <div className="dash-bargauge-row" key={`${display.text}-${index}`}>
            <span title={item.name || seriesName(item, index)}>{item.name || seriesName(item, index)}</span>
            <div className="dash-bargauge-track">
              <i style={{ width: `${pct}%`, background: cssColor(display.color, '#5794f2') }} />
            </div>
            <strong>{display.text || '—'}</strong>
          </div>
        );
      })}
    </div>
  );
}

function PiePanel({
  panel,
  series,
  range,
  variables,
  showLegend,
}: {
  panel: DashboardPanel;
  series: QuerySeries[];
  range: { from: number; to: number };
  variables?: Record<string, string | string[]>;
  showLegend: boolean;
}) {
  const theme = useTheme();
  const ref = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const height = Math.max(90, panel.gridPos.h * 30 + Math.max(0, panel.gridPos.h - 1) * 8 - 54);
  useEffect(() => {
    if (!ref.current) return;
    chart.current = echarts.init(ref.current);
    const ro = new ResizeObserver(() => chart.current?.resize());
    ro.observe(ref.current);
    return () => { ro.disconnect(); chart.current?.dispose(); chart.current = null; };
  }, []);
  useEffect(() => {
    if (!chart.current) return;
    const colors = palette();
    const data = series.map((item, index) => {
      const name = item.name || seriesName(item, index);
      const value = reduceSeriesValue(item, panelReduceCalc(panel));
      const display = computeFieldDisplay({
        value,
        fieldConfig: asRecord(panel.fieldConfig),
        ctx: {
          name, labels: item.labels ?? {}, refId: item.refId,
          frameIndex: 0, seriesIndex: index, panelType: panel.type,
        },
        timeRange: range,
        variables,
      });
      return { name, value: value == null ? 0 : Math.max(0, value), itemStyle: { color: cssColor(display.color, colors[index % colors.length]) } };
    });
    chart.current.setOption({
      animation: false,
      tooltip: { trigger: 'item', valueFormatter: (value: number) => formatUnit(value, asString(asRecord(asRecord(panel.fieldConfig.defaults)).unit)) },
      legend: showLegend ? { bottom: 4, textStyle: { color: css('--t3', '#6b7785'), fontSize: 10 } } : { show: false },
      series: [{
        type: 'pie',
        radius: ['42%', '70%'],
        center: ['50%', showLegend ? '46%' : '50%'],
        avoidLabelOverlap: true,
        label: { color: css('--t2', '#4a5a66'), fontSize: 10 },
        data,
      }],
    }, true);
  }, [panel, series, range, variables, showLegend, theme]);
  return <div ref={ref} className="dash-echart" style={{ height, width: '100%' }} />;
}

function CategoricalPanel({
  panel,
  series,
  range,
  variables,
  showLegend,
}: {
  panel: DashboardPanel;
  series: QuerySeries[];
  range: { from: number; to: number };
  variables?: Record<string, string | string[]>;
  showLegend: boolean;
}) {
  const theme = useTheme();
  const ref = useRef<HTMLDivElement>(null);
  const chart = useRef<echarts.ECharts | null>(null);
  const height = Math.max(90, panel.gridPos.h * 30 + Math.max(0, panel.gridPos.h - 1) * 8 - 54);
  useEffect(() => {
    if (!ref.current) return;
    chart.current = echarts.init(ref.current);
    const ro = new ResizeObserver(() => chart.current?.resize());
    ro.observe(ref.current);
    return () => { ro.disconnect(); chart.current?.dispose(); chart.current = null; };
  }, []);
  useEffect(() => {
    if (!chart.current) return;
    const colors = palette();
    const calc = panelReduceCalc(panel);
    let names = series.map((item, index) => item.name || seriesName(item, index));
    let values = series.map((item, index) => {
      const value = reduceSeriesValue(item, calc);
      const display = computeFieldDisplay({
        value,
        fieldConfig: asRecord(panel.fieldConfig),
        ctx: {
          name: names[index], labels: item.labels ?? {}, refId: item.refId,
          frameIndex: 0, seriesIndex: index, panelType: panel.type,
        },
        timeRange: range,
        variables,
      });
      return { value: value == null ? 0 : value, color: cssColor(display.color, colors[index % colors.length]) };
    });
    if (panel.type === 'histogram') {
      const buckets = histogramBuckets(series, calc);
      if (buckets.length) {
        names = buckets.map(item => `≤ ${item.le}`);
        values = buckets.map(item => ({ value: item.value, color: cssColor(undefined, colors[item.index % colors.length]) }));
      }
    }
    if (panel.type === 'heatmap') {
      const { xLabels, yLabels: heatRows, data } = heatmapMatrix(series, range);
      const flatValues = data.map(item => item[2]);
      chart.current.setOption({
        animation: false,
        grid: { left: 100, right: 18, top: 12, bottom: showLegend ? 42 : 28 },
        tooltip: { position: 'top' },
        xAxis: { type: 'category', data: xLabels, axisLabel: { color: css('--t3', '#6b7785'), fontSize: 9 } },
        yAxis: { type: 'category', data: heatRows, axisLabel: { color: css('--t3', '#6b7785'), fontSize: 9 } },
        visualMap: { show: false, min: Math.min(...flatValues, 0), max: Math.max(...flatValues, 1), inRange: { color: ['#1f60c4', '#5794f2', '#73bf69', '#f2cc0c', '#f2495c'] } },
        series: [{ type: 'heatmap', data }],
      }, true);
      return;
    }
    chart.current.setOption({
      animation: false,
      grid: { left: 72, right: 18, top: 12, bottom: showLegend ? 52 : 30 },
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      legend: showLegend && panel.type !== 'histogram' ? { bottom: 3, textStyle: { color: css('--t3', '#6b7785'), fontSize: 10 } } : { show: false },
      xAxis: {
        type: 'category',
        data: names,
        axisLabel: { color: css('--t3', '#6b7785'), fontSize: 9, rotate: names.some(n => n.length > 12) ? 28 : 0, overflow: 'truncate', width: 100 },
        axisLine: { lineStyle: { color: css('--line', '#e3e5ed') } },
      },
      yAxis: {
        type: 'value',
        axisLabel: { color: css('--t3', '#6b7785'), fontSize: 10 },
        splitLine: { lineStyle: { color: css('--line-soft', '#f0f2f5') } },
      },
      series: [{
        type: 'bar',
        barMaxWidth: panel.type === 'histogram' ? 40 : 26,
        data: values.map(v => ({ value: v.value, itemStyle: { color: v.color } })),
      }],
    }, true);
  }, [panel, series, range, variables, showLegend, theme]);
  return <div ref={ref} className="dash-echart" style={{ height, width: '100%' }} />;
}

function DataLinks({ display }: { display: FieldDisplay }) {
  if (!display.links.length) return null;
  return (
    <div className="dash-data-links">
      {display.links.map((link, index) => (
        <a
          key={`${link.href}-${index}`}
          href={isSafeLink(link.href) ? link.href : undefined}
          target={link.targetBlank ? '_blank' : undefined}
          rel={link.targetBlank ? 'noreferrer' : undefined}
        >
          <ExternalLink size={11} /> {link.title}
        </a>
      ))}
    </div>
  );
}

function toQuerySeries(item: DashboardPanelResult['series'][number]): QuerySeries {
  return {
    refId: item.refId,
    name: item.name,
    labels: item.labels ?? {},
    points: item.points.map(([ts, value]) => [Number(ts), Number(value)] as [number, number]),
  };
}

function seriesToMetricSeries(item: QuerySeries, color: string): MetricSeries {
  return {
    name: item.name || '',
    points: item.points.map(([ts, value]) => ({ ts: Number(ts), value: Number(value) })),
    color,
    chart: 'line',
  };
}

function seriesName(item: QuerySeries, index: number): string {
  const labels = Object.entries(item.labels ?? {}).map(([k, v]) => `${k}=${v}`).join(', ');
  return labels ? `{${labels}}` : `series ${index + 1}`;
}

function lastNumericValue(item: QuerySeries): number | null {
  for (let i = item.points.length - 1; i >= 0; i--) {
    const value = Number(item.points[i][1]);
    if (Number.isFinite(value)) return value;
  }
  return null;
}


function queryVisualState(result: DashboardPanelResult | undefined, loading: boolean): string {
  if (loading && !result) return 'loading';
  if (!result) return 'loading';
  if (result.state === 'error') return 'error';
  if (result.state === 'empty' || result.series.length === 0) return 'empty';
  return 'done';
}

function stateLabel(state: string): string {
  switch (state) {
    case 'done': return '查询成功';
    case 'loading': return '查询中';
    case 'error': return '查询失败';
    case 'empty': return '无数据';
    default: return '等待查询';
  }
}

function tooltipHtml(
  params: unknown,
  displays: Array<{ item: QuerySeries; name: string; display: FieldDisplay }>,
  formatter: (value: number) => string,
  colorMode: string,
): string {
  const list = Array.isArray(params) ? params : [params];
  const rows = list.map((raw) => {
    const item = raw as { seriesName?: string; value?: [number, number]; color?: string; seriesIndex?: number };
    const value = Number(item.value?.[1]);
    const field = displays[item.seriesIndex ?? 0];
    const refId = field?.item.refId ?? '';
    let deltaHtml = '';
    if (refId.endsWith('__compare')) {
      const baseRef = refId.slice(0, -'__compare'.length);
      const base = displays.find(entry =>
        entry.item.refId === baseRef && sameLabelSet(entry.item.labels ?? {}, field?.item.labels ?? {}));
      const ts = item.value?.[0];
      const basePoint = base?.item.points.find(point => Number(point[0]) === Number(ts));
      const baseValue = basePoint == null ? null : Number(basePoint[1]);
      if (baseValue != null && Number.isFinite(baseValue)) {
        const delta = value - baseValue;
        const good = colorMode === 'inverted' ? delta <= 0 : delta >= 0;
        const deltaColor = colorMode === 'same-as-value'
          ? (field?.display.color ? cssColor(field.display.color, undefined) : css('--primary', '#006cc2'))
          : good
            ? css('--ok-pill', '#17803f')
            : css('--bad-pill', '#c62828');
        deltaHtml = `<em style="color:${escapeHtml(deltaColor ?? '#4a5a66')}">Δ ${delta >= 0 ? '+' : ''}${escapeHtml(formatter(delta))}</em>`;
      }
    }
    return `<div class="dash-tooltip-row"><i style="background:${escapeHtml(item.color ?? '#5794f2')}"></i><span>${escapeHtml(item.seriesName ?? '')}</span><strong>${escapeHtml(field?.display.text || formatter(value))}</strong>${deltaHtml}</div>`;
  }).join('');
  const ts = (list[0] as { value?: [number, number] } | undefined)?.value?.[0];
  return `<div class="dash-tooltip"><div class="dash-tooltip-time">${escapeHtml(ts ? new Date(ts).toLocaleString('zh-CN', { hour12: false }) : '')}</div>${rows}</div>`;
}

function sameLabelSet(a: Record<string, string>, b: Record<string, string>): boolean {
  const aKeys = Object.keys(a).sort();
  const bKeys = Object.keys(b).sort();
  return aKeys.length === bKeys.length
    && aKeys.every((key, index) => key === bKeys[index] && a[key] === b[key]);
}

function compactAxis(value: number, config: Record<string, unknown>): string {
  const numeric = Number(value);
  if (['percent', 'percentunit'].includes(asString(config.unit))) return `${Math.round(numeric)}%`;
  if (Math.abs(numeric) >= 1e9) return `${(numeric / 1e9).toFixed(1)}B`;
  if (Math.abs(numeric) >= 1e6) return `${(numeric / 1e6).toFixed(1)}M`;
  if (Math.abs(numeric) >= 1e3) return `${(numeric / 1e3).toFixed(1)}K`;
  return String(Number(numeric.toFixed(2)));
}

function css(name: string, fallback: string): string {
  if (typeof document === 'undefined') return fallback;
  return getComputedStyle(document.documentElement).getPropertyValue(name).trim() || fallback;
}

function cssColor(color: string | undefined, fallback: string | undefined): string | undefined {
  if (!color) return fallback;
  const named: Record<string, string> = {
    green: css('--ok', '#40c565'),
    red: css('--bad', '#ec354b'),
    yellow: css('--warn', '#f99d00'),
    orange: css('--warn', '#f99d00'),
    blue: css('--primary', '#006cc2'),
    purple: '#b877d9',
    'semi-dark-red': css('--bad', '#ec354b'),
    'semi-dark-green': css('--ok', '#40c565'),
    'semi-dark-orange': css('--warn', '#f99d00'),
    'super-light-green': '#d8f5d9',
    'light-green': '#96d98d',
    'dark-green': '#1b855e',
    'light-blue': '#8ab8ff',
    'dark-blue': '#1f60c4',
  };
  return named[color] ?? color;
}

function palette(): string[] {
  return ['#5794f2', '#73bf69', '#f2cc0c', '#ff9830', '#f2495c', '#b877d9', '#8ab8ff', '#6edff6'];
}

function paletteColor(labels: Record<string, string>, name: string): string {
  const key = Object.values(labels).join('|') || name;
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
  return palette()[Math.abs(hash) % palette().length];
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, ch => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[ch] ?? ch);
}

