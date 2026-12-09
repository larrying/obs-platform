// ============================================================================
// 组件层：按 Datadog 实测版式实现（两行页头 / 三段式列表 / 抽屉详情）
// 全部无 UI 库，只有 echarts 用于时序图。
// ============================================================================
import { cloneElement, isValidElement, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import * as echarts from 'echarts';
import { CircleAlert, Inbox } from 'lucide-react';
import type { MetricPoint, MetricSeries, Span } from './types';
import { IcSearch, IcClock, IcViews, IcChevron } from './icons';

export function PageWrap({ children }: { children: ReactNode }) { return <div className="page">{children}</div>; }

// ---------- 格式化 ----------
export const nf = (v: number) => (v >= 1e9 ? (v / 1e9).toFixed(1) + 'B' : v >= 1e6 ? (v / 1e6).toFixed(1) + 'M' : v >= 1e4 ? (v / 1e3).toFixed(1) + 'k' : String(Math.round(v)));
// 轴刻度专用：同一根轴只用量纲（>=1000 全 k），小数保留一位，避免 3/3/2/2 这种重复刻度
export const axf = (v: number, peak = 0) => {
  if (peak >= 1000) return v >= 1000 ? (v / 1000).toFixed(v % 1000 === 0 ? 0 : 1) + 'k' : String(Math.round(v));
  // 小额值（成本图常见 $0.0146 级）：刻度不能全是 0.0
  if (peak > 0 && peak < 1) return v === 0 ? '0' : v.toFixed(3);
  if (Math.abs(v) < 10 && !Number.isInteger(v)) return v.toFixed(1);
  return String(Math.round(v));
};
export const ms = (v: number) => (v < 1000 ? (v < 1 ? v.toFixed(2) : Math.round(v)) + 'ms' : (v / 1000).toFixed(2) + 's');
export const pct = (v: number, d = 1) => v.toFixed(d) + '%';

// ---------- 主题：浅色默认 / 深色可选 ----------
export type ThemeName = 'light' | 'dark';
const themeSubs = new Set<() => void>();

export function currentTheme(): ThemeName {
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light';
}
export function setTheme(t: ThemeName) {
  if (t === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  else document.documentElement.removeAttribute('data-theme');
  try { localStorage.setItem('obs:theme', t); } catch { /* ignore */ }
  themeSubs.forEach(fn => fn());
}
export function useTheme(): ThemeName {
  const [t, setT] = useState<ThemeName>(currentTheme);
  useEffect(() => {
    const fn = () => setT(currentTheme());
    themeSubs.add(fn);
    return () => { themeSubs.delete(fn); };
  }, []);
  return t;
}
/** 时间轴跨度（毫秒）→ 刻度格式。跨度越长越省：小时刻度 → 日期 → 月-日。 */
export function timeTickFmt(spanMs: number) {
  return (v: number) => {
    const d = new Date(Number(v));
    const p = (n: number) => String(n).padStart(2, '0');
    const hm = `${p(d.getHours())}:${p(d.getMinutes())}`;
    const md = `${p(d.getMonth() + 1)}-${p(d.getDate())}`;
    const midnight = d.getHours() === 0 && d.getMinutes() === 0;
    if (spanMs > 8 * 86400_000) return md;                       // >8 天：只给日期
    if (spanMs > 40 * 3600_000) return `${md} ${hm}`;             // 2–8 天：统一「日期 时间」
    if (midnight) return md;                                      // ≤2 天：午夜处标日期
    return hm;
  };
}
/** TimeRange 的 win → 图表显示的区间（支持绝对范围 `from~to`）。 */
export function winToRange(win: string): { from: number; to: number } {
  const abs = absRange(win);
  if (abs) return abs;
  const to = Math.ceil(Date.now() / 60_000) * 60_000;
  return { from: to - winMs(win), to };
}
export function seriesSpan(points: { ts?: number; ts_ms?: number }[]) {
  if (!points.length) return 3600_000;
  const t = points.map(p => Number(p.ts ?? p.ts_ms ?? 0)).filter(Boolean);
  if (t.length < 2) return 3600_000;
  return Math.max(...t) - Math.min(...t);
}

/** 图表颜色（ECharts 用 canvas，拿不到 CSS 变量，必须显式读）。 */
function cssVar(name: string, fallback: string) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}
export const ts = (t: number) => new Date(t).toLocaleTimeString('zh-CN', { hour12: false });
export const tsFull = (t: number) => new Date(t).toLocaleString('zh-CN', { hour12: false });

// ---------- 页头：标题行 48 + 查询行 56（永不合并不省略） ----------
export function TitleRow({ title, crumb, actions }: { title: ReactNode; crumb?: ReactNode; actions?: ReactNode }) {
  return (
    <div className="ph-title">
      {crumb && <span className="crumb">{crumb}</span>}
      <h1>{title}</h1>
      {actions && <div className="ph-actions">{actions}</div>}
    </div>
  );
}

export function QueryRow({ value, onChange, onEnter, placeholder = '过滤：service:order-api status:error', right, label }: {
  value: string; onChange: (v: string) => void; onEnter?: () => void;
  placeholder?: string; right?: ReactNode; label?: string;
}) {
  return (
    <div className="queryrow">
      <div className="qbox">
        <span style={{ color: "var(--t3)", display: "flex" }}><IcSearch /></span>
        {label && <span className="qlabel">{label}</span>}
        <input
          value={value}
          placeholder={placeholder}
          onChange={e => onChange(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter') onEnter?.(); }}
        />
        {value && <button className="btn btn-ghost" style={{ height: 24, padding: '0 6px' }} onClick={() => onChange('')}>✕</button>}
      </div>
      {right}
    </div>
  );
}

export function TabRow({ tabs, value, onChange }: { tabs: [string, string, (number | string)?][]; value: string; onChange: (k: string) => void }) {
  return (
    <div className="tabs">
      {tabs.map(([k, label, count]) => (
        <button key={k} className={'tab' + (k === value ? ' on' : '')} onClick={() => onChange(k)}>
          {label}{count !== undefined && count !== '' && <span className="count">{count}</span>}
        </button>
      ))}
    </div>
  );
}

export interface Range { value: string; compare: 'off' | 'prev' | 'yesterday' | 'week' }
// 全站唯一的窗口集合：15m / 1h / 6h / 24h / 7d（后端 parseWindow 已支持这些写法）
export const RANGE_OPTS: [string, string][] = [
  ['15m', '过去 15 分钟'], ['1h', '过去 1 小时'], ['6h', '过去 6 小时'],
  ['24h', '过去 24 小时'], ['7d', '过去 7 天'],
];

/**
 * 绝对时间范围用一个字符串编码：`<fromMs>~<toMs>`。
 * 页面其它地方只把 win 当字符串传，后端 parseRange 认 from/to 两个参数，
 * 由 agentApi 的 winParams() 拆开（这样“精确时间”不需要改每个页面的取数签名）。
 */
export const ABS_SEP = '~';
export function isAbsWin(w: string) {
  return typeof w === 'string' && w.includes(ABS_SEP);
}
export function absRange(w: string): { from: number; to: number } | null {
  if (!isAbsWin(w)) return null;
  const [a, b] = w.split(ABS_SEP);
  const from = Number(a), to = Number(b);
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return null;
  return { from, to };
}
export function makeAbsWin(from: number, to: number) {
  return `${Math.round(from)}${ABS_SEP}${Math.round(to)}`;
}
/** 绝对范围的可读标签："11-18 09:00 → 11-18 10:30"。 */
export function absLabel(w: string) {
  const r = absRange(w);
  if (!r) return w;
  const f = new Date(r.from), t = new Date(r.to);
  const day = (d: Date) => `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  const hm = (d: Date) => `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const sameDay = day(f) === day(t);
  return sameDay ? `${day(f)} ${hm(f)} → ${hm(t)}` : `${day(f)} ${hm(f)} → ${day(t)} ${hm(t)}`;
}

/** 把历史写法归一：168h/7d、720h/30d 都落到统一档位。 */
export function normWin(w: string) {
  if (w === '168h') return '7d';
  if (w === '720h' || w === '30d') return '30d';
  return w;
}

/**
 * p95 是否只是估算：> 24h 的窗口走 1 分钟直方图插值（不做明细扫描），
 * 页面必须标「≈」并说明口径，别让估算值看起来和精确值一样可信。
 */
export function p95Approx(w: string) {
  return winMs(w) > 24 * 3600_000;
}
/** 统一的 p95 文本：近似时加 ≈ 与 tooltip。 */
export function p95Text(ms: number, w: string) {
  const v = ms >= 1000 ? `${(ms / 1000).toFixed(2)}s` : `${Math.round(ms)}ms`;
  return p95Approx(w) ? `≈${v}` : v;
}

/** 窗口 → 毫秒（前端本地计算吞吐/刷新间隔用）。 */
export function winMs(w: string) {
  const abs = absRange(w);
  if (abs) return abs.to - abs.from;
  const m = /^(\d+)(m|h|d)$/.exec(normWin(w));
  if (!m) return 3600_000;
  const n = Number(m[1]);
  return m[2] === 'm' ? n * 60_000 : m[2] === 'h' ? n * 3600_000 : n * 86400_000;
}

/** TimeRange：列表页统一的时间窗切换（同一套档位、同一套样式）。 */
/**
 * 时间范围：紧凑下拉（≈150px），不再用 6 个常驻按钮。
 * 常驻按钮在中文标签下要占 520px（实测），换页时眼睛还要找位置；
 * 下拉固定宽度、位置稳定，面板里给 5 个预设 + 自定义区间。
 */
export function winLabel(w: string): string {
  const abs = absRange(w);
  if (abs) return absLabel(w);
  const k = normWin(w);
  return RANGE_OPTS.find(([x]) => x === k)?.[1] ?? w;
}

export function TimeRange({ value, onChange, extra, editable = false }: { value: string; onChange: (v: string) => void; extra?: ReactNode; editable?: boolean }) {
  const v = normWin(value);
  const abs = absRange(value);
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  const boxRef = useRef<HTMLDivElement>(null);
  const fullLabel = abs ? absLabel(value) : (RANGE_OPTS.find(([k]) => k === v)?.[1] ?? v);
  // 按钮只显示短标签（6h / 24h / 7d），自定时显示区间（超长省略，title 看全）
  const shortLabel = abs
    ? `${new Date(abs.from).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })} → ${new Date(abs.to).toLocaleString('zh-CN', { hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })}`
    : (RANGE_OPTS.find(([k]) => k === v)?.[1] ?? v);

  // 时间范围只在顶栏保留一个入口；页面里不再重复展示
  if (!editable) return extra ? <>{extra}</> : null;

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false); };
    const onDown = (e: MouseEvent) => {
      const el = boxRef.current;
      if (el && !el.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onDown, true);
    return () => {
      window.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onDown, true);
    };
  }, [open]);

  const dayStart = (offsetDays = 0) => {
    const d = new Date();
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() - offsetDays).getTime();
  };
  const pick = (k: string) => { onChange(k); setOpen(false); };

  return (
    <div className="row" ref={boxRef} style={{ gap: 6, position: 'relative' }}>
      <button className="btn timerange" onClick={() => setOpen(o => !o)} aria-haspopup="menu" aria-expanded={open}
        aria-label={`时间范围：${fullLabel}`} title={`时间范围：${fullLabel}（点击切换）`}>
        <span className="tr-label">{shortLabel}</span><span className="tr-caret">▾</span>
      </button>
      {extra}
      {open && (
        <div className="menu timerange-menu" role="menu" style={{ position: 'absolute', top: 32, left: 0, right: 'auto', zIndex: 61, width: 340, maxWidth: 'calc(100vw - 24px)' }}>
          <div className="tr-head">
            <span>时间范围</span>
            <span className="dim" style={{ fontSize: 11 }} title={fullLabel}>{fullLabel}</span>
          </div>
          <div className="tr-group-label">相对时间</div>
          <div className="tr-grid">
            {RANGE_OPTS.map(([k, l], i) => (
              <button key={k} className={'tr-chip menu-item' + (k === v ? ' on' : '')}
                role="menuitemradio" aria-checked={k === v} onClick={() => pick(k)}>
                <span>{l}</span>{k === v && <span className="tr-check" aria-hidden>✓</span>}
              </button>
            ))}
          </div>
          <div className="tr-group-label">快捷</div>
          <div className="tr-grid tr-pair">
            <button className="tr-chip menu-item" role="menuitem" onClick={() => { const t = Date.now(); onChange(makeAbsWin(dayStart(0), t)); setOpen(false); }}>今天</button>
            <button className="tr-chip menu-item" role="menuitem" onClick={() => { onChange(makeAbsWin(dayStart(1), dayStart(0) - 1000)); setOpen(false); }}>昨天</button>
          </div>
          <div className="menu-sep" />
          {/* 两段式：默认只显示一行入口，点开才出现起止时间，避免面板一打开就塞两个输入框 */}
          {!custom ? (
            <button className="tr-chip menu-item tr-custom-entry" role="menuitem"
              onClick={() => setCustom(true)}>
              <span>自定义区间…</span><span className="dim" style={{ fontSize: 11 }}>{abs ? absLabel(value) : ''}</span>
            </button>
          ) : (
            <CustomRangeInline from={abs?.from} to={abs?.to}
              onApply={(f, t) => { onChange(makeAbsWin(f, t)); setOpen(false); setCustom(false); }}
              onCancel={() => setCustom(false)} />
          )}
        </div>
      )}
    </div>
  );
}

