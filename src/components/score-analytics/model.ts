// 评分分析的全部统计都在前端算：接口只给明细（GET /api/v1/evaluations/scores），
// 这里每个函数都写成可手算复核的形式（公式写在函数注释里），页面不引入任何隐藏口径。
// 没有后端聚合 = 没有采样，所以页面上出现的每个数字都能用「明细表 + 下面这些公式」复现。
import type { ScoreRow } from './api';

/** 直方图档数：评分已归一到 [0,1]，10 档即每档宽 0.1。 */
export const BIN_COUNT = 10;
/** 低分率口径：score < 0.5 记为低分（页面副标题里同样写出这条公式）。 */
export const LOW_SCORE_BELOW = 0.5;
/** 混淆矩阵阈值默认值。 */
export const DEFAULT_THRESHOLD = 0.5;
/** 相关系数的最少样本数：不足就只写「样本不足（n=X）」，绝不出一个会被当真的系数。 */
export const MIN_CORR_SAMPLE = 10;

/** 阈值输入文本 → [0,1] 内的数：空串或非数字回落到默认值，界面上永远显示真正参与计算的 t。 */
export function parseThreshold(text: string): number {
  if (!text.trim()) return DEFAULT_THRESHOLD;
  const t = Number(text);
  if (!Number.isFinite(t)) return DEFAULT_THRESHOLD;
  return Math.min(1, Math.max(0, t));
}

export interface ScoreBin { index: number; from: number; to: number; count: number }

export interface Distribution {
  n: number;
  bins: ScoreBin[];
  /** n = 0 时为 null（不要让 NaN 漏到界面上） */
  mean: number | null;
  median: number | null;
  /** 低分率 = (score < LOW_SCORE_BELOW 的条数) / n */
  lowRate: number | null;
}

/** score → 档位下标。满 1.0 必须落进最后一档（floor(1*10)=10 会越界）。 */
export function binOf(score: number): number {
  if (!Number.isFinite(score)) return 0;
  return Math.min(BIN_COUNT - 1, Math.max(0, Math.floor(score * BIN_COUNT)));
}

/** 分布：10 档计数 + 均值 + 中位数 + 低分率。中位数为偶数个时取中间两数的平均。 */
export function distribution(scores: number[]): Distribution {
  const bins: ScoreBin[] = Array.from({ length: BIN_COUNT }, (_, i) => ({
    index: i, from: i / BIN_COUNT, to: (i + 1) / BIN_COUNT, count: 0,
  }));
  const vals = scores.filter(v => Number.isFinite(v));
  for (const v of vals) bins[binOf(v)].count += 1;
  const n = vals.length;
  if (!n) return { n: 0, bins, mean: null, median: null, lowRate: null };
  const sorted = [...vals].sort((a, b) => a - b);
  const mid = n >> 1;
  const median = n % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
  return {
    n,
    bins,
    mean: sorted.reduce((a, b) => a + b, 0) / n,
    median,
    lowRate: vals.filter(v => v < LOW_SCORE_BELOW).length / n,
  };
}

/** 平均秩（1 基）：并列值取它们占据名次的平均。例：[10,20,20,30] → [1,2.5,2.5,4]。 */
export function averageRanks(xs: number[]): number[] {
  const order = xs.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v || a.i - b.i);
  const ranks = new Array<number>(xs.length);
  for (let s = 0; s < order.length;) {
    let e = s;
    while (e + 1 < order.length && order[e + 1].v === order[s].v) e += 1;
    const avg = (s + e) / 2 + 1; // 名次从 1 开始：(第 s 名 + 第 e 名) / 2
    for (let k = s; k <= e; k += 1) ranks[order[k].i] = avg;
    s = e + 1;
  }
  return ranks;
}

/**
 * 皮尔逊相关系数：r = Σ(xᵢ-x̄)(yᵢ-ȳ) / √(Σ(xᵢ-x̄)² · Σ(yᵢ-ȳ)²)。
 * 任一侧离差平方和为 0（整列同值）时分母为 0 → 返回 null：
 * 这时相关系数在数学上无定义，返回 0 会假装「不相关」。
 */
export function pearson(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  const mx = xs.slice(0, n).reduce((a, b) => a + b, 0) / n;
  const my = ys.slice(0, n).reduce((a, b) => a + b, 0) / n;
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i += 1) {
    const dx = xs[i] - mx, dy = ys[i] - my;
    sxy += dx * dy; sxx += dx * dx; syy += dy * dy;
  }
  if (sxx === 0 || syy === 0) return null;
  return sxy / Math.sqrt(sxx * syy);
}

