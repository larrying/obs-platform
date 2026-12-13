// 散点图：X = cpu_cores、Y = mem_bytes，一点一行（一行 = 接口 rows[] 的一项，没有合成点）。
//
// 轴上限用 niceMax（CPU：1/2/2.5/5×10ⁿ）/ niceMaxBytes（内存：1/2/4/8×1024ⁿ）
// 包住当前最大行值，刻度 5 条（0、¼、½、¾、上限）。
// 接口没给 cpu 或 mem 的行画不出来，跳过并在图例里说清楚有几个（不补 0 —— 补出来的
// 点会落在原点，看起来像「这台机器几乎不用资源」）。
// 自绘 SVG 而不用 ECharts：几十个点，悬停出容器名 / 点击开抽屉比新增一种图表类型更直接。
//
// 尺寸（docs/product/ui-review.md R6）：这是一页里的一个紧凑区块，不单独占一张大卡片——
// viewBox 宽高比 1160×200、渲染高度写死 196，配下面一行图例合计 ≈ 215，
// 区块（含 28px 头）不超过 260。
// DOM 契约：containers-scatter。
import { useState } from 'react';
import { fmtBytes, fmtCores } from './format';
import { niceMax, niceMaxBytes, rowKey, statusHealth, type ContainerRow } from './model';

const STATUS_COLOR = {
  ok: 'var(--ok)',
  warn: 'var(--warn)',
  bad: 'var(--bad)',
  nodata: 'var(--t3)',
} as const;

/** 能画的点：两个轴都有值。 */
type Plotted = ContainerRow & { cpu_cores: number; mem_bytes: number };

interface Props {
  rows: ContainerRow[];
  activeId: string;
  onOpen: (row: ContainerRow) => void;
}

export function ContainerScatter({ rows, activeId, onOpen }: Props) {
  // 悬停按下标记：容器名在集群里不唯一（一个 Deployment 的多个 Pod 同名），按名字高亮会一次亮一片。
  const [hover, setHover] = useState<number | null>(null);
  const W = 1160, H = 200, L = 66, R = 18, T = 16, B = 42;
  const plotted = rows.filter((r): r is Plotted => typeof r.cpu_cores === 'number' && typeof r.mem_bytes === 'number');
  const skipped = rows.length - plotted.length;
  const maxCpu = niceMax(Math.max(0, ...plotted.map(r => r.cpu_cores)));
  const maxMem = niceMaxBytes(Math.max(0, ...plotted.map(r => r.mem_bytes)));
  const px = (v: number) => L + Math.min(1, Math.max(0, v / maxCpu)) * (W - L - R);
  const py = (v: number) => T + (1 - Math.min(1, Math.max(0, v / maxMem))) * (H - T - B);
  const ticks = [0, 0.25, 0.5, 0.75, 1];
  const counts = (['ok', 'warn', 'bad', 'nodata'] as const)
    .map(h => [h, plotted.filter(r => statusHealth(r.status) === h).length] as const)
    .filter(([, n]) => n > 0);

  return (
    <div data-testid="containers-scatter">
      <svg
        viewBox={`0 0 ${W} ${H}`}
        role="img"
        aria-label="容器 CPU 与内存散点图"
        style={{ width: '100%', height: 196, display: 'block' }}
      >
        {ticks.map(t => (
          <g key={'x' + t}>
            <line x1={px(maxCpu * t)} y1={py(0)} x2={px(maxCpu * t)} y2={py(maxMem)} stroke="var(--line)" strokeWidth={1} />
            <text x={px(maxCpu * t)} y={H - 22} fontSize={10} fill="var(--t3)" textAnchor="middle">{fmtCores(maxCpu * t)}</text>
          </g>
        ))}
        {ticks.map(t => (
          <g key={'y' + t}>
            <line x1={px(0)} y1={py(maxMem * t)} x2={px(maxCpu)} y2={py(maxMem * t)} stroke="var(--line)" strokeWidth={1} />
            <text x={px(0) - 8} y={py(maxMem * t) + 3.5} fontSize={10} fill="var(--t3)" textAnchor="end">{fmtBytes(maxMem * t)}</text>
          </g>
        ))}
        <text x={px(maxCpu / 2)} y={H - 4} fontSize={10} fill="var(--t3)" textAnchor="middle">CPU（核，上限 {fmtCores(maxCpu)}）</text>
        <text x={14} y={py(maxMem / 2)} fontSize={10} fill="var(--t3)" textAnchor="middle" transform={`rotate(-90 14 ${py(maxMem / 2)})`}>
          内存（上限 {fmtBytes(maxMem)}）
        </text>
        {plotted.map((row, i) => {
          const cx = px(row.cpu_cores);
          const cy = py(row.mem_bytes);
          const on = hover === i || activeId === row.name;
          // 靠右的点把名字放左边，避免标签超出画布
          const flip = cx > W - 160;
          return (
            <g
              key={rowKey(row, i)}
              onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)}
              onClick={() => onOpen(row)}
              style={{ cursor: 'pointer' }}
            >
              <title>{`${row.name} · CPU ${fmtCores(row.cpu_cores)} 核 · 内存 ${fmtBytes(row.mem_bytes)} · ${row.status}`}</title>
              <circle
                cx={cx}
                cy={cy}
                r={on ? 7 : 5.5}
                fill={STATUS_COLOR[statusHealth(row.status)]}
                stroke={activeId === row.name ? 'var(--brand)' : 'var(--surface)'}
                strokeWidth={activeId === row.name ? 2.5 : 1.5}
              />
              {/* 透明命中区：小点也能悬停到 */}
              <circle cx={cx} cy={cy} r={13} fill="transparent" />
              {on && (
                <text x={flip ? cx - 11 : cx + 11} y={cy - 9} fontSize={11} fill="var(--t1)" textAnchor={flip ? 'end' : 'start'} className="mono">
                  {row.name}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <div className="row" style={{ gap: 12, fontSize: 11, marginTop: 4, flexWrap: 'wrap' }}>
        {counts.map(([h, n]) => (
          <span key={h} className="row" style={{ gap: 5 }}>
            <i style={{ width: 9, height: 9, borderRadius: 5, background: STATUS_COLOR[h], display: 'inline-block' }} />
            <span className="dim">{h === 'ok' ? 'running' : h === 'warn' ? 'pending' : h === 'bad' ? 'terminated' : 'unknown'} · {n} 个</span>
          </span>
        ))}
        {skipped > 0 && <span className="dim">{skipped} 个容器缺 CPU/内存指标，未画点</span>}
      </div>
    </div>
  );
}
