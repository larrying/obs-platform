// 图表视图：按 severity 堆叠的时间序列（对应 POST /api/v1/query 的 series 响应）。
//
// 照搬 SigNoz LogsExplorerChart：固定按 severity 分组、语义色固定（不随系列顺序变）、
// 图例置底、点击柱子把时间窗下钻到该桶（SigNoz 是拖选；我们用点击，少一个拖拽手势）。
import { useEffect, useRef } from 'react';
import * as echarts from 'echarts';
import { nf, useTheme } from '../../ui';
import type { LogSeries } from '../../data/logs';
import { severityColor } from './format';

const SEVERITY_ORDER = ['TRACE', 'DEBUG', 'INFO', 'WARN', 'ERROR', 'FATAL'];

function severityLabel(labels: Record<string, string>): string {
  return labels.severity ?? labels['severity_text'] ?? (Object.values(labels).join('/') || 'all');
}

function rank(label: string): number {
  const i = SEVERITY_ORDER.indexOf(label.toUpperCase());
  return i < 0 ? SEVERITY_ORDER.length : i;
}

/** ECharts 用 canvas，读不到 CSS 变量，必须显式取（与 src/ui.tsx 的做法一致）。 */
function cssVar(name: string, fallback: string): string {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

export function SeverityChart({
  series,
  from,
  to,
  stepMs,
  onDrill,
  height = 340,
}: {
  series: LogSeries[];
  from: number;
  to: number;
  /** 桶宽（来自响应 stats.stepMs），点击下钻时用它算出桶区间。 */
  stepMs: number;
  onDrill: (from: number, to: number) => void;
  height?: number;
}) {
  const theme = useTheme();
  const hostRef = useRef<HTMLDivElement>(null);
  const inst = useRef<echarts.ECharts | null>(null);
  const drillRef = useRef(onDrill);
  const stepRef = useRef(stepMs);

  useEffect(() => {
    drillRef.current = onDrill;
    stepRef.current = stepMs;
  }, [onDrill, stepMs]);

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    inst.current = echarts.init(el);
    inst.current.on('click', (params: unknown) => {
      const data = (params as { data?: [number, number] }).data;
      if (Array.isArray(data) && typeof data[0] === 'number') {
        drillRef.current(data[0], data[0] + Math.max(60_000, stepRef.current));
      }
    });
    const ro = new ResizeObserver(() => inst.current?.resize());
    ro.observe(el);
    return () => {
      ro.disconnect();
      inst.current?.dispose();
      inst.current = null;
    };
  }, []);

  useEffect(() => {
    const chart = inst.current;
    if (!chart) return;
    const sorted = [...series].sort((a, b) => rank(severityLabel(a.labels)) - rank(severityLabel(b.labels)));
    const axis = { color: cssVar('--t2', '#4a5a66'), fontSize: 12, hideOverlap: true };
    chart.setOption(
      {
        animation: false,
        grid: { left: 56, right: 16, top: 16, bottom: 46 },
        tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
        legend: {
          bottom: 0,
          icon: 'rect',
          itemWidth: 10,
          itemHeight: 10,
          itemGap: 16,
          textStyle: { color: cssVar('--t2', '#4a5a66'), fontSize: 12 },
        },
        xAxis: {
          type: 'time',
          min: from,
          max: to,
          minInterval: 60_000,
          splitNumber: 6,
          axisLine: { lineStyle: { color: cssVar('--line', '#e3e5ed') } },
          axisLabel: {
            ...axis,
            formatter: (v: number) => {
              const d = new Date(Number(v));
              const p = (n: number) => String(n).padStart(2, '0');
              return `${p(d.getHours())}:${p(d.getMinutes())}`;
            },
          },
          splitLine: { show: false },
        },
        yAxis: {
          type: 'value',
          splitNumber: 4,
          splitLine: { lineStyle: { color: cssVar('--surface-3', '#f0f2f5') } },
          axisLabel: { ...axis, formatter: (v: number) => nf(v) },
        },
        series: sorted.map(s => {
          const label = severityLabel(s.labels);
          return {
            name: label,
            type: 'bar',
            stack: 'severity',
            barMaxWidth: 14,
            emphasis: { focus: 'series' },
            itemStyle: { color: severityColor(label), opacity: 0.9 },
            data: s.points.map(([ts, v]) => [ts, v]),
          };
        }),
      },
      true,
    );
    // theme 参与依赖：深色/浅色切换后坐标轴与图例颜色要重读 CSS 变量
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [series, from, to, theme]);

  return <div ref={hostRef} style={{ height, width: '100%' }} data-testid="logs-chart" />;
}