/** 下拉里的自定义区间：起止各带标签（原生 datetime-local 的日历弹层），应用/取消。 */
function CustomRangeInline({ from, to, onApply, onCancel }: { from?: number; to?: number; onApply: (f: number, t: number) => void; onCancel?: () => void }) {
  const toLocal = (ms: number) => {
    const d = new Date(ms); const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
  };
  const [f, setF] = useState(toLocal(from ?? Date.now() - 3600_000));
  const [t, setT] = useState(toLocal(to ?? Date.now()));
  const [err, setErr] = useState('');
  const apply = () => {
    const fMs = new Date(f).getTime(), tMs = new Date(t).getTime();
    if (!isFinite(fMs) || !isFinite(tMs)) { setErr('请填写完整时间'); return; }
    if (tMs <= fMs) { setErr('结束时间必须晚于开始时间'); return; }
    if (tMs - fMs > 31 * 86400_000) { setErr('单次最多查询 31 天'); return; }
    onApply(Math.floor(fMs / 60_000) * 60_000, Math.ceil(tMs / 60_000) * 60_000);
  };
  return (
    <div className="tr-custom">
      <div className="tr-head" style={{ padding: '2px 0 6px' }}><span>自定义区间</span></div>
      <label className="tr-field"><span>开始</span>
        <input className="input" type="datetime-local" value={f} onChange={e => { setF(e.target.value); setErr(''); }} />
      </label>
      <label className="tr-field"><span>结束</span>
        <input className="input" type="datetime-local" value={t} onChange={e => { setT(e.target.value); setErr(''); }} />
      </label>
      {err && <div style={{ color: 'var(--bad)', fontSize: 11, marginTop: 4 }}>{err}</div>}
      <div className="row" style={{ justifyContent: 'flex-end', gap: 6, marginTop: 8 }}>
        <button className="btn btn-ghost" style={{ height: 26 }} onClick={() => onCancel?.()}>取消</button>
        <button className="btn btn-primary" style={{ height: 26 }} onClick={apply}>应用</button>
      </div>
    </div>
  );
}

export function CustomRange({ from, to, onApply, onClose }: {
  from?: number; to?: number; onApply: (from: number, to: number) => void; onClose: () => void;
}) {
  const now = Date.now();
  const [f, setF] = useState(toLocalInput(from ?? now - 3600_000));
  const [t, setT] = useState(toLocalInput(to ?? now));
  const [err, setErr] = useState('');
  const fMs = fromLocalInput(f), tMs = fromLocalInput(t);
  const apply = (ff = fMs, tt = tMs) => {
    if (!Number.isFinite(ff) || !Number.isFinite(tt)) { setErr('请填写完整时间'); return; }
    if (tt <= ff) { setErr('结束时间必须晚于开始时间'); return; }
    if (tt - ff > 31 * 86400_000) { setErr('单次最多查询 31 天'); return; }
    // 对齐到整分钟：后端 rollup 是 1 分钟桶，带秒的窗口会让
    // 「链路 5 条 / 分组 4 条」对不上。结束时间向上取整，最后一秒不丢。
    const f = Math.floor(ff / 60_000) * 60_000;
    const t = Math.ceil(tt / 60_000) * 60_000;
    onApply(f, t);
  };
  // 快捷区间：先把输入框同步成要查的区间，再应用，避免“点了近 1 小时却提示结束时间过早”。
  // 之前「近 1 小时」误传了 0，from/to 都等于 now → 必然触发 tt <= ff 的校验。
  const quick = (ms: number) => {
    // 结束时间向下对齐：否则 apply() 的向上取整会把“近 1 小时”变成 61 分钟
    const nowMs = Math.floor(Date.now() / 60_000) * 60_000;
    const fromMs = nowMs - ms;
    setErr('');
    setF(toLocalInput(fromMs));
    setT(toLocalInput(nowMs));
    apply(fromMs, nowMs);
  };
  return (
    <>
      <div style={{ position: 'fixed', inset: 0, zIndex: 60 }} onClick={onClose} />
      <div className="menu" style={{ position: 'absolute', top: 34, left: 0, zIndex: 61, width: 320, padding: 10 }}>
        <div className="menu-label" style={{ padding: '2px 4px 6px' }}>精确时间范围</div>
        <label className="dim" style={{ fontSize: 11.5 }}>开始</label>
        <input className="input" type="datetime-local" step={1} value={f} onChange={e => { setF(e.target.value); setErr(''); }} />
        <label className="dim" style={{ fontSize: 11.5, marginTop: 6, display: 'block' }}>结束</label>
        <input className="input" type="datetime-local" step={1} value={t} onChange={e => { setT(e.target.value); setErr(''); }} />
        {err && <div style={{ color: 'var(--bad)', fontSize: 11.5, marginTop: 6 }}>{err}</div>}
        <div className="row" style={{ gap: 6, marginTop: 8, flexWrap: 'wrap' }}>
          <button className="qx" onClick={() => quick(3600_000)}>近 1 小时</button>
          <button className="qx" onClick={() => quick(24 * 3600_000)}>近 24 小时</button>
          <button className="qx" onClick={() => quick(7 * 86400_000)}>近 7 天</button>
          <button className="qx" onClick={() => {
            const d = new Date(); const start = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
            setF(toLocalInput(start)); setT(toLocalInput(start + 86400_000 - 1000)); setErr('');
          }}>今天</button>
        </div>
        <div className="row" style={{ gap: 8, marginTop: 10, justifyContent: 'flex-end' }}>
          <button className="btn btn-ghost" onClick={onClose}>取消</button>
          <button className="btn btn-primary" onClick={() => apply()}>应用</button>
        </div>
        <div className="dim" style={{ fontSize: 11, marginTop: 8, lineHeight: 1.5 }}>
          绝对范围会写进 URL（from/to 毫秒），分享链接能还原同一段时间。
        </div>
      </div>
    </>
  );
}

