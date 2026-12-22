import type { Raw } from './model';

export interface DocChange {
  path: string;
  before: unknown;
  after: unknown;
}

export interface SaveOptions {
  saveTimeRange: boolean;
  saveVariables: boolean;
  saveRefresh: boolean;
}

export function prepareSaveDoc(
  working: Raw,
  baseline: Raw,
  options: SaveOptions,
): Raw {
  const doc = clone(working);
  if (!options.saveTimeRange) {
    if (hasOwn(baseline, 'time')) doc.time = clone(baseline.time);
    else delete doc.time;
  }
  if (!options.saveRefresh) {
    if (hasOwn(baseline, 'refresh')) doc.refresh = baseline.refresh;
    else delete doc.refresh;
  }
  if (!options.saveVariables) {
    const current = clone(asRecord(working.templating));
    const base = clone(asRecord(baseline.templating));
    const currentList = asArray(current.list).map(asRecord);
    const baseList = asArray(base.list).map(asRecord);
    const baselineByName = new Map(baseList.map(item => [String(item.name ?? ''), item]));
    current.list = currentList.map(item => {
      const previous = baselineByName.get(String(item.name ?? ''));
      if (!previous) return item;
      if (hasOwn(previous, 'current')) return { ...item, current: clone(previous.current) };
      const { current: _discard, ...rest } = item;
      return rest;
    });
    doc.templating = current;
  }
  return doc;
}

export function diffDashboardDocs(before: Raw, after: Raw): DocChange[] {
  const changes: DocChange[] = [];
  walkDiff(stripTransient(before), stripTransient(after), '', changes);
  return changes;
}

export function formatChangeValue(value: unknown): string {
  if (value === undefined) return '—';
  if (typeof value === 'string') return value.length > 120 ? `${value.slice(0, 117)}…` : value;
  const text = JSON.stringify(value);
  if (text == null) return String(value);
  return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

function walkDiff(before: unknown, after: unknown, path: string, out: DocChange[]) {
  if (Object.is(before, after)) return;
  if (Array.isArray(before) && Array.isArray(after)) {
    const max = Math.max(before.length, after.length);
    for (let i = 0; i < max; i++) {
      walkDiff(before[i], after[i], `${path}[${i}]`, out);
    }
    return;
  }
  if (isObject(before) && isObject(after)) {
    const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
    for (const key of [...keys].sort()) {
      walkDiff(before[key], after[key], path ? `${path}.${key}` : key, out);
    }
    return;
  }
  out.push({ path: path || '$', before, after });
}

function stripTransient(doc: Raw): Raw {
  return stripTransientValue(clone(doc)) as Raw;
}

function stripTransientValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripTransientValue);
  if (!isObject(value)) return value;
  const out: Raw = {};
  for (const [key, item] of Object.entries(value)) {
    // Rendering-only fields that Grafana never treats as persisted changes.
    if (key === 'pluginVersion' || key === '__inputs' || key === '__elements' || key === '__requires') continue;
    if (key === 'version' || key === '_dirty' || key === '_draft') continue;
    out[key] = stripTransientValue(item);
  }
  return out;
}

function asRecord(value: unknown): Raw {
  return isObject(value) ? value : {};
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function isObject(value: unknown): value is Raw {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function clone<T>(value: T): T {
  return value === undefined ? value : JSON.parse(JSON.stringify(value)) as T;
}
function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}

