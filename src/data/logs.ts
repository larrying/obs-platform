// 日志浏览器数据层：三个已就绪的日志接口 + 过滤 DSL 与结构化 chips 的互转。
//
// 为什么 DSL ⇄ chips 必须放在同一处：P1 要求「chips ↔ DSL 双向同步」，若查询条与
// chips 各写一套解析，输入框里的表达式和 chip 迟早会漂移。这里只有一份实现：
//   chipsToDsl(chips)  → 提交给 /api/v1/query 的 filter
//   parseFilterDsl(expr) → 回填 chips（同时给出人话错误）
//
// 字段只开放 severity / service / body：后端（server/internal/logs/fixture.go:parseFilter）
// 只解释这三类子句，其余字段会被**静默忽略**（结果看起来成功、数字却不对）。所以
// 客户端提前拒绝不支持的字段——宁可报错，也不发一个会骗人的查询。
import { apiFetch, ApiError } from '@obs/data';

/** 一条日志（与 server/internal/logs.Record 的 JSON 字段一一对应）。 */
export interface LogRecord {
  id: string;
  timestamp_ms: number;
  severity: string;
  severity_number: number;
  body: string;
  /** 与链路关联的 ID（服务端 omitempty：日志不是从 trace 上下文写入时为空）。
   *  实体芯片靠它把日志跳到对应链路/Span；为空时芯片显示「—」。 */
  trace_id?: string;
  span_id?: string;
  attributes?: Record<string, unknown>;
  resource?: Record<string, string>;
}

export interface LogField {
  name: string;
  type: string;
}

export interface LogQueryStats {
  rowsScanned: number;
  durationMs: number;
  stepMs?: number;
}

export interface LogSeries {
  labels: Record<string, string>;
  /** [时间戳 ms, 计数]；两元数组是后端定的紧凑格式。 */
  points: [number, number][];
}

export type LogQueryResult =
  | { type: 'rows'; rows: LogRecord[]; stats: LogQueryStats }
  | { type: 'series'; series: LogSeries[]; stats: LogQueryStats }
  | { type: 'scalar'; value: number; stats: LogQueryStats };

export type RequestType = 'rows' | 'series' | 'scalar';

export interface LogQueryParams {
  from: number;
  to: number;
  filter: string;
  groupBy: string[];
  /** "30s" / "1m" / "5m"；空串 = 整窗一个值。 */
  step: string;
  limit?: number;
  requestType: RequestType;
}

interface RawQueryResponse {
  type?: string;
  value?: number;
  series?: LogSeries[];
  rows?: LogRecord[] | null;
  nextCursor?: string;
  stats?: Partial<LogQueryStats>;
}

/** POST /api/v1/query —— 全站统一查询入口（日志信号当前只有它）。 */
export async function queryLogs(p: LogQueryParams, signal?: AbortSignal): Promise<LogQueryResult> {
  const raw = await apiFetch<RawQueryResponse>('/api/v1/query', {
    method: 'POST',
    body: {
      signal: 'logs',
      from: p.from,
      to: p.to,
      filter: p.filter,
      groupBy: p.groupBy,
      step: p.step,
      limit: p.limit ?? 0,
      requestType: p.requestType,
    },
    signal,
    timeoutMs: 20_000,
  });
  const stats: LogQueryStats = {
    rowsScanned: raw.stats?.rowsScanned ?? 0,
    durationMs: raw.stats?.durationMs ?? 0,
    stepMs: raw.stats?.stepMs,
  };
  switch (raw.type) {
    case 'rows':
      return { type: 'rows', rows: raw.rows ?? [], stats };
    case 'series':
      return { type: 'series', series: raw.series ?? [], stats };
    case 'scalar':
      return { type: 'scalar', value: raw.value ?? 0, stats };
    default:
      // 静默当成空结果会让页面看起来「查询成功但没数据」，必须显式失败。
      throw new ApiError(0, `未知的查询响应类型：${String(raw.type)}`);
  }
}

