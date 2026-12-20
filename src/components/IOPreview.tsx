// 输入/输出预览（就像 Langfuse 的 IOPreview，但只做 80% 价值的那部分）：
// 对话气泡 / Markdown / JSON 三视图 + 复制 + 超长截断。
//
// 安全约定：全文一律拼成 React 文本节点（React 会转义），从不使用 dangerouslySetInnerHTML；
// 链接只放行 http(s)/mailto/站内相对路径，javascript: 之类退化成纯文字。
import { useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import { toast } from '../ui';
import { copyText } from '../lib/clipboard';
import { decodeDisplayText, decodeDisplayValue } from '../lib/displayText';

export type IOView = 'dialog' | 'markdown' | 'json';

/** 视图选择存这里：输入、输出两栏共用一个偏好 */
const VIEW_KEY = 'obs:ioView';
const VIEWS: readonly [IOView, string][] = [['dialog', '对话'], ['markdown', 'Markdown'], ['json', 'JSON']];
/** 超过这个字符数只渲染前 CAP 个字符，点“展开全文”才全量渲染 */
const CAP = 50000;
/** 工具调用的参数在气泡里只露前 200 字 */
const TOOL_ARG_CAP = 200;

export interface IOPreviewProps {
  input?: string;
  output?: string;
  /** 该 span 的 attributes：gen_ai.input.messages / gen_ai.output.messages 从这里取 */
  raw?: Record<string, unknown>;
  /** 人工纠错覆盖：纠错文本是完整替换值，不再让原始结构化 messages 抢先生效 */
  inputCorrected?: boolean;
  outputCorrected?: boolean;
}

// ---------- 消息模型 ----------
// 三种来源的形态都要吃得下：
//   {role, content: 'text'}
//   {role, parts: [{type:'text', text}]}
//   {role, content: [{type:'text', text}]}   ← OTel gen_ai 遥测
type IOPart =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; name: string; args: string }
  | { kind: 'media'; media: 'image' | 'audio'; src: string; alt: string };
interface IOMsg { role: string; parts: IOPart[] }

function str(v: unknown): string {
  if (typeof v === 'string') return v;
  if (v == null) return '';
  try { return JSON.stringify(v); } catch { return String(v); }
}

/** 属性里经常是 JSON 字符串（不是数组），能解析就解析 */
function parseMaybeJson(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  const s = v.trim();
  if (!s.startsWith('[') && !s.startsWith('{')) return v;
  try { return JSON.parse(s) as unknown; } catch { return v; }
}

/** 先按 JSON 解析再递归解码字段里的字面转义；双重编码时允许再解析一层。 */
function decodeMaybeJson(v: unknown): unknown {
  const parsed = parseMaybeJson(v);
  const decoded = decodeDisplayValue(parsed);
  if (typeof decoded === 'string' && decoded !== parsed) {
    const again = parseMaybeJson(decoded);
    if (again !== decoded) return decodeDisplayValue(again);
  }
  return decoded;
}

function toolPart(o: Record<string, unknown>): IOPart {
  const fn = (o.function && typeof o.function === 'object') ? o.function as Record<string, unknown> : undefined;
  const name = str(o.name ?? o.tool_name ?? fn?.name) || 'tool';
  const raw = str(o.arguments ?? o.input ?? o.args ?? o.parameters ?? fn?.arguments);
  return { kind: 'tool', name, args: raw.length > TOOL_ARG_CAP ? raw.slice(0, TOOL_ARG_CAP) + '…' : raw };
}

