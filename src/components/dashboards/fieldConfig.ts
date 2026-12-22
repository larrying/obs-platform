import type { QuerySeries } from '../../data/metricPromApi';

export type FieldType = 'time' | 'number' | 'string';

/** Grafana-style DataFrame/Field model used by panel transformations. */
export interface DataFrameField {
  name: string;
  type: FieldType;
  values: unknown[];
  labels?: Record<string, string>;
  config?: Raw;
}

export interface DataFrame {
  name: string;
  refId?: string;
  length: number;
  fields: DataFrameField[];
}

export function seriesToDataFrames(series: QuerySeries[]): DataFrame[] {
  return series.map((item) => {
    const points = item.points ?? [];
    const timeValues = points.map(([ts]) => Number(ts));
    const valueValues = points.map(([, value]) => Number(value));
    const fields: DataFrameField[] = [
      { name: 'Time', type: 'time', values: timeValues },
      { name: 'Value', type: 'number', values: valueValues },
    ];
    for (const [key, value] of Object.entries(item.labels ?? {})) {
      fields.push({
        name: key,
        type: 'string',
        values: points.map(() => value),
      });
    }
    return {
      name: item.name || '',
      refId: item.refId,
      length: points.length,
      fields,
    };
  });
}

export function dataFramesToSeries(frames: DataFrame[]): QuerySeries[] {
  return frames.map((frame) => {
    const timeField = frame.fields.find(field => field.type === 'time');
    const valueField = frame.fields.find(field => field.type === 'number');
    const times = timeField?.values ?? [];
    const values = valueField?.values ?? [];
    const length = Math.min(times.length, values.length);
    const points: [number, number][] = [];
    for (let i = 0; i < length; i++) {
      points.push([Number(times[i]), Number(values[i])]);
    }
    const labels: Record<string, string> = {};
    for (const field of frame.fields) {
      if (field.type !== 'string') continue;
      labels[field.name] = String(field.values[0] ?? '');
    }
    return {
      refId: frame.refId,
      name: frame.name,
      labels,
      points,
    };
  });
}

export type Raw = Record<string, unknown>;

export interface FieldOverrideContext {
  name: string;
  labels: Record<string, string>;
  refId?: string;
  frameIndex: number;
  seriesIndex: number;
  panelType?: string;
  allValues?: number[];
  fieldMin?: number;
  fieldMax?: number;
}

export interface ResolvedFieldConfig {
  config: Raw;
  warnings: string[];
}

export interface MappedValue {
  text?: string;
  color?: string;
  icon?: string;
}

export interface FieldDisplay {
  text: string;
  numeric: number | null;
  color?: string;
  mapping?: MappedValue;
  links: DataLinkResult[];
  warnings: string[];
}

export interface DataLinkResult {
  title: string;
  href: string;
  targetBlank: boolean;
}

const FORBIDDEN_LINK = /^\s*(?:javascript|data|vbscript|file):/i;

export function resolveFieldConfig(
  fieldConfig: Raw,
  ctx: FieldOverrideContext,
): ResolvedFieldConfig {
  const warnings: string[] = [];
  let config = deepClone(asRecord(fieldConfig.defaults));
  const overrides = asArray(fieldConfig.overrides);
  for (let i = 0; i < overrides.length; i++) {
    const rule = asRecord(overrides[i]);
    const matcher = asRecord(rule.matcher);
    const id = asString(matcher.id);
    const options = matcher.options;
    if (!matchesOverride(id, options, ctx)) {
      if (id && !KNOWN_MATCHERS.has(id)) {
        warnings.push(`未知 field matcher「${id}」，已跳过规则 ${i + 1}`);
      }
      continue;
    }
    for (const rawProp of asArray(rule.properties)) {
      const prop = asRecord(rawProp);
      const propId = asString(prop.id);
      if (!propId) continue;
      if (hasOwn(prop, 'value')) {
        config = setPath(config, propId.split('.'), deepClone(prop.value));
      }
    }
  }
  return { config, warnings };
}

const KNOWN_MATCHERS = new Set([
  'byName', 'byNames', 'byRegexp', 'byFrameRefID', 'byValue', 'nested',
]);

