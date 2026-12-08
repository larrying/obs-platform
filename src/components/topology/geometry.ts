// 服务地图的几何与分档（纯函数，无 React）：分层布局、边线宽 3 档、颜色档位。
// 绘制与交互在 ServiceMapGraph.tsx 里；页面只负责取数与筛选。
import type { AMapNode } from '../../data/agentApi';

export type Tone = 'ok' | 'warn' | 'bad';

/** 错误率三档（与全站表格 rowTone / Pill 的阈值一致：≤3 / 3–10 / >10）。 */
export const toneOf = (errorRate: number): Tone => (errorRate > 10 ? 'bad' : errorRate > 3 ? 'warn' : 'ok');

export const TONE_COLOR: Record<Tone, string> = { ok: 'var(--ok)', warn: 'var(--warn)', bad: 'var(--bad)' };
export const TONE_RANGE: [Tone, string][] = [['ok', '≤3%'], ['warn', '3–10%'], ['bad', '>10%']];

/** 列顺序 = 调用方向：服务 → 工具 → 模型。 */
export const KIND_ORDER = ['service', 'tool', 'model'] as const;
export const KIND_LABEL: Record<string, string> = { service: '服务', tool: '工具', model: '模型', call: '服务间调用' };

export const CANVAS_W = 1000;
export const NODE_W = 168;
export const NODE_H = 46;
// 第一列留出 84（半宽）+ 70（同列边的弓形外扩）的余量，服务↔服务的边才不会被画布左边界切掉
const COL_X = [200, 520, 860];
const BOW = 70;
const ROW_STEP = NODE_H + 14;
const PAD_Y = 30;
const MIN_H = 260;

export interface MapLayout {
  width: number;
  height: number;
  /** 节点 id → 画布坐标（节点中心） */
  pos: Map<string, { x: number; y: number }>;
  /** 三列的表头位置（画在画布上方的一行小字） */
  cols: { kind: string; label: string; x: number }[];
}

/** 未知 kind（后端将来加类型）落到服务列，而不是画到画布外。 */
const colOf = (kind: string) => {
  const i = (KIND_ORDER as readonly string[]).indexOf(kind);
  return i < 0 ? 0 : i;
};

/**
 * 分层布局：按 kind 分三列，列内按请求量降序、固定步长（NODE_H + 14）排开，
 * 所以节点之间不会重叠；列内多于画布高度时画布长高（外层容器滚动），不做缩排。
 */
export function layoutMap(nodes: AMapNode[]): MapLayout {
  const cols: AMapNode[][] = KIND_ORDER.map(() => []);
  for (const n of nodes) cols[colOf(n.kind)].push(n);
  for (const list of cols) list.sort((a, b) => b.requests - a.requests || a.name.localeCompare(b.name));

  const rows = Math.max(1, ...cols.map(c => c.length));
  const height = Math.max(MIN_H, rows * ROW_STEP - 14 + PAD_Y * 2);
  const pos = new Map<string, { x: number; y: number }>();
  cols.forEach((list, ci) => {
    const x = COL_X[ci];
    const used = list.length * ROW_STEP - 14;
    // 少节点时垂直居中，避免图被压在画布顶部、下方大片留白
    const top = list.length ? (height - used) / 2 + NODE_H / 2 : height / 2;
    list.forEach((n, i) => pos.set(n.id, { x, y: top + i * ROW_STEP }));
  });
  return {
    width: CANVAS_W,
    height,
    pos,
    cols: KIND_ORDER.map((k, i) => ({ kind: k, label: KIND_LABEL[k], x: COL_X[i] })),
  };
}

/**
 * 边归一化按「被调方类型」分桶：后端 note 写明服务间调用是最近 30 分钟采样、
 * 工具/模型是全窗口聚合，两者量级差一个数量级，共用一把尺会把服务间边压成发丝。
 * 后端边的 kind 是 "call"（服务→服务），归一化时并入 service 这一桶。
 */
export const edgeBucket = (kind: string) => (kind === 'call' ? 'service' : kind);

/**
 * 给一组边分配线宽档位（3 档）：先按被调方类型分桶，再按桶内的「调用量名次」三等分。
 * 用名次而不是绝对阈值，是因为三个桶的量级差一个数量级（见 edgeBucket 的说明）；
 * 同量的边必须同档，所以先按量去重，取每个量所在区间的中点分档
 * （桶里只有一种量时落在中档，不会因为「唯一一条边就是峰值」被画成最粗）。
 */
export function edgeTiers(edges: { kind: string; count: number }[]): (1 | 2 | 3)[] {
  const groups = new Map<string, number[]>();
  edges.forEach((e, i) => {
    const b = edgeBucket(e.kind);
    const list = groups.get(b);
    if (list) list.push(i); else groups.set(b, [i]);
  });
  const out: (1 | 2 | 3)[] = edges.map(() => 2);
  for (const idxs of groups.values()) {
    const levels = [...new Set(idxs.map(i => edges[i].count))].sort((a, b) => b - a);
    const tierOf = new Map(levels.map((v, rank) => {
      const frac = (rank + 0.5) / levels.length;
      return [v, (frac <= 1 / 3 ? 3 : frac < 2 / 3 ? 2 : 1) as 1 | 2 | 3];
    }));
    for (const i of idxs) out[i] = tierOf.get(edges[i].count) ?? 2;
  }
  return out;
}

export const TIER_WIDTH: Record<1 | 2 | 3, number> = { 1: 1.2, 2: 2.6, 3: 4.2 };

/**
 * 边的曲线：跨列的边从源节点右缘连到目标节点左缘；
 * 同列（服务↔服务）的边从左侧绕出去，否则整条边会被节点矩形盖住。
 */
export function edgePath(a: { x: number; y: number }, b: { x: number; y: number }): string {
  const sameCol = a.x === b.x;
  if (sameCol) {
    const outA = a.x - NODE_W / 2;
    const outB = b.x - NODE_W / 2;
    const bow = Math.min(outA, outB) - BOW;
    return `M${outA},${a.y} C${bow},${a.y} ${bow},${b.y} ${outB},${b.y}`;
  }
  const dir = b.x > a.x ? 1 : -1;
  const sx = a.x + (dir * NODE_W) / 2;
  const tx = b.x - (dir * NODE_W) / 2;
  const mx = (sx + tx) / 2;
  return `M${sx},${a.y} C${mx},${a.y} ${mx},${b.y} ${tx},${b.y}`;
}

/** 请求量 → RPS（窗口由后端返回的 from_ms/to_ms 决定，和数字同源）。 */
export function rpsText(requests: number, windowMs: number): string {
  const sec = Math.max(1, windowMs / 1000);
  const rps = requests / sec;
  if (requests <= 0) return '0/s';
  if (rps < 0.01) return '<0.01/s';
  if (rps >= 100) return Math.round(rps) + '/s';
  if (rps >= 10) return rps.toFixed(1) + '/s';
  return rps.toFixed(2) + '/s';
}

/**
 * 节点名按可用像素宽截断：中文名一个字的宽度 ≈ 字号，英文 ≈ 0.56 倍，
 * 只按字符数截会让中文名压出圆角矩形。
 */
export function fitLabel(s: string, widthPx: number, fontSize: number): string {
  const wide = (ch: string) => /[\u2e80-\u9fff\uff00-\uffef]/.test(ch);
  let w = 0;
  let out = '';
  for (const ch of s) {
    w += wide(ch) ? fontSize : fontSize * 0.56;
    if (w > widthPx) return out + '…';
    out += ch;
  }
  return out;
}
