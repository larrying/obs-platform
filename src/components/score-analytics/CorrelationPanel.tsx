// 两评估器相关：同一 trace 上的 (scoreA, scoreB) 散点 + 皮尔逊 r 与斯皮尔曼 ρ。
// 样本 < MIN_CORR_SAMPLE 时只报「样本不足（n=X）」，不输出会被当真的系数；
// 整列同值（离差平方和 = 0）时公式分母为 0，报「无法计算」而不是 0。
import { useCallback, useMemo, useRef, useState } from 'react';
import * as echarts from 'echarts';
import { Card, Select, useTheme } from '../../ui';
import { MIN_CORR_SAMPLE, pearson, spearman, type PairPoint } from './model';
import { EChart, cssVar } from './EChart';

const coef = (v: number | null) => (v == null ? '—' : v.toFixed(3));

// 散点图按容器宽度自适应：两列布局下每张面板只有 ~550px 宽，固定 240px 高会显得又矮又挤；
// 容器 < 700px 时高度降到 200，右侧留白 12 → 34（y 轴名字贴右边缘，窄容器里容易被裁）。
// 量的是外层 div 的宽度（ResizeObserver 只在浏览器回调里创建，本项目无 SSR）。
// 用回调 ref：空态与图表之间切换时宿主节点会被换掉，回调 ref 每次都能拿到新节点。
const NARROW_CONTAINER_WIDTH = 700;

function useHostWidth() {
  const [width, setWidth] = useState(0);
  const observer = useRef<ResizeObserver | null>(null);
  const ref = useCallback((el: HTMLDivElement | null) => {
    observer.current?.disconnect();
    if (!el) return;
    const ro = new ResizeObserver(entries => setWidth(Math.round(entries[0].contentRect.width)));
    ro.observe(el);
    observer.current = ro;
  }, []);
  return { ref, width };
}

