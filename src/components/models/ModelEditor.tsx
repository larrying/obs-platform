// 单条模型定义的编辑表单（对齐 Langfuse 的 UpsertModelForm）：
// 匹配模式 = 模型名前缀（后端最长前缀匹配，所以"gpt-4o"同时命中
// "gpt-4o-2024-08-06"），plus 输入/输出/cache_read 单价、计价单位与分档。
import type { ModelDefinition } from './modelApi';
import { Field, Input, Modal, Select } from '../../ui';
import { fromTiers, TierEditor, tierProblem, toTiers, type TierDraft } from './TierEditor';

export const PER_1M_TOKENS = 'per_1m_tokens';

export interface ModelDraft {
  /** 匹配模式，同时是价格表的 key */
  name: string;
  input: string;
  output: string;
  cacheRead: string;
  unit: string;
  tiers: TierDraft[];
}

export function draftFrom(name: string, def?: ModelDefinition): ModelDraft {
  return {
    name,
    input: def ? String(def.input) : '',
    output: def ? String(def.output) : '',
    cacheRead: def?.cache_read ? String(def.cache_read) : '',
    unit: def?.unit || PER_1M_TOKENS,
    tiers: fromTiers(def?.tiers),
  };
}

export function draftToDefinition(d: ModelDraft): ModelDefinition {
  const out: ModelDefinition = {
    input: Number(d.input || 0),
    output: Number(d.output || 0),
    unit: d.unit || PER_1M_TOKENS,
  };
  if (d.cacheRead.trim() !== '') out.cache_read = Number(d.cacheRead);
  const tiers = toTiers(d.tiers);
  if (tiers) out.tiers = tiers;
  return out;
}

const numProblem = (label: string, raw: string, required: boolean): string => {
  if (raw.trim() === '') return required ? `${label}不能为空` : '';
  const n = Number(raw);
  if (!Number.isFinite(n)) return `${label}必须是数字`;
  if (n < 0) return `${label}不能为负`;
  return '';
};

/** 与后端 normalizePrices 同一套规则：先拦住，省一次 400。 */
export function draftProblem(d: ModelDraft): string {
  if (!d.name.trim()) return '匹配模式（模型名）不能为空';
  if (d.name.trim() !== d.name) return '匹配模式不能有首尾空格';
  const problems = [
    numProblem('输入价', d.input, true),
    numProblem('输出价', d.output, true),
    numProblem('cache_read 价', d.cacheRead, false),
    tierProblem(d.tiers),
  ];
  return problems.find(p => p !== '') ?? '';
}

export function ModelEditor({ draft, isNew, saving, onChange, onSave, onClose }: {
  draft: ModelDraft;
  isNew: boolean;
  saving: boolean;
  onChange: (d: ModelDraft) => void;
  onSave: () => void;
  onClose: () => void;
}) {
  const problem = draftProblem(draft);
  const patch = (p: Partial<ModelDraft>) => onChange({ ...draft, ...p });
  return (
    <Modal
      title={isNew ? '新建模型定义' : `编辑 ${draft.name || '模型定义'}`}
      onClose={onClose}
      wide
      footer={<>
        <button className="btn" onClick={onClose}>取消</button>
        <button className="btn btn-primary" disabled={saving || problem !== ''} onClick={onSave}>
          {saving ? '保存中…' : '保存'}
        </button>
      </>}
    >
      <Field label="匹配模式" hint="模型名前缀；最长前缀命中，最终回落到 default">
        <Input value={draft.name} onChange={v => patch({ name: v })} placeholder="如 gpt-4o" mono />
      </Field>
      <Field label="计价单位" hint="当前只支持美元 / 百万 token">
        <Select value={draft.unit} onChange={v => patch({ unit: v })}
          options={[[PER_1M_TOKENS, 'per_1m_tokens（美元 / 百万 token）']]} />
      </Field>
      <div className="row" style={{ gap: 10 }}>
        <div style={{ flex: 1 }}>
          <Field label="输入价 $/1M" hint="不分档时的单价">
            <Input value={draft.input} onChange={v => patch({ input: v })} placeholder="2.5" mono />
          </Field>
        </div>
        <div style={{ flex: 1 }}>
          <Field label="输出价 $/1M">
            <Input value={draft.output} onChange={v => patch({ output: v })} placeholder="10" mono />
          </Field>
        </div>
        <div style={{ flex: 1 }}>
          <Field label="cache_read $/1M" hint="可留空">
            <Input value={draft.cacheRead} onChange={v => patch({ cacheRead: v })} placeholder="1.25" mono />
          </Field>
        </div>
      </div>
      <Field label="分档（pricingTiers）" hint="最多 3 档；最后一档不设上限">
        <TierEditor tiers={draft.tiers} onChange={tiers => patch({ tiers })} />
      </Field>
      {problem !== '' && <div className="field-error">{problem}</div>}
    </Modal>
  );
}
