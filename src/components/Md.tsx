// 极简 Markdown 渲染（不加依赖）：标题/列表/代码块/行内加粗与代码。
// 模型回答是纯文本，直接塞进气泡会把 **加粗**、- 列表原样显示，读起来很差。
import type { ReactNode } from 'react';

function inline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\([^)]+\))/g;
  let last = 0;
  let m: RegExpExecArray | null;
  let i = 0;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) out.push(<b key={`${key}-b${i++}`}>{tok.slice(2, -2)}</b>);
    else if (tok.startsWith('`')) out.push(<code key={`${key}-c${i++}`} className="md-code">{tok.slice(1, -1)}</code>);
    else {
      const mm = /^\[([^\]]+)\]\(([^)]+)\)$/.exec(tok);
      const href = safeLink(mm?.[2] ?? '');
      out.push(href
        ? <a key={`${key}-a${i++}`} href={href} target="_blank" rel="noreferrer">{mm?.[1]}</a>
        : <span key={`${key}-a${i++}`}>{mm?.[1]}</span>);
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function safeLink(raw: string): string | undefined {
  const href = raw.trim();
  if (!href) return undefined;
  if (/^(\/(?!\/)|#|\?)/.test(href)) return href;
  try {
    const parsed = new URL(href);
    return ['https:', 'http:', 'mailto:'].includes(parsed.protocol) ? href : undefined;
  } catch {
    return undefined;
  }
}

export function Md({ text }: { text: string }) {
  const lines = String(text ?? '').split('\n');
  const blocks: ReactNode[] = [];
  let i = 0;
  let key = 0;
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      const lang = line.replace(/^\s*```/, '').trim();
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++;
      blocks.push(<pre key={`k${key++}`} className="md-pre"><code data-lang={lang}>{buf.join('\n')}</code></pre>);
      continue;
    }
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ''));
        i++;
      }
      blocks.push(<ul key={`k${key++}`} className="md-ul">{items.map((t, n) => <li key={n}>{inline(t, `l${key}-${n}`)}</li>)}</ul>);
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+[.)]\s+/, ''));
        i++;
      }
      blocks.push(<ol key={`k${key++}`} className="md-ul">{items.map((t, n) => <li key={n}>{inline(t, `o${key}-${n}`)}</li>)}</ol>);
      continue;
    }
    if (/^#{1,4}\s+/.test(line)) {
      blocks.push(<div key={`k${key++}`} className="md-h">{inline(line.replace(/^#{1,4}\s+/, ''), `h${key}`)}</div>);
      i++;
      continue;
    }
    if (line.trim() === '') { i++; continue; }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() !== '' && !/^\s*([-*]|\d+[.)])\s+/.test(lines[i]) && !/^\s*```/.test(lines[i]) && !/^#{1,4}\s+/.test(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    blocks.push(<p key={`k${key++}`} className="md-p">{inline(para.join('\n'), `p${key}`)}</p>);
  }
  return <div className="md">{blocks}</div>;
}
