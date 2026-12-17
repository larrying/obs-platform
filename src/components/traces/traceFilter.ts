// 链路过滤表达式 ⇄ chips：与日志页同一套思路（chips 与表达式双向同步），语法按 traces 的
// query.Parse 来写，而不是照抄日志的 `field='value'`。
//
// 为什么不能用日志那一套：traces 的解析器把 `service='api'` 当作**全文**（实测
// service='search-bot' 命中 0 行、service:search-bot 命中 8 行），引号只认双引号。
// 所以这里的规范写法是 `field:value`，需要引号时用双引号；写成单引号/等号的表达式
// 依然能提交（后端会把它当全文搜），但 chips 区会明确说「chips 表示不了」，不做静默改写。
//
// 字段白名单 = 后端 traceFilterFields 里「单值、无比较符」的那些（query_traces.go）。
// duration/cost/tokens/score 这类支持 >、< 比较的字段不进 chips：chips 只能表达等值，
// 把 `duration:>2000` 拆成 chip 会变成一个含义不同的条件。
export const TRACE_CHIP_FIELDS = [
  'service',
  'status',
  'namespace',
  'agent',
  'app',
  'kind',
  'model',
  'tool',
  'name',
  'env',
  'session',
] as const;

export type TraceChipField = (typeof TRACE_CHIP_FIELDS)[number];

export const TRACE_CHIP_FIELD_LABEL: Record<TraceChipField, string> = {
  service: '服务',
  status: 'ok / error',
  namespace: '业务命名空间',
  agent: 'Agent',
  app: '应用',
  kind: 'span 类型',
  model: '模型',
  tool: '工具',
  name: '入口名',
  env: '环境',
  session: '会话',
};

export interface TraceChip {
  field: TraceChipField;
  value: string;
}

export function isTraceChipField(name: string): name is TraceChipField {
  return (TRACE_CHIP_FIELDS as readonly string[]).includes(name);
}

/** 取值能不能安全写进 DSL：后端不转义，含双引号的值无法表达。 */
export function traceChipValueError(value: string): string | null {
  if (!value.trim()) return '取值不能为空';
  if (value.includes('"')) return '取值不能包含双引号（后端 DSL 不支持转义）';
  return null;
}

/**
 * 评分过滤 `score:[评估器名:]操作符值`：后端用 eval_scores 的 EXISTS 消费它，
 * 支持 `>=`/`>`/`<=`/`<`/缺省等值，以及 pass/fail（当作 1/0）。
 * 它进不了 chips（比较符表示不了），但仍要当作已知字段校验取值，
 * 别让 `score:abc` 落成一条「后端会 400」的表达式。
 */
export function traceScoreValueError(rawValue: string): string | null {
  const lit = rawValue.slice(rawValue.lastIndexOf(':') + 1).replace(/^(>=|<=|>|<)/, '').trim();
  if (!lit) return 'score 缺少取值（例如 score:>=0.8）';
  if (lit === 'pass' || lit === 'fail') return null;
  if (!/^-?\d+(\.\d+)?$/.test(lit)) return `score 的值必须是数字，收到 "${lit}"`;
  return null;
}

function quoteValue(value: string): string {
  return /^[\w.\-*/@]+$/.test(value) ? value : `"${value}"`;
}

export function chipsToTraceDsl(chips: TraceChip[]): string {
  return chips.map(c => `${c.field}:${quoteValue(c.value)}`).join(' ');
}

export type ParsedTraceFilter =
  | { ok: true; chips: TraceChip[]; dsl: string; /** false = 表达式含 chips 表示不了的部分（否定/OR/括号/比较符/全文） */ represented: boolean }
  | { ok: false; error: string };

/** 按空白切子句，双引号里的空白属于取值；`AND` 当空白处理（用户可能手写）。 */
function splitClauses(text: string): string[] | string {
  const out: string[] = [];
  let cur = '';
  let inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      inQuote = !inQuote;
      cur += ch;
      continue;
    }
    if (!inQuote && /\s/.test(ch)) {
      if (cur) {
        out.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (inQuote) return '表达式里有未闭合的双引号';
  if (cur) out.push(cur);
  return out.filter(t => t.toUpperCase() !== 'AND');
}

/**
 * 解析 URL/输入框里的链路表达式。
 * represented=false 表示：表达式合法（后端能执行），但里面含 chips 表示不了的部分
 * （否定、OR、括号、比较符、全文词）。这时 chips 区只做展示，不接管编辑，避免改写丢条件。
 */
export function parseTraceDsl(expr: string): ParsedTraceFilter {
  const text = expr.trim();
  if (!text) return { ok: true, chips: [], dsl: '', represented: true };

  const clauses = splitClauses(text);
  if (typeof clauses === 'string') return { ok: false, error: clauses };

  const chips: TraceChip[] = [];
  for (const clause of clauses) {
    const m = /^(-?)([A-Za-z_][\w.]*):(.*)$/.exec(clause);
    if (!m) return { ok: true, chips: [], dsl: text, represented: false };
    const [, neg, field, rawValue] = m;
    if (neg) return { ok: true, chips: [], dsl: text, represented: false };
    // score: 是已知字段，但比较符一步就超出 chips 的表达能力：只展示不接管编辑。
    if (field.toLowerCase() === 'score') {
      const err = traceScoreValueError(rawValue);
      if (err) return { ok: false, error: err };
      return { ok: true, chips: [], dsl: text, represented: false };
    }
    if (!isTraceChipField(field)) return { ok: true, chips: [], dsl: text, represented: false };
    let value = rawValue;
    if (value.startsWith('"')) {
      if (!value.endsWith('"') || value.length < 2) return { ok: false, error: `${field} 的引号不匹配` };
      value = value.slice(1, -1);
    }
    if (!value.trim()) return { ok: false, error: `${field} 缺少取值` };
    if (/[()]/.test(value)) return { ok: true, chips: [], dsl: text, represented: false };
    if (chips.some(c => c.field === field)) return { ok: true, chips: [], dsl: text, represented: false };
    chips.push({ field, value });
  }
  return { ok: true, chips, dsl: chips.length ? chipsToTraceDsl(chips) : text, represented: true };
}
