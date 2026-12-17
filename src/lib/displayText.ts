/**
 * 展示层文本解码：遥测里的 input/output/attributes 经常把 JSON 字符串再转义一层，
 * 直接渲染会看到字面量 `\u804c`、`\n`。这里只做只读展示转换：
 * - 解码 `\uXXXX`（含代理对）、`\u{...}` 以及 `\n \t \r \" \\` 等常见转义；
 * - 识别嵌套 JSON 字符串/对象/数组并逐层解码（有限深度，含双重转义）；
 * - 解析失败保留原文；普通 URL、Windows 盘符路径、UNC 路径不做转义解码；
 * - 不修改传入数据，无转义文本原样返回。
 */
const MAX_DECODE_DEPTH = 6;
const UNICODE_HEX_RE = /^[0-9a-fA-F]{4}$/;

function isLiteralPathOrUrl(text: string): boolean {
  const s = text.trimStart();
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(s)) return true; // http:// https:// s3:// …
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true; // C:\… 或 C:/…
  if (/^\\\\[^\\\s]+\\/.test(s)) return true; // UNC \\server\share
  return false;
}

function decodeEscapesOnce(text: string): string {
  if (!text.includes('\\')) return text;
  let out = '';
  let changed = false;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch !== '\\' || i + 1 >= text.length) {
      out += ch;
      i++;
      continue;
    }
    const next = text[i + 1];
    if (next === 'u') {
      const braced = /^\{([0-9a-fA-F]{1,6})\}/.exec(text.slice(i + 2));
      if (braced) {
        const cp = parseInt(braced[1], 16);
        if (cp <= 0x10ffff) {
          out += String.fromCodePoint(cp);
          i += 2 + braced[0].length;
          changed = true;
          continue;
        }
      }
      const hex = text.slice(i + 2, i + 6);
      if (hex.length === 4 && UNICODE_HEX_RE.test(hex)) {
        out += String.fromCharCode(parseInt(hex, 16));
        i += 6;
        changed = true;
        continue;
      }
    }
    switch (next) {
      case 'n': out += '\n'; i += 2; changed = true; continue;
      case 't': out += '\t'; i += 2; changed = true; continue;
      case 'r': out += '\r'; i += 2; changed = true; continue;
      case '"': out += '"'; i += 2; changed = true; continue;
      case '\\': out += '\\'; i += 2; changed = true; continue;
      case '/': out += '/'; i += 2; changed = true; continue;
      default: out += ch; i++; continue; // 未知/不完整转义：保留反斜杠，继续看下一个字符
    }
  }
  return changed ? out : text;
}

function decodeStringEscapes(text: string, depth: number): string {
  if (!text.includes('\\') || depth >= MAX_DECODE_DEPTH) return text;
  if (isLiteralPathOrUrl(text)) return text;
  let cur = text;
  let changed = false;
  for (let d = depth; d < MAX_DECODE_DEPTH; d++) {
    const next = decodeEscapesOnce(cur);
    if (next === cur) break;
    cur = next;
    changed = true;
    if (!cur.includes('\\') || isLiteralPathOrUrl(cur)) break;
  }
  return changed ? cur : text;
}

/** 展示文本解码：普通文本逐层解转义；JSON/双重编码字符串先解析再递归解码。 */
export function decodeDisplayText(text: string, depth = 0): string {
  if (!text || !text.includes('\\') || depth >= MAX_DECODE_DEPTH) return text;
  if (isLiteralPathOrUrl(text)) return text;
  const trimmed = text.trim();
  if (trimmed.startsWith('{') || trimmed.startsWith('[') || trimmed.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      const decoded = decodeDisplayValue(parsed, depth + 1);
      if (typeof decoded === 'string') return decodeDisplayText(decoded, depth + 1);
      if (decoded != null && typeof decoded === 'object') return JSON.stringify(decoded);
      return String(decoded);
    } catch {
      // 不是合法 JSON：按普通文本处理
    }
  }
  return decodeStringEscapes(text, depth);
}

/** 递归解码展示值（字符串/数组/对象）；未发生变化的子树复用原引用，避免整块拷贝。 */
export function decodeDisplayValue(value: unknown, depth = 0): unknown {
  if (depth >= MAX_DECODE_DEPTH) return value;
  if (typeof value === 'string') return decodeDisplayText(value, depth);
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map(item => {
      const next = decodeDisplayValue(item, depth + 1);
      if (next !== item) changed = true;
      return next;
    });
    return changed ? out : value;
  }
  if (value && typeof value === 'object') {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const next = decodeDisplayValue(v, depth + 1);
      if (next !== v) changed = true;
      out[k] = next;
    }
    return changed ? out : value;
  }
  return value;
}