/** Date → datetime-local 的 value（本地时区，精确到秒）。 */
export function toLocalInput(ms: number) {
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
/** datetime-local 的 value → epoch ms（空/非法返回 NaN）。 */
export function fromLocalInput(v: string) {
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? ms : NaN;
}

export function TimePicker({ value, compare = 'off', onChange, onCompare }: {
  value: string; compare?: Range['compare']; onChange: (v: string) => void; onCompare?: (c: Range['compare']) => void;
}) {
  const [open, setOpen] = useState(false);
  const [custom, setCustom] = useState(false);
  const label = isAbsWin(value) ? absLabel(value) : (RANGE_OPTS.find(r => r[0] === value)?.[1] ?? value);
  const cmpLabel = { off: '不对比', prev: '对比上一时段', yesterday: '对比昨日同期', week: '对比上周同期' }[compare];
  return (
    <div style={{ position: 'relative' }}>
      <button className="btn qtime row" style={{ justifyContent: 'space-between', paddingRight: 8 }} onClick={() => setOpen(o => !o)}>
        <span className="row" style={{ gap: 6, color: 'var(--t1)' }}><IcClock /><span>{label}</span></span>
        <span className="dim row" style={{ gap: 4, fontSize: 11 }}>{compare !== 'off' ? '· 对比中' : ''}<IcChevron size={12} /></span>
      </button>
      {open && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 50 }} onClick={() => setOpen(false)} />
          <div className="menu">
            {RANGE_OPTS.map(([k, l]) => (
              <button key={k} className={'menu-item' + (k === value ? ' on' : '')} onClick={() => { onChange(k); setOpen(false); }}>{l}</button>
            ))}
            <div className="menu-sep" />
            <button className="menu-item" onClick={() => { setCustom(true); setOpen(false); }}>自定义时间范围…</button>
            <div className="menu-sep" />
            <div className="menu-label">Compare to（对比基线）</div>
            {([['off', '不对比'], ['prev', '对比上一时段'], ['yesterday', '对比昨日同期'], ['week', '对比上周同期']] as [Range['compare'], string][]).map(([k, l]) => (
              <button key={k} className={'menu-item' + (k === compare ? ' on' : '')} onClick={() => { onCompare?.(k); setOpen(false); }}>{l}</button>
            ))}
            <div className="menu-foot">{cmpLabel} · 开启后图中出现灰色虚线基线</div>
          </div>
        </>
      )}
      {custom && (
        <CustomRange from={absRange(value)?.from} to={absRange(value)?.to}
          onClose={() => setCustom(false)}
          onApply={(f, t) => { onChange(makeAbsWin(f, t)); setCustom(false); }} />
      )}
    </div>
  );
}

// ---------- 三段式：facet 面板 ----------
export interface FacetItem { label: string; count: number; on?: boolean; rate?: number; outlier?: boolean; excluded?: boolean }
// 分面字段的中文显示名（查询里仍用英文字段名，避免用户看到裸字段）
const FIELD_LABEL: Record<string, string> = {
  service: '服务', agent: 'Agent', model: '模型', tool: '工具', kind: '类型',
  status: '状态', env: '环境', provider: '供应商', prompt: 'Prompt', tenant: '租户', name: '名称',
  system: '系统',
};

export interface FacetGroup { title: string; label?: string; items: FacetItem[] }

export function Facets({ groups, onToggle, onExclude, total, unit = '条', note }: { groups: FacetGroup[]; onToggle?: (g: string, v: string) => void; onExclude?: (g: string, v: string) => void; total?: number; unit?: string; note?: string }) {
  const [f, setF] = useState('');
  const all = groups.reduce((a, g) => a + g.items.length, 0);
  const shown = groups.reduce((a, g) => a + g.items.filter(i => !f || i.label.toLowerCase().includes(f.toLowerCase())).length, 0);
  return (
    <aside className="facets">
      <div className="facet-search">
        <input placeholder="搜索分面值…" value={f} onChange={e => setF(e.target.value)} />
        <div className="facet-meta">
          <span className="dim" title={note}>显示 {shown}/{all}{total != null ? ` · ${nf(total)} ${unit}` : ''}</span>
          <button className="btn btn-ghost" style={{ height: 22, padding: '0 6px' }} title="分面维度由后端 rollup 决定，当前固定 8 个（service/kind/model/agent/status/tool/prompt/provider）">?</button>
        </div>
      </div>
      {groups.map(g => {
        const items = g.items.filter(i => !f || i.label.toLowerCase().includes(f.toLowerCase()));
        const gl = g.label ?? FIELD_LABEL[g.title] ?? g.title;
        if (!items.length) return <div className="facet-group" key={g.title}><h5><IcChevron size={12} /> {gl}</h5><div className="facet-row dim">无匹配值</div></div>;
        return (
          <div className="facet-group" key={g.title}>
            <h5><IcChevron size={12} /> {gl}</h5>
            {[...items].sort((a, b) => Number(!!b.outlier) - Number(!!a.outlier) || b.count - a.count).map(it => (
              <button type="button" role="checkbox" aria-checked={!!it.on}
                aria-label={`${g.title} ${it.label}，${it.count} 条`}
                className={'facet-row' + (it.on ? ' on' : '') + (it.excluded ? ' excluded' : '')} key={it.label}
                title={it.rate != null ? `错误率 ${it.rate.toFixed(1)}%（Alt+点击排除）` : 'Alt+点击排除'}
                onClick={e => {
                  if (e.altKey && onExclude) { onExclude(g.title, it.label); return; }
                  onToggle?.(g.title, it.label);
                }}>
                <span className={'facet-box' + (it.on ? ' on' : '')} aria-hidden="true">{it.on ? '✓' : ''}</span>
                {it.outlier && <span className="facet-outlier" title="异常值（错误率显著高于同组）">!</span>}
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 13, textDecoration: it.excluded ? 'line-through' : 'none' }}>{it.label}</span>
                <span className="c">{nf(it.count)}{it.rate != null && it.rate > 0 ? <i className="facet-rate">{it.rate.toFixed(1)}%</i> : null}</span>
              </button>
            ))}
          </div>
        );
      })}
      {total != null && <div className="facet-total">共 {nf(total)} {unit}</div>}
    </aside>
  );
}

export function ResultsHeader({ label, right }: { label: ReactNode; right?: ReactNode }) {
  return (
    <div className="results-head">
      <span className="dim" style={{ fontSize: 12 }}>{label}</span>
      <span className="spacer" />
      {right}
    </div>
  );
}

export function ViewsBar({ name = '我的视图', onSave, right, inline }: { name?: string; onSave?: () => void; right?: ReactNode; inline?: boolean }) {
  const [open, setOpen] = useState(false);
  return (
    <div className={inline ? 'viewsbar inline' : 'viewsbar'}>
      <div style={{ position: 'relative' }}>
        <button className="btn btn-ghost" onClick={() => setOpen(o => !o)}><IcViews /><span>Views</span><IcChevron size={12} /></button>
        {open && (
          <>
            <div style={{ position: 'fixed', inset: 0, zIndex: 50 }} onClick={() => setOpen(false)} />
            <div className="menu" style={{ left: 0 }}>
              <div className="menu-label">已保存的视图</div>
              <button className="menu-item on">{name}</button>
              <button className="menu-item">生产环境 · 错误优先</button>
              <button className="menu-item">昨日基线对比</button>
              <div className="menu-sep" />
              <button className="menu-item" onClick={() => { onSave?.(); setOpen(false); }}>保存当前视图…</button>
              <button className="menu-item">设为默认视图</button>
            </div>
          </>
        )}
      </div>
      {!inline && <span className="view-name">{name}</span>}
      <button className="btn btn-ghost" title="更多">⋮</button>
      <span className="spacer" />
      {right}
    </div>
  );
}

export function Toolbar({ children }: { children?: ReactNode }) {
  return <div className="toolbar">{children}</div>;
}

export function Card({ title, sub, right, children, bodyClass }: { title: string; sub?: string; right?: ReactNode; children?: ReactNode; bodyClass?: string }) {
  return (
    <section className="card">
      <header className="card-head">
        <div className="card-title">{title}</div>
        {sub && <div className="card-sub">{sub}</div>}
        {right && <div className="spacer" style={{ flex: 1 }} />}
        {right}
      </header>
      <div className={'card-body ' + (bodyClass ?? '')}>{children}</div>
    </section>
  );
}

export function Kpi({ label, value, foot, tone = 'neutral' }: { label: string; value: ReactNode; foot?: string; tone?: 'neutral' | 'warn' | 'bad' }) {
  return (
    <div className={'kpi tone-' + tone}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <div className="kpi-label">{label}</div>
        {/* 右上角曾有一个「换图型 ⌄」的假按钮（没有实现），SkeletonRows/审计都会当成可点控件 */}
      </div>
      <div className="kpi-value">{value}</div>
      {foot && <div className="kpi-foot">{foot}</div>}
    </div>
  );
}

export function Pill({ state, children }: { state: 'ok' | 'warn' | 'bad' | 'nodata' | 'plain'; children: ReactNode }) {
  return <span className={'pill ' + state}>{children}</span>;
}

export function TagChip({ k, v }: { k: string; v: string }) {
  return <span className="tagchip"><span className="k">{k}</span><span className="v">{v}</span></span>;
}

