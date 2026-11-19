// AI 助手与页面之间的桥：页面把自己的“当前事实”发布出来，助手面板读取并展示。
// 这样用户问“现在怎么样”时，助手知道他在看什么，而不是靠关键词猜。
export interface CopilotFacts { chips: string[] }
/** 当前正在看的“具体对象”（链路/问题/告警/日志/主机/容器/实例），面板顶部会显示成可点 chip。 */
export interface CopilotEntity { kind: string; label: string; to: string }

let facts: CopilotFacts = { chips: [] };
const subs = new Set<() => void>();

export function setCopilotFacts(next: CopilotFacts) {
  // 简单去重：同一批事实不重复触发订阅，避免面板无谓重渲染
  if (JSON.stringify(facts) === JSON.stringify(next)) return;
  facts = next;
  subs.forEach(fn => fn());
}

export function getCopilotFacts(): CopilotFacts { return facts; }

export function subscribeCopilotFacts(cb: () => void): () => void {
  subs.add(cb);
  return () => { subs.delete(cb); };
}

/** 从页面任意位置唤起助手：带上针对该对象的提问和页面事实。 */
export function askAI(prompt: string, opts: { send?: boolean; facts?: CopilotFacts; entity?: CopilotEntity } = {}) {
  if (opts.facts) setCopilotFacts(opts.facts);
  window.dispatchEvent(new CustomEvent('copilot:open', { detail: { prompt, send: opts.send, entity: opts.entity } }));
}