/** GET /api/v1/logs/fields —— 查询条补全与 chips 字段下拉的唯一来源。 */
export async function fetchLogFields(signal?: AbortSignal): Promise<LogField[]> {
  const raw = await apiFetch<{ fields?: LogField[] | null }>('/api/v1/logs/fields', { signal, timeoutMs: 10_000 });
  return raw.fields ?? [];
}

/**
 * GET /api/v1/logs/{id}/context?before&after —— 同服务前后 N 条（时间升序，锚点在内）。
 * before=after=0 时只回锚点本身：深链 ?activeId= 指到当前列表之外的那条日志时用它补数据。
 */
export async function fetchLogContext(
  id: string,
  before = 10,
  after = 10,
  signal?: AbortSignal,
): Promise<LogRecord[]> {
  const raw = await apiFetch<{ rows?: LogRecord[] | null }>(
    `/api/v1/logs/${encodeURIComponent(id)}/context`,
    { query: { before, after }, signal, timeoutMs: 15_000 },
  );
  return raw.rows ?? [];
}

// ---------------------------------------------------------------------------
// 过滤 DSL ⇄ 结构化 chips
// ---------------------------------------------------------------------------

/** 后端 parseFilter 真正解释的字段（顺序即 chips 下拉顺序）。
 *  与 facets 侧栏的白名单保持一致：facets 能展示的字段必须能点成 chips，
 *  否则会出现「侧栏能点、点了不生效」的假过滤（这是明确禁止的）。 */
export const CHIP_FIELDS = ['severity', 'service', 'host', 'pod', 'http.status_code', 'body'] as const;
export type ChipField = (typeof CHIP_FIELDS)[number];
export type ChipOp = '=' | 'CONTAINS';

export interface FilterChip {
  field: ChipField;
  op: ChipOp;
  value: string;
}

export const FIELD_OPS: Record<ChipField, ChipOp[]> = {
  severity: ['='],
  service: ['='],
  host: ['='],
  pod: ['='],
  'http.status_code': ['='],
  body: ['CONTAINS'],
};

export function isChipField(name: string): name is ChipField {
  return (CHIP_FIELDS as readonly string[]).includes(name);
}

/** 取值能不能安全写进 DSL（后端不支持转义，双引号齐全才算能表达）。 */
export function chipValueError(value: string): string | null {
  if (!value.trim()) return '取值不能为空';
  if (value.includes("'") && value.includes('"')) {
    return '取值不能同时包含单引号和双引号（后端 DSL 不支持转义）';
  }
  return null;
}

/**
 * 把取值包成 DSL 里的字符串字面量（后端不支持转义）：
 * 含单引号时改用双引号，一种引号能表达全部取值。
 * chips、补全插入、URL 写回都用这一个函数，表达式只有一种引号风格。
 */
export function quoteDslValue(value: string): string {
  return value.includes("'") ? `"${value}"` : `'${value}'`;
}

export function chipToDsl(chip: FilterChip): string {
  return `${chip.field}${chip.op === '=' ? '=' : ' CONTAINS '}${quoteDslValue(chip.value)}`;
}

export function chipsToDsl(chips: FilterChip[]): string {
  return chips.map(chipToDsl).join(' AND ');
}

export type ParsedFilter =
  | { ok: true; chips: FilterChip[]; dsl: string }
  | { ok: false; error: string; chips: FilterChip[] };

/** 按顶层 AND 切子句：引号里的 AND 属于取值，不能切。 */
function splitClauses(text: string): string[] | string {
  const parts: string[] = [];
  let cur = '';
  let quoteChar: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoteChar) {
      cur += ch;
      if (ch === quoteChar) quoteChar = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quoteChar = ch;
      cur += ch;
      continue;
    }
    const wordStart = i === 0 || /\s/.test(text[i - 1]);
    if (wordStart && text.slice(i, i + 3).toUpperCase() === 'AND' && (i + 3 === text.length || /\s/.test(text[i + 3]))) {
      parts.push(cur);
      cur = '';
      i += 2;
      continue;
    }
    cur += ch;
  }
  if (quoteChar) return '表达式里有未闭合的引号';
  parts.push(cur);
  const clauses = parts.map(p => p.trim());
  if (clauses.some(c => !c)) return 'AND 两侧都要有筛选条件';
  return clauses;
}

