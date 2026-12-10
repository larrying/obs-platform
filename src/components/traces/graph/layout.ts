// 链路拓扑图（J3）的分层布局与视口换算：纯函数、无 React、无第三方库。
// 绘制与交互在 TraceGraphView.tsx，节点详情在 TraceGraphSide.tsx，页面只负责把 ASpan 映射成 GraphSpan。
//
// 布局口径（对齐 Langfuse 的 trace graph，但不用力导向：力导向每次打开位置都不一样，看第二遍认不出节点）：
//   - 列（x）= 深度：沿 parent_span_id 向上走到「不在本次绘制集合里的祖先」为止，跳数就是列号；
//     断链 / 自环 / 父 span 被过滤掉的节点落到第 0 列（当根画），不会消失。
//   - 行（y）= 同层出现顺序：spans 由明细接口按开始时间返回，同层就按这个顺序逐行排开，
//     所以同一份数据的布局是稳定可复现的。
import type { Span } from '../../../types';

/** 单次绘制上限：再多既看不清也拖不动，超出部分引导去瀑布看。 */
export const GRAPH_NODE_LIMIT = 400;
/** 列宽：相邻深度列的中线距（圆半径上限 20 + 名字标签宽度留够） */
const COL_W = 176;
/** 层高：同列相邻节点的中线距（圆最大直径 40 + 标签一行） */
const ROW_H = 54;
/** 画布内边距：最外圈节点的半径 + 名字标签不越界 */
const PAD = 40;
/** 名字标签比圆低 12px 起画，占一行 13px —— 算边界时要带上 */
const LABEL_BAND = 14;
/** 节点半径上下界：sqrt 缩放下 30s 的 span 也不会把其它节点压成点 */
export const R_MIN = 7;
export const R_MAX = 20;
/** 缩放范围（需求写死 0.5–2） */
export const ZOOM_MIN = 0.5;
export const ZOOM_MAX = 2;

/**
 * 画图需要的 span 字段（页面从 ASpan 映射过来）。
 * kind 是页面 displayKind() 归一后的语义 kind，直接做 KIND_COLOR 的键；
 * self_ms 优先用后端并行归并后的自身耗时（前端求和会在子 span 重叠时重复计）。
 */
export interface GraphSpan {
  span_id: string;
  parent_span_id?: string;
  name: string;
  service: string;
  kind: Span['kind'];
  start_ms: number;
  duration_ms: number;
  status: string;
  error_msg?: string;
  attributes?: Record<string, unknown>;
  self_ms?: number;
}

export interface GraphNode {
  id: string;
  span: GraphSpan;
  /** 列号 = 深度，0 是根 */
  depth: number;
  /** 圆心画布坐标 */
  x: number;
  y: number;
  /** 半径，按耗时 sqrt 缩放到 [R_MIN, R_MAX] */
  r: number;
  error: boolean;
}

export interface GraphEdge {
  id: string;
  from: string;
  to: string;
  /** 子 span 出错 → 红边 */
  error: boolean;
}

export interface GraphLayout {
  nodes: GraphNode[];
  edges: GraphEdge[];
  byId: Map<string, GraphNode>;
  /** 父 id → 子 id 列表（自身耗时兜底计算与路径高亮都用它） */
  children: Map<string, string[]>;
  /** 节点外接框（含半径与标签）——「适应窗口」按这个框算比例 */
  bounds: { x0: number; y0: number; x1: number; y1: number };
  /** 因为超过 GRAPH_NODE_LIMIT 被丢掉的数量（0 = 没截断） */
  truncated: number;
  /** 最深的一列 = 层数 − 1 */
  maxDepth: number;
}

/** 无节点时给一个能容纳任何视口的空框，避免 Math.min(...[]) 变成 Infinity。 */
const EMPTY_BOUNDS = { x0: 0, y0: 0, x1: 1, y1: 1 };

