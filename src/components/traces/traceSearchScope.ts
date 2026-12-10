// 链路查询条的「搜索范围」：吸收 Langfuse 搜索框的 searchType（id | content | input | output，
// 见 langfuse/web/src/features/search-bar/hooks/useFullTextSearch.ts）里的核心想法 ——
// 用户先声明「我要按什么搜」，而不是让输入框同时承担表达式编辑器与关键词框两种语义。
//
// 这里只保留 4 个范围（全部 / 仅链路 ID / 仅名称 / 仅服务）：其余维度（输入/输出全文、
// 属性）后端 traces DSL 没有独立的字段，靠 `all` 的裸词全文覆盖即可。
export type TraceSearchScope = 'all' | 'id' | 'name' | 'service';

export const TRACE_SEARCH_SCOPES: { id: TraceSearchScope; label: string; hint: string }[] = [
  { id: 'all', label: '全部', hint: '名称 + 服务 + 输入/输出（也可以直接写 field:value 表达式）' },
  { id: 'id', label: '链路 ID', hint: '仅链路 ID（支持前缀）' },
  { id: 'name', label: '名称', hint: '仅入口/操作名' },
  { id: 'service', label: '服务', hint: '仅服务名' },
];

export function scopePlaceholder(scope: TraceSearchScope): string {
  switch (scope) {
    case 'id':
      return '链路 ID（支持前缀）';
    case 'name':
      return '入口名关键词';
    case 'service':
      return '服务名关键词';
    default:
      return '关键词，如 退款 / service:pay-agent';
  }
}

// 字段语法：`field:value` / `field>value`，允许 `@attr` 与 `-否定`。形如 `service:pay-agent`、
// `@http.status_code:500`、`-status:error` 都算用户显式写了条件。
const FIELD_CLAUSE = /^[-@]?\w[\w.]*\s*[:=<>]/;

/**
 * 文本里是否已经有字段条件（任意一个空格分隔的 token 命中字段语法）。
 *
 * 命中就不加工：用户写了 `service:pay-agent duration:>2000` 时，再套一层 `name:*…*`
 * 只会得到一个永远搜不到东西的表达式；「用户显式写了条件就别替他改写」优先于范围。
 */
function hasFieldSyntax(text: string): boolean {
  return text.split(/\s+/).some(t => FIELD_CLAUSE.test(t));
}

/** 后端 DSL 不转义，双引号无法表达；值里的双引号直接去掉。 */
function cleanValue(text: string): string {
  return text.trim().replace(/"/g, '');
}

/**
 * 把用户敲的原始文本按范围补成最终 DSL。
 *
 * - 空串原样返回（没输入就不该生成 `name:**` 这种条件）。
 * - `all` 原样返回：保持现有能力，写 `service:x` 是字段过滤、裸词是全文。
 * - 已含字段语法原样返回。
 * - 其余范围：`id` → `trace:<值>`；`name` / `service` → 包含匹配 `name:*<值>*` /
 *   `service:*<值>*`（值里的空格换成 `-`，`*` 去掉 —— 用户不该在这里手写通配符）。
 */
export function applySearchScope(text: string, scope: TraceSearchScope): string {
  if (!text.trim()) return text;
  if (scope === 'all') return text;
  if (hasFieldSyntax(text)) return text;

  const value = cleanValue(text);
  if (scope === 'id') return `trace:${value}`;

  const keyword = value.replace(/\s+/g, '-').replace(/\*/g, '');
  return `${scope}:*${keyword}*`;
}
