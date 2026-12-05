// 指标公式（Datadog Metrics Explorer 的 formulas）：把若干条查询序列按
// #1/#2 引用成一条新序列，例如 #1/#2*100（错误率百分比）。
// 不引三方库：自己写词法 + 递归下降解析 + 逐时间点求值；
// 时间轴取被引用序列的 ts 并集，某个刻度上缺任意一条就跳过该点（不做插值）。
// 同文件还放 Watchdog 异常检测（z-score）与横幅，二者都只吃普通数组，方便单测。
import { useState } from 'react';

export interface Pt { ts: number; value: number }
export type FormulaEval = { ok: true; points: Pt[] } | { ok: false; error: string };

// ---------- 词法 ----------
type Token =
  | { t: 'num'; v: number }
  | { t: 'ref'; n: number }
  | { t: 'op'; v: '+' | '-' | '*' | '/' }
  | { t: 'lp' }
  | { t: 'rp' };

function tokenize(src: string): Token[] {
  const out: Token[] = [];
  for (let i = 0; i < src.length;) {
    const c = src[i];
    if (c === ' ' || c === '\t') { i++; continue; }
    if (c === '#') {
      // #n 引用第 n 条查询（1 起）；只认整数，不做 #1.5
      let j = i + 1;
      while (j < src.length && src[j] >= '0' && src[j] <= '9') j++;
      if (j === i + 1) throw new Error('# 后面要跟查询序号（如 #1）');
      out.push({ t: 'ref', n: Number(src.slice(i + 1, j)) });
      i = j; continue;
    }
    if ((c >= '0' && c <= '9') || c === '.') {
      let j = i;
      while (j < src.length && ((src[j] >= '0' && src[j] <= '9') || src[j] === '.')) j++;
      const raw = src.slice(i, j);
      const v = Number(raw);
      if (!Number.isFinite(v)) throw new Error(`数字写法不支持：${raw}`);
      out.push({ t: 'num', v });
      i = j; continue;
    }
    if (c === '+' || c === '-' || c === '*' || c === '/') { out.push({ t: 'op', v: c }); i++; continue; }
    if (c === '(') { out.push({ t: 'lp' }); i++; continue; }
    if (c === ')') { out.push({ t: 'rp' }); i++; continue; }
    throw new Error(`不支持的字符「${c}」`);
  }
  return out;
}

// ---------- 语法（递归下降） ----------
type Node =
  | { k: 'num'; v: number }
  | { k: 'ref'; n: number }
  | { k: 'bin'; op: '+' | '-' | '*' | '/'; l: Node; r: Node }
  | { k: 'neg'; e: Node };

function parse(tokens: Token[]): Node {
  let i = 0;
  const peek = (): Token | undefined => tokens[i];

  // 优先级：expr(+ -) < term(* /) < unary(±) < primary(数字 / #n / 括号)。
  // 用函数声明（可提升）：primary 要调 expr，箭头 const 会有 TDZ 风险。
  function expr(): Node {
    let node = term();
    for (;;) {
      const tk = peek();
      if (tk && tk.t === 'op' && (tk.v === '+' || tk.v === '-')) { i++; node = { k: 'bin', op: tk.v, l: node, r: term() }; }
      else return node;
    }
  }
  function term(): Node {
    let node = unary();
    for (;;) {
      const tk = peek();
      if (tk && tk.t === 'op' && (tk.v === '*' || tk.v === '/')) { i++; node = { k: 'bin', op: tk.v, l: node, r: unary() }; }
      else return node;
    }
  }
  function unary(): Node {
    const tk = peek();
    if (tk && tk.t === 'op' && (tk.v === '-' || tk.v === '+')) {
      i++;
      const e = unary();
      return tk.v === '-' ? { k: 'neg', e } : e;
    }
    return primary();
  }
  function primary(): Node {
    const tk = peek();
    if (!tk) throw new Error('公式不完整');
    if (tk.t === 'num') { i++; return { k: 'num', v: tk.v }; }
    if (tk.t === 'ref') { i++; return { k: 'ref', n: tk.n }; }
    if (tk.t === 'lp') {
      i++;
      const inner = expr();
      const close = peek();
      if (!close || close.t !== 'rp') throw new Error('缺少「)」');
      i++;
      return inner;
    }
    if (tk.t === 'rp') throw new Error('多余的「)」');
    throw new Error('公式不完整');
  }

  const root = expr();
  if (i < tokens.length) throw new Error(peek()?.t === 'rp' ? '多余的「)」' : '公式有多余内容');
  return root;
}

function collectRefs(node: Node, out: Set<number>) {
  switch (node.k) {
    case 'ref': out.add(node.n); return;
    case 'neg': collectRefs(node.e, out); return;
    case 'bin': collectRefs(node.l, out); collectRefs(node.r, out); return;
    default: return;
  }
}

/** 求值；缺值（该 ts 上没有这条序列）与除零都返回 undefined，由调用方跳过该点。 */
function evaluate(node: Node, get: (n: number) => number | undefined): number | undefined {
  switch (node.k) {
    case 'num': return node.v;
    case 'ref': return get(node.n);
    case 'neg': {
      const e = evaluate(node.e, get);
      return e === undefined ? undefined : -e;
    }
    case 'bin': {
      const l = evaluate(node.l, get);
      const r = evaluate(node.r, get);
      if (l === undefined || r === undefined) return undefined;
      if (node.op === '+') return l + r;
      if (node.op === '-') return l - r;
      if (node.op === '*') return l * r;
      return r === 0 ? undefined : l / r;
    }
  }
}