function parseValue(raw: string): { ok: true; value: string } | { ok: false; error: string } {
  const v = raw.trim();
  if (!v) return { ok: false, error: '缺少取值' };
  const first = v[0];
  if (first === "'" || first === '"') {
    if (v.length < 2 || v[v.length - 1] !== first) return { ok: false, error: '的引号不匹配' };
    const inner = v.slice(1, -1);
    if (inner.includes(first)) return { ok: false, error: `里不能再出现 ${first}（后端 DSL 不支持转义）` };
    return { ok: true, value: inner };
  }
  if (/\s/.test(v)) return { ok: false, error: '含空格时必须用引号包起来' };
  return { ok: true, value: v };
}

/**
 * 解析用户输入/URL 里的 filter。
 * 成功时 `dsl` 是规范化后的表达式（提交与分享都用它，避免同一条件多种写法）。
 */
export function parseFilterDsl(expr: string): ParsedFilter {
  const text = expr.trim();
  if (!text) return { ok: true, chips: [], dsl: '' };

  const split = splitClauses(text);
  if (typeof split === 'string') return { ok: false, error: split, chips: [] };

  const chips: FilterChip[] = [];
  for (const clause of split) {
    const m = /^([A-Za-z_][A-Za-z0-9_.]*)\s*(=|CONTAINS)\s*(.+)$/is.exec(clause);
    if (!m) {
      return {
        ok: false,
        error: `无法解析「${clause}」：只支持 field='value' 或 field CONTAINS 'value'`,
        chips,
      };
    }
    const field = m[1];
    const op = m[2].toUpperCase() === 'CONTAINS' ? 'CONTAINS' : '=';
    if (!isChipField(field)) {
      return {
        ok: false,
        error: `字段「${field}」暂不支持服务端过滤（当前支持 ${CHIP_FIELDS.join(' / ')}）`,
        chips,
      };
    }
    if (!FIELD_OPS[field].includes(op as ChipOp)) {
      return { ok: false, error: `字段「${field}」只支持 ${FIELD_OPS[field].join(' / ')}`, chips };
    }
    const value = parseValue(m[3]);
    if (!value.ok) return { ok: false, error: `${field} ${value.error}`, chips };
    if (chips.some(c => c.field === field)) {
      return {
        ok: false,
        error: `字段「${field}」出现了多次：后端只支持 AND 单值，请合并成一个条件`,
        chips,
      };
    }
    chips.push({ field, op: op as ChipOp, value: value.value });
  }
  return { ok: true, chips, dsl: chipsToDsl(chips) };
}

// ---------------------------------------------------------------------------
// 列选择：列表/表格的可见列与 CSV 导出共用这一份列定义
// ---------------------------------------------------------------------------

/** 可勾选的列，数组顺序即勾选弹层与表格的列顺序。 */
export const LOG_COLUMNS = ['time', 'severity', 'service', 'host', 'pod', 'status_code', 'body'] as const;
export type LogColumn = (typeof LOG_COLUMNS)[number];

/** 列标题：表头、列选择弹层、CSV 表头三处只此一份。 */
export const LOG_COLUMN_LABEL: Record<LogColumn, string> = {
  time: '时间',
  severity: '严重度',
  service: '服务',
  host: '主机',
  pod: 'pod',
  status_code: 'status_code',
  body: '内容',
};

/**
 * URL 没带 ?cols= 时的默认可见列，与引入列选择之前逐列一致：
 * 列表视图是 时间/严重度/服务/内容，表格视图额外带 主机/pod。
 */