export function matchesOverride(
  id: string,
  options: unknown,
  ctx: FieldOverrideContext,
): boolean {
  if (id === 'byName') {
    return matchByName(asString(options), ctx.name);
  }
  if (id === 'byNames') {
    const values = Array.isArray(options) ? options.map(asString).filter(Boolean) : asString(options).split(',');
    return values.some(value => matchByName(value.trim(), ctx.name));
  }
  if (id === 'byRegexp') {
    return regexMatch(asString(options), ctx.name);
  }
  if (id === 'byFrameRefID') {
    return !ctx.refId || asString(options) === ctx.refId;
  }
  if (id === 'byValue') {
    const value = ctx.allValues?.[ctx.seriesIndex];
    return value != null && matchByName(asString(options), String(value));
  }
  if (id === 'nested') {
    const opt = asRecord(options);
    return asString(opt.scope) === 'nested' && Boolean(ctx.panelType);
  }
  return false;
}

function matchByName(pattern: string, value: string): boolean {
  if (!pattern) return false;
  if (pattern.startsWith('/') && pattern.lastIndexOf('/') > 0) {
    const end = pattern.lastIndexOf('/');
    return regexMatch(pattern.slice(1, end), value, pattern.slice(end + 1));
  }
  return pattern === value || pattern === '*';
}

function regexMatch(pattern: string, value: string, flags = ''): boolean {
  if (!pattern) return false;
  try {
    return new RegExp(pattern, flags.replace(/[gy]/g, '')).test(value);
  } catch {
    return false;
  }
}

export function valueMappings(config: Raw, value: unknown): MappedValue | null {
  const mappings = asArray(config.mappings);
  for (const raw of mappings) {
    const mapping = asRecord(raw);
    const type = asString(mapping.type);
    const options = asRecord(mapping.options);
    if (type === 'value') {
      const option = options[String(value)];
      if (option != null) return normalizeMapped(option);
      continue;
    }
    if (type === 'range') {
      const from = asNumber(options.from, -Infinity);
      const to = asNumber(options.to, Infinity);
      const numeric = Number(value);
      if (Number.isFinite(numeric) && numeric >= from && numeric <= to) {
        return normalizeMapped(asRecord(options.result));
      }
      continue;
    }
    if (type === 'regex') {
      const pattern = asString(options.pattern);
      if (!pattern) continue;
      try {
        if (new RegExp(pattern).test(String(value))) return normalizeMapped(asRecord(options.result));
      } catch {
        // Imported invalid regex must not fail the panel.
      }
      continue;
    }
    if (type === 'special') {
      const match = asString(options.match);
      if (match === 'null' && (value == null || value === '')) return normalizeMapped(asRecord(options.result));
      if (match === 'nan' && typeof value === 'number' && Number.isNaN(value)) return normalizeMapped(asRecord(options.result));
    }
  }
  return null;
}

function normalizeMapped(value: unknown): MappedValue {
  if (typeof value === 'string') return { text: value };
  const raw = asRecord(value);
  return {
    text: asString(raw.text) || undefined,
    color: asString(raw.color) || undefined,
    icon: asString(raw.icon) || undefined,
  };
}

export function resolveThresholdColor(
  config: Raw,
  value: number,
  fieldMin?: number,
  fieldMax?: number,
): string | undefined {
  const thresholds = asRecord(config.thresholds);
  const steps = asArray(thresholds.steps).map(asRecord);
  if (!steps.length) return undefined;
  const mode = asString(thresholds.mode) || 'absolute';
  let input = value;
  if (mode === 'percentage') {
    if (fieldMin == null || fieldMax == null || fieldMax <= fieldMin) return undefined;
    input = ((value - fieldMin) / (fieldMax - fieldMin)) * 100;
  }
  let active = asString(steps[0].color) || undefined;
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!hasOwn(step, 'value') || step.value == null) {
      active = asString(step.color) || active;
      continue;
    }
    if (input >= asNumber(step.value, Infinity)) active = asString(step.color) || active;
  }
  return active;
}

export function resolveFieldColor(
  config: Raw,
  value: number,
  mapped: MappedValue | null,
  fieldMin?: number,
  fieldMax?: number,
): string | undefined {
  if (mapped?.color) return mapped.color;
  const colorConfig = asRecord(config.color);
  const mode = asString(colorConfig.mode);
  if (mode === 'fixed') return asString(colorConfig.fixedColor) || undefined;
  if (mode === 'continuous-BlPu' || mode === 'continuous-YlRd' || mode === 'palette-classic') {
    return paletteColor(value, fieldMin ?? 0, fieldMax ?? 1, mode);
  }
  const legacy = asString(config.color);
  if (legacy) return legacy;
  return resolveThresholdColor(config, value, fieldMin, fieldMax);
}