export interface Col<T> { key: string; label: string; right?: boolean; sortable?: boolean; cls?: string; render?: (r: T) => ReactNode }
export function Table<T extends object>({ cols, rows, onRow, dense, logs, rowTone, rowActions, initialSort, sort: controlledSort, onSort, selectable, selected, onSelect, activeIndex, skin, widths }: {
  cols: Col<T>[]; rows: T[]; onRow?: (r: T) => void; dense?: boolean; logs?: boolean;
  rowTone?: (r: T) => 'ok' | 'warn' | 'bad' | undefined;
  rowActions?: (r: T) => ReactNode;
  initialSort?: { key: string; dir: 'asc' | 'desc' };
  sort?: { key: string; dir: 'asc' | 'desc' } | null;
  onSort?: (s: { key: string; dir: 'asc' | 'desc' }) => void;
  selectable?: boolean;
  selected?: Set<number>;
  onSelect?: (idx: number, on: boolean) => void;
  activeIndex?: number;
  /** 'sg' = 挂 sig.css 的 SigNoz 皮肤类；不传时 DOM 与样式和以前完全一致 */
  skin?: 'sg';
  /** 固定列宽（key → width），渲染成 <colgroup>：SigNoz 的表格列宽不随内容跳动。 */
  widths?: Record<string, number | string>;
}) {
  const sg = (cls: string) => (skin === 'sg' ? ' ' + cls : '');
  const [innerSort, setInnerSort] = useState<{ key: string; dir: 'asc' | 'desc' } | null>(initialSort ?? null);
  const sort = controlledSort !== undefined ? controlledSort : innerSort;
  const setSort = (fn: (s0: { key: string; dir: 'asc' | 'desc' } | null) => { key: string; dir: 'asc' | 'desc' }) => {
    const next = fn(sort ?? null);
    if (onSort) onSort(next); else setInnerSort(next);
  };
  const sorted = useMemo(() => {
    if (!sort) return rows;
    const val = (r: T) => {
      const v = (r as Record<string, unknown>)[sort.key];
      return typeof v === 'number' ? v : String(v ?? '');
    };
    const dir = sort.dir === 'asc' ? 1 : -1;
    // 只对「有可比值」的列排序；对象/数组列保持原序，避免出现神秘排序
    return [...rows].sort((a, b) => {
      const va = val(a), vb = val(b);
      if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
      return String(va).localeCompare(String(vb), 'zh-CN') * dir;
    });
  }, [rows, sort, cols]);

  return (
    <div className="tbl-wrap">
      <table className={'tbl' + (dense ? ' dense' : '') + (logs ? ' logs' : '') + sg('sg-table')}>
        <thead><tr>
          {selectable && <th style={{ width: 32 }}><input type="checkbox" readOnly checked={!!selected && selected.size === rows.length && rows.length > 0} onClick={() => rows.forEach((_, i) => onSelect?.(i, !(selected && selected.size === rows.length)))} /></th>}
          {cols.map(c => {
            const on = sort?.key === c.key;
            return (
              <th key={c.key}
                className={(c.right ? 'num ' : '') + (c.sortable ? 'sortable' : '') + sg('sg-th' + (c.right ? ' sg-num' : ''))}
                aria-sort={on ? (sort!.dir === 'asc' ? 'ascending' : 'descending') : undefined}
                onClick={() => c.sortable && setSort(s0 => s0?.key === c.key ? { key: c.key, dir: s0.dir === 'asc' ? 'desc' : 'asc' } : { key: c.key, dir: 'desc' })}>
                {c.label}
                {c.sortable && <span className={'sort-ind' + (on ? ' on' : '')}>{on ? (sort!.dir === 'asc' ? '↑' : '↓') : '↕'}</span>}
              </th>
            );
          })}
          {rowActions && <th className="actions-col" />}
        </tr></thead>
        <tbody>
          {sorted.length === 0 && (
            <tr><td colSpan={cols.length + (rowActions ? 1 : 0) + (selectable ? 1 : 0)}><Empty main="没有匹配的数据" why="调整查询条件或时间范围" /></td></tr>
          )}
          {sorted.map((r, i) => {
            const tone = rowTone?.(r);
            return (
              <tr key={i} className={'clickable' + (tone ? ' t-' + tone : '') + (activeIndex === i ? ' active-row' : '') + sg('sg-row' + (activeIndex === i ? ' on' : ''))} onClick={() => onRow?.(r)}>
                {selectable && (
                  <td style={{ width: 32 }} onClick={e => e.stopPropagation()}>
                    <input type="checkbox" readOnly checked={!!selected?.has(i)} onClick={() => onSelect?.(i, !selected?.has(i))} />
                  </td>
                )}
                {cols.map(c => <td key={c.key} className={(c.right ? 'num ' : '') + (c.cls ?? '') + sg('sg-td' + (c.right ? ' sg-num' : ''))}>{c.render ? c.render(r) : String((r as Record<string, unknown>)[c.key] ?? '—')}</td>)}
                {rowActions && <td className={'actions-col' + sg('sg-td')}><span className="row-actions" onClick={e => e.stopPropagation()}>{rowActions(r)}</span></td>}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// ---------- 图表 ----------
const PALETTE = ['#632ca6', '#006cc2', '#40c565', '#f99d00', '#ec354b'];

export function Chart({ series, height = 220, onPick, range }: { series: MetricSeries[]; height?: number; onPick?: (ts: number) => void; range?: { from: number; to: number } }) {
  const theme = useTheme(); // 深色/浅色切换后图表要重绘（颜色来自 CSS 变量）
  const ref = useRef<HTMLDivElement>(null);
  const inst = useRef<echarts.ECharts | null>(null);
  useEffect(() => {
    if (!ref.current) return;
    inst.current = echarts.init(ref.current);
    inst.current.on('click', (p: unknown) => {
      const d = (p as { data?: [number, number] }).data;
      if (d && onPick) onPick(d[0]);
    });
    const ro = new ResizeObserver(() => inst.current?.resize());
    ro.observe(ref.current);
    return () => { ro.disconnect(); inst.current?.dispose(); inst.current = null; };
  }, []);
  useEffect(() => {
    if (!inst.current) return;
    const hasRight = series.some(s => s.axis === 'right');
    const peakOf = (side: 'left' | 'right') => Math.max(1, ...series.filter(s => (s.axis === 'right') === (side === 'right')).flatMap(s => s.points.map(p => p.value)));
    const peakLeft = peakOf('left'), peakRight = peakOf('right');
    const span = range ? range.to - range.from : seriesSpan(series.flatMap(s => s.points));
    const tickFmt = timeTickFmt(span);
    // 紧凑处理：图表 <150px 时 46px 的图例区 + 4 条 y 轴刻度会把绘图区压到
    // 50px，刻度文字互相压住、x 轴刻度被图例盖住（链路页顶部那张分布图就是这样）。
    const hasLegend = series.length > 1;
    const compact = height < 170;
    const gridTop = compact ? 8 : 12;
    const gridBottom = hasLegend ? (compact ? 34 : 46) : (compact ? 22 : 26);
    const plotH = Math.max(20, height - gridTop - gridBottom);
    const ySplit = Math.max(1, Math.min(compact ? 2 : 4, Math.floor(plotH / 28)));
    const fs = compact ? 11 : 12;
    inst.current.setOption({
      animation: false,
      grid: { left: compact ? 42 : 52, right: hasRight ? (compact ? 48 : 56) : 16, top: gridTop, bottom: gridBottom },
      tooltip: {
        trigger: 'axis',
        valueFormatter: (v: number) => nf(v),
        axisPointer: { label: { formatter: (p: { value: number }) => new Date(Number(p.value)).toLocaleString('zh-CN', { hour12: false }) } },
      },
      legend: hasLegend ? { bottom: 0, left: compact ? 42 : 52, icon: 'rect', itemHeight: compact ? 9 : 12, itemWidth: compact ? 9 : 12, itemGap: compact ? 10 : 16, textStyle: { color: cssVar('--t2', '#4a5a66'), fontSize: fs } } : undefined,
      xAxis: {
        type: 'time',
        // 跨度大时给固定刻度数 + 允许隐藏重叠标签；minInterval 保证不出现“秒”
        splitNumber: span > 48 * 3600_000 ? 6 : 5,
        minInterval: 60_000,
        min: range?.from, max: range?.to,
        axisLine: { lineStyle: { color: cssVar('--line', '#e3e5ed') } },
        axisLabel: { color: cssVar('--t2', '#4a5a66'), fontSize: fs, hideOverlap: true, formatter: tickFmt },
        splitLine: { show: false },
      },
      yAxis: [
        { type: 'value', splitNumber: ySplit, splitLine: { lineStyle: { color: cssVar('--surface-3', '#f0f2f5') } }, axisLabel: { color: cssVar('--t2', '#4a5a66'), fontSize: fs, hideOverlap: true, formatter: (v: number) => axf(v, peakLeft) } },
        { type: 'value', show: hasRight, splitNumber: ySplit, splitLine: { show: false }, axisLabel: { color: cssVar('--t2', '#4a5a66'), fontSize: fs, hideOverlap: true, formatter: (v: number) => axf(v, peakRight) } },
      ],
      series: series.map((s, i) => ({
        name: s.name, type: s.chart === 'bar' ? 'bar' : 'line',
        sampling: s.chart === 'bar' ? undefined : 'lttb',
        stack: s.chart === 'bar' ? 'total' : undefined,
        barMaxWidth: 10, showSymbol: false, smooth: false,
        yAxisIndex: s.axis === 'right' ? 1 : 0,
        // 面积/柱状由调用方按 series 指定（Metrics Explorer 的图型切换）
        areaStyle: s.chart === 'area' ? { opacity: 0.18 } : undefined,
        lineStyle: { width: 1.6, type: (s as MetricSeries & { dashed?: boolean }).dashed ? 'dashed' : 'solid', opacity: (s as MetricSeries & { dashed?: boolean }).dashed ? 0.55 : 1 },
        itemStyle: { color: s.color ?? PALETTE[i % PALETTE.length], opacity: s.chart === 'bar' ? 0.85 : 1 },
        data: s.points.map(p => [p.ts, p.value]),
      })),
    }, true);
  }, [series, theme, range?.from, range?.to]);
  return <div ref={ref} style={{ height, width: '100%' }} />;
}

export function Histogram({ points, errors, height = 128, onSelect, range }: { points: MetricPoint[]; errors?: MetricPoint[]; height?: number; onSelect?: (from: number, to: number) => void; range?: { from: number; to: number } }) {
  const ref = useRef<HTMLDivElement>(null);
  const inst = useRef<echarts.ECharts | null>(null);
  const onSelectRef = useRef(onSelect);
  useEffect(() => { onSelectRef.current = onSelect; }, [onSelect]);
  useEffect(() => {
    if (!ref.current) return;
    inst.current = echarts.init(ref.current);
    inst.current.on('click', (p: unknown) => {
      const d = (p as { data?: [number, number] }).data;
      if (d) onSelectRef.current?.(d[0] - 900000, d[0] + 900000);
    });
    const ro = new ResizeObserver(() => inst.current?.resize());
    ro.observe(ref.current);
    return () => { ro.disconnect(); inst.current?.dispose(); inst.current = null; };
  }, []);
  useEffect(() => {
    const errMap = new Map((errors ?? []).map(e => [e.ts, e.value]));
    const span = range ? range.to - range.from : seriesSpan(points);
    const tickFmt = timeTickFmt(span);
    inst.current?.setOption({
      animation: false,
      grid: { left: 40, right: 10, top: 8, bottom: 20 },
      xAxis: {
        type: 'time', splitNumber: span > 48 * 3600_000 ? 6 : 5, minInterval: 60_000,
        min: range?.from, max: range?.to,
        axisLabel: { color: cssVar('--t2', '#4a5a66'), fontSize: 12, hideOverlap: true, formatter: tickFmt },
        axisLine: { lineStyle: { color: cssVar('--line', '#e3e5ed') } },
      },
      yAxis: { type: 'value', splitNumber: 2, splitLine: { lineStyle: { color: cssVar('--surface-3', '#f0f2f5') } }, axisLabel: { color: cssVar('--t2', '#4a5a66'), fontSize: 12, formatter: (v: number) => nf(v) } },
      tooltip: { trigger: 'axis' },
      series: [
        { name: '全部', type: 'bar', stack: 'h', data: points.map(p => [p.ts, p.value]), itemStyle: { color: '#a78bd8', opacity: 0.55 }, barCategoryGap: '12%' },
        { name: '错误', type: 'bar', stack: 'h', data: points.map(p => [p.ts, errMap.get(p.ts) ?? 0]), itemStyle: { color: '#ec354b', opacity: 0.85 }, barCategoryGap: '12%' },
      ],
      legend: { show: false },
    }, true);
  }, [points, errors, range?.from, range?.to]);
  return <div className="hist" style={{ height }}><div ref={ref} style={{ height: height - 2, width: '100%' }} /></div>;
}

// ---------- 瀑布：上瀑布下详情，行高 26 ----------
// 列只有 44px：长 kind 名会溢出到 span 名字上（RETRIEVER/EMBEDDING 实测被截断），
// 用短标签 + title 保留全名。
export const KIND_SHORT: Partial<Record<Span['kind'], string>> = {
  retriever: 'RET', embedding: 'EMB', internal: 'INT', chain: 'CHAIN',
};
export const KIND_COLOR: Record<Span['kind'], string> = {
  entry: '#632ca6', db: '#006cc2', cache: '#40c565', mq: '#f99d00', rpc: '#8b5cf6', internal: '#8a949e',
  llm: '#632ca6', tool: '#006cc2', agent: '#7c3aed', chain: '#0ea5a4',
  retriever: '#0b7285', embedding: '#5c7cfa',
};

// JsonTree 折叠 JSON：Datadog 的 span 属性就是这样逐层展开的，纯 pre 读不动。
// 服务配色：同一服务在瀑布条、行内圆点、右侧图例里必须是同一个颜色，
// 否则图例和画面对不上（Datadog 的 Color by: service）。
const SERVICE_COLORS = ['#632ca6', '#006cc2', '#2f9e44', '#c2410c', '#b5179e', '#0b7285', '#7a5c00', '#4c6ef5'];
export function serviceColor(service: string, all?: string[]) {
  // 用名字哈希取色：过滤后的行与右侧图例必须仍是同一色，不能依赖下标。
  let h = 0;
  for (let i = 0; i < service.length; i++) h = (h * 31 + service.charCodeAt(i)) >>> 0;
  return SERVICE_COLORS[h % SERVICE_COLORS.length];
}

export function JsonTree({ data, name, depth = 0, onValueClick }: { data: unknown; name?: string; depth?: number; onValueClick?: (key: string, value: unknown, ev: React.MouseEvent) => void }) {
  const [open, setOpen] = useState(depth < 1);
  // hooks 必须在所有分支之前调用：此前 expanded 声明在标量分支里，
  // 同一节点从 object 变成 scalar（数据刷新）时会触发 “Rendered more hooks than during the previous render”。
  const [expanded, setExpanded] = useState(false);
  if (data === null || typeof data !== 'object') {
    // 长文本截断（Langfuse 的做法）：几 KB 的 prompt/output 直接渲染会拖慢面板，
    // 默认只显示前 2000 字符，可展开；复制按钮拿的是完整值。
    const STR_CAP = 2000;
    const raw = JSON.stringify(data);
    const long = typeof data === 'string' && raw.length > STR_CAP;
    const v = long ? raw.slice(0, STR_CAP) + `…（${raw.length} 字符，点击展开）` : raw;
    return (
      <div className="jt-row" style={{ paddingLeft: depth * 12 }}>
        {name != null && <span className="jt-key">{name}:</span>}
        <span className={(typeof data === 'string' ? 'jt-str' : typeof data === 'number' ? 'jt-num' : 'jt-lit') + (onValueClick ? ' jt-click' : '')}
          title={long ? '已截断；点击值复制完整内容' : onValueClick ? '点击复制；Alt+点击加到查询' : undefined}
          onClick={ev => { if (long && !ev.altKey) { setExpanded(x => !x); return; } onValueClick?.(name ?? '', data, ev); }}>
          {expanded ? raw : v}
        </span>
      </div>
    );
  }
  const isArr = Array.isArray(data);
  const entries = Object.entries(data as Record<string, unknown>);
  return (
    <div>
      <div className="jt-row jt-toggle" style={{ paddingLeft: depth * 12 }} onClick={() => setOpen(o => !o)}>
        <span className="jt-caret">{open ? '▾' : '▸'}</span>
        {name != null && <span className="jt-key">{name}:</span>}
        <span className="jt-lit">{isArr ? `[${entries.length}]` : `{${entries.length}}`}</span>
      </div>
      {open && entries.map(([k, v]) => <JsonTree key={k} name={isArr ? String(k) : k} data={v} depth={depth + 1} onValueClick={onValueClick} />)}
    </div>
  );
}

// 瀑布视图的布局 / 虚拟化参数，对标 Langfuse 的 TRACE_VIEW_CONFIG（trace 视图），
// 以后跟上游对照时一一对应：
//   TRACE_VIEW_CONFIG.rowHeight        = 28 → ROW_H
//   TRACE_VIEW_CONFIG.virtualThreshold = 350 → VIRTUAL_THRESHOLD
//   TRACE_VIEW_CONFIG.offsetScroll     = 100 → OVERSCAN（这里按行数：视口上下各 100 行）
//   TRACE_VIEW_CONFIG.indentPx         = 12 → INDENT_PX
//   TRACE_VIEW_CONFIG.maxIndentDepth   = 5  → MAX_INDENT_DEPTH
// ROW_H 同时用于虚拟滚动的 top 计算与 .wf-row 的 inline height（styles.css 里的 26px
// 会被 inline 覆盖）：两者必须一致，否则行绝对定位的 top 与真实行高对不上，滚动越远错位越大。
const ROW_H = 28;
const VIRTUAL_THRESHOLD = 350;
const OVERSCAN = 100;
const INDENT_PX = 12;
const MAX_INDENT_DEPTH = 5;
const BASE_INDENT_PX = 6;

export function Waterfall({ spans, onSelect, bare, collapsed, onToggle, zoom, onZoom, flat = false, rootCause, selectedId, search = '', colorBy = 'service', focusId, onFocus, t0: t0Prop, t1: t1Prop, onTagClick }: {
  spans: Span[]; onSelect?: (s: Span) => void; bare?: boolean;
  collapsed?: Set<string>; onToggle?: (id: string) => void;
  zoom?: [number, number] | null; onZoom?: (z: [number, number] | null) => void;
  flat?: boolean; rootCause?: Set<string>; selectedId?: string; search?: string;
  /** 按 service 还是按 kind 上色（Datadog 的 Color by 下拉） */
  colorBy?: 'service' | 'kind';
  focusId?: string | null; onFocus?: (id: string | null) => void;
  /** 时间轴基准：外部传进来时，刻度尺和条形才和各视图一致 */
  t0?: number; t1?: number;
  onTagClick?: (expr: string) => void;
}) {
  const [drag, setDrag] = useState<{ x0: number; x1: number } | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  // hooks 全部放在早退之前：spans 从有到无时 hook 数量必须稳定
  const byId = new Map(spans.map(s => [s.spanId, s]));
  const children = new Map<string, Span[]>();
  for (const s of spans) {
    const list = children.get(s.parentSpanId) || [];
    list.push(s); children.set(s.parentSpanId, list);
  }
  const depth = new Map<string, number>();
  const visible: Span[] = [];
  const walk = (s: Span, d: number) => {
    depth.set(s.spanId, d); visible.push(s);
    if (flat || collapsed?.has(s.spanId)) return;
    for (const c of (children.get(s.spanId) || []).sort((a, b) => a.start - b.start)) walk(c, d + 1);
  };
  const serviceList = [...new Set(spans.map(s => s.service))];
  const hit = new Set<string>();
  if (search) {
    const q = search.toLowerCase();
    for (const s of spans) {
      if (s.name.toLowerCase().includes(q) || s.service.toLowerCase().includes(q)) {
        hit.add(s.spanId);
        let p = byId.get(s.parentSpanId);
        while (p) { hit.add(p.spanId); p = byId.get(p.parentSpanId); }
      }
    }
  }
  const roots = spans.filter(s => !s.parentSpanId || !byId.has(s.parentSpanId));
  for (const r of (flat ? [...spans].sort((a, b) => a.start - b.start) : roots)) walk(r, 0);

  // 聚焦某个 span：以它为根重标定，只显示它的子树
  const focused = focusId ? byId.get(focusId) : undefined;
  if (focused) {
    const keep = new Set<string>();
    const collect = (id: string) => { keep.add(id); for (const c of children.get(id) || []) collect(c.spanId); };
    collect(focused.spanId);
    for (let i = visible.length - 1; i >= 0; i--) if (!keep.has(visible[i].spanId)) visible.splice(i, 1);
  }

  const base = focused ? [focused] : spans;
  // 大链路防栈溢出：不用 Math.min(...arr)（10w+ 参数会爆栈）
  let t0c = t0Prop ?? Infinity, t1c = t1Prop ?? -Infinity;
  if (t0Prop == null || t1Prop == null) for (const s of base) { if (s.start < t0c) t0c = s.start; const e = s.start + s.duration; if (e > t1c) t1c = e; }
  const t0 = zoom ? zoom[0] : t0c;
  const t1 = zoom ? zoom[1] : t1c;
  const win = Math.max(1, t1 - t0);
  const rows = flat ? visible : visible;

  // 拖拽框选缩放：坐标必须相对“条形区”，否则会被 420px 的名称列带偏
  const frac = (clientX: number) => {
    const box = trackRef.current?.getBoundingClientRect();
    if (!box) return 0;
    return Math.min(1, Math.max(0, (clientX - box.left) / box.width));
  };
  // Ctrl/⌘ + 滚轮缩放：以光标位置为锚点，避免“缩放后跑丢”
  const onWheel = (e: React.WheelEvent) => {
    if (!onZoom || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    const f = frac(e.clientX);
    const factor = e.deltaY > 0 ? 1.25 : 0.8;
    const anchor = t0 + win * f;
    let a = anchor - (anchor - t0) * factor;
    let b = anchor + (t1 - anchor) * factor;
    let full0 = Infinity, full1 = -Infinity;
    for (const x of spans) { if (x.start < full0) full0 = x.start; const e = x.start + x.duration; if (e > full1) full1 = e; }
    a = Math.max(full0, a); b = Math.min(full1, b);
    if (b - a < 2000) return;
    onZoom(Math.abs((b - a) - (full1 - full0)) < 1 ? null : [a, b]);
  };
  const commitZoom = () => {
    if (!drag || !onZoom) { setDrag(null); return; }
    const a = Math.min(drag.x0, drag.x1), b = Math.max(drag.x0, drag.x1);
    if (b - a < 0.02) { setDrag(null); return; }
    onZoom([t0 + win * a, t0 + win * b]);
    setDrag(null);
  };

  // ---- 虚拟滚动（Jaeger 的做法）：行高固定 ROW_H，只渲染视口内 ±OVERSCAN 行。
  // 小链路（≤ VIRTUAL_THRESHOLD 行）保持原样不套内层滚动，像素级不变。
  const virtual = rows.length > VIRTUAL_THRESHOLD;
  const [vp, setVp] = useState<[number, number]>([0, 40]);
  const vRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const el = vRef.current; if (!el) return;
    const a = Math.max(0, Math.floor(el.scrollTop / ROW_H) - OVERSCAN);
    const b = Math.min(rows.length, Math.ceil((el.scrollTop + el.clientHeight) / ROW_H) + OVERSCAN);
    setVp([a, b]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [virtual, rows.length]);
  const onVScroll = () => {
    const el = vRef.current; if (!el) return;
    const a = Math.max(0, Math.floor(el.scrollTop / ROW_H) - OVERSCAN);
    const b = Math.min(rows.length, Math.ceil((el.scrollTop + el.clientHeight) / ROW_H) + OVERSCAN);
    setVp([a, b]);
  };
  const rowSlice = virtual ? rows.slice(vp[0], vp[1]) : rows;
  const rowTop = (i: number) => (virtual ? (vp[0] + i) * ROW_H : undefined);

  return (
    <div className="wf">
      {!bare && <div className="wf-head"><span>span</span><span style={{ marginLeft: 'auto' }}>{ms(win)}{zoom ? ' · 已缩放' : ''}</span></div>}
      {onZoom && (
        <div ref={trackRef} className="wf-brush" title="在时间轴上拖拽可缩放"
          onMouseDown={e => setDrag({ x0: frac(e.clientX), x1: frac(e.clientX) })}
          onMouseMove={e => drag && setDrag({ ...drag, x1: frac(e.clientX) })}
          onMouseUp={commitZoom}
          onMouseLeave={() => drag && commitZoom()}>
          {drag && (
            <div style={{ position: 'absolute', top: 0, bottom: 0, left: `${Math.min(drag.x0, drag.x1) * 100}%`, width: `${Math.abs(drag.x1 - drag.x0) * 100}%`, background: 'rgba(0,108,194,.25)' }} />
          )}
        </div>
      )}
      <div ref={virtual ? vRef : undefined} className={virtual ? 'wf-vscroll' : undefined}
        onScroll={virtual ? onVScroll : undefined}>
      <div style={virtual ? { position: 'relative', height: rows.length * ROW_H } : undefined}>
        {rowSlice.map((s, i) => {
          const d = depth.get(s.spanId) ?? 0;
          const left = ((s.start - t0) / win) * 100;
          const width = Math.max(0.3, (s.duration / win) * 100);
          if (left > 100 || left + width < 0) return null;
          const hasKids = (children.get(s.spanId) || []).length > 0;
          const isCollapsed = collapsed?.has(s.spanId);
          return (
            <div className="wf-row" key={s.spanId} onClick={() => onSelect?.(s)}
              style={{
                height: ROW_H,
                ...(virtual ? { position: 'absolute' as const, top: rowTop(i), left: 0, right: 0 } : {}),
                ...(selectedId === s.spanId ? { background: 'var(--surface-3)' } : {}),
                opacity: search && !hit.has(s.spanId) ? 0.35 : 1,
              }}>
              <div className="wf-name" style={{ paddingLeft: BASE_INDENT_PX + Math.min(d, MAX_INDENT_DEPTH) * INDENT_PX }}>
                {hasKids && !flat ? (
                  <button className="wf-caret" onClick={e => { e.stopPropagation(); onToggle?.(s.spanId); }}>{isCollapsed ? '▸' : '▾'}</button>
                ) : <span style={{ width: 12, flex: '0 0 12px' }} />}
                {d > MAX_INDENT_DEPTH && (
                  <span title={`层级 ${d}：左侧缩进最多 ${MAX_INDENT_DEPTH} 层，更深的用徽标表示`}
                    style={{ fontSize: 10, lineHeight: '14px', color: 'var(--t3)', border: '1px solid var(--line)', borderRadius: 8, padding: '0 4px', flex: '0 0 auto' }}>
                    +{d - MAX_INDENT_DEPTH}
                  </span>
                )}
                <i className="dot" style={{ background: colorBy === 'service' ? serviceColor(s.service, serviceList) : (KIND_COLOR[s.kind] ?? '#8a949e') }} />
                <span className="wf-kind" title={s.kind}>{KIND_SHORT[s.kind] ?? s.kind}</span>
                <span className="wf-text">{s.name}</span>
                <span className="wf-svc mono">{s.service}</span>
              {(s as unknown as { crossService?: boolean }).crossService && <span className="wf-cross" title="跨服务调用">⇢</span>}
                {s.status === 'error' && <Pill state="bad">error</Pill>}
                {typeof (s as unknown as { self_ms?: number }).self_ms === 'number' && (
                  <span className="wf-self" title="自身耗时">
                    <i style={{ width: `${Math.min(100, ((s as unknown as { self_ms: number }).self_ms / Math.max(1, s.duration)) * 100)}%` }} />
                  </span>
                )}
                <span className="wf-dur">{ms(s.duration)}</span>
                {onFocus && (
                  <button className="wf-focus" title="聚焦这个 span（以它为根重标定时间轴）"
                    onClick={e => { e.stopPropagation(); onFocus(focusId === s.spanId ? null : s.spanId); }}>⤢</button>
                )}
              </div>
              <div className="wf-track" onWheel={onWheel}
                onDoubleClick={() => onZoom?.(null)}
                data-span-id={s.spanId}>
                <div className={'wf-bar' + (s.status === 'error' ? ' err' : '')}
                  style={{
                    left: left + '%', width: width + '%',
                    background: rootCause?.has(s.spanId) ? 'var(--bad)' : (colorBy === 'service' ? serviceColor(s.service, serviceList) : (KIND_COLOR[s.kind] ?? '#8a949e')),
                    outline: rootCause?.has(s.spanId) ? '2px solid rgba(236,53,75,.35)' : undefined,
                  }} />
              </div>
            </div>
          );
        })}
      </div>
      </div>
      <div className="wf-foot">
        {colorBy === 'service'
          ? serviceList.map(sv => <span key={sv}><i className="dot" style={{ background: serviceColor(sv, serviceList) }} />{sv}</span>)
          : ([...new Set(spans.map(x => x.kind))] as Span['kind'][]).map(k => (
            <span key={k}><i className="dot" style={{ background: KIND_COLOR[k] ?? '#8a949e' }} />{k}</span>
          ))}
        <span className="spacer" />
        <span>{spans.length} span · {rows.length} 可见</span>
      </div>
    </div>
  );
}

// ---------- 抽屉 / 四态（空 / 骨架 / 错 / 未配置） ----------
export function Drawer({ title, onClose, children, width }: { title: ReactNode; onClose: () => void; children: ReactNode; width?: number }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <>
      <div className="drawer-mask" onClick={onClose} />
      <aside className="drawer" style={width ? { width } : undefined}>
        <div className="drawer-head">
          <div style={{ fontWeight: 600, fontSize: 14, flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{title}</div>
          <button className="btn btn-ghost" onClick={onClose}>✕</button>
        </div>
        <div className="drawer-body">{children}</div>
      </aside>
    </>
  );
}

/** ErrorState：接口失败时必须显式报错，不能伪装成“没有数据”。 */
export function ErrorState({ msg, onRetry, hint }: { msg: string; onRetry?: () => void; hint?: string }) {
  return (
    <div className="empty err-state">
      <div className="e-main">加载失败</div>
      <div className="e-why mono" style={{ maxWidth: 620, wordBreak: 'break-all' }}>{msg}</div>
      {hint && <div className="e-why" style={{ fontSize: 11.5 }}>{hint}</div>}
      {onRetry && <button className="btn" onClick={onRetry}>重试</button>}
    </div>
  );
}

export function Empty({ main, why, action }: { main: string; why?: string; action?: ReactNode }) {
  return (
    <div className="empty">
      <div className="e-icon" />
      <div className="e-main">{main}</div>
      {why && <div className="e-why">{why}</div>}
      {action}
    </div>
  );
}

// ============================================================================
// 四态（R7）：日志 / 指标 / 基础设施 / 容器 / 链路 的空态、骨架、错态、未配置态
// 都只由下面这几个组件渲染，几何与文案结构因此完全一致。
//
// 几何（定死）：错态两行 56 / 未配置单行 40 / 空态上下留白 24 + 主按钮 28 /
// 骨架 = 表头 32（仅真实内容有表头的页）+ 行高跟随真实行（表 28、日志 26、链路列表 40）。
// ============================================================================

/** 未配置数据源时要设的环境变量：后端读的就是它（config.Sources.PrometheusURL）。 */
export const DATA_SOURCE_ENV = 'OBS_PROM_URL';

const STATE_ERROR_H = 56;
const STATE_UNCONFIGURED_H = 40;
const STATE_ACTION_H = 28;

/** 接口失败的最小形状（各页的 ApiFailure / ContainersFailure 都满足）。 */
export interface StateFailure { status: number; message: string }

/** 状态码 → 一句中文原因；不认识的码只说 HTTP 码，不编造原因。 */
const FAILURE_WHY: Record<number, string> = {
  0: '没拿到后端响应',
  400: '请求被后端拒绝',
  401: '后端要求鉴权',
  403: '没有权限',
  404: '后端没有这个接口',
  500: '后端内部错误',
  501: '后端未实现这个接口',
  502: '上游数据源查询失败',
};

/** 错态第 1 行：`<主体>失败：<中文原因> · <后端原文>`。status 0 没有后端原文，只给中文。 */
export function failureReason(failure: StateFailure, subject: string): string {
  const why = FAILURE_WHY[failure.status] ?? `接口返回 HTTP ${failure.status}`;
  return failure.status ? `${subject}失败：${why} · ${failure.message}` : `${subject}失败：${why}`;
}

/** 错态第 2 行：可做什么（带端点/表达式）。句式统一，各页只换端点与示例。 */
function failureNext(failure: StateFailure, p: { endpoint: string; example?: string }): string {
  switch (failure.status) {
    case 0:
      return '确认后端进程在 127.0.0.1:18700 运行后点重试';
    case 400:
      return p.example ? `把「${p.example}」改对后点重试` : `修正 ${p.endpoint} 的请求参数后点重试`;
    case 404:
    case 501:
      return `端点 ${p.endpoint} 还没上线，上线后点重试`;
    case 502:
      return `上游 Prometheus 返回错误：检查 ${DATA_SOURCE_ENV} 指向的实例后点重试`;
    default:
      return `点重试重发 ${p.endpoint}；持续失败就看后端日志`;
  }
}

/**
 * 状态条：错态（bad，红，两行 56）与未配置态（warn，黄，单行 40）共用。
 * 结构固定：左 14px 警示图标 → 第 1 行一句话原因 → 第 2 行可做什么 → 右侧「重试」。
 * 仍挂 .empty：外部走查按 `.empty button` 找「这一页有可操作内容」，
 * 而 .empty 的 40px 留白与居中在这里被行内样式覆盖。
 */
export function StateLine({ tone, reason, next, onRetry, retryLabel = '重试', testId }: {
  tone: 'bad' | 'warn';
  /** 第 1 行：一句话原因（中文） */
  reason: string;
  /** 第 2 行：可做什么（带参数/命令）；未配置态不给 */
  next?: string;
  onRetry?: () => void;
  retryLabel?: string;
  testId?: string;
}) {
  const color = tone === 'bad' ? 'var(--bad)' : 'var(--warn)';
  const height = tone === 'warn' ? STATE_UNCONFIGURED_H : next ? STATE_ERROR_H : 32;
  return (
    <div
      className="empty"
      data-testid={testId}
      role={tone === 'bad' ? 'alert' : 'status'}
      style={{
        display: 'flex',
        alignItems: 'center',
        flex: '0 0 auto',
        gap: 8,
        height,
        padding: '0 10px',
        background: `color-mix(in srgb, ${color} 10%, transparent)`,
        border: `1px solid ${color}`,
        borderRadius: 'var(--r)',
        color: 'var(--t1)',
        textAlign: 'left',
        overflow: 'hidden',
      }}
    >
      <CircleAlert size={14} style={{ flex: '0 0 auto', color }} />
      <div style={{ minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span
          title={reason}
          style={{ fontSize: 12.5, fontWeight: 600, lineHeight: '18px', color, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
        >
          {reason}
        </span>
        {next && (
          <span
            title={next}
            style={{ fontSize: 12, lineHeight: '16px', color: 'var(--t2)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
          >
            {next}
          </span>
        )}
      </div>
      <span className="spacer" />
      {onRetry && (
        <button type="button" className="sg-btn" onClick={onRetry} style={{ flex: '0 0 auto' }}>
          {retryLabel}
        </button>
      )}
    </div>
  );
}

/**
 * 失败态的唯一入口：503 = 数据源未配置（warn 单行 40，文案「数据源未配置：OBS_PROM_URL（HTTP 503）」），
 * 其余状态码 = 错态（bad 两行 56）。这条分档规则写在这里，五个页面不再各写一遍。
 * 第 1 行末尾接后端原文（状态 0 没有原文）；两行都带 title，超长时省略号但不丢信息。
 */
export function FailureLine({ failure, subject, endpoint, example, next, onRetry, testId }: {
  failure: StateFailure;
  /** 第 1 行主体：「日志查询」「指标查询」「容器列表查询」… */
  subject: string;
  /** 第 2 行里要写的端点（含方法/路径，便于直接 curl） */
  endpoint: string;
  /** 400 时要点名的对象（如 PromQL 示例、过滤表达式） */
  example?: string;
  /** 覆盖第 2 行的默认说法（例如「下方是上一次成功的结果」） */
  next?: string;
  onRetry?: () => void;
  testId?: string;
}) {
  if (failure.status === 503) {
    // 固定文案：未配置 + 要设的环境变量 + 状态码（外部回归按这三样找得到原因）。
    return (
      <StateLine
        tone="warn"
        reason={`数据源未配置：${DATA_SOURCE_ENV}（HTTP ${failure.status}）`}
        onRetry={onRetry}
        testId={testId}
      />
    );
  }
  return (
    <StateLine
      tone="bad"
      reason={failureReason(failure, subject)}
      next={next ?? failureNext(failure, { endpoint, example })}
      onRetry={onRetry}
      testId={testId}
    />
  );
}

/** 空态主行动统一 28px 高：容器页把页内 `.btn`（32px）直接传进来，styles.css 不在本车道可改范围。 */
function fitAction(node: ReactNode): ReactNode {
  if (!isValidElement<{ style?: CSSProperties }>(node)) return node;
  return cloneElement(node, { style: { height: STATE_ACTION_H, ...node.props.style } });
}

/**
 * 空态：居中、无外框卡片；20px 灰图标 + 13px/500 标题 + 12px 灰说明 + 一个 28px 主行动。
 * 仍挂 .empty（语义同上），留白与对齐由行内样式定死为上下 24px。
 */
export function EmptyBlock({ title, desc, action, testId }: {
  title: string;
  desc?: string;
  /** 唯一的主动作（一个 28px 主按钮；不传就只有说明） */
  action?: ReactNode;
  testId?: string;
}) {
  return (
    <div
      className="empty"
      data-testid={testId}
      role="status"
      style={{
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        // 有富余空间时在结果区里居中（父级是 flex 容器时生效），否则就是 24px 留白的一行。
        margin: 'auto',
        padding: '24px 16px',
        textAlign: 'center',
        color: 'var(--t3)',
      }}
    >
      <Inbox size={20} style={{ color: 'var(--t3)' }} />
      <div style={{ marginTop: 6, fontSize: 13, fontWeight: 500, lineHeight: '20px', color: 'var(--t1)' }}>{title}</div>
      {desc && <div style={{ marginTop: 2, maxWidth: 460, fontSize: 12, lineHeight: '18px', color: 'var(--t3)' }}>{desc}</div>}
      {action && <div style={{ marginTop: 10 }}>{fitAction(action)}</div>}
    </div>
  );
}

/**
 * 骨架：给了 rowH 就按真实表格几何画（表头 32 + n 行），行高与真行同高、不跳、不带圆角大块；
 * 不给 rowH 时保留原来的通用占位块（其它页面在用，几何不归本轮）。
 */
export function SkeletonRows({ n = 6, head = false, rowH, testId }: {
  n?: number;
  /** 是否先画一行 32px 表头骨架 */
  head?: boolean;
  /** 行高：与真实行同高（表 28 / 日志 26 / 链路列表 40） */
  rowH?: number;
  testId?: string;
}) {
  if (rowH === undefined) {
    return <>{Array.from({ length: n }).map((_, i) => <div key={i} className="skel skel-row" />)}</>;
  }
  return (
    <div data-testid={testId} aria-busy="true">
      {head && <div className="skel" style={{ height: 32 }} />}
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className="skel" style={{ height: rowH, marginTop: 1 }} />
      ))}
    </div>
  );
}

// ---------- 命令面板 ⌘K（居中 640，分组结果，↑↓ + ↵） ----------
export interface Cmd { group: string; label: string; hint?: string; run: () => void }

export function CommandPalette({ cmds, onClose }: { cmds: Cmd[]; onClose: () => void }) {
  const [q, setQ] = useState('');
  const [idx, setIdx] = useState(0);
  const list = cmds.filter(c => !q || (c.group + c.label).toLowerCase().includes(q.toLowerCase()));
  const groups = [...new Set(list.map(c => c.group))];
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
      if (e.key === 'ArrowDown') { e.preventDefault(); setIdx(i => Math.min(i + 1, list.length - 1)); }
      if (e.key === 'ArrowUp') { e.preventDefault(); setIdx(i => Math.max(i - 1, 0)); }
      if (e.key === 'Enter') { e.preventDefault(); const c = list[idx]; if (c) { c.run(); onClose(); } }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [list, idx, onClose]);
  return (
    <div className="cmdk-mask" onClick={onClose}>
      <div className="cmdk" onClick={e => e.stopPropagation()}>
        <input autoFocus placeholder="搜索页面、服务…（↑↓ 选择，↵ 打开，Esc 关闭）" value={q} onChange={e => { setQ(e.target.value); setIdx(0); }} />
        <div className="cmdk-list">
          {groups.map(g => (
            <div key={g}>
              <div className="cmdk-group">{g}</div>
              {list.filter(c => c.group === g).map(c => {
                const i = list.indexOf(c);
                return (
                  <div key={c.label} className={'cmdk-item' + (i === idx ? ' on' : '')} onMouseEnter={() => setIdx(i)} onClick={() => { c.run(); onClose(); }}>
                    <span>{c.label}</span>
                    {c.hint && <span className="dim" style={{ marginLeft: 'auto', fontSize: 11 }}>{c.hint}</span>}
                  </div>
                );
              })}
            </div>
          ))}
          {!list.length && <div className="empty" style={{ padding: 24 }}>没有匹配的命令</div>}
        </div>
        <div className="cmdk-foot"><span className="kbd">↵</span> 打开 <span className="kbd">↑↓</span> 选择 <span className="kbd">Esc</span> 关闭</div>
      </div>
    </div>
  );
}

export function Kbd({ children }: { children: ReactNode }) { return <span className="kbd">{children}</span>; }

export function LevelText({ level }: { level: 'INFO' | 'WARN' | 'ERROR' }) {
  const color = level === 'ERROR' ? 'var(--bad)' : level === 'WARN' ? '#c47a00' : 'var(--t2)';
  return <span style={{ color, fontWeight: level === 'INFO' ? 500 : 700, fontSize: 12 }}>{level}</span>;
}

// 状态枚举的单一真源：告警与问题共用，避免两页各写一份导致文案漂移
// 成本显示：<1 美元给 4 位（一次 LLM 调用常是 0.00xx），≥1 给 2 位
export function usd(v: number) {
  if (!isFinite(v)) return '—';
  return v < 1 ? `$${v.toFixed(4)}` : `$${v.toFixed(2)}`;
}

// 级别文案的唯一真源：之前 5 处各写一套，info 还会被显示成“警告”
export const SEVERITY_TEXT: Record<string, { label: string; state: 'bad' | 'warn' | 'plain' }> = {
  critical: { label: '严重', state: 'bad' },
  warning: { label: '警告', state: 'warn' },
  info: { label: '提示', state: 'plain' },
};
export function SeverityPill({ severity }: { severity: string }) {
  const m = SEVERITY_TEXT[severity] ?? { label: severity || '—', state: 'plain' as const };
  return <Pill state={m.state}>{m.label}</Pill>;
}

export const STATUS_TEXT: Record<string, { label: string; state: 'bad' | 'warn' | 'ok' | 'plain' }> = {
  open: { label: '活跃', state: 'bad' },
  ack: { label: '已确认', state: 'warn' },
  closed: { label: '已关闭', state: 'ok' },
  nodata: { label: '无数据', state: 'plain' },
  ignored: { label: '已忽略', state: 'plain' },
};
export function StatusPill({ status }: { status: string }) {
  const m = STATUS_TEXT[status] ?? { label: status, state: 'plain' as const };
  return <Pill state={m.state}>{m.label}</Pill>;
}

// CSV 导出的唯一实现（链路列表「导出所选」与服务端导出链接之外的本地导出都走这里）。
// 两个细节必须保留：UTF-8 BOM（Excel 打开中文不乱码）、引号转义（值里有逗号/引号/换行时不串列）。
export function exportCsv(filename: string, headers: string[], rows: (string | number | null | undefined)[][]) {
  const esc = (v: string | number | null | undefined) => {
    const s = v == null ? '' : String(v);
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const csv = [headers, ...rows].map(r => r.map(esc).join(',')).join('\r\n');
  const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.csv') ? filename : `${filename}.csv`;
  a.click();
  // 立即回收会让部分浏览器拿到空 blob，推迟到下一轮事件循环
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

// 轻量提示：右下角 2s 自动消失
export function toast(msg: string) {
  const el = document.createElement('div');
  // 有 class + role=status：自动化能断言、读屏软件能播报（原来是个裸 div）
  el.className = 'toast';
  el.setAttribute('role', 'status');
  el.setAttribute('aria-live', 'polite');
  el.textContent = msg;
  el.style.cssText = 'position:fixed;right:20px;bottom:20px;z-index:90;background:#1a2932;color:#fff;font-size:13px;padding:8px 14px;border-radius:6px;box-shadow:0 8px 24px rgba(0,0,0,.2)';
  document.body.appendChild(el);
  setTimeout(() => el.remove(), 2200);
}

// ---------- 对话框 / 表单：替代 prompt() 链，支持校验与错误提示 ----------
export function Modal({ title, onClose, children, footer, wide }: { title: string; onClose: () => void; children: ReactNode; footer?: ReactNode; wide?: boolean }) {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  return (
    <div className="cmdk-mask" onClick={onClose}>
      <div className="modal" style={wide ? { width: 720 } : undefined} onClick={e => e.stopPropagation()}>
        <div className="modal-head">
          <div className="modal-title">{title}</div>
          <button className="btn btn-ghost" onClick={onClose}>✕</button>
        </div>
        <div className="modal-body">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );
}

export function Field({ label, hint, error, children }: { label: string; hint?: string; error?: string; children: ReactNode }) {
  return (
    <label className="field">
      <div className="field-label">{label}{hint && <span className="field-hint">{hint}</span>}</div>
      {children}
      {error && <div className="field-error">{error}</div>}
    </label>
  );
}

export function Input({ value, onChange, placeholder, mono }: { value: string; onChange: (v: string) => void; placeholder?: string; mono?: boolean }) {
  return <input className={'input' + (mono ? ' mono' : '')} value={value} placeholder={placeholder} onChange={e => onChange(e.target.value)} />;
}

export function Select({ value, onChange, options }: { value: string; onChange: (v: string) => void; options: [string, string][] }) {
  return (
    <select className="input" value={value} onChange={e => onChange(e.target.value)}>
      {options.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
    </select>
  );
}

// ---------- 列选择器（Datadog 的表头齿轮） ----------
export interface ColDef { key: string; label: string }
export function ColumnChooser({ all, hidden, onToggle, storageKey }: { all: ColDef[]; hidden: Set<string>; onToggle: (k: string) => void; storageKey: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div style={{ position: 'relative' }}>
      <button className="btn btn-ghost" style={{ height: 26 }} onClick={() => setOpen(o => !o)} title={`列设置（${storageKey}）`}>⚙ 列</button>
      {open && (
        <>
          <div style={{ position: 'fixed', inset: 0, zIndex: 50 }} onClick={() => setOpen(false)} />
          <div className="menu" style={{ right: 0, left: 'auto', minWidth: 180 }}>
            <div className="menu-label">显示列</div>
            {all.map(c => (
              <label key={c.key} className="menu-item row" style={{ cursor: 'pointer', justifyContent: 'flex-start', gap: 8 }}>
                <input type="checkbox" readOnly checked={!hidden.has(c.key)} onClick={() => onToggle(c.key)} />
                <span>{c.label}</span>
              </label>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

/**
 * 页面底部的「下一步」提示：每个观测页面都该回答“看完了然后呢”。
 * 用轻量按钮条而不是弹窗，避免打断浏览。
 */
/**
 * 页面底部的「下一步」。之前是 ghost 按钮（无边框、灰色、箭头直接跟在文字后），
 * 看起来和正文没区别，用户不知道能不能点。现在改成有边界、有 hover 反馈的 chip。
 */
export function NextSteps({ items, title = '下一步' }: { items: [string, () => void][]; title?: string }) {
  if (!items.length) return null;
  return (
    <nav className="nextsteps" aria-label={title}>
      <span className="nx-label">{title}</span>
      {items.map(([label, go]) => (
        <button key={label} className="nx-btn" onClick={go}>
          {label}
          <span className="nx-ar" aria-hidden="true">→</span>
        </button>
      ))}
    </nav>
  );
}

