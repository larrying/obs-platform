// 新建 / 编辑一个评分维度。
//
// 选类型后字段跟着变：数值 → 最小值 / 最大值，分类 → 一行一个选项，布尔 → 都没有。
// 草稿由页面持有（受控组件），所以 POST 失败时对话框不关、输入不丢 —— 后端 400 的
// 中文原因和本地校验结果都显示在 sc-error 里。
//
// 控件用原生 input/select/textarea + .input 类，而不是 ui 的 Input/Select：DOM 契约要求
// sc-name / sc-kind 落在真正的输入控件上（测试要读它的 value），ui 的这两个组件不收 data-testid。
import { useState } from 'react';
import { Field, Modal } from '../../ui';
import { KIND_OPTIONS, draftProblem, type ScoreConfigDraft } from './model';
import type { ScoreKind } from './api';

export function ScoreConfigDialog({ draft, isNew, saving, error, onChange, onSave, onDelete, onClose }: {
  draft: ScoreConfigDraft;
  isNew: boolean;
  saving: boolean;
  /** 后端返回的中文原因（保存失败时留在对话框里，不关窗） */
  error: string;
  onChange: (d: ScoreConfigDraft) => void;
  onSave: () => void;
  /** 只有编辑已存在的维度时才有：删除 = 整份提交时少了这一行 */
  onDelete: () => void;
  onClose: () => void;
}) {
  // 刚打开就红字提示「名称不能为空」很吓人：只有用户改过字段后才显示校验结果。
  const [touched, setTouched] = useState(false);
  const patch = (p: Partial<ScoreConfigDraft>) => { setTouched(true); onChange({ ...draft, ...p }); };
  const problem = draftProblem(draft);
  return (
    <Modal
      title={isNew ? '新建评分维度' : `编辑「${draft.name || '评分维度'}」`}
      onClose={onClose}
      wide
      footer={<>
        {!isNew && <button className="btn btn-ghost" data-testid="sc-delete" disabled={saving} onClick={onDelete}>删除</button>}
        <span className="spacer" />
        <button className="btn" onClick={onClose}>取消</button>
        <button className="btn btn-primary" data-testid="sc-save" disabled={saving}
          onClick={() => { setTouched(true); if (problem) return; onSave(); }}>
          {saving ? '保存中…' : '保存'}
        </button>
      </>}
    >
      <Field label="名称" hint="评估器与人工评分都按这个名字引用 · 全局唯一、≤ 64 字符">
        <input className="input" data-testid="sc-name" value={draft.name} autoFocus
          placeholder="如：准确性" onChange={e => patch({ name: e.target.value })} />
      </Field>
      <Field label="类型" hint="决定这个维度怎么打分；切换类型只会换字段，不影响已填内容">
        <select className="input" data-testid="sc-kind" value={draft.kind}
          onChange={e => patch({ kind: e.target.value as ScoreKind })}>
          {KIND_OPTIONS.map(([kind, label]) => <option key={kind} value={kind}>{label}</option>)}
        </select>
      </Field>

      {draft.kind === 'numeric' && (
        <div className="row" style={{ gap: 10, alignItems: 'flex-start' }}>
          <div style={{ flex: 1 }}>
            <Field label="最小值" hint="留空默认 0">
              <input className="input" data-testid="sc-min" inputMode="decimal" value={draft.min}
                placeholder="0" onChange={e => patch({ min: e.target.value })} />
            </Field>
          </div>
          <div style={{ flex: 1 }}>
            <Field label="最大值" hint="留空默认 1">
              <input className="input" data-testid="sc-max" inputMode="decimal" value={draft.max}
                placeholder="1" onChange={e => patch({ max: e.target.value })} />
            </Field>
          </div>
        </div>
      )}

      {draft.kind === 'categorical' && (
        <Field label="选项" hint="一行一个；至少 2 个，不能重复">
          <textarea className="input" data-testid="sc-categories" rows={4} value={draft.categories}
            placeholder={'友好\n中性\n生硬'} onChange={e => patch({ categories: e.target.value })} />
        </Field>
      )}

      {draft.kind === 'boolean' && (
        <div className="dim" data-testid="sc-boolean-hint" style={{ fontSize: 12, marginBottom: 12 }}>
          布尔维度只有「是 / 否」两种结果，不需要范围和选项。
        </div>
      )}

      <Field label="描述" hint="给人看的一句话说明（可选）">
        <textarea className="input" data-testid="sc-description" rows={2} value={draft.description}
          placeholder="这个维度衡量什么、什么时候该打低分"
          onChange={e => patch({ description: e.target.value })} />
      </Field>

      <label className="row" style={{ gap: 8, fontSize: 13 }}>
        <input type="checkbox" data-testid="sc-archived" checked={draft.archived}
          onChange={e => patch({ archived: e.target.checked })} />
        <span>归档（保留定义，不再出现在新的打分里）</span>
      </label>

      {touched && (error || problem) !== '' && (
        <div className="field-error" role="alert" data-testid="sc-error">{error || problem}</div>
      )}
    </Modal>
  );
}