function paletteColor(value: number, min: number, max: number, mode: string): string {
  const t = max === min ? 0 : clamp((value - min) / (max - min), 0, 1);
  if (mode === 'continuous-YlRd') {
    return t < 0.5 ? `hsl(${55 + t * 20} 85% 50%)` : `hsl(${36 - (t - 0.5) * 64} 84% 52%)`;
  }
  return `hsl(${212 - t * 140} 72% ${58 - t * 16}%)`;
}

export function formatFieldValue(
  value: unknown,
  config: Raw,
  mapped?: MappedValue | null,
): string {
  if (mapped?.text != null) return mapped.text;
  if (value == null || value === '') return asString(config.noValue) || '';
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return String(value);
  const unit = asString(config.unit) || 'none';
  const decimals = hasOwn(config, 'decimals') && config.decimals != null
    ? clamp(Math.trunc(asNumber(config.decimals, 0)), 0, 8)
    : undefined;
  return formatUnit(numeric, unit, decimals);
}

export function formatUnit(value: number, unit = 'none', decimals?: number): string {
  const fixed = (n: number, max = decimals ?? 3) => trimZeros(n.toFixed(max));
  if (unit === 'percent') return `${fixed(value, decimals ?? 2)}%`;
  if (unit === 'percentunit') return `${fixed(value * 100, decimals ?? 2)}%`;
  if (unit === 'bool' || unit === 'boolean') return value ? 'True' : 'False';
  if (unit === 'ms') return `${fixed(value, decimals ?? 1)} ms`;
  if (unit === 's') return `${fixed(value, decimals ?? 2)} s`;
  if (unit === 'reqps') return `${fixed(value, decimals ?? 2)} req/s`;
  if (unit === 'ops') return `${fixed(value, decimals ?? 2)} ops/s`;
  if (unit === 'Bps' || unit === 'binBps' || unit === 'decBps') {
    return `${formatBytes(value, unit !== 'Bps' ? 1000 : 1024, decimals ?? 2)}/s`;
  }
  if (unit === 'bytes' || unit === 'decbytes') {
    return formatBytes(value, unit === 'bytes' ? 1024 : 1000, decimals ?? 2);
  }
  if (unit === 'short') {
    const abs = Math.abs(value);
    if (abs >= 1e12) return `${fixed(value / 1e12, decimals ?? 2)}T`;
    if (abs >= 1e9) return `${fixed(value / 1e9, decimals ?? 2)}B`;
    if (abs >= 1e6) return `${fixed(value / 1e6, decimals ?? 2)}M`;
    if (abs >= 1e3) return `${fixed(value / 1e3, decimals ?? 2)}K`;
  }
  if (unit === 'dtdurations' || unit === 's') return `${fixed(value, decimals ?? 0)} s`;
  return fixed(value, decimals ?? (Math.abs(value) >= 100 ? 1 : Math.abs(value) >= 1 ? 2 : 4));
}

function formatBytes(value: number, base: number, decimals: number): string {
  const units = base === 1024 ? ['B', 'KiB', 'MiB', 'GiB', 'TiB'] : ['B', 'kB', 'MB', 'GB', 'TB'];
  let n = value;
  let i = 0;
  while (Math.abs(n) >= base && i < units.length - 1) {
    n /= base;
    i++;
  }
  return `${trimZeros(n.toFixed(decimals))} ${units[i]}`;
}

function trimZeros(text: string): string {
  if (!text.includes('.')) return text;
  return text.replace(/\.?0+$/, '');
}

