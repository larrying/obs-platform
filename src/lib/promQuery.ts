import type { CatalogMetric, PromQuery } from '../data/metricPromApi';

export interface ParsedMatcher {
  label: string;
  op: '=' | '!=' | '=~' | '!~';
  value: string;
}

const RESERVED = new Set([
  'sum', 'avg', 'min', 'max', 'count', 'stddev', 'stdvar', 'topk', 'bottomk',
  'by', 'without', 'on', 'ignoring', 'group_left', 'group_right', 'bool',
  'rate', 'irate', 'increase', 'delta', 'idelta', 'deriv', 'predict_linear',
  'avg_over_time', 'sum_over_time', 'min_over_time', 'max_over_time', 'count_over_time',
  'histogram_quantile', 'label_replace', 'label_join', 'clamp_min', 'clamp_max',
]);

export function defaultPromExpr(metric: CatalogMetric): string {
  const type = metric.type.toLowerCase();
  if (type === 'counter') return `sum(rate(${metric.name}[5m]))`;
  if (type === 'histogram') {
    return `histogram_quantile(0.9, sum by (le) (rate(${metric.name}_bucket[5m])))`;
  }
  if (type === 'summary') return `sum(${metric.name})`;
  return `avg(${metric.name})`;
}

export function metricFromExpr(expr: string): string {
  const cleaned = expr
    .replace(/"[^"]*"/g, ' ')
    .replace(/'[^']*'/g, ' ')
    .replace(/`[^`]*`/g, ' ');
  const tokens = cleaned.match(/[A-Za-z_:][A-Za-z0-9_:]*/g) ?? [];
  for (const token of tokens) {
    if (!RESERVED.has(token.toLowerCase()) && !/^__/.test(token)) return token;
  }
  return '';
}

export function parseMatchers(expr: string): ParsedMatcher[] {
  const open = expr.indexOf('{');
  if (open < 0) return [];
  const close = matchingBrace(expr, open);
  if (close < 0) return [];
  const body = expr.slice(open + 1, close);
  const out: ParsedMatcher[] = [];
  for (const part of splitTopLevel(body)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!~|!=|=)\s*"((?:\\.|[^"])*)"\s*$/.exec(part);
    if (!m) continue;
    out.push({
      label: m[1],
      op: m[2] as ParsedMatcher['op'],
      value: unescapePromString(m[3]),
    });
  }
  return out;
}

export function setLabelMatcher(expr: string, label: string, matcher: ParsedMatcher | null): string {
  const open = expr.indexOf('{');
  if (open < 0) {
    if (!matcher) return expr;
    return insertAfterMetric(expr, `{${serializeMatcher(matcher)}}`);
  }
  const close = matchingBrace(expr, open);
  if (close < 0) return expr;
  const parts = splitTopLevel(expr.slice(open + 1, close))
    .filter(part => !new RegExp(`^\\s*${escapeRegex(label)}\\s*(?:=~|!~|!=|=)`).test(part));
  if (matcher) parts.push(serializeMatcher(matcher));
  const next = parts.length ? `{${parts.join(',')}}` : '';
  return expr.slice(0, open) + next + expr.slice(close + 1);
}

export function clearManagedLabel(expr: string, label: string): string {
  return setLabelMatcher(expr, label, null);
}

export function addExactMatcher(expr: string, label: string, value: string): string {
  return setLabelMatcher(expr, label, { label, op: '=', value });
}

export function addByLabel(expr: string, label: string): string {
  const metric = metricFromExpr(expr);
  if (!metric) return expr;
  // For a pure by() drilldown, preserve the active selector matchers and use
  // the space aggregation already present when possible.
  const matchers = parseMatchers(expr);
  const selectorText = metric + matcherSet(matchers);
  const by = ` by (${label})`;
  const base = expr.trim();
  const firstParen = base.indexOf('(');
  if (firstParen > 0 && /^(sum|avg|min|max|count|stddev|stdvar)/i.test(base)) {
    return base.slice(0, firstParen) + by + base.slice(firstParen).replace(/\bby\s*\([^)]*\)/, '');
  }
  return `avg${by} (${selectorText})`;
}

export function buildBuilderExpr(o: {
  metric: string;
  type?: string;
  timeFn?: string;
  timeWindow?: string;
  spaceFn?: string;
  by?: string[];
  matchers?: ParsedMatcher[];
}): string {
  const metric = o.metric.trim();
  const type = (o.type ?? '').toLowerCase();
  const by = unique((o.by ?? []).map(v => v.trim()).filter(Boolean));
  const matcherText = matcherSet(o.matchers ?? []);
  const quantile = /^p(\d{1,2})$/.exec(o.spaceFn || '');
  if (type === 'histogram' || quantile) {
    const q = quantile ? Math.min(0.99, Math.max(0.01, Number(quantile[1]) / 100)) : 0.9;
    const group = unique(['le', ...by]);
    return `histogram_quantile(${q}, sum by (${group.join(', ')}) (rate(${metric}_bucket${matcherText}[${o.timeWindow || '5m'}])))`;
  }
  const defaultTime = type === 'counter' ? 'rate' : '';
  const timeFn = o.timeFn !== undefined ? o.timeFn : defaultTime;
  const window = o.timeWindow || '5m';
  const selector = metric + matcherText;
  const inner = timeFn && ['rate', 'increase', 'irate'].includes(timeFn)
    ? `${timeFn}(${selector}[${window}])`
    : timeFn && timeFn.endsWith('_over_time')
      ? `${timeFn}(${selector}[${window}])`
      : selector;
  const space = o.spaceFn || (type === 'counter' || type === 'summary' ? 'sum' : 'avg');
  const byClause = by.length ? ` by (${by.join(', ')})` : '';
  return byClause ? `${space}${byClause} (${inner})` : `${space}(${inner})`;
}

export function matcherSet(matchers: ParsedMatcher[]): string {
  if (!matchers.length) return '';
  return `{${matchers.map(serializeMatcher).join(',')}}`;
}

export function serializeMatcher(m: ParsedMatcher): string {
  return `${m.label}${m.op}"${escapePromString(m.value)}"`;
}

export interface BuilderTypeOptions {
  timeFns: string[];
  spaceFns: string[];
  defaultTimeFn: string;
  defaultSpaceFn: string;
}

export function builderOptionsForType(type?: string): BuilderTypeOptions {
  switch ((type ?? '').toLowerCase()) {
    case 'counter':
      return { timeFns: ['rate', 'increase', 'irate'], spaceFns: ['sum'], defaultTimeFn: 'rate', defaultSpaceFn: 'sum' };
    case 'gauge':
      return {
        timeFns: ['', 'avg_over_time', 'max_over_time', 'min_over_time', 'sum_over_time', 'count_over_time'],
        spaceFns: ['avg', 'sum', 'min', 'max', 'count'], defaultTimeFn: '', defaultSpaceFn: 'avg',
      };
    case 'histogram':
      return { timeFns: ['rate', 'increase'], spaceFns: ['p90', 'p95', 'p99', 'sum'], defaultTimeFn: 'rate', defaultSpaceFn: 'p90' };
    case 'summary':
      return {
        timeFns: ['rate', 'increase', 'avg_over_time', 'max_over_time'],
        spaceFns: ['sum', 'avg', 'min', 'max'], defaultTimeFn: 'rate', defaultSpaceFn: 'sum',
      };
    default:
      return {
        timeFns: ['', 'rate', 'increase', 'avg_over_time', 'max_over_time', 'min_over_time', 'count_over_time'],
        spaceFns: ['avg', 'sum', 'min', 'max', 'count'], defaultTimeFn: '', defaultSpaceFn: 'avg',
      };
  }
}

export function newExploreQuery(index: number): PromQuery {
  return {
    refId: refIdForIndex(index),
    datasource: { type: 'prometheus', uid: 'prometheus' },
    expr: '',
    editorMode: 'builder',
    range: true,
    legendFormat: '',
  };
}

export function refIdForIndex(index: number): string {
  let n = index;
  let out = '';
  do {
    out = String.fromCharCode(65 + (n % 26)) + out;
    n = Math.floor(n / 26) - 1;
  } while (n >= 0);
  return out;
}

export function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function insertAfterMetric(expr: string, selector: string): string {
  const metric = metricFromExpr(expr);
  if (!metric) return expr;
  const idx = expr.indexOf(metric);
  if (idx < 0) return expr;
  return expr.slice(0, idx + metric.length) + selector + expr.slice(idx + metric.length);
}

function matchingBrace(expr: string, open: number): number {
  let quote = '';
  let escaped = false;
  for (let i = open + 1; i < expr.length; i++) {
    const ch = expr[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '}') return i;
  }
  return -1;
}

function splitTopLevel(body: string): string[] {
  const out: string[] = [];
  let start = 0;
  let quote = '';
  let escaped = false;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = '';
    } else if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === ',') {
      out.push(body.slice(start, i));
      start = i + 1;
    }
  }
  if (body.slice(start).trim()) out.push(body.slice(start));
  return out;
}

function escapePromString(v: string): string {
  return v.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function unescapePromString(v: string): string {
  return v.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\\\/g, '\\');
}

function escapeRegex(v: string): string {
  return v.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

