const APP_MODE_LABELS: Record<string, string> = {
  workflow: '工作流',
  chatflow: '对话流',
  agent: 'Agent 应用',
  'text-generation': '文本生成',
};

export function appModeLabel(mode?: string): string {
  const raw = (mode ?? '').trim();
  if (!raw) return '';
  return APP_MODE_LABELS[raw.toLowerCase()] ?? raw;
}