export function computeFieldDisplay(options: {
  value: unknown;
  fieldConfig: Raw;
  ctx: FieldOverrideContext;
  timeRange: { from: number; to: number };
  variables?: Record<string, string | string[]>;
  calc?: string;
}): FieldDisplay {
  const resolved = options.ctx.allValues
    ? buildRange(options.ctx.allValues)
    : { min: options.ctx.fieldMin, max: options.ctx.fieldMax };
  const configResult = resolveFieldConfig(options.fieldConfig, {
    ...options.ctx,
    fieldMin: resolved.min,
    fieldMax: resolved.max,
  });
  const numeric = options.value == null || options.value === '' ? null : Number(options.value);
  const numericValue = numeric != null && Number.isFinite(numeric) ? numeric : null;
  const mapping = valueMappings(
    { ...asRecord(options.fieldConfig.defaults), ...configResult.config },
    options.value,
  );
  const text = formatFieldValue(options.value, configResult.config, mapping);
  const color = numericValue == null
    ? mapping?.color
    : resolveFieldColor(configResult.config, numericValue, mapping, resolved.min, resolved.max);
  const rawLinks = asArray(configResult.config.links).map(asRecord);
  const links = rawLinks
    .map(link => renderDataLink(link, {
      seriesName: options.ctx.name,
      labels: options.ctx.labels,
      fieldName: options.ctx.name,
      value: options.value,
      numericValue,
      displayText: text,
      time: options.timeRange.to,
      from: options.timeRange.from,
      to: options.timeRange.to,
      variables: options.variables,
      calc: options.calc,
    }))
    .filter((link): link is DataLinkResult => Boolean(link));
  const warnings = [...configResult.warnings];
  if (rawLinks.length && links.length < rawLinks.length) {
    warnings.push('已拒绝不安全的数据链接协议');
  }
  return {
    text,
    numeric: numericValue,
    color,
    mapping: mapping ?? undefined,
    links,
    warnings,
  };
}

function renderDataLink(link: Raw, ctx: {
  seriesName: string;
  labels: Record<string, string>;
  fieldName: string;
  value: unknown;
  numericValue: number | null;
  displayText: string;
  time: number;
  from: number;
  to: number;
  variables?: Record<string, string | string[]>;
  calc?: string;
}): DataLinkResult | null {
  const rawUrl = asString(link.url).trim();
  if (!rawUrl || FORBIDDEN_LINK.test(rawUrl)) return null;
  const replacements: Record<string, string> = {
    __series_name: ctx.seriesName,
    '__series.name': ctx.seriesName,
    '__field.name': ctx.fieldName,
    '__field.displayName': ctx.fieldName,
    '__value.raw': String(ctx.value ?? ''),
    '__value.numeric': ctx.numericValue == null ? '' : String(ctx.numericValue),
    '__value.text': ctx.displayText,
    '__value.time': String(ctx.time),
    '__value.calc': ctx.calc || '',
    '__from': String(ctx.from),
    '__to': String(ctx.to),
    '__url_time_range': `from=${ctx.from}&to=${ctx.to}`,
    '__all_variables': Object.entries(ctx.variables ?? {})
      .map(([k, v]) => `var-${encodeURIComponent(k)}=${encodeURIComponent(Array.isArray(v) ? v.join(',') : v)}`)
      .join('&'),
  };
  let href = rawUrl;
  for (const [key, value] of Object.entries(replacements)) {
    href = href.replaceAll(`\${${key}}`, encodeURIComponent(value));
    href = href.replaceAll(`\${${key}:percentencode}`, encodeURIComponent(value));
    href = href.replaceAll(`\${${key}:raw}`, value);
  }
  for (const [key, value] of Object.entries(ctx.labels)) {
    href = href.replaceAll(`\${__field.labels.${key}}`, encodeURIComponent(value));
    href = href.replaceAll(`\${__field.labels["${key}"]}`, encodeURIComponent(value));
  }
  const dataFields: Record<string, { raw: string; numeric: string; text: string }> = {};
  for (const [key, value] of Object.entries(ctx.labels)) {
    dataFields[key] = { raw: String(value), numeric: '', text: String(value) };
  }
  dataFields.Value = {
    raw: String(ctx.value ?? ''),
    numeric: ctx.numericValue == null ? '' : String(ctx.numericValue),
    text: ctx.displayText,
  };
  dataFields.value = dataFields.Value;
  if (ctx.fieldName) {
    dataFields[ctx.fieldName] = dataFields.Value;
    dataFields[`${ctx.fieldName}.value`] = dataFields.Value;
  }
  for (const [name, field] of Object.entries(dataFields)) {
    for (const key of [name, `"${name}"`]) {
      href = href.replaceAll(`\${__data.fields.${key}}`, encodeURIComponent(field.raw));
      href = href.replaceAll(`\${__data.fields.${key}.raw}`, encodeURIComponent(field.raw));
      href = href.replaceAll(`\${__data.fields.${key}.numeric}`, encodeURIComponent(field.numeric));
      href = href.replaceAll(`\${__data.fields.${key}.text}`, encodeURIComponent(field.text));
    }
  }
  if (!isSafeLink(href)) return null;
  const title = asString(link.title) || href;
  return {
    title,
    href,
    targetBlank: asBool(link.targetBlank),
  };
}