export const LOG_VIEW_DEFAULT_COLUMNS: Record<'list' | 'table', readonly LogColumn[]> = {
  list: ['time', 'severity', 'service', 'body'],
  table: ['time', 'severity', 'service', 'host', 'pod', 'body'],
};

/**
 * ?cols=a,b,c → 列名数组（按 LOG_COLUMNS 的固定顺序去重，未知列名忽略）。
 * 空串或全部是未知列名时返回 null = 「没指定」，由视图回落到默认列：
 * 宁可回默认，也不渲染一张 0 列的空表。
 */
export function parseLogColumns(raw: string): LogColumn[] | null {
  const picked = new Set(raw.split(',').map(s => s.trim()).filter(Boolean));
  const cols = LOG_COLUMNS.filter(c => picked.has(c));
  return cols.length ? cols : null;
}

/** 写回 URL 的形式：固定顺序、逗号分隔（与 parseLogColumns 互为逆运算）。 */
export function serializeLogColumns(cols: readonly LogColumn[]): string {
  return LOG_COLUMNS.filter(c => cols.includes(c)).join(',');
}

/** 从当前结果里取该字段出现过的值，用于 chips 的取值建议（不做额外接口）。 */
export function suggestValues(field: ChipField, rows: LogRecord[]): string[] {
  const seen = new Set<string>();
  for (const r of rows) {
    if (field === 'severity') seen.add(r.severity);
    else if (field === 'service') {
      const svc = r.resource?.service;
      if (svc) seen.add(svc);
    }
  }
  return [...seen].sort();
}

// ---------------------------------------------------------------------------
// 查询条补全：字段名 / 取值
// ---------------------------------------------------------------------------
//
// 补全的「输入」是光标处的半截表达式，所以判定与插入都做成纯函数：
//   logCompletionToken(text, caret) → 当前正在写的 token（字段名 / 某字段的取值）
//   insertLogCompletion(text, token, pick) → 替换后的表达式与新的光标位置
// QueryBar 只负责取数与键盘，判定逻辑可以被单独核对。
//
// 只用后端真正解释的字段与同一套引号规则（FIELD_OPS / quoteDslValue / CHIP_FIELDS），
// 补全插进去的表达式必须能被 parseFilterDsl 接受——否则补全就成了「教你写一个报错的查询」。

/** 字段字典缓存时长：5 分钟内复用上一次 GET /logs/fields 的结果。 */
export const LOG_FIELDS_CACHE_TTL_MS = 5 * 60_000;
/** 取值建议的防抖：进入取值位置 300ms 后才发 facets 请求（打字期间不发）。 */
export const LOG_VALUE_SUGGEST_DEBOUNCE_MS = 300;
/** 取值建议条数上限（按 count 降序取前 N）。 */
export const LOG_VALUE_SUGGEST_LIMIT = 12;

/** 补全开关的 localStorage 键（'1' 开 / '0' 关，缺省为开）。 */
const LOG_COMPLETE_KEY = 'obs:logComplete';

export function readLogComplete(): boolean {
  try {
    return localStorage.getItem(LOG_COMPLETE_KEY) !== '0';
  } catch {
    // 隐私模式：读不到就按「开」处理，补全默认可用。
    return true;
  }
}

export function persistLogComplete(on: boolean): void {
  try {
    localStorage.setItem(LOG_COMPLETE_KEY, on ? '1' : '0');
  } catch {
    // 同上：写不进去只影响下次进入的默认值。
  }
}

let logFieldCache: { at: number; fields: LogField[] } | null = null;
let logFieldInFlight: Promise<LogField[]> | null = null;

/**
 * 补全用的字段字典：5 分钟 TTL + 并发去重。
 * 查询条优先直接用页面已经取到的字段（那次请求已经发生过），只有拿不到时才走这里。
 * 失败不写缓存（下次展开面板会重试），调用方静默降级。
 */