/** 多模态 part：只接受 http(s) 或 data:image/audio，避免 javascript:/file: 被塞进 src。 */
function safeMediaUrl(raw: string, kind: 'image' | 'audio'): string {
  const u = raw.trim();
  if (/^https?:\/\//i.test(u)) return u;
  if (kind === 'image' && /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(u)) return u;
  if (kind === 'audio' && /^data:audio\/(mpeg|mp3|wav|ogg|webm);base64,/i.test(u)) return u;
  return '';
}

function mediaPart(o: Record<string, unknown>): IOPart | null {
  const type = typeof o.type === 'string' ? o.type.toLowerCase() : '';
  if (!['image_url', 'input_image', 'image', 'audio_url', 'input_audio', 'audio'].includes(type)) return null;
  const kind: 'image' | 'audio' = type.includes('audio') ? 'audio' : 'image';
  const pick = (v: unknown): string => {
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object') {
      const r = v as Record<string, unknown>;
      return pick(r.url ?? r.data ?? r.src ?? r.value);
    }
    return '';
  };
  let raw = pick(o.image_url ?? o.audio_url ?? o.url ?? o.src);
  if (!raw && o.source && typeof o.source === 'object') {
    const src = o.source as Record<string, unknown>;
    const data = pick(src.data ?? src.url);
    if (data) raw = (src.media_type || src.mime_type || src.format)
      ? `data:${String(src.media_type || src.mime_type || (kind === 'audio' ? 'audio/' + src.format : 'image/' + src.format))};base64,${data}`
      : data;
  }
  if (!raw && o.input_audio && typeof o.input_audio === 'object') {
    const ia = o.input_audio as Record<string, unknown>;
    const data = pick(ia.data);
    if (data) raw = `data:audio/${String(ia.format || 'mpeg')};base64,${data}`;
  }
  if (!raw) return { kind: 'text', text: `[${type || kind}]` };
  const src = safeMediaUrl(raw, kind);
  if (!src) return { kind: 'text', text: `[${kind}：不支持的地址协议]` };
  return { kind: 'media', media: kind, src, alt: kind === 'image' ? '输入/输出图片' : '输入/输出音频' };
}

function partsOf(v: unknown, out: IOPart[]): void {
  if (v == null) return;
  if (typeof v === 'string') { if (v) out.push({ kind: 'text', text: v }); return; }
  if (Array.isArray(v)) { for (const it of v) partsOf(it, out); return; }
  if (typeof v !== 'object') { out.push({ kind: 'text', text: String(v) }); return; }
  const o = v as Record<string, unknown>;
  const type = typeof o.type === 'string' ? o.type : '';
  if (type === 'tool_call' || type === 'tool_use' || type === 'function_call') { out.push(toolPart(o)); return; }
  if (type && type.toLowerCase() !== 'text' && type.toLowerCase() !== 'input_text' && type.toLowerCase() !== 'output_text') {
    const mp = mediaPart(o);
    if (mp) { out.push(mp); return; }
    // 其它非文本 part 留类型占位，避免把未知结构灌进气泡
    out.push({ kind: 'text', text: `[${type}]` });
    return;
  }
  const inner = o.text ?? o.content ?? o.value;
  if (typeof inner === 'string') { if (inner) out.push({ kind: 'text', text: inner }); return; }
  partsOf(inner, out);
}

function toMessages(v: unknown): IOMsg[] {
  const val = decodeMaybeJson(v);
  if (val == null) return [];
  const list = Array.isArray(val) ? val : [val];
  const out: IOMsg[] = [];
  for (const item of list) {
    const parts: IOPart[] = [];
    const msg = decodeMaybeJson(item);
    if (typeof msg === 'string') {
      partsOf(msg, parts);
      if (parts.length) out.push({ role: '', parts });
      continue;
    }
    if (!msg || typeof msg !== 'object') continue;
    const o = msg as Record<string, unknown>;
    partsOf(o.content ?? o.parts ?? o.text, parts);
    const calls = o.tool_calls ?? o.toolCalls;
    if (Array.isArray(calls)) for (const c of calls) partsOf(c, parts);
    if (parts.length) out.push({ role: typeof o.role === 'string' ? o.role : '', parts });
  }
  return out;
}

function plainOf(msgs: IOMsg[]): string {
  return msgs
    .map(m => m.parts.map(p => (p.kind === 'text' ? p.text : p.kind === 'tool' ? `[${p.name}] ${p.args}` : `[${p.media}: ${p.src.slice(0, 120)}]`)).join('\n'))
    .join('\n');
}

function prettyJson(text: string): string {
  if (!text.trim()) return '';
  try { return JSON.stringify(JSON.parse(text) as unknown, null, 2); } catch { return text; }
}

