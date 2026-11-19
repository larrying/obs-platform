// 「问 AI」内嵌按钮：把当前这行/这个对象直接交给助手，而不是让用户自己复制粘贴。
import { askAI, type CopilotFacts, type CopilotEntity } from '../data/copilot';

export function AskAI({ prompt, facts, entity, label = '问 AI', title, send = false, compact = true }: {
  prompt: string;
  facts?: CopilotFacts;
  entity?: CopilotEntity;
  label?: string;
  title?: string;
  send?: boolean;
  compact?: boolean;
}) {
  return (
    <button
      className={compact ? 'btn btn-ghost' : 'btn'}
      style={compact ? { height: 22, fontSize: 11 } : undefined}
      title={title ?? '把这一条交给 AI 助手分析'}
      onClick={e => { e.stopPropagation(); askAI(prompt, { facts, send, entity }); }}>
      ✦ {label}
    </button>
  );
}
