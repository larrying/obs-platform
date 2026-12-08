// 手算断言：每个期望值都是常数（与运行时时钟/时区无关），用来证明页面上的
// pearson / spearman / 混淆矩阵 / 分档与 display 口径确实等于公式。
// 形式照 packages/format/selftest.ts：check(name, expected, actual) 三元组，任一不符即抛错。
import {
  averageRanks, binOf, confusion, distribution, latestScores, pairPoints, parseThreshold, spearman, pearson,
  type PairPoint,
} from './model';
import type { ScoreRow } from './api';

export interface ScoreAnalyticsSelftestCase {
  name: string;
  expected: string;
  actual: string;
  ok: boolean;
}

const f4 = (v: number | null) => (v == null ? 'null' : v.toFixed(4));

function check(name: string, expected: string, run: () => string): ScoreAnalyticsSelftestCase {
  const actual = run();
  return { name, expected, actual, ok: actual === expected };
}

const row = (trace_id: string, evaluator: string, score: number, ts_ms: number, label = ''): ScoreRow => ({
  id: 0, run_id: `run_${trace_id}_${evaluator}`, trace_id, evaluator, score, label, ts_ms,
});

export function runScoreAnalyticsSelftest(): ScoreAnalyticsSelftestCase[] {
  // 分档：0 → 0 档，0.55 → 5 档，1.0 必须落最后一档（floor(1*10)=10 会越界）
  const dist = distribution([0, 0.5, 1]);
  const zero = distribution([]);

  // pearson：x=[1,2,3,4] 与 y=2x 完全正相关；y=5-x 完全负相关
  const px = [1, 2, 3, 4];
  // 单调但非线性的 y=x²：pearson = 60/√(10·374) ≈ 0.98110、spearman = 1（秩一一对应）
  const mx = [1, 2, 3, 4, 5];
  const my = [1, 4, 9, 16, 25];

  // 混淆矩阵：TP=2、FP=1、FN=1、TN=1 → n=5，准确率 3/5，精确率 2/3，召回率 2/3
  const pts: PairPoint[] = [
    { traceId: 'a', a: 1, b: 1 }, { traceId: 'b', a: 1, b: 1 },
    { traceId: 'c', a: 1, b: 0 }, { traceId: 'd', a: 0, b: 1 }, { traceId: 'e', a: 0, b: 0 },
  ];
  const allPass: PairPoint[] = [{ traceId: 'a', a: 1, b: 1 }, { traceId: 'b', a: 1, b: 1 }];
  const cm = confusion(pts, 0.5);
  const cmPass = confusion(allPass, 0.5);
  const cmEmpty = confusion([], 0.5);

  // 配对：同一 trace 同一 evaluator 有多条时取 ts_ms 最新；只保留两侧都有的 trace
  const rows: ScoreRow[] = [
    row('t1', 'A', 0.2, 100), row('t1', 'A', 0.9, 200), // t1/A 取 0.9
    row('t1', 'B', 0.4, 100),
    row('t2', 'A', 0.7, 100), // t2 只有 A → 不成对
    row('t3', 'A', 0.5, 100), row('t3', 'B', 0.6, 100),
  ];

  return [
    check('binOf(0) 落第 0 档', '0', () => String(binOf(0))),
    check('binOf(0.55) 落第 5 档', '5', () => String(binOf(0.55))),
    check('binOf(1) 落最后一档', '9', () => String(binOf(1))),
    check('distribution([0,0.5,1]).n', '3', () => String(dist.n)),
    check('distribution 均值', '0.5000', () => f4(dist.mean)),
    check('distribution 中位数（偶数个取中间两数平均）', '0.5000', () => f4(dist.median)),
    check('distribution 低分率 = 1/3（score<0.5）', '0.3333', () => f4(dist.lowRate)),
    check('distribution 三档计数', '1/1/1', () => `${dist.bins[0].count}/${dist.bins[5].count}/${dist.bins[9].count}`),
    check('空样本不出数字', 'null/null/null', () => `${f4(zero.mean)}/${f4(zero.median)}/${f4(zero.lowRate)}`),

    check('averageRanks 并列取平均名次', '1,2.5,2.5,4', () => averageRanks([10, 20, 20, 30]).join(',')),
    check('pearson 完全正相关', '1.0000', () => f4(pearson(px, [2, 4, 6, 8]))),
    check('pearson 完全负相关', '-1.0000', () => f4(pearson(px, [5, 4, 3, 2]))),
    check('pearson 单调非线性 = 60/√3740 ≈ 0.98110', '0.9811', () => f4(pearson(mx, my))),
    check('spearman 单调非线性 = 1（秩相关）', '1.0000', () => f4(spearman(mx, my))),
    check('spearman 带并列值', '0.9487', () => f4(spearman([1, 2, 2, 3], [1, 2, 3, 4]))),
    check('pearson 整列同值时分母为 0 → null', 'null', () => f4(pearson([1, 1, 1], [1, 2, 3]))),

    check('pairPoints 只保留两侧都有的 trace 且取最新', 't1:0.9000/0.4000,t3:0.5000/0.6000',
      () => pairPoints(rows, 'A', 'B').map(p => `${p.traceId}:${f4(p.a)}/${f4(p.b)}`).join(',')),
    check('pairPoints 同一评估器不配对', '0', () => String(pairPoints(rows, 'A', 'A').length)),
    check('latestScores 取 ts_ms 最大', '0.9000', () => f4(latestScores(rows, 'A').get('t1')!.score)),

    check('confusion 四格', '2/1/1/1', () => `${cm.tp}/${cm.fp}/${cm.fn}/${cm.tn}`),
    check('confusion 准确率 = 3/5', '0.6000', () => f4(cm.accuracy)),
    check('confusion 精确率 = 2/3', '0.6667', () => f4(cm.precision)),
    check('confusion 召回率 = 2/3', '0.6667', () => f4(cm.recall)),
    check('confusion 全判通过时精确率/召回率 = 1', '1.0000/1.0000', () => `${f4(cmPass.precision)}/${f4(cmPass.recall)}`),
    check('confusion 空样本三个指标都无定义', 'null/null/null', () => `${f4(cmEmpty.accuracy)}/${f4(cmEmpty.precision)}/${f4(cmEmpty.recall)}`),

    check('parseThreshold 越界钳到 [0,1]', '0.0000/1.0000', () => `${f4(parseThreshold('-1'))}/${f4(parseThreshold('3'))}`),
    check('parseThreshold 非数字回落 0.5', '0.5000', () => f4(parseThreshold('abc'))),
    check('parseThreshold 空串回落 0.5（清空输入框不能默默变成 0）', '0.5000', () => f4(parseThreshold('  '))),
  ];
}

/** 任一断言失败就抛错（可作为启动自检/CI 断言调用）。 */
export function assertScoreAnalyticsSelftest(): void {
  const failed = runScoreAnalyticsSelftest().filter(c => !c.ok);
  if (!failed.length) return;
  const detail = failed.map(c => `${c.name}：期望 ${c.expected}，实际 ${c.actual}`).join('；');
  throw new Error(`score-analytics selftest 失败：${detail}`);
}
