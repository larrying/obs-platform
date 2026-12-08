// 单个评估器的分数分布：10 档直方图（0–1，每档 0.1）+ n / 均值 / 中位数 / 低分率。
// 四个数字全部由 model.ts 的 distribution() 算出，公式写在标题行 tooltip 里，可用明细表手算复核。
import { useMemo } from 'react';
import * as echarts from 'echarts';
import { useTheme } from '../../ui';
import { BIN_COUNT, LOW_SCORE_BELOW, distribution } from './model';
import { EChart, cssVar } from './EChart';

const num = (v: number | null, d = 3) => (v == null ? '—' : v.toFixed(d));
const rate = (v: number | null) => (v == null ? '—' : `${(v * 100).toFixed(1)}%`);

/** 档位标签：'0.0–0.1' … '0.9–1.0'（最后一档含 1.0，见 model.binOf）。 */
const binLabel = (i: number) => `${(i / BIN_COUNT).toFixed(1)}–${((i + 1) / BIN_COUNT).toFixed(1)}`;

export function ScoreHistogram({ evaluator, scores }: { evaluator: string; scores: number[] }) {
  const theme = useTheme();
  const dist = useMemo(() => distribution(scores), [scores]);

  const option = useMemo<echarts.EChartsOption>(() => {
    const labels = dist.bins.map(b => binLabel(b.index));
    return {
      animation: false,
      grid: { left: 36, right: 8, top: 8, bottom: 22 },
      tooltip: { trigger: 'axis', axisPointer: { type: 'shadow' } },
      xAxis: {
        type: 'category',
        data: labels,
        axisTick: { show: false },
        axisLine: { lineStyle: { color: cssVar('--line', '#e3e5ed') } },
        // 10 档在窄卡片里放不下全标签：显示档位起点，完整区间在 tooltip 里
        axisLabel: {
          color: cssVar('--t3', '#7a8794'),
          fontSize: 10,
          interval: 1,
          formatter: (v: string) => v.split('–')[0],
        },
      },
      yAxis: {
        type: 'value',
        splitNumber: 2,
        splitLine: { lineStyle: { color: cssVar('--surface-3', '#f0f2f5') } },
        axisLabel: { color: cssVar('--t3', '#7a8794'), fontSize: 10, minInterval: 1 },
      },
      series: [{
        name: evaluator,
        type: 'bar',
        barCategoryGap: '18%',
        itemStyle: { color: cssVar('--primary', '#632ca6'), opacity: 0.85 },
        data: dist.bins.map(b => b.count),
      }],
    };
    // theme 参与依赖：深浅色切换后轴与文字颜色要重读 CSS 变量
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dist, evaluator, theme]);

  return (
    <div data-testid={`sa-hist-${evaluator}`}
      style={{ border: '1px solid var(--line)', borderRadius: 'var(--r)', padding: '6px 8px 4px', background: 'var(--surface)' }}
      title={`评估器 ${evaluator}：score 分 ${BIN_COUNT} 档（0–1，每档 ${(1 / BIN_COUNT).toFixed(1)}）`}>
      <div className="row" style={{ justifyContent: 'space-between', gap: 6 }}>
        <span className="mono" title={evaluator}>{evaluator}</span>
        <span className="dim" style={{ fontSize: 11.5 }}>n={dist.n}</span>
      </div>
      <EChart option={option} height={104} />
      <div className="dim" style={{ fontSize: 11.5, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}
        title={`均值 = Σscore/n；中位数 = 排序后取中（偶数个取中间两数平均）；低分率 = (score < ${LOW_SCORE_BELOW} 的条数)/n`}>
        均值 {num(dist.mean)} · 中位数 {num(dist.median)} · 低分率 {rate(dist.lowRate)}
      </div>
    </div>
  );
}