// ---------- 极简 Markdown（不引第三方库） ----------
// 支持的块：``` 代码块、#~### 标题、- 列表、1. 有序列表、段落；行内：**粗体**、`code`、[text](url)。
function safeHref(url: string): string | null {
  const u = url.trim();
  return /^(https?:\/\/|mailto:|\/(?!\/)|#)/i.test(u) ? u : null;
}

function mdInline(text: string, key: string): ReactNode[] {
  const out: ReactNode[] = [];
  // 链接里的 URL 允许一层括号（javascript:alert(1) 这种也能整块吃掉，不留残渣）
  const re = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]\n]+\]\((?:[^()\s]|\([^()\s]*\))*\))/g;
  let last = 0;
  let n = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) out.push(text.slice(last, m.index));
    const tok = m[0];
    if (tok.startsWith('**')) {
      out.push(<strong key={`${key}b${n++}`}>{tok.slice(2, -2)}</strong>);
    } else if (tok.startsWith('`')) {
      out.push(<code key={`${key}c${n++}`} className="md-code">{tok.slice(1, -1)}</code>);
    } else {
      const link = /^\[([^\]\n]+)\]\(((?:[^()\s]|\([^()\s]*\))*)\)$/.exec(tok);
      const href = link ? safeHref(link[2]) : null;
      if (link && href) {
        out.push(<a key={`${key}a${n++}`} href={href} target="_blank" rel="noreferrer noopener">{link[1]}</a>);
      } else {
        // 不安全/不认识的链接：只留可读文字，不生成 <a>
        out.push(<span key={`${key}s${n++}`}>{link ? link[1] : tok}</span>);
      }
    }
    last = m.index + tok.length;
  }
  if (last < text.length) out.push(text.slice(last));
  return out;
}

function mdBlocks(text: string): ReactNode[] {
  const lines = text.split('\n');
  const out: ReactNode[] = [];
  let i = 0;
  let k = 0;
  while (i < lines.length) {
    const line = lines[i];
    const fence = /^\s*```/.exec(line);
    if (fence) {
      const buf: string[] = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) { buf.push(lines[i]); i++; }
      i++;
      out.push(<pre key={`k${k++}`} className="md-pre"><code>{buf.join('\n')}</code></pre>);
      continue;
    }
    const head = /^(#{1,3})\s+/.exec(line);
    if (head) {
      const level = head[1].length;
      out.push(
        <div key={`k${k++}`} className="md-h" style={{ fontSize: level === 1 ? 16 : level === 2 ? 14.5 : 13.5 }}>
          {mdInline(line.replace(/^#{1,3}\s+/, ''), `h${k}`)}
        </div>,
      );
      i++;
      continue;
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*+]\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*[-*+]\s+/, '')); i++; }
      out.push(<ul key={`k${k++}`} className="md-ul">{items.map((t, n) => <li key={n}>{mdInline(t, `u${k}-${n}`)}</li>)}</ul>);
      continue;
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+[.)]\s+/.test(lines[i])) { items.push(lines[i].replace(/^\s*\d+[.)]\s+/, '')); i++; }
      out.push(<ol key={`k${k++}`} className="md-ul">{items.map((t, n) => <li key={n}>{mdInline(t, `o${k}-${n}`)}</li>)}</ol>);
      continue;
    }
    if (line.trim() === '') { i++; continue; }
    const para: string[] = [];
    while (i < lines.length && lines[i].trim() !== '' && !/^\s*```/.test(lines[i]) && !/^#{1,3}\s+/.test(lines[i])
      && !/^\s*[-*+]\s+/.test(lines[i]) && !/^\s*\d+[.)]\s+/.test(lines[i])) {
      para.push(lines[i]);
      i++;
    }
    out.push(<p key={`k${k++}`} className="md-p">{mdInline(para.join('\n'), `p${k}`)}</p>);
  }
  return out;
}

function Markdown({ text }: { text: string }) {
  const blocks = useMemo(() => mdBlocks(text), [text]);
  return <div className="md">{blocks}</div>;
}

// ---------- 气泡 ----------
const ROLE_LABEL: Record<string, string> = {
  user: '用户', human: '用户', assistant: '助手', ai: '助手', model: '助手', bot: '助手',
  system: '系统', developer: '开发者', tool: '工具', function: '工具',
};

function roleKind(role: string): 'user' | 'assistant' | 'other' {
  const r = role.toLowerCase();
  if (r === 'user' || r === 'human') return 'user';
  if (r === 'assistant' || r === 'ai' || r === 'model' || r === 'bot') return 'assistant';
  return 'other';
}

function ToolBlock({ part }: { part: { name: string; args: string } }) {
  return (
    <div style={{
      marginTop: 6, padding: '5px 8px', border: '1px dashed var(--line-2)', borderRadius: 6,
      background: 'var(--surface-3)', fontFamily: 'var(--mono)', fontSize: 11.5, color: 'var(--t2)',
    }}>
      <div style={{ fontWeight: 600 }}>工具 · {part.name}</div>
      {part.args && <div style={{ whiteSpace: 'pre-wrap', wordBreak: 'break-word', marginTop: 2 }}>{part.args}</div>}
    </div>
  );
}

