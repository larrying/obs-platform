/**
 * 评估分数的结论文案与通过判定。
 *
 * 不同评估器的 `label` 并不统一：规则评估器会写 `ok` / `empty`，布尔量表会写
 * `true` / `false`，LLM judge 可能写 `pass` / `fail`。界面不能拿一个字符串硬判，
 * 否则 `ok`/`true` 会被当成未通过（例如 trace peek 的通过率会直接变成 0%）。
 */
const PASS_LABELS = new Set(['pass', 'ok', 'true', '1', 'yes', '通过']);
const FAIL_LABELS = new Set(['fail', 'error', 'bad', 'false', '0', 'no', 'empty', '不通过']);

export function scoreLabelText(label?: string | null): string {
  const raw = (label ?? '').trim();
  const key = raw.toLowerCase();
  if (PASS_LABELS.has(key)) return '通过';
  if (FAIL_LABELS.has(key)) return '不通过';
  return raw || '—';
}

export function isScorePassed(s: { label?: string | null; score: number; threshold?: number | null }): boolean {
  const key = (s.label ?? '').trim().toLowerCase();
  if (PASS_LABELS.has(key)) return true;
  if (FAIL_LABELS.has(key)) return false;
  return Number(s.score) >= (s.threshold ?? 0.5);
}
