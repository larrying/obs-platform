import type { QueryResult } from '../data/metricPromApi';
import type { ParsedMatcher } from './promQuery';

export function matcherFromValues(label: string, values: string[], negative: boolean): ParsedMatcher | null {
  const clean = [...new Set(values.filter(Boolean))];
  if (!clean.length) return null;
  if (clean.length === 1) {
    return { label, op: negative ? '!=' : '=', value: clean[0] };
  }
  return {
    label,
    op: negative ? '!~' : '=~',
    value: clean.map(escapeRegex).join('|'),
  };
}

export function parseMatcherValues(m: ParsedMatcher): string[] {
  if (m.op === '=' || m.op === '!=') return [m.value];
  return m.value.split(/(?<!\\)\|/).map(v => v.replace(/\\(.)/g, '$1')).filter(Boolean);
}

export function duplicateLabelSet(matchers: ParsedMatcher[]): Set<string> {
  const counts = new Map<string, number>();
  for (const matcher of matchers) counts.set(matcher.label, (counts.get(matcher.label) ?? 0) + 1);
  return new Set([...counts.entries()].filter(([, count]) => count > 1).map(([label]) => label));
}

export function valuesFromResult(result: QueryResult | undefined, label: string): string[] {
  const set = new Set<string>();
  for (const series of result?.series ?? []) {
    const value = series.labels?.[label];
    if (value) set.add(value);
  }
  return [...set].sort();
}

/** During refresh, keep old values that disappeared from the new result set until fresh data arrives. */
export function visibleResultValues(
  refreshing: boolean,
  previous: string[],
  fresh: string[],
): string[] {
  return refreshing ? mergeUnique(previous, fresh) : fresh;
}

export function filterValues(values: string[], search: string): string[] {
  const needle = search.trim().toLowerCase();
  if (!needle) return values;
  return values.filter(value => value.toLowerCase().includes(needle));
}

export function visibleSlice(values: string[], count: number): string[] {
  const limit = Math.max(0, Math.trunc(count));
  return values.slice(0, limit);
}

export function mergeUnique(...lists: string[][]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    for (const value of list) {
      if (!value || seen.has(value)) continue;
      seen.add(value);
      out.push(value);
    }
  }
  return out;
}

function escapeRegex(value: string): string {
  return value.replace(/[\\^$*+?.()|[\]{}]/g, '\\$&');
}