export async function loadLogFieldDictionary(): Promise<LogField[]> {
  if (logFieldCache && Date.now() - logFieldCache.at < LOG_FIELDS_CACHE_TTL_MS) return logFieldCache.fields;
  if (logFieldInFlight) return logFieldInFlight;
  const pending = fetchLogFields().then(fields => {
    logFieldCache = { at: Date.now(), fields };
    return fields;
  });
  logFieldInFlight = pending;
  try {
    return await pending;
  } finally {
    if (logFieldInFlight === pending) logFieldInFlight = null;
  }
}

export interface LogValueSuggestion {
  value: string;
  count: number;
}

interface RawFacetValuesResponse {
  fields?: { name?: unknown; values?: { value?: unknown; count?: unknown }[] | null }[] | null;
}

/**
 * POST /api/v1/facets 取单个字段的 Top N 取值（count 降序）。
 * facets 侧栏的封顶是 5（data/facets.ts），补全要 12，所以这里按契约直接请求；
 * 归一化口径与侧栏一致：空值、0 行不进建议（它们排序靠前会挤掉真正有数据的取值）。
 */
export async function fetchLogValueSuggestions(
  p: { field: string; from: number; to: number; filter: string; limit?: number },
  signal?: AbortSignal,
): Promise<LogValueSuggestion[]> {
  const limit = p.limit ?? LOG_VALUE_SUGGEST_LIMIT;
  const raw = await apiFetch<RawFacetValuesResponse>('/api/v1/facets', {
    method: 'POST',
    body: { signal: 'logs', from: p.from, to: p.to, filter: p.filter, fields: [p.field], limit },
    signal,
    timeoutMs: 10_000,
  });
  const entry = (raw.fields ?? []).find(f => f.name === p.field);
  const out: LogValueSuggestion[] = [];
  for (const item of entry?.values ?? []) {
    const value = typeof item?.value === 'string' ? item.value : '';
    const count = Number(item?.count);
    if (!value.trim() || !Number.isFinite(count) || count <= 0) continue;
    out.push({ value, count: Math.round(count) });
  }
  out.sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));
  return out.slice(0, limit);
}

export type LogCompletionToken =
  | {
      kind: 'field';
      /** 替换区间（左闭右开）：光标处正在写的字段名。 */
      start: number;
      end: number;
      /** 已输入的前缀，用于过滤建议。 */
      query: string;
      /** 表达式里其它子句已经用到的字段（同一字段只能有一个条件，不重复建议）。 */
      used: string[];
    }
  | {
      kind: 'value';
      start: number;
      end: number;
      field: string;
      query: string;
      /** 取值建议的查询上下文：其它子句拼成的 filter，让条数与结果区更接近。 */
      context: string;
    };

/** 顶层 AND 切子句（与 splitClauses 同一套引号规则），保留每个子句在原文中的位置。 */
function clauseBounds(text: string): { start: number; end: number }[] {
  const out: { start: number; end: number }[] = [];
  let start = 0;
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    const wordStart = i === 0 || /\s/.test(text[i - 1]);
    if (
      wordStart &&
      text.slice(i, i + 3).toUpperCase() === 'AND' &&
      (i + 3 === text.length || /\s/.test(text[i + 3]))
    ) {
      out.push({ start, end: i });
      start = i + 3;
      i += 2;
    }
  }
  out.push({ start, end: text.length });
  return out;
}

/** 子句开头的字段名（子句还没写到运算符时返回 null）。 */
function clauseFieldName(clause: string): string | null {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*(?:=|CONTAINS\b)/i.exec(clause);
  return m ? m[1] : null;
}

/** 其它子句拼成的 filter：有一条解析不了就退回空（不带上下文的建议，而不是报错）。 */
function completionContext(text: string, bounds: { start: number; end: number }[], skip: number): string {
  const dsls: string[] = [];
  for (let i = 0; i < bounds.length; i++) {
    if (i === skip) continue;
    const raw = text.slice(bounds[i].start, bounds[i].end).trim();
    if (!raw) continue;
    const parsed = parseFilterDsl(raw);
    if (!parsed.ok) return '';
    dsls.push(parsed.dsl);
  }
  return dsls.join(' AND ');
}