/** 算一条公式：refs[n-1] 是第 n 条查询的序列。失败时返回可直接展示的中文原因。 */
export function evalFormula(raw: string, refs: Pt[][]): FormulaEval {
  const src = raw.trim();
  if (!src) return { ok: false, error: '公式为空' };
  let ast: Node;
  try {
    ast = parse(tokenize(src));
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
  const used = new Set<number>();
  collectRefs(ast, used);
  if (used.size === 0) return { ok: false, error: '公式需引用查询序号（如 #1/#2）' };
  for (const n of used) {
    if (n < 1 || n > refs.length) return { ok: false, error: `#${n} 不存在（当前 ${refs.length} 条查询）` };
  }
  const tsSet = new Set<number>();
  const maps = new Map<number, Map<number, number>>();
  for (const n of used) {
    for (const p of refs[n - 1]) tsSet.add(p.ts);
    maps.set(n, new Map(refs[n - 1].map(p => [p.ts, p.value])));
  }
  const points: Pt[] = [];
  for (const ts of [...tsSet].sort((a, b) => a - b)) {
    const v = evaluate(ast, n => maps.get(n)?.get(ts));
    if (v !== undefined && Number.isFinite(v)) points.push({ ts, value: v });
  }
  return { ok: true, points };
}

// ---------- Watchdog：z-score 尖峰 ----------
export interface Spike { name: string; color?: string; ts: number; z: number; value: number; mean: number; sd: number }

/** 阈值与窗口参数：整段可见窗口做均值/总体标准差，|z|>3 记一个尖峰。 */
export const SPIKE_Z = 3;
const MIN_POINTS = 8; // 点太少时均值/标准差本身没意义
const MAX_SPIKES = 3; // 只展示最显著的几条

export function detectSpikes(
  series: { name: string; color?: string; points: Pt[] }[],
  limit = MAX_SPIKES,
): Spike[] {
  const out: Spike[] = [];
  for (const s of series) {
    const n = s.points.length;
    if (n < MIN_POINTS) continue;
    const mean = s.points.reduce((a, p) => a + p.value, 0) / n;
    const sd = Math.sqrt(s.points.reduce((a, p) => a + (p.value - mean) ** 2, 0) / n);
    if (sd < 1e-9) continue; // 平线没有 z 可言
    for (const p of s.points) {
      const z = (p.value - mean) / sd;
      if (Math.abs(z) > SPIKE_Z) out.push({ name: s.name, color: s.color, ts: p.ts, z, value: p.value, mean, sd });
    }
  }
  return out.sort((a, b) => Math.abs(b.z) - Math.abs(a.z)).slice(0, limit);
}

const hhmm = (ts: number) => new Date(ts).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
const one = (v: number) => v.toFixed(1);

/** 异常横幅：默认展开一条，可折叠；点一条把图表缩放到该时刻。无异常时不渲染。 */
export function AnomalyBanner({ spikes, activeTs, onPick }: {
  spikes: Spike[];
  activeTs?: number;
  onPick: (s: Spike) => void;
}) {
  const [open, setOpen] = useState(true);
  if (!spikes.length) return null;
  return (
    <div style={{
      border: '1px solid var(--line, #e3e5ed)', borderRadius: 4,
      background: 'var(--surface-2, #f7f8fa)', padding: open ? '5px 10px 3px' : '5px 10px',
    }}>
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen(o => !o)}
        style={{
          display: 'flex', alignItems: 'center', gap: 6, width: '100%', textAlign: 'left',
          border: 0, background: 'transparent', padding: 0, cursor: 'pointer',
        }}>
        <span style={{ fontSize: 10.5, color: 'var(--t3, #8a949e)' }}>{open ? '▾' : '▸'}</span>
        <i style={{ width: 6, height: 6, borderRadius: '50%', background: 'var(--warn, #f99d00)' }} />
        <span style={{ fontSize: 12.5, fontWeight: 600, color: 'var(--t1, #1a2932)' }}>Watchdog 异常</span>
        <span style={{ fontSize: 12, color: 'var(--t2, #4a5a66)' }}>
          {open ? `${spikes.length} 个尖峰（|z|>${SPIKE_Z}，取最显著前 ${MAX_SPIKES}）` : `${spikes.length} 个尖峰`}
        </span>
        <span style={{ flex: 1 }} />
        <span style={{ fontSize: 12, color: 'var(--t3, #8a949e)' }}>{open ? '点一条缩放到该时刻' : ''}</span>
      </button>
      {open && (
        <div style={{ marginTop: 2 }}>
          {spikes.map(s => (
            <button
              key={s.name + s.ts}
              type="button"
              onClick={() => onPick(s)}
              style={{
                display: 'flex', alignItems: 'baseline', gap: 6, width: '100%', textAlign: 'left',
                border: 0, borderRadius: 3, padding: '3px 6px', cursor: 'pointer', fontSize: 12,
                color: 'var(--t1, #1a2932)',
                background: activeTs === s.ts ? 'var(--sel-bg, #eef4ff)' : 'transparent',
              }}>
              <i style={{ width: 6, height: 6, flex: '0 0 6px', borderRadius: '50%', background: s.color ?? 'var(--t3, #8a949e)' }} />
              <span className="mono" style={{
                display: 'inline-block', maxWidth: 280, overflow: 'hidden', textOverflow: 'ellipsis',
                whiteSpace: 'nowrap', color: 'var(--t2, #4a5a66)',
              }}>{s.name}</span>
              <span style={{ whiteSpace: 'nowrap' }}>
                在 <b style={{ fontWeight: 600 }}>{hhmm(s.ts)}</b> 出现异常尖峰（z={one(s.z)}，值为 {one(s.value)}，均值 {one(s.mean)}）
              </span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
