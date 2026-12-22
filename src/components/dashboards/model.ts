import type { DashboardComponentLink, DashboardVariableValue } from '../../data/dashboardsApi';
import type { PromQuery } from '../../data/metricPromApi';

export type Raw = Record<string, unknown>;

export interface GridPos {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DashboardPanel {
  pathId: string;
  raw: Raw;
  id: number;
  type: string;
  title: string;
  description: string;
  gridPos: GridPos;
  targets: Raw[];
  transformations: Raw[];
  fieldConfig: Raw;
  options: Raw;
  datasourceType: string;
}

export interface DashboardVariableModel {
  name: string;
  type: string;
  label: string;
  query: string;
  dependsOn: string[];
  hide: number;
  multi: boolean;
  includeAll: boolean;
  allValue: string;
  defaultToAll: boolean;
  refresh: number;
  currentText: string[];
  regex: string;
  current: string[];
  options: { text: string; value: string }[];
}

export const asRecord = (v: unknown): Raw =>
  typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Raw) : {};

export const asArray = (v: unknown): unknown[] => Array.isArray(v) ? v : [];

export const asString = (v: unknown): string =>
  typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';

export const asNumber = (v: unknown, fallback = 0): number => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export const asBool = (v: unknown, fallback = false): boolean =>
  typeof v === 'boolean' ? v : fallback;

export function readPanels(doc: Raw): DashboardPanel[] {
  const out: DashboardPanel[] = [];
  let generatedID = 1;
  const used = new Set<number>();
  const walk = (items: unknown[], parentPath: string) => {
    items.forEach((item, index) => {
      const raw = asRecord(item);
      const rawID = Math.trunc(asNumber(raw.id, 0));
      let id = rawID > 0 && !used.has(rawID) ? rawID : generatedID;
      while (used.has(id)) id++;
      used.add(id);
      generatedID = Math.max(generatedID, id + 1);
      const type = asString(raw.type) || 'text';
      const pathId = `${parentPath}${type}-${id}-${index}`;
      const gp = asRecord(raw.gridPos);
      const gridPos: GridPos = {
        x: clamp(Math.trunc(asNumber(gp.x, 0)), 0, 23),
        y: clamp(Math.trunc(asNumber(gp.y, 0)), 0, 100000),
        w: clamp(Math.trunc(asNumber(gp.w, type === 'row' ? 24 : 12)), 1, 24),
        h: clamp(Math.trunc(asNumber(gp.h, type === 'row' ? 1 : 8)), 1, 100),
      };
      if (gridPos.x + gridPos.w > 24) gridPos.w = 24 - gridPos.x;
      const fieldConfig = asRecord(raw.fieldConfig);
      const ds = asRecord(raw.datasource);
      out.push({
        pathId,
        raw,
        id,
        type,
        title: asString(raw.title),
        description: asString(raw.description),
        gridPos,
        targets: asArray(raw.targets).map(asRecord),
        transformations: asArray(raw.transformations).map(asRecord),
        fieldConfig,
        options: asRecord(raw.options),
        datasourceType: asString(ds.type),
      });
      const nested = asArray(raw.panels);
      if (nested.length) walk(nested, pathId + '/');
    });
  };
  walk(asArray(doc.panels), '');
  return out;
}

