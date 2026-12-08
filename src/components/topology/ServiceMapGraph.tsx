// 服务地图画布：分层布局 + 滚轮缩放 / 拖拽平移 + 边 hover 工具提示。
// 交互状态（选中的节点/边）由页面持有，本组件只负责绘制与命中。
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AMapEdge, AMapNode } from '../../data/agentApi';
import { ms, nf, pct } from '../../ui';
import {
  CANVAS_W, NODE_H, NODE_W, TIER_WIDTH, TONE_COLOR, TONE_RANGE,
  edgePath, edgeTiers, fitLabel, layoutMap, rpsText, toneOf,
} from './geometry';

export interface ServiceMapGraphProps {
  nodes: AMapNode[];
  edges: AMapEdge[];
  /** 后端返回的窗口长度，用于把请求数换算成 RPS */
  windowMs: number;
  selectedNode: string | null;
  selectedEdge: number | null;
  onSelectNode: (id: string) => void;
  onSelectEdge: (i: number | null) => void;
  /** 下钻：把这条依赖带到链路查询 */
  onOpenTraces: (query: string) => void;
}

const ZOOM_MIN = 0.4;
const ZOOM_MAX = 4;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export function ServiceMapGraph({
  nodes, edges, windowMs, selectedNode, selectedEdge, onSelectNode, onSelectEdge, onOpenTraces,
}: ServiceMapGraphProps) {
  const layout = useMemo(() => layoutMap(nodes), [nodes]);
  const byId = useMemo(() => new Map(nodes.map(n => [n.id, n])), [nodes]);
  // 线宽档位：按被调方类型分桶后取桶内峰值，再三等分（单边的桶取中间档）
  const tiers = useMemo(() => edgeTiers(edges), [edges]);

  const wrapRef = useRef<HTMLDivElement | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [view, setView] = useState({ k: 1, tx: 0, ty: 0 });
  // 拖拽平移结束后浏览器仍会派发 click：用这个标记吞掉那次误选
  const moved = useRef(false);
  const [dragging, setDragging] = useState(false);

  const [hoverEdge, setHoverEdge] = useState<number | null>(null);
  const [hoverPos, setHoverPos] = useState<{ x: number; y: number } | null>(null);
  const [pinPos, setPinPos] = useState<{ x: number; y: number } | null>(null);

  // 画布内容（节点集合）变了就回到 1:1，否则会停在上一次放大的角落
  const nodeKey = nodes.map(n => n.id).join('|');
  useEffect(() => { setView({ k: 1, tx: 0, ty: 0 }); }, [nodeKey]);

  const toBox = useCallback((clientX: number, clientY: number) => {
    const r = svgRef.current?.getBoundingClientRect();
    if (!r || !r.width) return { x: 0, y: 0 };
    return { x: (clientX - r.left) * (CANVAS_W / r.width), y: (clientY - r.top) * (layout.height / r.height) };
  }, [layout.height]);

  // 滚轮缩放（以光标为锚点）。必须用 native 监听：React 的 onWheel 是 passive，拦不住页面滚动。
  useEffect(() => {
    const el = svgRef.current;
    if (!el) return;
    const onWheel = (ev: WheelEvent) => {
      ev.preventDefault();
      const p = toBox(ev.clientX, ev.clientY);
      setView(v => {
        const k = clamp(v.k * (ev.deltaY > 0 ? 1 / 1.15 : 1.15), ZOOM_MIN, ZOOM_MAX);
        const f = k / v.k;
        return { k, tx: p.x - (p.x - v.tx) * f, ty: p.y - (p.y - v.ty) * f };
      });
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [toBox]);

  // 拖拽平移：不用 setPointerCapture——捕获会把 pointerup 的 target 换成 svg，
  // 节点/边上的 click 就永远收不到。改成拖拽期间在 window 上听指针事件。
  const onPointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if (e.button !== 0) return;
    const r = e.currentTarget.getBoundingClientRect();
    const sx = CANVAS_W / r.width;
    const sy = layout.height / r.height;
    const ox = e.clientX;
    const oy = e.clientY;
    const base = view;
    moved.current = false;
    const onMove = (ev: PointerEvent) => {
      // 阈值按屏幕像素算，触控板轻微抖动不应该算拖拽
      if (!moved.current && Math.abs(ev.clientX - ox) + Math.abs(ev.clientY - oy) < 4) return;
      moved.current = true;
      setDragging(true);
      setView({ k: base.k, tx: base.tx + (ev.clientX - ox) * sx, ty: base.ty + (ev.clientY - oy) * sy });
    };
    const onUp = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onUp);
      setDragging(false);
    };
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  };

  // 工具提示跟随光标（容器内坐标），贴右边缘时向左收，避免出画
  const moveTip = (e: React.MouseEvent) => {
    const r = wrapRef.current?.getBoundingClientRect();
    if (!r) return;
    setHoverPos({ x: Math.max(6, Math.min(e.clientX - r.left + 14, r.width - 310)), y: e.clientY - r.top + 14 });
  };

  const tip = hoverEdge != null
    ? { i: hoverEdge, pos: hoverPos }
    : selectedEdge != null ? { i: selectedEdge, pos: pinPos } : null;
  const tipEdge = tip && tip.pos ? edges[tip.i] : undefined;
  const tipTo = tipEdge ? byId.get(tipEdge.to) : undefined;

  return (
    <div>
      <div ref={wrapRef} style={{ position: 'relative', overflow: 'visible', border: '1px solid var(--line-soft)', borderRadius: 6 }}>
        <div style={{ position: 'absolute', right: 8, top: 8, zIndex: 4, display: 'flex', alignItems: 'center', gap: 6 }}>
          <span className="dim" style={{ fontSize: 11, fontVariantNumeric: 'tabular-nums' }}>{Math.round(view.k * 100)}%</span>
          <button className="btn" style={{ height: 22, fontSize: 11.5 }} title="滚轮缩放、拖拽平移"
            onClick={() => setView({ k: 1, tx: 0, ty: 0 })}>重置视图</button>
        </div>
        <svg
          ref={svgRef}
          data-testid="topo-svg"
          viewBox={`0 0 ${CANVAS_W} ${layout.height}`}
          width="100%"
          height={layout.height}
          style={{ display: 'block', cursor: dragging ? 'grabbing' : 'grab', touchAction: 'none', userSelect: 'none' }}
          onPointerDown={onPointerDown}
        >
          <defs>
            {TONE_RANGE.map(([tone]) => (
              <marker key={tone} id={'topo-arw-' + tone} viewBox="0 0 10 10" refX="9" refY="5"
                markerWidth="7" markerHeight="7" markerUnits="userSpaceOnUse" orient="auto-start-reverse">
                <path d="M 0 0 L 10 5 L 0 10 z" style={{ fill: TONE_COLOR[tone] }} />
              </marker>
            ))}
          </defs>
          <g transform={`translate(${view.tx},${view.ty}) scale(${view.k})`}>
            {layout.cols.map(c => (
              <text key={c.kind} x={c.x} y={16} textAnchor="middle" style={{ fill: 'var(--t3)', fontSize: 11 }}>
                {c.label}
              </text>
            ))}
            {edges.map((e, i) => {
              const a = layout.pos.get(e.from);
              const b = layout.pos.get(e.to);
              if (!a || !b) return null;
              const d = edgePath(a, b);
              const tone = toneOf(e.error_rate);
              const active = hoverEdge === i || selectedEdge === i;
              const w = TIER_WIDTH[tiers[i]];
              return (
                <g
                  key={e.from + '>' + e.to}
                  data-testid="topo-edge"
                  data-from={e.from}
                  data-to={e.to}
                  data-count={e.count}
                  data-error-rate={e.error_rate}
                  data-tier={tiers[i]}
                  style={{ cursor: 'pointer' }}
                  onMouseEnter={ev => { setHoverEdge(i); moveTip(ev); }}
                  onMouseMove={moveTip}
                  onMouseLeave={() => setHoverEdge(null)}
                  onClick={() => {
                    if (moved.current) return;
                    if (hoverPos) setPinPos(hoverPos);
                    onSelectEdge(selectedEdge === i ? null : i);
                  }}
                >
                  <path
                    d={d}
                    fill="none"
                    markerEnd={'url(#topo-arw-' + tone + ')'}
                    style={{ stroke: TONE_COLOR[tone], strokeOpacity: active ? 0.95 : 0.55, strokeWidth: active ? w + 1.6 : w }}
                  />
                  {/* 透明粗线：细边也能悬停/点中 */}
                  <path d={d} fill="none" stroke="transparent" style={{ strokeWidth: Math.max(12, w + 9) }} />
                </g>
              );
            })}
            {nodes.map(n => {
              const p = layout.pos.get(n.id);
              if (!p) return null;
              const tone = toneOf(n.error_rate);
              const sel = selectedNode === n.id;
              const x = p.x - NODE_W / 2;
              const y = p.y - NODE_H / 2;
              return (
                <g
                  key={n.id}
                  data-testid={'topo-node-' + n.name}
                  style={{ cursor: 'pointer' }}
                  onClick={() => { if (!moved.current) onSelectNode(n.id); }}
                >
                  <title>{`${n.name} · ${nf(n.requests)} 次 · 错误率 ${pct(n.error_rate)} · p95 ${ms(n.p95_ms)}`}</title>
                  <rect x={x} y={y} width={NODE_W} height={NODE_H} rx={9}
                    style={{
                      fill: sel ? 'var(--primary-weak)' : 'var(--surface)',
                      stroke: sel ? 'var(--primary)' : TONE_COLOR[tone],
                      strokeWidth: sel ? 2.4 : 1.3,
                    }} />
                  <rect x={x + 1} y={y + 1} width={4} height={NODE_H - 2} rx={2} style={{ fill: TONE_COLOR[tone] }} />
                  <text x={x + 14} y={p.y - 2} style={{ fill: 'var(--t1)', fontSize: 12.5, fontWeight: 600 }}>
                    {fitLabel(n.name, NODE_W - 22, 12.5)}
                  </text>
                  <text x={x + 14} y={p.y + 14}
                    style={{ fill: 'var(--t3)', fontSize: 10.5, fontFamily: 'var(--mono)' }}>
                    {rpsText(n.requests, windowMs)} · 错误率 {pct(n.error_rate)}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>
        {tip && tipEdge && tip.pos && (
          <div
            data-testid="topo-tooltip"
            style={{
              position: 'absolute', left: tip.pos.x, top: tip.pos.y, zIndex: 6, pointerEvents: 'none',
              maxWidth: 300, padding: '7px 9px', background: 'var(--surface)', border: '1px solid var(--line)',
              borderRadius: 6, boxShadow: '0 4px 14px var(--shadow-2)', fontSize: 11.5, color: 'var(--t2)',
              display: 'flex', flexDirection: 'column', gap: 3,
            }}
          >
            <b className="mono" style={{ color: 'var(--t1)' }}>
              {byId.get(tipEdge.from)?.name ?? tipEdge.from} → {tipTo?.name ?? tipEdge.to}
            </b>
            <span>
              调用 {nf(tipEdge.count)} 次 · 错误率 {tipEdge.error_rate.toFixed(2)}% · p95 {tipTo ? ms(tipTo.p95_ms) : '—'}
            </span>
            <span style={{ fontSize: 10.5, color: 'var(--t3)' }}>
              失败 {nf(tipEdge.errors)} 次
              {tipTo ? ' · p95 取被调方节点（边指标无 p95 字段）' : ' · 边指标无 p95 字段'}
            </span>
          </div>
        )}
      </div>
      <div className="row" style={{ gap: 16, fontSize: 11, color: 'var(--t3)', padding: '6px 2px 0', flexWrap: 'wrap' }}>
        <span>箭头 = 调用方向</span>
        <span>线宽 = 调用量（3 档，同类内向峰值归一）</span>
        <span>滚轮缩放 · 拖拽平移</span>
        {TONE_RANGE.map(([tone, label]) => (
          <span key={tone} className="row" style={{ gap: 4 }}>
            <i style={{ width: 8, height: 8, borderRadius: 2, background: TONE_COLOR[tone] }} />
            {label}
          </span>
        ))}
      </div>
      {selectedEdge != null && edges[selectedEdge] && (() => {
        const e = edges[selectedEdge];
        const from = byId.get(e.from)?.name ?? e.from;
        const to = byId.get(e.to)?.name ?? e.to;
        return (
          <div className="row" style={{ gap: 8, padding: '4px 2px 0', fontSize: 11.5 }}>
            <span className="mono" style={{ color: 'var(--t2)' }}>已选边 {from} → {to}</span>
            <button className="btn" style={{ height: 22, fontSize: 11.5 }}
              onClick={() => onOpenTraces(`service:${from} service:${to}`)}>看这条依赖的链路</button>
            <button className="btn btn-ghost" style={{ height: 22, fontSize: 11.5 }}
              onClick={() => onSelectEdge(null)}>取消选中</button>
          </div>
        );
      })()}
    </div>
  );
}
