// 步骤编辑器（顶部工具条一行 40px）：每步一个 name + filter 输入 + 删除，右侧「运行」。
//
// 几何按 docs/design-namespace.md §6 的 .sg-toolbar（min-height 40、8px gap、底边线）：
// 一屏之内不换行，步骤多了在这条内横向滚动 —— 换行会把工具条撑成两行，
// 下面漏斗区的可用高度就随步骤数变化（实测 8 步时少 40px）。
//
// testid：编辑器里的控件是 funnel-step-<i>-name / -filter / -remove；
// 无后缀的 funnel-step-<i> 留给结果区的第 i 步（点它切换右侧链路列表），同页不重复出现。
import type { CSSProperties } from 'react';
import { FUNNEL_MAX_STEPS, FUNNEL_MIN_STEPS, type FunnelStepInput } from './funnelApi';

/** 置灰按钮的视觉：.sg-btn 没有 disabled 样式，光靠 disabled 属性会看起来仍然可点。 */
const dimmed = (off: boolean): CSSProperties => (off ? { opacity: 0.5, cursor: 'not-allowed' } : {});

export function FunnelStepEditor({ steps, onChange, onRun, running }: {
  steps: FunnelStepInput[];
  onChange: (next: FunnelStepInput[]) => void;
  onRun: () => void;
  /** 请求在飞：按钮置灰并显示「运行中…」，不做可点但没反应的假按钮。 */
  running: boolean;
}) {
  const patch = (i: number, p: Partial<FunnelStepInput>) => {
    onChange(steps.map((s, j) => (j === i ? { ...s, ...p } : s)));
  };
  const add = () => {
    if (steps.length >= FUNNEL_MAX_STEPS) return;
    onChange([...steps, { name: `第 ${steps.length + 1} 步`, filter: '' }]);
  };
  const remove = (i: number) => {
    if (steps.length <= FUNNEL_MIN_STEPS) return;
    onChange(steps.filter((_, j) => j !== i));
  };

  return (
    <div
      className="queryrow sg-toolbar"
      data-testid="funnel-toolbar"
      style={{ height: 40, minHeight: 40, padding: '0 12px', flexWrap: 'nowrap', rowGap: 0, gap: 8 }}
    >
      <div
        className="row"
        style={{ gap: 10, flex: 1, minWidth: 0, overflowX: 'auto', overflowY: 'hidden' }}
      >
        {steps.map((s, i) => (
          <span key={i} className="row" style={{ gap: 4, flex: '0 0 auto' }}>
            <span className="sg-sub" style={{ fontVariantNumeric: 'tabular-nums' }}>{i + 1}</span>
            <input
              className="input"
              data-testid={`funnel-step-${i}-name`}
              aria-label={`第 ${i + 1} 步名称`}
              value={s.name}
              placeholder="步骤名"
              onChange={e => patch(i, { name: e.target.value })}
              style={{ width: 104, height: 28, fontSize: 12.5 }}
            />
            <input
              className="input mono"
              data-testid={`funnel-step-${i}-filter`}
              aria-label={`第 ${i + 1} 步 filter`}
              value={s.filter}
              placeholder="service:api-gateway"
              spellCheck={false}
              onChange={e => patch(i, { filter: e.target.value })}
              style={{ width: 214, height: 28, fontSize: 12.5 }}
            />
            <button
              className="sg-btn"
              data-testid={`funnel-step-${i}-remove`}
              onClick={() => remove(i)}
              disabled={steps.length <= FUNNEL_MIN_STEPS}
              title={steps.length <= FUNNEL_MIN_STEPS ? `漏斗至少 ${FUNNEL_MIN_STEPS} 步` : '删除这一步'}
              aria-label={`删除第 ${i + 1} 步`}
              style={{ padding: '0 6px', ...dimmed(steps.length <= FUNNEL_MIN_STEPS) }}
            >✕</button>
          </span>
        ))}
      </div>
      <button
        className="sg-btn"
        data-testid="funnel-add"
        onClick={add}
        disabled={steps.length >= FUNNEL_MAX_STEPS}
        title={steps.length >= FUNNEL_MAX_STEPS ? `最多 ${FUNNEL_MAX_STEPS} 步` : '加一步（最多 8 步）'}
        style={{ flex: '0 0 auto', ...dimmed(steps.length >= FUNNEL_MAX_STEPS) }}
      >＋ 添加步骤</button>
      <button
        className="sg-btn primary"
        data-testid="funnel-run"
        onClick={onRun}
        disabled={running}
        title="按当前步骤重新计算（数字只来自 /api/v1/traces/funnel）"
        style={{ flex: '0 0 auto', ...dimmed(running) }}
      >{running ? '运行中…' : '运行'}</button>
    </div>
  );
}
