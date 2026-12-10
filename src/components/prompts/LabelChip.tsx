import { labelTone } from './labels';

const TONE_HINT = {
  ok: 'production：线上生效的版本，SDK 按 label=production 取到这一版',
  plain: 'latest：最近保存的版本',
  muted: '自定义 label：SDK 按同名 label 取到这一版',
} as const;

/**
 * 一个版本的 label 徽标。production 用 .pill.ok（线上在跑的那版），latest 用 .pill.plain
 * （最近保存，弱一级）；自定义 label 没有固定语义，用描边 + 灰字的 muted 样式，
 * 免得看起来和 production 一样重。
 */
export function LabelChip({ label }: { label: string }) {
  const tone = labelTone(label);
  return (
    <span className={'pill ' + (tone === 'muted' ? 'plain' : tone)} data-testid="pl-label-chip" data-label={label}
      data-tone={tone} title={TONE_HINT[tone]}
      style={tone === 'muted' ? { background: 'transparent', border: '1px solid var(--line-2)', color: 'var(--t3)' } : undefined}
    >{label}</span>
  );
}