export function isSafeLink(href: string): boolean {
  const value = href.trim();
  if (!value || FORBIDDEN_LINK.test(value)) return false;
  if (value.startsWith('#/') || value.startsWith('/')) return true;
  try {
    const url = new URL(value, window.location.origin);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}

export function applyPanelTransformations(
  series: QuerySeries[],
  transformations: Raw[],
): { series: QuerySeries[]; warnings: string[] } {
  let frames = seriesToDataFrames(series);
  const warnings: string[] = [];
  for (let i = 0; i < transformations.length; i++) {
    const tr = transformations[i];
    const id = asString(tr.id);
    const options = asRecord(tr.options);
    switch (id) {
      case 'organize':
        frames = frames.map(frame => organizeFrame(frame, options));
        break;
      case 'renameByRegex': {
        const regex = asString(options.regex);
        const renamePattern = asString(options.renamePattern);
        if (regex && renamePattern) {
          try {
            const re = new RegExp(regex);
            frames = frames.map(frame => ({
              ...frame,
              name: frame.name && re.test(frame.name) ? frame.name.replace(re, renamePattern) : frame.name,
              fields: frame.fields.map(field => {
                if (field.type === 'time' || field.type === 'number') return field;
                return re.test(field.name)
                  ? { ...field, name: field.name.replace(re, renamePattern) }
                  : field;
              }),
            }));
          } catch {
            warnings.push(`transformations[${i}].renameByRegex 正则非法`);
          }
        }
        break;
      }
      case 'filterFieldsByName': {
        const include = filterPatterns(options.include);
        const exclude = filterPatterns(options.exclude);
        const matches = (pattern: string, value: string) =>
          matchByName(pattern, value) || matchByName(`/${escapeRegex(pattern)}/`, value);
        frames = frames
          .filter(frame => {
            if (exclude.some(pattern => matches(pattern, frame.name))) return false;
            if (!include.length && !exclude.length) return true;
            if (include.length) {
              const hitName = include.some(pattern => matches(pattern, frame.name));
              const hitField = frameLabelFields(frame).some(field =>
                include.some(pattern => matches(pattern, field.name) || matches(pattern, String(field.values[0] ?? ''))));
              if (!hitName && !hitField) return false;
            }
            return true;
          })
          .map(frame => {
            const includesFrameName = include.some(pattern => matches(pattern, frame.name));
            const fields = frame.fields.filter(field => {
              if (field.type === 'time' || field.type === 'number') return true;
              const value = String(field.values[0] ?? '');
              if (exclude.some(pattern => matches(pattern, field.name) || matches(pattern, value))) return false;
              if (!include.length || includesFrameName) return true;
              return include.some(pattern => matches(pattern, field.name) || matches(pattern, value));
            });
            return { ...frame, fields };
          });
        break;
      }
      case 'merge': {
        if (frames.length < 2) break;
        const commonKeys = frameLabelFields(frames[0])
          .map(field => field.name)
          .filter(name => frames.every(frame => frameLabelFields(frame).some(field => field.name === name)));
        if (!commonKeys.length) {
          warnings.push(`transformations[${i}].merge 没有共同 key 字段，已保持原样`);
          break;
        }
        const groups = new Map<string, {
          labels: Record<string, string>;
          points: Map<number, number>;
          refId?: string;
        }>();
        for (const frame of frames) {
          const labels = Object.fromEntries(commonKeys.map(name => [
            name,
            String(frameLabelField(frame, name)?.values[0] ?? ''),
          ]));
          const key = commonKeys.map(name => `${name}=${labels[name]}`).join('\x00');
          const group = groups.get(key) ?? { labels, points: new Map<number, number>(), refId: frame.refId };
          const series = dataFramesToSeries([frame])[0];
          for (const [rawTs, rawVal] of series.points) {
            const ts = Number(rawTs);
            const val = Number(rawVal);
            if (Number.isFinite(ts) && Number.isFinite(val)) group.points.set(ts, val);
          }
          groups.set(key, group);
        }
        frames = [...groups.entries()].map(([key, group]) => {
          const sorted = [...group.points.entries()].sort((a, b) => a[0] - b[0]);
          return {
            name: `${asString(options.name) || 'merged'} ${key.replace(/\x00/g, ',')}`,
            refId: group.refId,
            length: sorted.length,
            fields: [
              { name: 'Time', type: 'time', values: sorted.map(([ts]) => ts) },
              { name: 'Value', type: 'number', values: sorted.map(([, value]) => value) },
              ...Object.entries(group.labels).map(([name, value]) => ({
                name,
                type: 'string' as const,
                values: sorted.map(() => value),
              })),
            ],
          };
        });
        break;
      }
      case 'calculateField': {
        const mode = asString(options.mode) || 'reduceRow';
        const alias = asString(options.alias) || asString(options.name) || 'calculated';
        if (mode === 'cumulative' || mode === 'index' || mode === 'unary' || mode === 'binary') {
          frames = frames.map(frame => {
            const valueField = frameValueField(frame);
            if (!valueField) return frame;
            const nextValues: unknown[] = [];
            let total = 0;
            const operation = asString(options.operation) || asString(options.operator) || 'abs';
            const scalar = Number(options.value ?? options.right ?? 0);
            for (let index = 0; index < valueField.values.length; index++) {
              const numeric = Number(valueField.values[index]);
              if (mode === 'cumulative') {
                if (Number.isFinite(numeric)) total += numeric;
                if (Number.isFinite(numeric)) nextValues.push(total);
              } else if (mode === 'index') {
                nextValues.push(index);
              } else if (mode === 'unary') {
                let result = numeric;
                if (operation === 'abs') result = Math.abs(numeric);
                else if (operation === 'round') result = Math.round(numeric);
                else if (operation === 'ceil') result = Math.ceil(numeric);
                else if (operation === 'floor') result = Math.floor(numeric);
                else if (operation === 'negate') result = -numeric;
                nextValues.push(result);
              } else {
                let result = numeric;
                if (operation === '+') result = numeric + scalar;
                else if (operation === '-') result = numeric - scalar;
                else if (operation === '*') result = numeric * scalar;
                else if (operation === '/') result = scalar === 0 ? Number.NaN : numeric / scalar;
                if (Number.isFinite(result)) nextValues.push(result);
              }
            }
            const timeField = frameTimeField(frame);
            const nextFields = frame.fields.map(field => {
              if (field === valueField) return { ...field, values: nextValues };
              if (field === timeField) {
                const times = field.values.slice(0, nextValues.length);
                return { ...field, values: times };
              }
              if (field.type === 'string') {
                return { ...field, values: field.values.slice(0, nextValues.length) };
              }
              return field;
            });
            return { ...frame, length: nextValues.length, fields: nextFields };
          });
        } else if (mode === 'reduceRow') {
          const reducer = asString(asRecord(options.reduce).reducer) || asString(options.reducer) || 'mean';
          const byTs = new Map<number, number[]>();
          for (const frame of frames) {
            const series = dataFramesToSeries([frame])[0];
            for (const [rawTs, rawVal] of series.points) {
              const ts = Number(rawTs);
              const val = Number(rawVal);
              if (!Number.isFinite(ts) || !Number.isFinite(val)) continue;
              const list = byTs.get(ts) ?? [];
              list.push(val);
              byTs.set(ts, list);
            }
          }
          const points: [number, number][] = [];
          for (const [ts, list] of [...byTs.entries()].sort((a, b) => a[0] - b[0])) {
            const reduced = reducer === 'sum' ? list.reduce((a, b) => a + b, 0)
              : reducer === 'min' ? Math.min(...list)
                : reducer === 'max' ? Math.max(...list)
                  : reducer === 'count' ? list.length
                    : reducer === 'last' ? list[list.length - 1]
                      : reducer === 'first' ? list[0]
                        : list.reduce((a, b) => a + b, 0) / list.length;
            if (Number.isFinite(reduced)) points.push([ts, reduced]);
          }
          frames = [{
            name: alias,
            length: points.length,
            fields: [
              { name: 'Time', type: 'time', values: points.map(([ts]) => ts) },
              { name: 'Value', type: 'number', values: points.map(([, value]) => value) },
            ],
          }];
        } else {
          warnings.push(`transformations[${i}].calculateField mode=${mode} 暂不支持，已保留原序列`);
        }
        break;
      }
      default:
        warnings.push(`未知 transformation「${id || '?'}」已跳过`);
    }
  }
  return { series: dataFramesToSeries(frames), warnings };
}

function frameLabelFields(frame: DataFrame): DataFrameField[] {
  return frame.fields.filter(field => field.type === 'string');
}

function frameLabelField(frame: DataFrame, name: string): DataFrameField | undefined {
  return frame.fields.find(field => field.type === 'string' && field.name === name);
}

function frameTimeField(frame: DataFrame): DataFrameField | undefined {
  return frame.fields.find(field => field.type === 'time');
}

function frameValueField(frame: DataFrame): DataFrameField | undefined {
  return frame.fields.find(field => field.type === 'number');
}

function organizeFrame(frame: DataFrame, options: Raw): DataFrame {
  const indexByName = asRecord(options.indexByName);
  const renameByName = asRecord(options.renameByName);
  const excludeByName = asRecord(options.excludeByName);
  const order = Object.entries(indexByName)
    .filter(([, value]) => Number.isFinite(Number(value)))
    .sort((a, b) => Number(a[1]) - Number(b[1]))
    .map(([key]) => key);
  const reserved = frame.fields.filter(field => field.type !== 'string');
  const labelMap = new Map(frameLabelFields(frame).map(field => [field.name, field]));
  const ordered: DataFrameField[] = [];
  const pushLabel = (key: string) => {
    const field = labelMap.get(key);
    if (!field || excludeByName[key] === true) return;
    const nextName = asString(renameByName[key]) || key;
    ordered.push({ ...field, name: nextName });
    labelMap.delete(key);
  };
  for (const key of order) pushLabel(key);
  for (const key of [...labelMap.keys()]) pushLabel(key);
  return { ...frame, fields: [...reserved.slice(0, 2), ...ordered, ...reserved.slice(2)] };
}

function filterPatterns(value: unknown): string[] {
  const out: string[] = [];
  const visit = (item: unknown) => {
    if (typeof item === 'string') {
      const trimmed = item.trim();
      if (trimmed) out.push(trimmed);
    } else if (Array.isArray(item)) {
      item.forEach(visit);
    } else if (item && typeof item === 'object') {
      const record = item as Raw;
      visit(record.names);
      visit(record.pattern);
    }
  };
  visit(value);
  return out;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function numericRange(values: number[]): { min?: number; max?: number } {
  let min = Infinity;
  let max = -Infinity;
  for (const value of values) {
    if (!Number.isFinite(value)) continue;
    min = Math.min(min, value);
    max = Math.max(max, value);
  }
  return {
    min: min === Infinity ? undefined : min,
    max: max === -Infinity ? undefined : max,
  };
}

function buildRange(values: number[]): { min?: number; max?: number } {
  return numericRange(values);
}

function setPath(root: Raw, path: string[], value: unknown): Raw {
  if (!path.length) return root;
  let cursor = root;
  for (let i = 0; i < path.length - 1; i++) {
    const key = path[i];
    if (!cursor[key] || typeof cursor[key] !== 'object' || Array.isArray(cursor[key])) {
      cursor[key] = {};
    }
    cursor = cursor[key] as Raw;
  }
  const last = path[path.length - 1];
  if (isPlainObject(value) && isPlainObject(cursor[last])) {
    cursor[last] = deepMerge(cursor[last] as Raw, value as Raw);
  } else {
    cursor[last] = value;
  }
  return root;
}

export function deepMerge(base: Raw, patch: Raw): Raw {
  const out = deepClone(base);
  for (const [key, value] of Object.entries(patch)) {
    if (isPlainObject(value) && isPlainObject(out[key])) {
      out[key] = deepMerge(out[key] as Raw, value as Raw);
    } else {
      out[key] = deepClone(value);
    }
  }
  return out;
}

function deepClone<T>(value: T): T {
  if (value == null || typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map(item => deepClone(item)) as T;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    out[key] = deepClone(item);
  }
  return out as T;
}

function isPlainObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
function asRecord(value: unknown): Raw {
  return isPlainObject(value) ? value as Raw : {};
}
function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
function asString(value: unknown): string {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : '';
}
function asNumber(value: unknown, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}
function asBool(value: unknown): boolean {
  return value === true;
}
function hasOwn(obj: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(obj, key);
}
function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

