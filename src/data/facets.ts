// facets 侧栏数据层：POST /api/v1/facets 一次拿多个字段的「Top N + 其余 N」。
//
// 为什么一次请求拿全部字段：侧栏一屏要展示 5 个字段，逐字段发 /api/v1/query 是 5 次
// 往返，5 次之间数据还可能已经变化，侧栏计数就和结果区的「命中 N 条」对不上了。
//
// 字段白名单与顺序是产品定的（docs/design-namespace.md §3.2），同时**必须**能在
// src/data/logs.ts 的 CHIP_FIELDS 里表示：侧栏能点、点了不生效的「假过滤」是禁止的，
// 所以这里用 satisfies 把这条约束交给编译器，而不是靠注释。
//
// 契约（server/internal/api/facets.go）：
//   POST {signal:'logs', from, to, filter, fields:[...], limit:5}
//   → {fields:[{name, values:[{value,count}], otherCount, truncated}], stats:{rowsScanned,durationMs}}
// 路由可能尚未注册（404/405/501）：页面必须显示「分类统计不可用（接口未就绪）」，
// 不允许用占位数字撑住侧栏。
import { apiFetch } from '@obs/data';
import type { ChipField } from './logs';

/** 字段顺序即侧栏顺序（固定，不随后端返回顺序变化）。 */
export const FACET_FIELDS = [
  'severity',
  'service',
  'host',
  'pod',
  'http.status_code',
] as const satisfies readonly ChipField[];

export type FacetField = (typeof FACET_FIELDS)[number];

/** 每个字段返回多少个取值（其余合并成「其余 N」）。 */
export const FACET_VALUE_LIMIT = 5;

/** 侧栏展开时的宽度（docs/design-namespace.md §3.2）。 */
export const FACET_PANEL_WIDTH = 260;

/** 收起状态记在这里；URL 的 ?facets=0|1 优先（深链一致）。 */
const FACETS_PREF_KEY = 'obs:facets';

/** 字段名 → 中文标签（侧栏标题用；名字本身是查询字段，必须原样显示）。 */
export const FACET_FIELD_LABEL: Record<FacetField, string> = {
  severity: '严重级别',
  service: '服务',
  host: '主机',
  pod: 'Pod',
  'http.status_code': 'HTTP 状态码',
};

export interface FacetValue {
  value: string;
  count: number;
}

export interface FacetFieldResult<F extends string = FacetField> {
  name: F;
  values: FacetValue[];
  /** Top N 之外的行数（包含被 limit 截掉的取值与空值）。 */
  otherCount: number;
  /** true 表示 otherCount 里不只有空值。 */
  truncated: boolean;
}

export interface FacetsStats {
  rowsScanned: number;
  durationMs: number;
}

export interface FacetsResult<F extends string = FacetField> {
  fields: FacetFieldResult<F>[];
  stats: FacetsStats;
}

/** 支持多字段分类统计的信号。链路（traces）已接契约，但后端可能还是 501（要降级）。 */
export type FacetsSignal = 'logs' | 'traces';

export interface FacetsParams<F extends string = FacetField> {
  from: number;
  to: number;
  filter: string;
  /** 默认 logs：日志页既有行为不变；链路页传 traces。 */
  signal?: FacetsSignal;
  /** 字段白名单与顺序，默认日志的 5 个字段。 */
  fields?: readonly F[];
}

interface RawFacetValue {
  value?: unknown;
  count?: unknown;
}

interface RawFacetField {
  name?: unknown;
  values?: unknown;
  otherCount?: unknown;
  truncated?: unknown;
}

interface RawFacetsResponse {
  fields?: unknown;
  stats?: { rowsScanned?: unknown; durationMs?: unknown } | null;
}

export function isFacetField(name: string): name is FacetField {
  return (FACET_FIELDS as readonly string[]).includes(name);
}

/** 契约要求的是非负整数；坏值一律当 0，不让 NaN 进到页面上。 */
function asCount(v: unknown): number {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
}

function normalizeField<F extends string>(raw: RawFacetField, allowed: readonly string[]): FacetFieldResult<F> | null {
  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  // 白名单外的字段直接丢掉：后端加了新字段时不该让侧栏出现无法过滤的取值。
  if (!allowed.includes(name)) return null;

  const values: FacetValue[] = [];
  if (Array.isArray(raw.values)) {
    for (const item of raw.values as RawFacetValue[]) {
      const value = typeof item?.value === 'string' ? item.value : '';
      const count = asCount(item?.count);
      // 空值与 0 行都进「其余」（后端也是这么算的），侧栏不展示看起来有值的空行。
      if (!value.trim() || count <= 0) continue;
      values.push({ value, count });
    }
  }
  // 与后端同一排序：计数降序，同计数按取值升序（两次请求顺序稳定）。
  values.sort((a, b) => b.count - a.count || (a.value < b.value ? -1 : a.value > b.value ? 1 : 0));

  return { name: name as F, values, otherCount: asCount(raw.otherCount), truncated: raw.truncated === true };
}

/** POST /api/v1/facets：一个请求拿全部字段的分类统计。 */
export async function fetchFacets<F extends string = FacetField>(
  p: FacetsParams<F>,
  signal?: AbortSignal,
): Promise<FacetsResult<F>> {
  const asked = p.fields ?? FACET_FIELDS;
  const endpoint = (p.signal ?? 'logs') === 'traces' ? '/api/v1/apm/traces/facets' : '/api/v1/facets';
  const raw = await apiFetch<RawFacetsResponse>(endpoint, {
    method: 'POST',
    body: {
      signal: p.signal ?? 'logs',
      from: p.from,
      to: p.to,
      filter: p.filter,
      fields: [...asked],
      limit: FACET_VALUE_LIMIT,
    },
    signal,
    timeoutMs: 20_000,
  });

  const byName = new Map<string, FacetFieldResult<F>>();
  if (Array.isArray(raw.fields)) {
    for (const item of raw.fields as RawFacetField[]) {
      const field = normalizeField<F>(item, asked);
      if (field && !byName.has(field.name)) byName.set(field.name, field);
    }
  }
  const fields = asked.map(name => byName.get(name)).filter((f): f is FacetFieldResult<F> => !!f);

  return {
    fields,
    stats: { rowsScanned: asCount(raw.stats?.rowsScanned), durationMs: asCount(raw.stats?.durationMs) },
  };
}

/**
 * 接口还没就绪的形状：路由未注册（404/405）或后端明确说没接（501）。
 * 这三种情况要给「分类统计不可用（接口未就绪）」，而不是「失败了，重试」——
 * 重试按不动的东西没有意义，用户需要知道是平台没接好。
 */
export function isFacetsUnavailable(status: number): boolean {
  return status === 404 || status === 405 || status === 501;
}

/** DOM 契约：取值按钮的 testid。取值做 URL 安全化（可能含空格、引号、点号）。 */
export function facetValueTestId(name: FacetField, value: string): string {
  return `facets-value-${encodeURIComponent(name)}-${encodeURIComponent(value)}`;
}

/** 收起偏好：localStorage 是默认值，URL ?facets=0|1 覆盖它。 */
export function readFacetsCollapsed(): boolean {
  try {
    return localStorage.getItem(FACETS_PREF_KEY) === '0';
  } catch {
    // 隐私模式：没有 localStorage 时按展开处理，不能因此让侧栏消失。
    return false;
  }
}

export function persistFacetsCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(FACETS_PREF_KEY, collapsed ? '0' : '1');
  } catch {
    // 同上：写不进去只影响下次进入的默认值。
  }
}
