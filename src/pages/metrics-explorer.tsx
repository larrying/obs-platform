// 指标（真实数据）：GET /api/v1/metrics/catalog + GET /api/v1/metrics/{name}/metadata
// + POST /api/v1/query(signal=metrics)。数据来自公司已有采集系统（Prometheus 协议），我们只查询。
//
// 交互对照 docs/interaction-design.md：
//   P1 查询条：表达式可编辑、回车运行、聚合/分组/步长生成可见 PromQL、状态写进 URL（可深链复现）
//   P2 结果区：折线/面积/柱状三种画法切换不重置查询；图例给出每条序列的 avg/min/max/last
//   P3 详情抽屉：点图例项 / 点指标名 → 右侧抽屉显示 metadata，Esc 关闭，不跳页
//   P5 四态：骨架屏（>800ms 才出现）/ 原地错误块（含 503 中文原因 + 重试）/ 空态（一个可执行动作）/ 正常
//
// 两条自研能力保留（都只吃真实序列，不再有任何 mock 序列）：
//   - 公式 formulas：对本次查询返回的序列做四则运算（#n = 第 n 条序列），结果是派生序列；
//   - Watchdog 异常横幅：对每条序列算 z-score，|z|>3 取最显著的前几条，点一条缩放到该时刻。
//
// 数字口径：metrics-series-count 的 N 恒等于接口返回的 series.length；
// 图例统计由 points 现算（纯函数在 src/data/metrics.ts，脚本可用同一份 JSON 复算）。
import { useEffect, useMemo, useState } from 'react';
import { Badge } from '@obs/ui';
import { CircleAlert } from 'lucide-react';
import { Chart, toast, winLabel, winToRange } from '../ui';
import { useGlobalWin, useUrlState } from '../hooks';
import { AnomalyBanner, detectSpikes, evalFormula, type Spike } from '../components/MetricFormula';
import { MetricsCatalogPanel } from '../components/metrics/MetricsCatalogPanel';
import { MetricsQueryBar } from '../components/metrics/MetricsQueryBar';
import { MetricsLegend, type LegendRow } from '../components/metrics/MetricsLegend';
import { MetricDetailDrawer } from '../components/metrics/MetricDetailDrawer';
import { MetricsEmpty, MetricsError, MetricsSkeleton } from '../components/metrics/MetricsStates';
import { useMetricMetadata, useMetricsCatalog, useMetricsQuery } from '../components/metrics/useMetrics';
import {
  AGGREGATIONS,
  buildExpression,
  seriesName,
  stepForSpan,
  stepLabel,
  type Aggregation,
  type MetricCatalogEntry,
} from '../data/metrics';

type GraphType = 'line' | 'area' | 'bars';

const GRAPH_TYPES: { value: GraphType; label: string }[] = [
  { value: 'line', label: '折线' },
  { value: 'area', label: '面积' },
  { value: 'bars', label: '柱状' },
];

/** 序列配色：按接口返回顺序取色，图例圆点与折线必须同色。 */
const PALETTE = ['#632ca6', '#006cc2', '#2f9e44', '#c2410c', '#b5179e', '#0b7285', '#7a5c00', '#4c6ef5'];

interface PlotRow extends LegendRow {
  points: { ts: number; value: number }[];
  /** 这一行属于哪个指标（用于详情抽屉）；表达式被聚合掉 __name__ 时回落到目录选中的指标。 */
  metricName: string;
}