/**
 * 光标处的补全 token，三种位置之外的都返回 null（此时不弹面板、不接管按键）：
 *   · 行首 / `AND ` 之后只写了半个字段名 → 字段名建议；
 *   · `field='…` 引号内（光标在未闭合的引号里）→ 该字段的取值建议；
 *   · `field=…` 运算符之后、还没加引号的裸值 → 同样算取值建议（插入时补引号）。
 * 已经写完一个子句（引号闭合）就不再猜，避免把 Enter 从「运行」手里抢走。
 */
export function logCompletionToken(text: string, caret: number): LogCompletionToken | null {
  const at = Math.max(0, Math.min(caret, text.length));
  const bounds = clauseBounds(text);
  const idx = bounds.findIndex(b => at >= b.start && at <= b.end);
  if (idx < 0) return null;
  const cur = bounds[idx];
  const clause = text.slice(cur.start, at);

  // 光标是否在未闭合的引号里，以及那个引号的位置
  let openQuote = -1;
  let quote: string | null = null;
  for (let i = cur.start; i < at; i++) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      openQuote = i;
    }
  }

  if (quote && openQuote >= 0) {
    const head = /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*(?:=|CONTAINS\b)\s*$/i.exec(text.slice(cur.start, openQuote));
    if (!head) return null;
    // 连同引号一起替换：插入的取值自带引号，不会出现 ''ERROR''
    let end = at;
    if (text[end] === quote) end += 1;
    return {
      kind: 'value',
      start: openQuote,
      end,
      field: head[1],
      query: text.slice(openQuote + 1, at),
      context: completionContext(text, bounds, idx),
    };
  }

  const head = /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*(?:=|CONTAINS\b)\s*/i.exec(clause);
  if (head) {
    const valueStart = cur.start + head[0].length;
    const rest = clause.slice(head[0].length);
    if (!/^[^\s'"]*$/.test(rest)) return null;
    return {
      kind: 'value',
      start: valueStart,
      end: at,
      field: head[1],
      query: rest,
      context: completionContext(text, bounds, idx),
    };
  }

  // 还没写运算符：只有「空白 + 半个字段名」才是字段名位置
  if (!/^\s*[A-Za-z_][A-Za-z0-9_.]*$|^\s*$/.test(clause)) return null;
  const word = /([A-Za-z_][A-Za-z0-9_.]*)\s*$/.exec(clause);
  let end = at;
  // 光标落在字段名中间时把整个词换掉，而不是只换光标左边那半截
  while (end < cur.end && /[A-Za-z0-9_.]/.test(text[end])) end += 1;
  const used: string[] = [];
  for (let i = 0; i < bounds.length; i++) {
    if (i === idx) continue;
    const name = clauseFieldName(text.slice(bounds[i].start, bounds[i].end));
    if (name) used.push(name);
  }
  return {
    kind: 'field',
    start: word ? cur.start + word.index : at,
    end,
    query: word ? word[1] : '',
    used,
  };
}

/** 字段名插入后自动补运算符：只支持包含匹配的字段（body）补 ` CONTAINS `。 */
function fieldInsertText(field: string): string {
  if (!isChipField(field)) return `${field}=`;
  return FIELD_OPS[field][0] === 'CONTAINS' ? `${field} CONTAINS ` : `${field}=`;
}

/** 把一条建议插到 token 的位置上；取值一律带引号（规则同 chipToDsl）。 */
export function insertLogCompletion(
  text: string,
  token: LogCompletionToken,
  pick: string,
): { text: string; caret: number } {
  const insert = token.kind === 'field' ? fieldInsertText(pick) : quoteDslValue(pick);
  return {
    text: text.slice(0, token.start) + insert + text.slice(token.end),
    caret: token.start + insert.length,
  };
}