export function readVariables(doc: Raw): DashboardVariableModel[] {
  const templating = asRecord(doc.templating);
  return asArray(templating.list).map((item) => {
    const v = asRecord(item);
    const dependency = asRecord(v.variableDependency);
    const explicitDependencies = asArray(
      dependency.variableNames ?? dependency.variables ?? dependency.dependsOn,
    ).map(asString).filter(Boolean);
    const current = asRecord(v.current);
    const currentValue = current.value;
    const currentValues = (Array.isArray(currentValue)
      ? currentValue.map(asString).filter(Boolean)
      : asString(currentValue) ? [asString(currentValue)] : [])
      .map((value) => value === '$__all' ? '__all__' : value);
    const options = asArray(v.options).map((opt) => {
      const o = asRecord(opt);
      return { text: asString(o.text) || asString(o.value), value: asString(o.value) };
    }).filter((o) => o.value !== '');
    return {
      name: asString(v.name),
      type: asString(v.type) || 'query',
      label: asString(v.label) || asString(v.name),
      query: asString(v.query),
      dependsOn: uniqueStrings([
        ...explicitDependencies,
        ...variableReferences(asString(v.query)),
        ...variableReferences(asString(v.datasource)),
      ]),
      hide: Math.trunc(asNumber(v.hide, 0)),
      multi: asBool(v.multi),
      includeAll: asBool(v.includeAll),
      allValue: asString(v.allValue),
      defaultToAll: asBool(v.defaultToAll),
      refresh: Math.trunc(asNumber(v.refresh, v.type === 'interval' ? 2 : v.type === 'query' ? 1 : 0)),
      currentText: (Array.isArray(current.text) ? current.text.map(asString).filter(Boolean) : asString(current.text) ? [asString(current.text)] : []),
      regex: asString(v.regex),
      current: currentValues,
      options,
    };
  }).filter((v) => v.name !== '');
}

export function customVariableOptions(query: string): { text: string; value: string }[] {
  const raw = query.trim();
  if (!raw) return [];
  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw) as unknown;
      return asArray(parsed).map((item) => {
        const o = asRecord(item);
        return { text: asString(o.text) || asString(o.value), value: asString(o.value) };
      }).filter((o) => o.value !== '');
    } catch {
      // Fall through to CSV; preserving the user's broken JSON is better than
      // replacing it with a guessed single option.
    }
  }
  return raw.split(',').map((part) => {
    const entry = part.trim();
    const colon = entry.indexOf(':');
    if (colon < 0) return { text: entry, value: entry };
    return { text: entry.slice(0, colon).trim(), value: entry.slice(colon + 1).trim() };
  }).filter((o) => o.value !== '');
}

export function variableInitialValues(v: DashboardVariableModel, sp: URLSearchParams): string[] {
  const fromURL = urlVariableValues(sp, v.name);
  if (fromURL.length) return fromURL;
  if (v.current.length) return v.current;
  if (v.includeAll && v.defaultToAll) return ['__all__'];
  if (v.type === 'constant' || v.type === 'textbox') return v.query ? [v.query] : [];
  const opts = v.type === 'custom' || v.type === 'interval'
    ? (v.type === 'interval'
      ? v.query.split(',').map((x) => x.trim()).filter(Boolean).map((x) => ({ text: x, value: x }))
      : customVariableOptions(v.query))
    : v.options;
  return opts.length ? [opts[0].value] : [];
}

export function variableQueryForRequest(values: Record<string, string[]>, vars: DashboardVariableModel[]): Record<string, DashboardVariableValue> {
  const out: Record<string, DashboardVariableValue> = {};
  for (const v of vars) {
    out[v.name] = { values: values[v.name] ?? [], multi: v.multi };
  }
  return out;
}

export function variableValuesForDisplay(v: DashboardVariableModel, resolved: string[] | undefined): string[] {
  if (resolved?.length) return resolved;
  if (v.type === 'custom') return customVariableOptions(v.query).map((o) => o.value);
  if (v.type === 'interval') return v.query.split(',').map((x) => x.trim()).filter(Boolean);
  if (v.type === 'constant' || v.type === 'textbox') return v.query ? [v.query] : [];
  return v.options.map((o) => o.value);
}

export function variableOptionText(
  v: DashboardVariableModel,
  value: string,
  index = 0,
): string {
  if (value === '__all__' || value === '$__all') return 'All';
  if (v.current[index] === value && v.currentText[index]) return v.currentText[index];
  const option = v.options.find(item => item.value === value);
  if (option?.text) return option.text;
  if (v.type === 'custom') {
    const custom = customVariableOptions(v.query).find(item => item.value === value);
    if (custom?.text) return custom.text;
  }
  const label = v.current.indexOf(value);
  if (label >= 0 && v.currentText[label]) return v.currentText[label];
  return value;
}