export default function Metrics() {
  const [gwin, setGwin] = useGlobalWin('6h');
  const [u, setU] = useUrlState({
    metric: '',
    expr: '',
    agg: 'avg',
    group: '',
    step: 'auto',
    graph: 'line',
    formula: '',
    // 目录的搜索词与类型筛选也写进 URL：刷新后仍在同一个视图（同 P1 的「可复现」要求）
    q: '',
    ct: '',
  });
  const [runTick, setRunTick] = useState(0);
  // 表达式草稿与已提交表达式分开：打字不触发查询，回车/运行才提交（P1）。
  const [draft, setDraft] = useState(u.expr);
  const [zoom, setZoom] = useState<{ from: number; to: number } | null>(null);
  const [detail, setDetail] = useState('');

  const agg: Aggregation = (AGGREGATIONS as readonly string[]).includes(u.agg) ? (u.agg as Aggregation) : 'avg';
  const graph: GraphType = u.graph === 'area' || u.graph === 'bars' ? u.graph : 'line';

  // 时间范围跟随顶栏；runTick 参与依赖，点运行时重新取「现在」（否则窗口停在首次渲染）。
  const range = useMemo(() => winToRange(gwin), [gwin, runTick]); // eslint-disable-line react-hooks/exhaustive-deps
  const step = u.step === 'auto' ? stepForSpan(range.to - range.from) : u.step;

  const catalog = useMetricsCatalog();
  const selected: MetricCatalogEntry | null = useMemo(
    () => catalog.data?.metrics.find(m => m.name === u.metric) ?? null,
    [catalog.data, u.metric],
  );
  // 分组下拉的候选来自 metadata（真实标签）；抽屉复用同一份缓存，不重复请求。
  const selectedMeta = useMetricMetadata(u.metric);
  const detailMeta = useMetricMetadata(detail);

  const params = u.expr.trim() ? { from: range.from, to: range.to, expr: u.expr, step } : null;
  const q = useMetricsQuery(params, runTick);
  const series = useMemo(() => (q.data?.type === 'series' ? q.data.series : []), [q.data]);
  const dataReady = q.data !== null;

  useEffect(() => {
    setDraft(u.expr);
  }, [u.expr]);
  useEffect(() => {
    setZoom(null);
  }, [gwin]);

  const run = () => {
    const next = draft.trim();
    if (!next) {
      toast('表达式为空：先从左侧目录选指标，或直接写 PromQL');
      return;
    }
    setZoom(null);
    setU({ expr: next });
    setRunTick(t => t + 1);
  };

  // 选指标 = 用当前的聚合/分组生成一次表达式并立刻查询（生成结果在框里可见、可改）。
  const selectMetric = (m: MetricCatalogEntry) => {
    setZoom(null);
    setU({ metric: m.name, expr: buildExpression({ metric: m.name, type: m.type, agg, group: u.group }) });
  };

  // 改聚合/分组：只有「已知指标」时才能重写表达式；手写表达式不覆盖（页面上有明示）。
  const regenerate = (patch: { agg?: Aggregation; group?: string }) => {
    const nextAgg = patch.agg ?? agg;
    const nextGroup = patch.group ?? u.group;
    const next: { agg: string; group: string; expr?: string } = { agg: nextAgg, group: nextGroup };
    if (u.metric) {
      next.expr = buildExpression({ metric: u.metric, type: selected?.type, agg: nextAgg, group: nextGroup });
    }
    setU(next);
  };

  // 图例 / 图表：接口序列在前，公式序列在后；两者都只由真实 points 派生。
  const plotRows = useMemo<PlotRow[]>(() => {
    const rows: PlotRow[] = series.map((s, i) => ({
      key: `s${i}`,
      name: seriesName(s.labels, u.metric),
      color: PALETTE[i % PALETTE.length],
      values: s.points.map(([, v]) => v),
      points: s.points.map(([ts, value]) => ({ ts, value })),
      // 后端把 __name__ 从 labels 里去掉了，指标名只能来自「当前选中的目录指标」
      metricName: u.metric,
    }));
    const src = u.formula.trim();
    if (!src) return rows;
    const r = evalFormula(src, series.map(s => s.points.map(([ts, value]) => ({ ts, value }))));
    if (!r.ok) return rows;
    rows.push({
      key: 'formula',
      name: src,
      color: PALETTE[series.length % PALETTE.length],
      values: r.points.map(p => p.value),
      points: r.points,
      metricName: u.metric,
      formula: true,
    });
    return rows;
  }, [series, u.formula, u.metric]);

  const formulaError = useMemo(() => {
    const src = u.formula.trim();
    if (!src || dataReady === false) return null;
    const r = evalFormula(src, series.map(s => s.points.map(([ts, value]) => ({ ts, value }))));
    return r.ok ? null : r.error;
  }, [u.formula, series, dataReady]);

  const spikes = useMemo(() => detectSpikes(plotRows), [plotRows]);
  const zoomTo = (sp: Spike) => {
    const half = Math.max(5 * 60_000, Math.min(45 * 60_000, Math.round((range.to - range.from) / 8)));
    setZoom({ from: sp.ts - half, to: sp.ts + half });
    toast(`已缩放到 ${new Date(sp.ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })} 附近`);
  };

  const groupOptions = useMemo(() => {
    const names = new Set<string>(selectedMeta.data?.labels.map(l => l.name) ?? []);
    for (const s of series) for (const k of Object.keys(s.labels)) if (k !== '__name__') names.add(k);
    if (u.group) names.add(u.group);
    return [...names].sort();
  }, [selectedMeta.data, series, u.group]);

  const openDetail = (name?: string) => {
    const target = (name ?? u.metric).trim();
    if (!target) {
      toast('无法确定指标名：从左侧目录选一个指标，或在表达式里直接写指标名');
      return;
    }
    setDetail(target);
  };

  const clearEmpty = () => {
    if (u.group) regenerate({ group: '' });
    else setGwin('24h');
  };

  const firstMetric = catalog.data?.metrics[0];
  const stats = q.data?.stats ?? null;

  return (
    <div className="sg-page flex h-full min-h-0 flex-col bg-page text-t1" data-testid="metrics-page">
      <header className="sg-toolbar flex h-12 shrink-0 items-center gap-2 border-b border-line bg-surface px-4">
        <h1 className="sg-title m-0 font-sans text-[20px] font-semibold tracking-tight text-t1">指标</h1>
        <Badge variant="muted">真实数据 · /api/v1/query</Badge>
        {/* .sg-badge 自带白色文字，只有配 .warn/.bad/.ok 的实心底色才可读，因此只在告警态加 */}
        <Badge
          variant={catalog.error && catalog.error.status === 503 ? 'warn' : 'muted'}
          className={catalog.error && catalog.error.status === 503 ? 'sg-badge warn' : undefined}
          data-testid="metrics-source-badge"
          title="目录接口返回的数据源类型"
        >
          {catalog.error && catalog.error.status === 503 ? '未配置数据源' : (catalog.data?.source ?? 'prometheus')}
        </Badge>
        <span className="sg-sub ml-auto text-note text-t3">
          时间窗跟随顶栏（{gwin}）；指标/表达式/聚合写进 URL，可复制分享
        </span>
      </header>

      {catalog.error && catalog.error.status === 503 ? (
        <div
          data-testid="metrics-error"
          className="sg-panel mx-4 mt-3 flex items-center gap-2 rounded-ctl border border-warn/40 bg-warn/10 px-3 py-2 text-note text-warn"
          role="alert"
        >
          <CircleAlert className="h-3.5 w-3.5 shrink-0" />
          <span className="min-w-0">
            指标数据源未配置：服务器没有指向 Prometheus 协议地址（OBS_PROM_URL）。这是部署配置问题，不是表达式写错——
            配好后「重试」即可，本页不显示任何伪造的空图。
          </span>
          <button type="button" className="ml-auto shrink-0 text-primary hover:underline" onClick={catalog.retry}>
            重试
          </button>
        </div>
      ) : null}

      <div className="sg-split flex min-h-0 flex-1">
        <MetricsCatalogPanel
          state={catalog}
          search={u.q ?? ''}
          onSearch={v => setU({ q: v })}
          type={u.ct ?? ''}
          onType={v => setU({ ct: v })}
          selected={u.metric}
          onSelect={selectMetric}
        />

        <div className="sg-panel flex min-h-0 min-w-0 flex-1 flex-col">
          <MetricsQueryBar
            metric={u.metric}
            metricType={selected?.type ?? ''}
            expr={draft}
            onExprChange={setDraft}
            onRun={run}
            agg={agg}
            onAgg={v => regenerate({ agg: v })}
            group={u.group}
            onGroup={v => regenerate({ group: v })}
            groupOptions={groupOptions}
            step={u.step}
            resolvedStep={step}
            onStep={v => setU({ step: v })}
            formula={u.formula}
            onFormula={v => setU({ formula: v })}
            formulaError={formulaError}
            loading={q.loading}
            onOpenDetail={() => openDetail()}
          />

          <div className="sg-panel-h flex h-9 shrink-0 items-center gap-3 border-b border-line bg-surface px-3 text-note">
            <span data-testid="metrics-series-count" className="sg-num font-medium text-t1">
              {series.length} 条序列
            </span>
            <span className="text-t3">取自接口 series.length</span>
            <span data-testid="metrics-stats" className="sg-num text-t3">
              {stats
                ? `耗时 ${stats.durationMs}ms · 点数 ${stats.rowsScanned.toLocaleString('zh-CN')} · 步长 ${stepLabel(step)}`
                : '—'}
            </span>
            {u.formula.trim() && !formulaError ? <span className="text-t3">· 公式 1 条（客户端计算，不计入接口序列数）</span> : null}
            <span className="ml-auto flex items-center gap-2 text-t3">
              {q.loading ? <span>查询中…</span> : null}
              {zoom ? (
                <button type="button" className="text-primary hover:underline" onClick={() => setZoom(null)}>
                  重置缩放
                </button>
              ) : null}
            </span>
          </div>

          <div className="flex min-h-0 flex-1 flex-col gap-2 p-3">
            {dataReady && q.error ? (
              <div
                data-testid="metrics-error"
                className="flex items-center gap-2 rounded-ctl border border-bad/40 bg-bad/10 px-3 py-1.5 text-note text-bad"
                role="alert"
              >
                <span className="min-w-0 truncate">
                  刷新失败{q.error.status ? `（HTTP ${q.error.status}）` : ''}：{q.error.message}；下方仍是上一次成功的结果
                </span>
                <button type="button" className="ml-auto shrink-0 text-primary hover:underline" onClick={() => setRunTick(t => t + 1)}>
                  重试
                </button>
              </div>
            ) : null}

            {spikes.length > 0 ? <AnomalyBanner spikes={spikes} activeTs={zoom ? (zoom.from + zoom.to) / 2 : undefined} onPick={zoomTo} /> : null}

            <section className="sg-panel flex min-h-0 flex-1 flex-col rounded-lg border border-line bg-card">
              <header className="sg-panel-h flex h-8 shrink-0 items-center gap-2 border-b border-line px-3">
                <span className="font-sans text-note font-semibold text-t1">图形</span>
                <span className="text-[11px] text-t3">
                  {winLabel(gwin)} · 步长 {step} · {GRAPH_TYPES.find(g => g.value === graph)?.label}
                </span>
                {/* 皮肤层的下划线 tab：选中项用 .sg-tab.on（2px ink bar），不再叠底色 */}
                <div className="ml-auto inline-flex items-center gap-1" role="group" aria-label="图形类型">
                  {GRAPH_TYPES.map(g => (
                    <button
                      key={g.value}
                      type="button"
                      data-testid={`metrics-graph-${g.value}`}
                      aria-pressed={graph === g.value}
                      onClick={() => setU({ graph: g.value })}
                      className={'sg-tab transition-colors ' + (graph === g.value ? 'on font-semibold' : '')}
                    >
                      {g.label}
                    </button>
                  ))}
                </div>
              </header>

              {!u.expr.trim() ? (
                <MetricsEmpty
                  title="还没有查询"
                  desc="从左侧指标目录选一个指标（会自动生成 PromQL），或在查询条里手写表达式后按回车。"
                  actionLabel={firstMetric ? `选「${firstMetric.name}」开始` : catalog.error ? '重试加载指标目录' : '等待指标目录…'}
                  onAction={() => (firstMetric ? selectMetric(firstMetric) : catalog.retry())}
                />
              ) : !dataReady ? (
                q.slow ? (
                  <div className="flex min-h-0 flex-1 flex-col p-2">
                    <MetricsSkeleton />
                  </div>
                ) : q.error ? (
                  <MetricsError failure={q.error} onRetry={() => setRunTick(t => t + 1)} />
                ) : (
                  <div className="flex-1" />
                )
              ) : series.length === 0 ? (
                <MetricsEmpty
                  title="这个时间窗内没有数据"
                  desc={`表达式 ${u.expr} 在 ${winLabel(gwin)} 返回 0 条序列${u.group ? `（按 ${u.group} 分组）` : ''}。可以清除分组、放宽时间范围，或换一个指标。`}
                  actionLabel={u.group ? '清除分组' : '扩大到过去 24 小时'}
                  onAction={clearEmpty}
                />
              ) : (
                <div className="min-h-0 flex-1 p-2" data-testid="metrics-chart">
                  <Chart
                    height={272}
                    range={zoom ?? { from: range.from, to: range.to }}
                    series={plotRows.map(r => ({
                      name: r.name,
                      color: r.color,
                      chart: graph === 'bars' ? 'bar' : graph,
                      points: r.points,
                    }))}
                  />
                </div>
              )}
            </section>

            {dataReady && plotRows.length > 0 ? (
              <div className="max-h-[220px] min-h-[96px] shrink-0">
                <MetricsLegend rows={plotRows} onOpen={row => openDetail(row.metricName)} />
              </div>
            ) : null}
          </div>
        </div>
      </div>

      <MetricDetailDrawer metric={detail} onClose={() => setDetail('')} state={detailMeta} />
    </div>
  );
}
