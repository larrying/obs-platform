// 实验对比（D2）的数据整形：后端 /experiments/compare 返回「每个实验一份逐条 rows +
// 一份逐条口径的 agg」，页面要把它拼成「一行一道题、每列一个实验」的表格。
// 这些是纯函数，口径（谁算差异、谁算“分差最大”）写在这里，页面上只负责画。

/** 一条逐条结果。字段缺失时后端给 null（不是 0/空串），这里如实保留 null。 */
export interface CompareRow {
  item_id?: string;
  trace_id?: string;
  input?: string | null;
  expected?: string | null;
  output?: string | null;
  score?: number | null;
  latency?: number | null;
  cost?: number | null;
}

/** 逐条口径的聚合：avg_score / pass_rate 按「条」算，avg_latency / total_cost 只对
 *  有值的行求平均/求和（缺耗时的行不把平均值拉低）。null = 一条可用数据都没有。 */
export interface CompareAgg {
  rows?: number;
  avg_score?: number | null;
  pass_rate?: number | null;
  avg_latency?: number | null;
  total_cost?: number | null;
}

export interface CompareRun {
  id: string;
  name?: string;
  dataset_id?: string;
  status?: string;
  agg?: CompareAgg;
  rows?: CompareRow[];
}

export interface ComparePayload {
  runs: CompareRun[] | null;
  missing?: string[];
  threshold?: number;
}

/** 拼好的表格行：cells[i] 是第 i 个实验在这道题上的结果（该实验没有这条时是 null）。 */
export interface MergedRow {
  key: string;
  input: string | null;
  expected: string | null;
  cells: (CompareRow | null)[];
}

/** 分差最大的前 N 条（开关打开时只看这些）。 */
export const WORST_LIMIT = 20;

/** item_id 是把两条结果对齐成同一行的钥匙；老结果没有 item_id 时退到 trace_id、再退到行号。 */
function rowKey(row: CompareRow, index: number): string {
  if (row.item_id) return row.item_id;
  if (row.trace_id) return 'trace:' + row.trace_id;
  return '#' + index;
}

/**
 * 把每个实验的逐条结果按 item_id 对齐。行序取「先出现的实验」的顺序，后面实验多出来的
 * 条目按它们自己的顺序追加：先看基线实验的题目顺序，再看别的实验多跑出来的题。
 */
export function mergeCompareRows(runs: CompareRun[]): MergedRow[] {
  const rows: MergedRow[] = [];
  const byKey = new Map<string, MergedRow>();
  runs.forEach((run, ci) => {
    (run.rows ?? []).forEach((r, ri) => {
      const key = rowKey(r, ri);
      let merged = byKey.get(key);
      if (!merged) {
        merged = { key, input: null, expected: null, cells: runs.map(() => null) };
        byKey.set(key, merged);
        rows.push(merged);
      }
      // 输入/期望在所有实验里是同一道题，谁有值用谁的（某个实验没取到数据集条目的兜底）
      merged.input = merged.input ?? r.input ?? null;
      merged.expected = merged.expected ?? r.expected ?? null;
      merged.cells[ci] = r;
    });
  });
  return rows;
}

/** 这一行各列分数的最大差；少于两列有分数（含全是 null）算没有差异。 */
export function scoreSpread(row: MergedRow): number {
  const scores = row.cells.map(c => c?.score).filter((v): v is number => typeof v === 'number');
  if (scores.length < 2) return 0;
  return Math.max(...scores) - Math.min(...scores);
}

/**
 * 「只看分差最大的前 20 条」：按行内分数极差降序，极差为 0 的行不进来 —— 这个开关的
 * 用途是找「改完之后明显变好/变差」的题，全都一样的题占了 20 个名额就白开了。
 * 极差用行内 max−min，所以两列时它就等于 |scoreA − scoreB|。
 */
export function worstRows(rows: MergedRow[], limit: number = WORST_LIMIT): MergedRow[] {
  return rows
    .map((row, index) => ({ row, index, spread: scoreSpread(row) }))
    .filter(x => x.spread > 0)
    .sort((a, b) => (b.spread - a.spread) || (a.index - b.index))
    .slice(0, limit)
    .map(x => x.row);
}

/** 行内分数低于最高分的那几列（差异标色：更低的用 bad 色）。只有一列有分数时不标。 */
export function lowerScoreCols(row: MergedRow): number[] {
  const known = row.cells.map(c => c?.score).filter((v): v is number => typeof v === 'number');
  if (known.length < 2) return [];
  const best = Math.max(...known);
  const out: number[] = [];
  row.cells.forEach((c, i) => {
    const score = c?.score;
    if (typeof score === 'number' && score < best) out.push(i);
  });
  return out;
}

/** 分数两位小数；null（没跑到/没分数）显示成 —，不显示 0.00。 */
export function fmtScore(v: number | null | undefined): string {
  return typeof v === 'number' ? v.toFixed(2) : '—';
}

/** 列头文案：实验名优先，没有就用 id 尾部（id 前缀都一样，尾部才分得开）。 */
export function runLabel(run: CompareRun, index: number): string {
  const name = (run.name ?? '').trim();
  if (name) return name;
  return '实验 ' + (index + 1) + ' · ' + run.id.slice(-6);
}