export function variableReferences(text: string): string[] {
  if (!text) return [];
  const out = new Set<string>();
  const re = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::[^}]+)?\}|\[\[([A-Za-z_][A-Za-z0-9_]*)(?::[^\]]+)?\]\]|\$([A-Za-z_][A-Za-z0-9_]*)/g;
  for (const match of text.matchAll(re)) {
    const name = match[1] ?? match[2] ?? match[3] ?? '';
    if (name && !name.startsWith('__')) out.add(name);
  }
  return [...out];
}

export interface VariableDependencyInfo {
  dependsOn: Record<string, string[]>;
  cycles: string[][];
  cycleNames: string[];
  unknown: Array<{ variable: string; name: string }>;
  warnings: string[];
}

export function variableDependencyInfo(vars: DashboardVariableModel[]): VariableDependencyInfo {
  const known = new Set(vars.map(variable => variable.name));
  const dependsOn: Record<string, string[]> = {};
  const unknown: Array<{ variable: string; name: string }> = [];
  for (const variable of vars) {
    const refs = uniqueStrings(variable.dependsOn);
    dependsOn[variable.name] = refs.filter((name) => {
      if (known.has(name)) return true;
      unknown.push({ variable: variable.name, name });
      return false;
    });
  }

  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];
  const cycles: string[][] = [];
  const cycleKeys = new Set<string>();
  const visit = (name: string) => {
    state.set(name, 1);
    stack.push(name);
    for (const dep of dependsOn[name] ?? []) {
      if (state.get(dep) === 1) {
        const at = stack.indexOf(dep);
        const cycle = [...stack.slice(at), dep];
        const key = [...new Set(cycle)].sort().join('|');
        if (!cycleKeys.has(key)) {
          cycleKeys.add(key);
          cycles.push(cycle);
        }
      } else if (!state.has(dep)) {
        visit(dep);
      }
    }
    stack.pop();
    state.set(name, 2);
  };
  for (const variable of vars) {
    if (!state.has(variable.name)) visit(variable.name);
  }

  const cycleNames = uniqueStrings(cycles.flatMap(cycle => cycle.filter((name, index) => cycle.indexOf(name) === index)));
  const warnings = [
    ...cycles.map(cycle => `变量依赖存在循环：${cycle.join(' → ')}`),
    ...unknown.map(item => `变量 ${item.variable} 引用了未定义变量 ${item.name}`),
  ];
  return { dependsOn, cycles, cycleNames, unknown, warnings };
}

export interface VariableUsageInfo {
  usages: Record<string, string[]>;
  unknown: Array<{ source: string; name: string }>;
  unused: string[];
}

export function variableUsageInfo(doc: Raw, vars: DashboardVariableModel[]): VariableUsageInfo {
  const known = new Set(vars.map(variable => variable.name));
  const usages: Record<string, string[]> = Object.fromEntries(vars.map(variable => [variable.name, []]));
  const unknown: Array<{ source: string; name: string }> = [];
  const scan = (source: string, text: string) => {
    for (const name of variableReferences(text)) {
      if (!known.has(name)) {
        unknown.push({ source, name });
        continue;
      }
      if (!usages[name].includes(source)) usages[name].push(source);
    }
  };

  for (const panel of readPanels(doc)) {
    scan(`panel:${panel.title || panel.pathId}:title`, panel.title);
    panel.targets.forEach((target, index) => {
      const ref = asString(target.refId) || String.fromCharCode(65 + index);
      scan(`panel:${panel.title || panel.pathId}:${ref}`, asString(target.expr));
      scan(`panel:${panel.title || panel.pathId}:${ref}:legend`, asString(target.legendFormat));
    });
  }
  asArray(doc.links).map(asRecord).forEach((link, index) => {
    const label = asString(link.title) || `link ${index + 1}`;
    scan(`link:${label}:title`, asString(link.title));
    scan(`link:${label}:url`, asString(link.url));
  });
  for (const variable of vars) {
    scan(`variable:${variable.name}`, variable.query);
  }

  const unused = vars
    .filter(variable => (usages[variable.name] ?? []).length === 0 &&
      !variable.dependsOn.some(dep => dep === variable.name))
    .map(variable => variable.name);
  return { usages, unknown, unused };
}

export function urlVariableValues(sp: URLSearchParams, name: string): string[] {
  return sp.getAll(`var-${name}`)
    .filter(Boolean)
    .map(value => value === '$__all' || value === '__all__' ? '__all__' : value);
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}

