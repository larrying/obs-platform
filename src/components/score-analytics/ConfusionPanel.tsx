// 混淆矩阵：两个评估器按同一阈值各自判「通过/未通过」，交叉成 2×2。
// 每个格子的标题与行内小字都写出它自己的判定条件（可手算），三个指标同样带公式与代入的数值。
import { useMemo } from 'react';
import { Card } from '../../ui';
import { MATRIX_CELLS, confusion, parseThreshold, type PairPoint } from './model';

const num = (v: number | null) => (v == null ? '—' : v.toFixed(3));

export function ConfusionPanel({ points, nameA, nameB, thresholdText, onThreshold }: {
  points: PairPoint[];
  nameA: string;
  nameB: string;
  thresholdText: string;
  onThreshold: (v: string) => void;
}) {
  const t = parseThreshold(thresholdText);
  const t3 = t.toFixed(2);
  const c = useMemo(() => confusion(points, t), [points, t]);

  /** 格子的判定条件（同时用于 title 与格子内小字，保证「悬停」与「明面」一致） */
  const cellFormula = (key: string): string => {
    const aPass = `「${nameA}」≥ ${t3}`, aFail = `「${nameA}」< ${t3}`;
    const bPass = `「${nameB}」≥ ${t3}`, bFail = `「${nameB}」< ${t3}`;
    if (key === 'TP') return `TP = ${aPass} 且 ${bPass}`;
    if (key === 'FP') return `FP = ${aPass} 且 ${bFail}`;
    if (key === 'FN') return `FN = ${aFail} 且 ${bPass}`;
    return `TN = ${aFail} 且 ${bFail}`;
  };
  const shortFormula = (key: string): string =>
    key === 'TP' ? 'TP = A通过 且 B通过'
      : key === 'FP' ? 'FP = A通过 且 B未通过'
      : key === 'FN' ? 'FN = A未通过 且 B通过'
      : 'TN = A未通过 且 B未通过';

  const cellOf = (i: 0 | 1, j: 0 | 1) => MATRIX_CELLS.find(x => x.i === i && x.j === j)!;

  const metricRows: { label: string; value: number | null; formula: string; substituted: string }[] = [
    {
      label: '准确率 accuracy',
      value: c.accuracy,
      formula: '(TP+TN)/n',
      substituted: `(${c.tp}+${c.tn})/${c.n}`,
    },
    {
      label: '精确率 precision',
      value: c.precision,
      formula: 'TP/(TP+FP)',
      substituted: `${c.tp}/(${c.tp}+${c.fp})`,
    },
    {
      label: '召回率 recall',
      value: c.recall,
      formula: 'TP/(TP+FN)',
      substituted: `${c.tp}/(${c.tp}+${c.fn})`,
    },
  ];

  // 头部右侧的阈值输入框固定不缩：标题 nowrap 由共享样式保证，副标题 min-width:0 后自行省略
  return (
    <Card
      title="混淆矩阵"
      sub={`行 = A「${nameA}」判定，列 = B「${nameB}」判定；通过 = 分数 ≥ t`}
      right={<label className="row" style={{ gap: 4, fontSize: 12, whiteSpace: 'nowrap', flexShrink: 0 }}>
        <span className="dim">阈值 t</span>
        <input className="input" type="number" min={0} max={1} step={0.05} value={thresholdText}
          style={{ width: 72, height: 26 }} onChange={e => onThreshold(e.target.value)}
          title="判定阈值：score ≥ t 记为通过（默认 0.5）" />
      </label>}
    >
      <div data-testid="sa-matrix">
        {c.n === 0 && (
          <div className="dim" style={{ fontSize: 12, marginBottom: 4 }}>
            两个评估器没有共同 trace 的评分（n=0）：矩阵与三个指标都无定义，换一对评估器再看。
          </div>
        )}
        {/* tableLayout:fixed 下单元格宽度由表格定，内容比单元格宽就会溢出到隔壁格：
            表头与首列允许换行（break-word），第二行公式也不再 nowrap + 省略号 ——
            宁可占两行也要把判定条件写全，否则「长公式被截」就等于没说条件。 */}
        <table className="tbl" style={{ tableLayout: 'fixed' }}>
          <thead>
            <tr>
              <th style={{ width: 108 }}>A \ B</th>
              <th className="num" style={{ whiteSpace: 'normal', wordBreak: 'break-word' }}>{`B 通过 True（≥${t3}）· ${c.counts[0][0] + c.counts[1][0]} 条`}</th>
              <th className="num" style={{ whiteSpace: 'normal', wordBreak: 'break-word' }}>{`B 未通过 False（<${t3}）· ${c.counts[0][1] + c.counts[1][1]} 条`}</th>
            </tr>
          </thead>
          <tbody>
            {([0, 1] as const).map(i => (
              <tr key={i}>
                <th style={{ textAlign: 'left', padding: '0 8px', height: 'var(--h-row)', fontWeight: 500, color: 'var(--t2)', borderBottom: '1px solid var(--line)', wordBreak: 'break-word' }}>
                  {i === 0 ? `A 通过 True（≥${t3}）` : `A 未通过 False（<${t3}）`}
                  <span className="dim" style={{ fontWeight: 400 }}> · {c.counts[i][0] + c.counts[i][1]} 条</span>
                </th>
                {([0, 1] as const).map(j => {
                  const cell = cellOf(i, j);
                  const formula = cellFormula(cell.key);
                  return (
                    <td key={j} data-testid={`sa-matrix-cell-${i}-${j}`} title={`${formula} → ${c.counts[i][j]} 条`}
                      style={{ verticalAlign: 'top', padding: '6px 8px' }}>
                      <div className="row" style={{ gap: 6 }}>
                        <span style={{ fontSize: 18, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{c.counts[i][j]}</span>
                        <span className="mono dim">{cell.key}</span>
                      </div>
                      <div className="dim" title={`${formula}（${cell.note}）`}
                        style={{ fontSize: 11, lineHeight: 1.35, whiteSpace: 'normal', wordBreak: 'break-word' }}>
                        {shortFormula(cell.key)}（{cell.note}）
                      </div>
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>

        {/* 三个指标行：代入式（第三列）允许换行，否则 nowrap 的长代入式会把表格撑宽到容器外；
            左边两列固定宽、最右的值列 .num 保持右对齐（挪动的是换行位置，不是列对齐）。 */}
        <table className="tbl dense" style={{ marginTop: 8 }}>
          <tbody>
            {metricRows.map(m => (
              <tr key={m.label}>
                <td style={{ width: 150 }}>{m.label}</td>
                <td className="mono dim" style={{ width: 110 }}>{m.formula}</td>
                <td className="mono dim" style={{ whiteSpace: 'normal', wordBreak: 'break-word' }}>
                  {m.value == null ? `分母为 0（${m.substituted}）` : `= ${m.substituted} = ${num(m.value)}`}
                </td>
                <td className="num" style={{ width: 80, fontWeight: 600 }}>{num(m.value)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="dim" style={{ fontSize: 11.5, marginTop: 4 }}>
          分母为 0 时显示「—」（无定义，不是 0 或 100%）。
        </div>
      </div>
    </Card>
  );
}
