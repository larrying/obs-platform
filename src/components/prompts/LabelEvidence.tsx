import { tsFull } from '../../ui';

function compactTs(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/**
 * label 的证据：label 指向哪一版 + 这一版的创建时间。
 * 只有带 label 的行才显示 —— label 是承诺（SDK 会照它取），承诺要有据可查：
 * 看到「production → v2 · 创建 …」才知道线上在跑的是哪一版、什么时候上的。
 */
export function LabelEvidence({ labels, version, created_ms }: { labels?: string[]; version: string; created_ms?: number }) {
  const ls = labels ?? [];
  if (ls.length === 0) return <span className="dim">—</span>;
  const names = ls.join('、');
  if (!created_ms) {
    // 只统计到使用量、没有正文的版本：label 不可能指向它（POST set_label 会 404）
    return <span className="dim">{names} → 未注册版本</span>;
  }
  return (
    <span style={{ display: 'inline-flex', flexDirection: 'column', maxWidth: '100%', lineHeight: 1.35, fontSize: 11.5 }}
      title={`label ${names} 指向 ${version}，该版本创建于 ${tsFull(created_ms)}`}>
      <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 11 }}>{names} → {version}</span>
      <span className="dim" style={{ whiteSpace: 'nowrap' }}>创建 {compactTs(created_ms)}</span>
    </span>
  );
}