export function panelQueryTarget(p: DashboardPanel): PromQuery[] {
  return p.targets
    .map((t, index) => {
      const ds = asRecord(t.datasource);
      const panelDS = asRecord(p.raw.datasource);
      return {
        refId: asString(t.refId) || String.fromCharCode(65 + index),
        datasource: {
          type: asString(ds.type) || asString(panelDS.type) || 'prometheus',
          uid: asString(ds.uid) || asString(panelDS.uid) || 'prometheus',
        },
        expr: asString(t.expr),
        legendFormat: asString(t.legendFormat),
        editorMode: asString(t.editorMode) === 'code' ? 'code' as const : 'builder' as const,
        range: t.instant === true ? false : true,
        instant: t.instant === true,
        hide: asBool(t.hide),
        interval: asString(t.interval || p.raw.interval) || undefined,
        intervalMs: asNumber(t.intervalMs, 0) || undefined,
        maxDataPoints: asNumber(t.maxDataPoints, asNumber(p.raw.maxDataPoints, 500)) || undefined,
        type: asString(t.type) || undefined,
        expression: asString(t.expression) || undefined,
      } satisfies PromQuery;
    })
    .filter((t) => (t.expr || '').trim() !== '' || (t.expression || '').trim() !== '');
}

export function panelUnsupportedReason(p: DashboardPanel): string {
  const allowed = new Set([
    'row', 'timeseries', 'stat', 'table', 'text',
    'gauge', 'bargauge', 'piechart', 'barchart', 'histogram', 'heatmap',
  ]);
  if (!allowed.has(p.type)) return `暂时不支持 Grafana 面板类型 “${p.type}”。原始 JSON 已保留。`;
  const allowedTransformations = new Set([
    'organize', 'renameByRegex', 'filterFieldsByName', 'merge', 'calculateField',
  ]);
  const unknown = p.transformations
    .map(item => asString(item.id))
    .filter(id => !allowedTransformations.has(id));
  if (unknown.length > 0) {
    return `该面板包含未支持的 Grafana transformations：${unknown.join(', ')}`;
  }
  return '';
}

export function fieldDefault(p: DashboardPanel, key: string): unknown {
  return asRecord(asRecord(p.fieldConfig.defaults)[key]);
}

export function panelUnit(p: DashboardPanel): string {
  const d = asRecord(p.fieldConfig.defaults);
  return asString(d.unit);
}

export function panelDecimals(p: DashboardPanel): number | undefined {
  const d = asRecord(p.fieldConfig.defaults);
  if (d.decimals == null) return undefined;
  return Math.max(0, Math.min(8, Math.trunc(asNumber(d.decimals))));
}

export function formatPanelValue(value: number, unit: string, decimals?: number): string {
  if (!Number.isFinite(value)) return '—';
  const digits = decimals ?? (Math.abs(value) >= 100 ? 1 : Math.abs(value) >= 1 ? 2 : 4);
  const fixed = value.toFixed(digits).replace(/\.?0+$/, '');
  if (unit === 'percent' || unit === 'percentunit') {
    return unit === 'percentunit' ? `${(value * 100).toFixed(digits)}%` : `${fixed}%`;
  }
  if (unit === 'ms' || unit === 's') return `${fixed} ${unit}`;
  if (unit === 'reqps') return `${fixed} req/s`;
  if (unit === 'Bps' || unit === 'bytes' || unit === 'decbytes') {
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const base = unit === 'decbytes' ? 1000 : 1024;
    let n = value;
    let i = 0;
    while (Math.abs(n) >= base && i < units.length - 1) {
      n /= base;
      i++;
    }
    return `${n.toFixed(Math.min(3, digits))} ${units[i]}${unit === 'Bps' ? '/s' : ''}`;
  }
  if (unit === 'short') {
    const abs = Math.abs(value);
    if (abs >= 1e9) return `${(value / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${(value / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${(value / 1e3).toFixed(2)}K`;
  }
  return fixed;
}

export interface MappedPanelValue {
  text: string;
  color?: string;
}