/** 斯皮尔曼秩相关 ρ：先把两侧换成平均秩，再用同一条皮尔逊公式（并列值因此不被特殊对待）。 */
export function spearman(xs: number[], ys: number[]): number | null {
  const n = Math.min(xs.length, ys.length);
  if (n < 2) return null;
  return pearson(averageRanks(xs.slice(0, n)), averageRanks(ys.slice(0, n)));
}

/**
 * 同一 trace × evaluator 可能有多条评分（重复跑过评估）：只留 ts_ms 最新的一条，
 * 这样 n 是「两个评估器都覆盖的 trace 数」，相关系数不会被重复跑的次数加权。
 */
export function latestScores(rows: ScoreRow[], evaluator: string): Map<string, ScoreRow> {
  const out = new Map<string, ScoreRow>();
  for (const r of rows) {
    if (r.evaluator !== evaluator) continue;
    const prev = out.get(r.trace_id);
    if (!prev || (r.ts_ms ?? 0) > (prev.ts_ms ?? 0)) out.set(r.trace_id, r);
  }
  return out;
}

export interface PairPoint { traceId: string; a: number; b: number }

/** 两个评估器的配对样本：按 trace_id 内连接，输出按 trace_id 排序（顺序可复现）。 */
export function pairPoints(rows: ScoreRow[], evaluatorA: string, evaluatorB: string): PairPoint[] {
  if (!evaluatorA || !evaluatorB || evaluatorA === evaluatorB) return [];
  const a = latestScores(rows, evaluatorA);
  const b = latestScores(rows, evaluatorB);
  const out: PairPoint[] = [];
  for (const [traceId, ra] of a) {
    const rb = b.get(traceId);
    if (rb) out.push({ traceId, a: ra.score, b: rb.score });
  }
  return out.sort((x, y) => (x.traceId < y.traceId ? -1 : x.traceId > y.traceId ? 1 : 0));
}

export type MatrixKey = 'TP' | 'FP' | 'FN' | 'TN';

export interface Confusion {
  n: number;
  /** 行 = A 的判定，列 = B 的判定；0 通过、1 未通过 */
  counts: [[number, number], [number, number]];
  tp: number; fp: number; fn: number; tn: number;
  accuracy: number | null;
  precision: number | null;
  recall: number | null;
}

const ratio = (num: number, den: number) => (den === 0 ? null : num / den);

/**
 * 2×2 混淆矩阵。约定：A 是「被判定的那一个」（预测方），B 是参照（真值），正类 = 通过（score ≥ t）。
 *   TP = A≥t ∧ B≥t    FP = A≥t ∧ B<t
 *   FN = A<t ∧ B≥t    TN = A<t ∧ B<t
 *  准确率 = (TP+TN)/n    精确率 = TP/(TP+FP)    召回率 = TP/(TP+FN)
 * 任一指标分母为 0 时返回 null（例如 TP+FP=0 时「精确率」无定义，不写 0% 或 100%）。
 */
export function confusion(points: PairPoint[], threshold: number): Confusion {
  const counts: [[number, number], [number, number]] = [[0, 0], [0, 0]];
  for (const p of points) {
    const i = p.a >= threshold ? 0 : 1;
    const j = p.b >= threshold ? 0 : 1;
    counts[i][j] += 1;
  }
  const [[tp, fp], [fn, tn]] = counts;
  const n = tp + fp + fn + tn;
  return {
    n, counts, tp, fp, fn, tn,
    accuracy: ratio(tp + tn, n),
    precision: ratio(tp, tp + fp),
    recall: ratio(tp, tp + fn),
  };
}

/** 矩阵四格的遍历顺序与语义键：cell-<i>-<j> 里的 i/j 就是行/列下标。 */
export const MATRIX_CELLS: { i: 0 | 1; j: 0 | 1; key: MatrixKey; note: string }[] = [
  { i: 0, j: 0, key: 'TP', note: 'A=True、B=True' },
  { i: 0, j: 1, key: 'FP', note: 'A=True、B=False' },
  { i: 1, j: 0, key: 'FN', note: 'A=False、B=True' },
  { i: 1, j: 1, key: 'TN', note: 'A=False、B=False' },
];

/** 评估器名（按出现次数降序，同次数按名字升序）：工具条上的多选顺序因此稳定。 */
export function evaluatorNames(rows: ScoreRow[]): string[] {
  const count = new Map<string, number>();
  for (const r of rows) count.set(r.evaluator, (count.get(r.evaluator) ?? 0) + 1);
  return [...count.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
    .map(([name]) => name);
}

/** 一个评估器的全部分数（明细表与分布共用同一份口径）。 */
export function scoresOf(rows: ScoreRow[], evaluator: string): number[] {
  return rows.filter(r => r.evaluator === evaluator).map(r => r.score);
}