function Bubble({ msg }: { msg: IOMsg }) {
  const kind = roleKind(msg.role);
  return (
    <div style={{ display: 'flex', justifyContent: kind === 'user' ? 'flex-end' : kind === 'assistant' ? 'flex-start' : 'center', marginBottom: 8 }}>
      <div style={{ maxWidth: '86%', minWidth: 0 }}>
        <div style={{ fontSize: 11, color: 'var(--t3)', marginBottom: 2, textAlign: kind === 'user' ? 'right' : kind === 'other' ? 'center' : 'left' }}>
          {ROLE_LABEL[msg.role.toLowerCase()] ?? (msg.role || 'message')}
        </div>
        <div style={{
          border: '1px solid var(--line)', borderRadius: 10, padding: '6px 10px',
          background: kind === 'user' ? 'var(--sel-bg)' : kind === 'assistant' ? 'var(--surface-2)' : 'var(--surface-3)',
        }}>
          {msg.parts.map((p, i) => (
            <div key={i} style={{ marginTop: i === 0 ? 0 : 4 }}>
              {p.kind === 'text' ? <Markdown text={p.text} />
                : p.kind === 'tool' ? <ToolBlock part={p} />
                  : p.media === 'image' ? (
                    <a href={p.src} target="_blank" rel="noreferrer noopener" title="点开查看大图">
                      <img data-testid="io-media-image" src={p.src} alt={p.alt} loading="lazy"
                        style={{ maxWidth: '100%', maxHeight: 220, borderRadius: 6, border: '1px solid var(--line)', display: 'block' }} />
                    </a>
                  ) : (
                    <audio data-testid="io-media-audio" controls src={p.src} style={{ maxWidth: '100%', height: 34 }} />
                  )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** Langfuse 的 SystemPromptCollapse：系统提示词常是整段模板，默认折叠，避免把真正的对话顶出首屏。 */
function SystemBubble({ msg }: { msg: IOMsg }) {
  const [open, setOpen] = useState(false);
  const chars = msg.parts.reduce((n, p) => n + (p.kind === 'text' ? p.text.length : p.kind === 'tool' ? p.name.length + p.args.length : 4), 0);
  const preview = msg.parts.map(p => (p.kind === 'text' ? p.text : p.kind === 'tool' ? `[${p.name}] ${p.args}` : p.media === 'image' ? '[图片]' : '[音频]')).join(' ').replace(/\s+/g, ' ').trim();
  return (
    <div data-testid="io-system" style={{ marginBottom: 8 }}>
      <button type="button" className="io-system-head" onClick={() => setOpen(v => !v)}
        aria-expanded={open} title={open ? '收起系统提示词' : '展开系统提示词'}>
        <span style={{ fontWeight: 600, fontSize: 11.5 }}>系统提示词</span>
        <span className="dim" style={{ fontSize: 11 }}>{chars} 字符</span>
        {!open && preview && <span className="dim io-system-preview">{preview}</span>}
        <span className="spacer" />
        <span style={{ fontSize: 11.5, color: 'var(--primary)' }}>{open ? '收起' : '展开'}</span>
      </button>
      {open && <div style={{ marginTop: 8 }}><Bubble msg={msg} /></div>}
    </div>
  );
}

// ---------- 一栏（输入 / 输出） ----------
function readView(): IOView {
  try {
    const v = localStorage.getItem(VIEW_KEY);
    return v === 'markdown' || v === 'json' || v === 'dialog' ? v : 'dialog';
  } catch { return 'dialog'; }
}

function writeView(v: IOView): void {
  try { localStorage.setItem(VIEW_KEY, v); } catch { /* 隐私模式忽略 */ }
}

function CopyBtn({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  const copy = async (): Promise<void> => {
    const ok = await copyText(text);
    if (!ok) {
      toast('复制失败：请手动选中原文');
      return;
    }
    setDone(true);
    setTimeout(() => setDone(false), 1500);
  };
  return (
    <button className="btn btn-ghost" style={{ height: 22 }} disabled={!text}
      title="复制完整原文" onClick={() => { void copy(); }}>{done ? '已复制' : '复制'}</button>
  );
}

function IOPane({ side, title, text, rawValue, corrected, view, onView }: {
  side: 'input' | 'output';
  title: string;
  text: string;
  rawValue: unknown;
  corrected?: boolean;
  view: IOView;
  onView: (v: IOView) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const decodedText = useMemo(() => decodeDisplayText(text), [text]);
  // 结构化 messages（gen_ai.*.messages）与纯文本分开算，只有依赖变化才重算
  const messages = useMemo(() => {
    if (corrected) {
      return decodedText.trim()
        ? [{ role: side === 'input' ? 'user' : 'assistant', parts: [{ kind: 'text' as const, text: decodedText }] }]
        : [];
    }
    return toMessages(rawValue);
  }, [corrected, decodedText, rawValue, side]);
  const fullText = useMemo(() => (decodedText.trim() ? decodedText : plainOf(messages)), [decodedText, messages]);
  const jsonText = useMemo(() => prettyJson(fullText), [fullText]);
  const effView: IOView = view === 'dialog' && messages.length === 0 ? 'markdown' : view;
  const longest = Math.max(fullText.length, jsonText.length);
  const cut = !expanded && longest > CAP;

  const shownMessages = useMemo(() => (expanded ? messages : messages.map(m => ({
    ...m,
    parts: m.parts.map(p => (p.kind === 'text' && p.text.length > CAP ? { ...p, text: p.text.slice(0, CAP) } : p)),
  }))), [messages, expanded]);
  const shownMd = useMemo(() => (expanded ? fullText : fullText.slice(0, CAP)), [fullText, expanded]);
  const shownJson = useMemo(() => (expanded ? jsonText : jsonText.slice(0, CAP)), [jsonText, expanded]);

  return (
    <div data-io={side} style={{ padding: 10, borderTop: side === 'output' ? '1px solid var(--line)' : undefined }}>
      {/* 头部允许换行：窄面板里「视图切换 + 复制」整体换到第二行，绝不被裁掉
          （之前右侧 pane 约 400px 时 Markdown 按钮被裁成 “Markd”）。 */}
      <div style={{ display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '6px 8px', marginBottom: 6 }}>
        <b style={{ fontSize: 12.5, whiteSpace: 'nowrap', flexShrink: 0 }}>{title}</b>
        <span className="dim" style={{ fontSize: 11, whiteSpace: 'nowrap', flexShrink: 0 }}>{fullText.length} 字符{messages.length > 0 && ` · ${messages.length} 条消息`}</span>
        <span className="spacer" style={{ minWidth: 0 }} />
        <div className="seg io-seg" style={{ flexShrink: 0 }}>
          {VIEWS.map(([k, l]) => (
            <button key={k} className={effView === k ? 'on' : ''} disabled={k === 'dialog' && messages.length === 0}
              title={k === 'dialog' && messages.length === 0 ? '该侧没有结构化对话消息，按文本展示' : undefined}
              onClick={() => onView(k)}>{l}</button>
          ))}
        </div>
        <CopyBtn text={fullText} />
      </div>

      <div style={{ maxHeight: 460, overflow: 'auto' }}>
        {effView === 'dialog' && shownMessages.map((m, i) => {
          const r = m.role.toLowerCase();
          return r === 'system' || r === 'developer'
            ? <SystemBubble key={i} msg={m} />
            : <Bubble key={i} msg={m} />;
        })}
        {effView === 'markdown' && (shownMd.trim() ? <Markdown text={shownMd} /> : <span className="dim" style={{ fontSize: 12 }}>—</span>)}
        {effView === 'json' && (shownJson ? (
          <pre className="md-pre" style={{ margin: 0 }}><code>{shownJson}</code></pre>
        ) : <span className="dim" style={{ fontSize: 12 }}>—</span>)}
      </div>

      {cut && (
        <button className="btn" style={{ height: 24, marginTop: 6 }} onClick={() => setExpanded(true)}>
          展开全文（共 {longest} 字符）
        </button>
      )}
      {!cut && expanded && longest > CAP && (
        <button className="btn btn-ghost" style={{ height: 24, marginTop: 6 }} onClick={() => setExpanded(false)}>
          收起（只渲染前 {CAP} 字符）
        </button>
      )}
    </div>
  );
}

export function IOPreview({ input, output, raw, inputCorrected, outputCorrected }: IOPreviewProps) {
  const [view, setView] = useState<IOView>(readView);
  const pick = (v: IOView) => { setView(v); writeView(v); };
  return (
    <div style={{ border: '1px solid var(--line)', borderRadius: 6 }}>
      <IOPane side="input" title="输入" text={input ?? ''} rawValue={raw?.['gen_ai.input.messages']} corrected={inputCorrected} view={view} onView={pick} />
      <IOPane side="output" title="输出" text={output ?? ''} rawValue={raw?.['gen_ai.output.messages']} corrected={outputCorrected} view={view} onView={pick} />
    </div>
  );
}
