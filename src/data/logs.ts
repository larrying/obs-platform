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

function quote(value: string): string {
  return value.includes("'") ? `"${value}"` : `'${value}'`;
}

export function chipToDsl(chip: FilterChip): string {
  return `${chip.field}${chip.op === '=' ? '=' : ' CONTAINS '}${quote(chip.value)}`;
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
