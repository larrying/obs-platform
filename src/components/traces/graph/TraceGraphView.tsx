// 链路拓扑图（J3）：节点 = span、边 = parent→child 的分层树图。
// 自己算坐标画 SVG（对齐 Langfuse 的 trace graph，但不用力导向：位置稳定、可复现、不引第三方库）。
// 交互：hover 出 tooltip、点击选中（右侧 260px 详情 + 祖先/后代路径高亮、其它淡化）、
// 滚轮缩放 0.5–2、拖拽平移、「适应窗口」。
// 数据直接用链路详情里已有的 spans，不发新请求；>400 个节点只画前 400 个并在顶部黄条说明。
import { useEffect, useMemo, useRef, useState } from 'react';
import type { MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from 'react';
import { Empty, KIND_COLOR, ms, nf } from '../../../ui';
import {
  GRAPH_NODE_LIMIT, ZOOM_MAX, ZOOM_MIN, clipLabel, fitView, layoutGraph, pathIds, selfTimeOf, zoomAt,
  type GraphEdge, type GraphLayout, type GraphNode, type GraphSpan, type GraphView,
} from './layout';
import { TraceGraphSide } from './TraceGraphSide';

/** 画布高度：链路图不随节点数长高（靠缩放/平移看全貌），固定高度才看得见「适应窗口」的效果。 */
const CANVAS_H = 520;
/** 节点数超过这个数就不画名字标签：400 个名字会连成一片，tooltip 反而更可读 */
const LABEL_NODE_LIMIT = 120;

export function TraceGraphView({ spans }: { spans: GraphSpan[] }) {
  const [q, setQ] = useState('');
  const [onlyErr, setOnlyErr] = useState(false);
  const [selId, setSelId] = useState<string | null>(null);
  const [hover, setHover] = useState<{ id: string; x: number; y: number } | null>(null);
  const [view, setView] = useState<GraphView>({ k: 1, tx: 0, ty: 0 });
  const [panning, setPanning] = useState(false);
  const [vw, setVw] = useState(900);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  // 拖拽结束后浏览器仍会派发 click：用这个标记吞掉那次误选（与 ServiceMapGraph 同一处理）
  const moved = useRef(false);

  // 「只看错误」是过滤：被过滤掉的 span 不参与布局，边也只连留下的两端
  const source = useMemo(() => (onlyErr ? spans.filter(s => s.status === 'error') : spans), [spans, onlyErr]);
  const layout = useMemo(() => layoutGraph(source), [source]);
  const nodeCount = layout.nodes.length;

  // 画布宽度跟容器走（「适应窗口」要用真实宽度算比例）；高度固定
  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const measure = () => setVw(el.clientWidth || 900);
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  // 布局或画布宽度变了就回到「适应窗口」：否则会停在上一次数据缩放的角落里，看起来像空图
  useEffect(() => { setView(fitView(layout, vw, CANVAS_H)); }, [layout, vw]);

  // 滚轮缩放：必须用 native 监听（React 的 onWheel 是 passive，拦不住页面滚动），
  // 锚点取光标位置，缩放时光标下的节点不动。
  // 依赖 layout.nodes.length：「只看错误」可能把画布清空（svg 卸载），恢复后要重新挂监听。
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const r = el.getBoundingClientRect();
      const px = (ev.clientX - r.left) * (vw / Math.max(1, r.width));
      const py = (ev.clientY - r.top) * (CANVAS_H / Math.max(1, r.height));
      setView(v => zoomAt(v, v.k * (ev.deltaY > 0 ? 1 / 1.15 : 1.15), px, py));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [vw, nodeCount]);

  // 拖拽平移：不用 setPointerCapture——捕获会把 pointerup 的 target 换成 svg，
  // 节点上的 click 就永远收不到。改成拖拽期间在 window 上监听指针事件。
  const onPointerDown = (e: ReactPointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    const r = e.currentTarget.getBoundingClientRect();
    const sx = vw / Math.max(1, r.width);
    const sy = CANVAS_H / Math.max(1, r.height);
    const ox = e.clientX;
    const oy = e.clientY;
    const base = view;
    moved.current = false;
    const onMove = (ev: PointerEvent) => {
      // 阈值按屏幕像素算：触控板的轻微抖动不算拖拽，否则永远点不中节点
      if (!moved.current && Math.abs(ev.clientX - ox) + Math.abs(ev.clientY - oy) < 4) return;
      moved.current = true;
      setPanning(true);
      setView({ k: base.k, tx: base.tx + (ev.clientX - ox) * sx, ty: base.ty + (ev.clientY - oy) * sy });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setPanning(false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // 搜索只做「命中高亮 + 其余淡化」，不增删节点：图的结构比过滤结果更重要，
  // 过滤会把命中节点的父链一起藏掉，看不出它在链路里的位置。
  const matched = useMemo(() => {
    const t = q.trim().toLowerCase();
    if (!t) return null;
    return new Set(layout.nodes
      .filter(n => n.span.name.toLowerCase().includes(t) || n.span.service.toLowerCase().includes(t))
      .map(n => n.id));
  }, [q, layout]);

  const sel = selId ? layout.byId.get(selId) : undefined;
  const related = useMemo(() => (selId ? pathIds(layout, selId) : null), [selId, layout]);

  const nodeOpacity = (id: string) => {
    if (related && related.size > 0 && !related.has(id)) return 0.18;
    if (matched && !matched.has(id)) return 0.2;
    return 1;
  };
  const edgeOpacity = (e: GraphEdge) => {
    if (related && related.size > 0) return related.has(e.from) && related.has(e.to) ? 0.95 : 0.06;
    if (matched) return matched.has(e.from) || matched.has(e.to) ? 0.8 : 0.1;
    return e.error ? 0.9 : 0.45;
  };

  // tooltip 跟随光标（定位在画布容器内），贴右边缘时向左收，避免出画。
  // 移动不足 3px 不更新：400 个节点的图每次 mousemove 都重渲染会卡。
  const moveTip = (e: ReactMouseEvent, id: string) => {
    const r = wrapRef.current?.getBoundingClientRect();
    if (!r) return;
    const x = Math.max(6, Math.min(e.clientX - r.left + 14, r.width - 240));
    const y = Math.max(6, e.clientY - r.top + 14);
    setHover(prev => (prev && prev.id === id && Math.abs(prev.x - x) + Math.abs(prev.y - y) < 3 ? prev : { id, x, y }));
  };
  const tipNode = hover ? layout.byId.get(hover.id) : undefined;

  if (!spans.length) {
    return (
      <div data-testid="graph-view" className="pad">
        <Empty main="没有 span" why="这条链路没有可画的 span 关系（可能已被清理，或明细接口没返回）" />
      </div>
    );
  }

  const showLabels = layout.nodes.length <= LABEL_NODE_LIMIT;

  return (
    <div data-testid="graph-view">
      {/* 截断说明放最上面：不然会以为图里就是全部 span，然后去图上找一条其实没画的关系 */}
      {layout.truncated > 0 && (
        <div
          data-testid="graph-truncated"
          style={{
            minHeight: 28, display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px',
            background: 'var(--warn-bg)', borderBottom: '1px solid var(--warn-line)', color: 'var(--warn-text)', fontSize: 12,
          }}
        >
          已截断：这条链路有 {nf(spans.length)} 个 span，图上只画前 {GRAPH_NODE_LIMIT} 个（多出来的 {nf(layout.truncated)} 个未画）。完整关系看瀑布。
        </div>
      )}
      <div style={{ height: 40, display: 'flex', alignItems: 'center', gap: 8, padding: '0 12px', borderBottom: '1px solid var(--line)', background: 'var(--surface)' }}>
        <input
          data-testid="graph-search"
          className="btn"
          style={{ width: 220, height: 26, textAlign: 'left' }}
          placeholder="搜索 span（名称 / 服务）"
          value={q}
          onChange={e => setQ(e.target.value)}
        />
        <button
          data-testid="graph-errors-only"
          className={'btn' + (onlyErr ? ' btn-primary' : '')}
          style={{ height: 26 }}
          title="只画状态为 error 的 span（其它节点与边一起隐藏，布局重算）"
          onClick={() => setOnlyErr(v => !v)}
        >只看错误</button>
        <button
          data-testid="graph-fit"
          className="btn"
          style={{ height: 26 }}
          title="把整张图缩放到画布内并居中"
          onClick={() => setView(fitView(layout, vw, CANVAS_H))}
        >适应窗口</button>
        <span className="dim" style={{ fontSize: 11.5 }}>
          {nf(layout.nodes.length)} 节点 · {nf(layout.edges.length)} 边 · {layout.maxDepth + 1} 层
          {matched ? ` · ${nf(matched.size)} 命中` : ''}
        </span>
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>滚轮缩放 {ZOOM_MIN}–{ZOOM_MAX}× · 拖拽平移 · 点击节点看详情</span>
        <span className="dim tnum" style={{ fontSize: 11.5 }}>{Math.round(view.k * 100)}%</span>
      </div>

      <div style={{ display: 'flex', alignItems: 'stretch' }}>
        <div ref={wrapRef} style={{ position: 'relative', flex: 1, minWidth: 0, overflow: 'hidden', background: 'var(--surface-2)' }}>
          {layout.nodes.length === 0 ? (
            <div className="dim" style={{ height: CANVAS_H, display: 'flex', alignItems: 'center', justifyContent: 'center', fontSize: 12 }}>
              当前筛选下没有可画的 span{onlyErr ? '（这条链路没有错误 span）' : ''}
            </div>
          ) : (
            <svg
              ref={svgRef}
              data-testid="graph-canvas"
              viewBox={`0 0 ${vw} ${CANVAS_H}`}
              width="100%"
              height={CANVAS_H}
              style={{ display: 'block', touchAction: 'none', userSelect: 'none', cursor: panning ? 'grabbing' : 'grab' }}
              onPointerDown={onPointerDown}
              onClick={e => {
                // 点空白处取消选中；拖拽后的那次 click 不算
                if (moved.current) return;
                if ((e.target as Element).closest('[data-testid="graph-node"]')) return;
                setSelId(null);
              }}
            >
              <defs>
                <marker id="trace-graph-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" markerUnits="userSpaceOnUse" orient="auto">
                  <path d="M0,0 L10,5 L0,10 z" style={{ fill: 'var(--line-2)' }} />
                </marker>
                <marker id="trace-graph-arrow-bad" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" markerUnits="userSpaceOnUse" orient="auto">
                  <path d="M0,0 L10,5 L0,10 z" style={{ fill: 'var(--bad)' }} />
                </marker>
              </defs>
              <g transform={`translate(${view.tx},${view.ty}) scale(${view.k})`}>
                {layout.edges.map(e => {
                  const d = edgePath(layout, e);
                  if (!d) return null;
                  return (
                    <path
                      key={e.id}
                      data-testid="graph-edge"
                      data-from={e.from}
                      data-to={e.to}
                      data-error={e.error ? '1' : '0'}
                      d={d}
                      fill="none"
                      markerEnd={`url(#trace-graph-arrow${e.error ? '-bad' : ''})`}
                      style={{
                        stroke: e.error ? 'var(--bad)' : 'var(--line-2)',
                        strokeWidth: e.error ? 1.8 : 1.2,
                        opacity: edgeOpacity(e),
                      }}
                    />
                  );
                })}
                {layout.nodes.map(n => (
                  <GraphDot
                    key={n.id}
                    node={n}
                    selected={selId === n.id}
                    opacity={nodeOpacity(n.id)}
                    showLabel={showLabels}
                    onHover={moveTip}
                    onLeave={() => setHover(null)}
                    onClick={node => {
                      if (moved.current) return;
                      setSelId(prev => (prev === node.id ? null : node.id));
                    }}
                  />
                ))}
              </g>
            </svg>
          )}
          {tipNode && hover && (
            <div
              data-testid="graph-tooltip"
              style={{
                position: 'absolute', left: hover.x, top: hover.y, zIndex: 6, pointerEvents: 'none', maxWidth: 230,
                padding: '6px 8px', background: 'var(--surface)', border: '1px solid var(--line)', borderRadius: 6,
                boxShadow: '0 4px 14px var(--shadow-2)', fontSize: 11.5, color: 'var(--t2)',
                display: 'flex', flexDirection: 'column', gap: 2,
              }}
            >
              <b className="mono" style={{ color: 'var(--t1)', wordBreak: 'break-all' }}>{tipNode.span.name}</b>
              <span>{tipNode.span.service || '—'} · {ms(tipNode.span.duration_ms)}</span>
              <span style={{ fontSize: 10.5, color: 'var(--t3)' }}>
                kind {tipNode.span.kind}{tipNode.error ? ' · 出错' : ''}
              </span>
            </div>
          )}
        </div>
        <TraceGraphSide node={sel} selfMs={sel ? selfTimeOf(layout, sel.id) : 0} onClose={() => setSelId(null)} />
      </div>
    </div>
  );
}

/** 边：从父圆右缘连到子圆左缘的水平三次贝塞尔（分层布局里子永远在父右边一列）。 */
function edgePath(layout: GraphLayout, e: GraphEdge): string | null {
  const a = layout.byId.get(e.from);
  const b = layout.byId.get(e.to);
  if (!a || !b) return null;
  const sx = a.x + a.r;
  const sy = a.y;
  const ex = b.x - b.r;
  const ey = b.y;
  const dx = Math.max(12, (ex - sx) * 0.4);
  return `M${sx},${sy} C${sx + dx},${sy} ${ex - dx},${ey} ${ex},${ey}`;
}

/** 单个节点：圆（kind 配色）+ 错误红点 + 名字标签。抽出来只为让画布那段 JSX 读得下去。 */
function GraphDot({ node, selected, opacity, showLabel, onHover, onLeave, onClick }: {
  node: GraphNode;
  selected: boolean;
  opacity: number;
  showLabel: boolean;
  onHover: (e: ReactMouseEvent, id: string) => void;
  onLeave: () => void;
  onClick: (node: GraphNode) => void;
}) {
  const color = KIND_COLOR[node.span.kind] ?? '#8a949e';
  return (
    <g
      data-testid="graph-node"
      data-span-id={node.id}
      data-kind={node.span.kind}
      data-depth={node.depth}
      data-duration={Math.round(node.span.duration_ms)}
      data-status={node.error ? 'error' : 'ok'}
      data-r={Math.round(node.r)}
      style={{ cursor: 'pointer', opacity }}
      onMouseEnter={e => onHover(e, node.id)}
      onMouseMove={e => onHover(e, node.id)}
      onMouseLeave={onLeave}
      onClick={e => { e.stopPropagation(); onClick(node); }}
    >
      <circle
        cx={node.x} cy={node.y} r={node.r}
        style={{
          fill: color,
          fillOpacity: selected ? 1 : 0.88,
          stroke: selected ? 'var(--t1)' : node.error ? 'var(--bad)' : 'var(--surface)',
          strokeWidth: selected ? 2.6 : node.error ? 2 : 1.4,
        }}
      />
      {node.error && (
        <circle cx={node.x + node.r * 0.74} cy={node.y - node.r * 0.74} r={3.2}
          style={{ fill: 'var(--bad)', stroke: 'var(--surface)', strokeWidth: 1 }} />
      )}
      {showLabel && (
        <text x={node.x} y={node.y + node.r + 11} textAnchor="middle"
          style={{ fill: 'var(--t2)', fontSize: 10.5, pointerEvents: 'none' }}>
          {clipLabel(node.span.name, 96, 10.5)}
        </text>
      )}
    </g>
  );
}