export function layoutGraph(spans: GraphSpan[]): GraphLayout {
  const limited = spans.slice(0, GRAPH_NODE_LIMIT);
  const truncated = spans.length - limited.length;

  // 同 span_id 重复上报时只画一个（后到的忽略），否则会出现两个同 id 的圆、边也不一致
  const byId = new Map<string, GraphSpan>();
  for (const s of limited) if (!byId.has(s.span_id)) byId.set(s.span_id, s);

  const depthOf = (s: GraphSpan): number => {
    let depth = 0;
    const seen = new Set<string>([s.span_id]);
    let parent = s.parent_span_id;
    while (parent && byId.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      depth++;
      parent = byId.get(parent)!.parent_span_id;
    }
    return depth;
  };

  const columns = new Map<number, GraphSpan[]>();
  for (const s of limited) {
    if (byId.get(s.span_id) !== s) continue;
    const depth = depthOf(s);
    const list = columns.get(depth);
    if (list) list.push(s); else columns.set(depth, [s]);
  }

  const durations = limited.map(s => (Number.isFinite(s.duration_ms) && s.duration_ms > 0 ? s.duration_ms : 0));
  const maxDuration = Math.max(1, ...durations);

  const maxDepth = Math.max(0, ...columns.keys());

  const nodes: GraphNode[] = [];
  const nodeById = new Map<string, GraphNode>();
  for (const [depth, list] of [...columns.entries()].sort((a, b) => a[0] - b[0])) {
    list.forEach((s, i) => {
      const dur = Number.isFinite(s.duration_ms) ? Math.max(0, s.duration_ms) : 0;
      const node: GraphNode = {
        id: s.span_id,
        span: s,
        depth,
        x: PAD + depth * COL_W,
        y: PAD + i * ROW_H,
        r: R_MIN + (R_MAX - R_MIN) * Math.sqrt(dur / maxDuration),
        error: s.status === 'error',
      };
      nodes.push(node);
      nodeById.set(node.id, node);
    });
  }

  // 边只连两端都在绘制集合里、且确实跨列的 parent→child。
  // 父 span 缺失的节点在第 0 列孤悬（不画虚线，避免噪音）；
  // 成环的坏数据（父子算到同一层）画不出可读的曲线，也跳过。
  const edges: GraphEdge[] = [];
  const children = new Map<string, string[]>();
  for (const n of nodes) {
    const parentId = n.span.parent_span_id;
    if (!parentId) continue;
    const parent = nodeById.get(parentId);
    if (!parent || parent.depth >= n.depth) continue;
    const list = children.get(parent.id);
    if (list) list.push(n.id); else children.set(parent.id, [n.id]);
    edges.push({ id: `${parent.id}>${n.id}`, from: parent.id, to: n.id, error: n.error });
  }

  const bounds = nodes.length === 0 ? EMPTY_BOUNDS : {
    x0: Math.min(...nodes.map(n => n.x - n.r)),
    y0: Math.min(...nodes.map(n => n.y - n.r)),
    x1: Math.max(...nodes.map(n => n.x + n.r)),
    y1: Math.max(...nodes.map(n => n.y + n.r + LABEL_BAND)),
  };

  return { nodes, edges, byId: nodeById, children, bounds, truncated, maxDepth };
}

export interface GraphView {
  /** 缩放倍数，[ZOOM_MIN, ZOOM_MAX] */
  k: number;
  /** 平移量（画布像素） */
  tx: number;
  ty: number;
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** 点 p 的屏幕位置 = p * k + t，所以缩放先算 t' = 锚点 − (锚点 − t) * (k'/k)，光标下的节点不会跑。 */
export function zoomAt(view: GraphView, k: number, px: number, py: number): GraphView {
  const next = clamp(k, ZOOM_MIN, ZOOM_MAX);
  if (next === view.k) return view;
  const f = next / view.k;
  return { k: next, tx: px - (px - view.tx) * f, ty: py - (py - view.ty) * f };
}

/** 「适应窗口」：按节点外接框缩放并居中，四周留 6% 余量，倍数仍受 0.5–2 约束。 */
export function fitView(layout: GraphLayout, vw: number, vh: number): GraphView {
  const { x0, y0, x1, y1 } = layout.bounds;
  const w = Math.max(1, x1 - x0);
  const h = Math.max(1, y1 - y0);
  const k = clamp(Math.min(vw / w, vh / h) * 0.94, ZOOM_MIN, ZOOM_MAX);
  return { k, tx: vw / 2 - ((x0 + x1) / 2) * k, ty: vh / 2 - ((y0 + y1) / 2) * k };
}

/**
 * 选中节点的祖先链 ∪ 后代子树（含自身）：图上的「路径高亮」就用这个集合，
 * 不在集合里的节点淡化。id 不在当前布局里（例如刚切了「只看错误」）时返回空集合。
 */
export function pathIds(layout: GraphLayout, id: string): Set<string> {
  const out = new Set<string>();
  const start = layout.byId.get(id);
  if (!start) return out;
  out.add(id);
  const guard = new Set<string>([id]);
  let parent = start.span.parent_span_id;
  while (parent && layout.byId.has(parent) && !guard.has(parent)) {
    guard.add(parent);
    out.add(parent);
    parent = layout.byId.get(parent)!.span.parent_span_id;
  }
  const stack = [...(layout.children.get(id) ?? [])];
  while (stack.length) {
    const cur = stack.pop()!;
    if (out.has(cur)) continue;
    out.add(cur);
    stack.push(...(layout.children.get(cur) ?? []));
  }
  return out;
}

/**
 * 自身耗时：优先用后端 self_time_ms；缺省时按「时长 − 子 span 时长之和」兜底
 * （与 TraceStatsView 同义；子 span 重叠时这个兜底会偏小，所以只当兜底）。
 */
export function selfTimeOf(layout: GraphLayout, id: string): number {
  const node = layout.byId.get(id);
  if (!node) return 0;
  if (typeof node.span.self_ms === 'number') return node.span.self_ms;
  const kids = layout.children.get(id) ?? [];
  const childDur = kids.reduce((a, kid) => a + (layout.byId.get(kid)?.span.duration_ms ?? 0), 0);
  return Math.max(0, node.span.duration_ms - childDur);
}

/**
 * 名字按可用像素宽截断：中文一个字 ≈ 字号宽、英文 ≈ 0.56 倍，
 * 只按字符数截会让中文名压出圆外（与 ServiceMapGraph 的 fitLabel 同一口径）。
 */
export function clipLabel(s: string, widthPx: number, fontSize: number): string {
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