export function CorrelationPanel({ points, nameA, nameB, names, onA, onB }: {
  points: PairPoint[];
  nameA: string;
  nameB: string;
  names: string[];
  onA: (v: string) => void;
  onB: (v: string) => void;
}) {
  const theme = useTheme();
  const xs = useMemo(() => points.map(p => p.a), [points]);
  const ys = useMemo(() => points.map(p => p.b), [points]);
  const r = useMemo(() => pearson(xs, ys), [xs, ys]);
  const rho = useMemo(() => spearman(xs, ys), [xs, ys]);
  const n = points.length;
  const insufficient = n < MIN_CORR_SAMPLE;
  const degenerate = !insufficient && (r == null || rho == null);

  // 同一坐标可能叠了多条 trace（分数只有 10 档，重复很常见）：先归组，点大小随条数增长，
  // 否则「一个点」会让人以为样本只有 1 条，而 n 明明写着 20。
  const groups = useMemo(() => {
    const m = new Map<string, { a: number; b: number; ids: string[] }>();
    for (const p of points) {
      const k = `${p.a}|${p.b}`;
      const g = m.get(k);
      if (g) g.ids.push(p.traceId);
      else m.set(k, { a: p.a, b: p.b, ids: [p.traceId] });
    }
    return [...m.values()];
  }, [points]);

  // width = 0 只在首帧（尚未量到）出现，按宽屏处理，避免窄/宽之间闪一下
  const { ref: hostRef, width } = useHostWidth();
  const narrow = width > 0 && width < NARROW_CONTAINER_WIDTH;
  const chartH = narrow ? 200 : 240;

  const option = useMemo<echarts.EChartsOption>(() => ({
    animation: false,
    grid: { left: 40, right: narrow ? 34 : 12, top: 14, bottom: 32 },
    tooltip: {
      trigger: 'item',
      formatter: (p: unknown) => {
        const d = (p as { data?: [number, number, number, string] }).data;
        if (!d) return '';
        return `${nameA} = ${d[0].toFixed(3)}<br/>${nameB} = ${d[1].toFixed(3)}<br/>${d[2]} 条 trace<br/>${d[3]}`;
      },
    },
    xAxis: {
      type: 'value', min: 0, max: 1, splitNumber: 5,
      name: nameA, nameLocation: 'middle', nameGap: 22,
      nameTextStyle: { color: cssVar('--t3', '#7a8794'), fontSize: 11 },
      axisLabel: { color: cssVar('--t3', '#7a8794'), fontSize: 10 },
      splitLine: { lineStyle: { color: cssVar('--surface-3', '#f0f2f5') } },
    },
    yAxis: {
      type: 'value', min: 0, max: 1, splitNumber: 5,
      name: nameB, nameLocation: 'end', nameGap: 6,
      nameTextStyle: { color: cssVar('--t3', '#7a8794'), fontSize: 11 },
      axisLabel: { color: cssVar('--t3', '#7a8794'), fontSize: 10 },
      splitLine: { lineStyle: { color: cssVar('--surface-3', '#f0f2f5') } },
    },
    series: [{
      type: 'scatter',
      // 点大小随该坐标上的 trace 条数增长（1 → 5px，4 → 10px，16 → 15px）
      symbolSize: (v: unknown) => {
        const n = Array.isArray(v) ? Number(v[2]) || 1 : 1;
        return 5 + Math.min(10, Math.sqrt(n) * 2.5);
      },
      itemStyle: { color: cssVar('--primary', '#632ca6'), opacity: 0.75 },
      data: groups.map(g => [g.a, g.b, g.ids.length, g.ids.slice(0, 3).join(', ') + (g.ids.length > 3 ? ' …' : '')]),
    }],
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [groups, nameA, nameB, theme, narrow]);

  // 另一侧已选的评估器不出现在本侧选项里：A≠B 是这个面板的前提
  const optionsFor = (other: string): [string, string][] =>
    names.filter(x => x !== other).map(x => [x, x] as [string, string]);

  // 头部右侧的 A/B 选择器不参与收缩：卡片头是 flex，窄屏时不给 flexShrink:0
  // 会让两个 select 被压窄、选项文字互相遮住；标题（.card-title）的 nowrap 由共享样式保证。
  return (
    <Card
      title="两评估器相关性"
      sub="同一 trace 上两个评估器的分数配对（重复取最新一条）"
      right={<div className="row" style={{ gap: 10, flexShrink: 0, whiteSpace: 'nowrap' }}>
        {/* 下拉给最小宽度：1440 下两块面板并列时曾被挤成 "em"/"late"，看不出选的是谁 */}
        <label className="row" style={{ gap: 4, fontSize: 12, flexShrink: 0 }}>
          <span className="dim">A</span>
          <span style={{ display: 'inline-block', minWidth: 104 }}>
            <Select value={nameA} onChange={onA} options={optionsFor(nameB)} />
          </span>
        </label>
        <label className="row" style={{ gap: 4, fontSize: 12, flexShrink: 0 }}>
          <span className="dim">B</span>
          <span style={{ display: 'inline-block', minWidth: 104 }}>
            <Select value={nameB} onChange={onB} options={optionsFor(nameA)} />
          </span>
        </label>
      </div>}
    >
      <div ref={hostRef}>
        {n === 0 ? (
          <div data-testid="sa-scatter" style={{ height: chartH, display: 'flex', alignItems: 'center', justifyContent: 'center' }}>
            <span className="dim">没有共同 trace 的评分：请选两个在同一条 trace 上都有分的评估器</span>
          </div>
        ) : (
          <EChart option={option} height={chartH} testId="sa-scatter" />
        )}
      </div>

      <div data-testid="sa-corr" style={{ marginTop: 6, fontSize: 12 }}>
        {insufficient ? (
          <div data-testid="sa-insufficient" style={{ color: 'var(--warn-ink, #c47a00)' }}>
            样本不足（n={n}）：至少需要 {MIN_CORR_SAMPLE} 条配对样本。
          </div>
        ) : (
          <div className="row" style={{ gap: 16, flexWrap: 'wrap' }}>
            <span>n = {n}</span>
            <span className="mono">pearson r = {coef(r)}</span>
            <span className="mono">spearman ρ = {coef(rho)}</span>
          </div>
        )}
        {degenerate && (
          <div data-testid="sa-corr-undefined" style={{ color: 'var(--warn-ink, #c47a00)', marginTop: 2 }}>
            无法计算：有一侧评分恒定（n={n}）。
          </div>
        )}
        <details className="dim" style={{ marginTop: 2, fontSize: 11.5 }}>
          <summary style={{ cursor: 'pointer' }}>计算公式</summary>
          <div style={{ wordBreak: 'break-word' }}>
            r = Σ(xᵢ-x̄)(yᵢ-ȳ) / √(Σ(xᵢ-x̄)² · Σ(yᵢ-ȳ)²)；ρ 把两侧换成平均秩（并列取平均名次）后套同一公式。
          </div>
        </details>
      </div>
    </Card>
  );
}
