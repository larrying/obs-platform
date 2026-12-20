// 对比模式（C3）的模型行：1–3 行，每行一个模型 + temperature + max_tokens。
// 行数上限与后端 playgroundCompareMaxModels 一致；模型名留空 = 用平台的默认模型
// （和单次模式一样），所以空行也可以直接跑。
import { Field } from '../../ui';

export const MAX_COMPARE_ROWS = 3;

/** 输入框里的原始文本：数字按原文存，跑之前才归一，免得打字过程中被吃掉小数点 */
export interface CompareRow { model: string; temperature: string; maxTokens: string }

export const blankCompareRow = (): CompareRow => ({ model: '', temperature: '0.2', maxTokens: '512' });

export function CompareRuns({ rows, onChange }: { rows: CompareRow[]; onChange: (rows: CompareRow[]) => void }) {
  const patch = (i: number, p: Partial<CompareRow>) => onChange(rows.map((r, j) => (j === i ? { ...r, ...p } : r)));
  return (
    <>
      {rows.map((r, i) => (
        <div key={i} className="row" style={{ gap: 6, marginBottom: 8, alignItems: 'flex-end' }}>
          <div style={{ flex: '1 1 40%', minWidth: 120 }}>
            <Field label={`模型 ${i + 1}`} hint={i === 0 ? '留空 = 平台默认' : undefined}>
              <input className="input mono" data-testid={`pg-compare-model-${i}`} value={r.model}
                placeholder={i === 0 ? 'gpt-4o-mini' : 'deepseek-chat'}
                onChange={e => patch(i, { model: e.target.value })} />
            </Field>
          </div>
          <div style={{ flex: '0 0 80px' }}>
            <Field label="温度" hint="0–2">
              <input className="input" data-testid={`pg-compare-temp-${i}`} value={r.temperature}
                onChange={e => patch(i, { temperature: e.target.value })} />
            </Field>
          </div>
          <div style={{ flex: '0 0 96px' }}>
            <Field label="最大 token">
              <input className="input" data-testid={`pg-compare-maxtok-${i}`} value={r.maxTokens}
                onChange={e => patch(i, { maxTokens: e.target.value })} />
            </Field>
          </div>
          <button className="btn btn-ghost" data-testid={`pg-compare-remove-${i}`} disabled={rows.length <= 1}
            title={rows.length <= 1 ? '至少保留一行' : '移除这一行'}
            onClick={() => onChange(rows.filter((_, j) => j !== i))}>移除</button>
        </div>
      ))}
      <button className="btn" data-testid="pg-compare-add" disabled={rows.length >= MAX_COMPARE_ROWS}
        title={rows.length >= MAX_COMPARE_ROWS ? `一次最多对比 ${MAX_COMPARE_ROWS} 个模型` : '再加一个模型'}
        onClick={() => onChange([...rows, blankCompareRow()])}>+ 加一个模型</button>
    </>
  );
}