export function formatPanelValueFor(panel: DashboardPanel, value: number): MappedPanelValue {
  const mapped = panelValueMapping(panel, value);
  return {
    text: mapped?.text || formatPanelValue(value, panelUnit(panel), panelDecimals(panel)),
    color: mapped?.color,
  };
}

function panelValueMapping(panel: DashboardPanel, value: number): MappedPanelValue | null {
  const defaults = asRecord(panel.fieldConfig.defaults);
  for (const item of asArray(defaults.mappings)) {
    const mapping = asRecord(item);
    const type = asString(mapping.type);
    const options = asRecord(mapping.options);
    if (type === 'value') {
      const option = asRecord(options[String(value)]);
      if (Object.keys(option).length) return mappingResult(option);
      continue;
    }
    if (type === 'range') {
      const from = asNumber(options.from, -Infinity);
      const to = asNumber(options.to, Infinity);
      if (value >= from && value <= to) return mappingResult(asRecord(options.result));
      continue;
    }
    if (type === 'regex') {
      const pattern = asString(options.pattern);
      if (!pattern) continue;
      try {
        if (new RegExp(pattern).test(String(value))) return mappingResult(asRecord(options.result));
      } catch {
        // An invalid imported regex must not make every panel fail to render.
      }
    }
  }
  return null;
}

function mappingResult(result: Raw): MappedPanelValue {
  return {
    text: asString(result.text),
    color: asString(result.color) || undefined,
  };
}

export function thresholdColor(p: DashboardPanel, value: number): string | undefined {
  const d = asRecord(p.fieldConfig.defaults);
  const thresholds = asRecord(d.thresholds);
  const steps = asArray(thresholds.steps).map(asRecord);
  if (!steps.length) return undefined;
  let active = asString(steps[0].color) || undefined;
  for (const step of steps) {
    const at = step.value == null ? -Infinity : asNumber(step.value);
    if (value >= at) active = asString(step.color) || active;
    else break;
  }
  return active;
}

export function valuesForVariable(v: DashboardVariableModel): string[] {
  if (v.type === 'custom') return customVariableOptions(v.query).map((o) => o.value);
  if (v.type === 'interval') return v.query.split(',').map((x) => x.trim()).filter(Boolean);
  if (v.type === 'constant' || v.type === 'textbox') return v.query ? [v.query] : [];
  return v.options.map((o) => o.value);
}

export function pathFromParam(from: string | null): { kind: DashboardComponentLink['kind']; component: string } | null {
  if (!from) return null;
  const m = /^components\/(host|container|db|middleware)\/([a-z0-9_-]+)$/i.exec(from);
  if (!m) return null;
  return { kind: m[1].toLowerCase() as DashboardComponentLink['kind'], component: m[2].toLowerCase() };
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}


export function interpolateDashboardText(
  text: string,
  variables?: Record<string, string | string[]>,
  range?: { from: number; to: number },
): string {
  if (!text) return '';
  const allVars = Object.entries(variables ?? {})
    .map(([key, value]) => `var-${encodeURIComponent(key)}=${encodeURIComponent(Array.isArray(value) ? value.join(',') : value)}`)
    .join('&');
  let out = text;
  const replacements: Record<string, string> = {
    __from: range ? String(range.from) : '',
    __to: range ? String(range.to) : '',
    __url_time_range: range ? `from=${range.from}&to=${range.to}` : '',
    __all_variables: allVars,
  };
  for (const [key, value] of Object.entries(replacements)) {
    out = out.replaceAll(`\${${key}}`, value);
    out = out.replaceAll(`\${${key}:raw}`, value);
  }
  out = out.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::raw)?\}|\[\[([A-Za-z_][A-Za-z0-9_]*)(?::raw)?\]\]/g, (all, a: string, b: string) => {
    const name = a || b;
    const value = variables?.[name];
    if (value === undefined) return all;
    return Array.isArray(value) ? value.join(',') : value;
  });
  out = out.replace(/\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, name: string) => {
    if (name.startsWith('__')) return all;
    const value = variables?.[name];
    if (value === undefined) return all;
    return Array.isArray(value) ? value.join(',') : value;
  });
  return out;
}
