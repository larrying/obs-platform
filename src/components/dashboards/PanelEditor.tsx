import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  Braces,
  ChevronDown,
  ChevronRight,
  Copy,
  Eye,
  EyeOff,
  FileSearch,
  Plus,
  RotateCcw,
  Save,
  Trash2,
} from 'lucide-react';
import type { DashboardPanelResult } from '../../data/dashboardsApi';
import { DashboardPanelCard } from './PanelRenderer';
import {
  asArray,
  asNumber,
  asRecord,
  asString,
  type DashboardPanel,
  type Raw,
} from './model';
import {
  formatFieldValue,
  resolveFieldConfig,
  valueMappings,
} from './fieldConfig';

const ALLOWED_TRANSFORMATIONS = [
  'organize', 'renameByRegex', 'filterFieldsByName', 'merge', 'calculateField',
] as const;
const VISUALIZATIONS = [
  ['timeseries', 'Time series'],
  ['stat', 'Stat'],
  ['table', 'Table'],
  ['gauge', 'Gauge'],
  ['bargauge', 'Bar gauge'],
  ['piechart', 'Pie chart'],
  ['barchart', 'Bar chart'],
  ['histogram', 'Histogram'],
  ['heatmap', 'Heatmap'],
  ['text', 'Text'],
] as const;

export function PanelEditor({
  panel,
  result,
  loading,
  slow,
  range,
  variables,
  parentIsRelative,
  onChange,
  onClose,
  onDiscard,
  onInspect,
}: {
  panel: DashboardPanel;
  result?: DashboardPanelResult;
  loading: boolean;
  slow: boolean;
  range: { from: number; to: number };
  variables?: Record<string, string | string[]>;
  parentIsRelative: boolean;
  onChange: (patch: Raw) => void;
  onClose: () => void;
  onDiscard: () => void;
  onInspect: () => void;
}) {
  const [sidebarWidth, setSidebarWidth] = useState(306);
  const [optionsWidth, setOptionsWidth] = useState(316);
  const [vizRatio, setVizRatio] = useState(0.45);
  const [stacked, setStacked] = useState(true);
  const [optionsTab, setOptionsTab] = useState<'defaults' | 'overrides'>('defaults');
  const centerRef = useRef<HTMLDivElement>(null);

  const targets = asArray(panel.raw.targets).map(asRecord);
  const transformations = asArray(panel.raw.transformations).map(asRecord);
  const options = asRecord(panel.raw.options);
  const fieldConfig = asRecord(panel.raw.fieldConfig);
  const defaults = asRecord(fieldConfig.defaults);
  const overrides = asArray(fieldConfig.overrides).map(asRecord);
  const effectiveStep = result?.meta.effectiveStepMs;

  const setDefaults = (patch: Raw) => {
    onChange({
      fieldConfig: {
        ...fieldConfig,
        defaults: { ...defaults, ...patch },
        overrides,
      },
    });
  };
  const setOptions = (patch: Raw) => onChange({ options: { ...options, ...patch } });
  const setTargets = (next: Raw[]) => onChange({ targets: next });
  const setTransformations = (next: Raw[]) => onChange({ transformations: next });
  const setOverrides = (next: Raw[]) => onChange({
    fieldConfig: { ...fieldConfig, defaults, overrides: next },
  });

  const addQuery = () => {
    const next = nextRefId(targets, false);
    setTargets([...targets, {
      refId: next,
      datasource: { type: 'prometheus', uid: 'prometheus' },
      expr: '',
      editorMode: 'builder',
      range: true,
      legendFormat: '',
    }]);
  };

  const addExpression = () => {
    const next = nextRefId(targets, true);
    setTargets([...targets, {
      refId: next,
      datasource: { type: '__expr__', uid: '__expr__' },
      type: 'math',
      expression: '$A',
      expr: '',
    }]);
  };

  const addTransformation = () => {
    setTransformations([...transformations, { id: 'organize', options: {} }]);
  };

  const startResize = (event: React.PointerEvent<HTMLButtonElement>, side: 'left' | 'right') => {
    event.preventDefault();
    const startX = event.clientX;
    const start = side === 'left' ? sidebarWidth : optionsWidth;
    const move = (ev: PointerEvent) => {
      const delta = ev.clientX - startX;
      if (side === 'left') setSidebarWidth(clamp(start + delta, 220, 430));
      else setOptionsWidth(clamp(start - delta, 250, 430));
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
  };

  const startVizResize = (event: React.PointerEvent<HTMLButtonElement>) => {
    event.preventDefault();
    const box = centerRef.current?.getBoundingClientRect();
    if (!box) return;
    const move = (ev: PointerEvent) => {
      const ratio = (ev.clientY - box.top) / Math.max(1, box.height - 32);
      setVizRatio(clamp(ratio, 0.25, 0.72));
    };
    const end = () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', end);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', end);
  };

  const dataRows = useMemo(() => asArray(result?.series).map(asRecord), [result]);

  return (
    <div className="panel-editor-shell" data-testid="panel-editor">
      <style>{`
        .panel-editor-shell { --pe-left:${sidebarWidth}px; --pe-right:${optionsWidth}px; --pe-viz:${vizRatio}; }
      `}</style>
      <header className="panel-editor-topbar">
        <button type="button" className="btn btn-ghost" onClick={onClose} data-testid="panel-editor-back">
          <ArrowLeft size={14} /> 返回 Dashboard
        </button>
        <div className="panel-editor-title">
          <span>Panel Editor</span>
          <strong>{panel.title || 'Untitled panel'}</strong>
        </div>
        <span className="panel-editor-path mono">{panel.pathId}</span>
        <span className="spacer" />
        <button type="button" className="btn btn-ghost" onClick={onDiscard}>
          <RotateCcw size={14} /> Discard panel changes
        </button>
        <button type="button" className="btn" onClick={onInspect}>
          <FileSearch size={14} /> Inspect queries
        </button>
        <button type="button" className="btn btn-primary" onClick={onClose}>
          <Save size={14} /> 完成（保留到 Dashboard）
        </button>
      </header>

      <div className="panel-editor-grid">
        <aside className="panel-editor-queries" aria-label="查询与转换">
          <div className="panel-editor-side-head">
            <strong>Queries / Expressions / Transformations</strong>
            <button
              type="button"
              title={stacked ? '切换为堆叠视图' : '切换为紧凑视图'}
              onClick={() => setStacked(v => !v)}
            >
              {stacked ? 'Stacked' : 'Compact'}
            </button>
          </div>
          <div className="panel-editor-side-scroll">
            {targets.map((target, index) => (
              <QueryCard
                key={`${asString(target.refId)}-${index}`}
                target={target}
                index={index}
                onChange={(next) => {
                  const copy = [...targets];
                  copy[index] = next;
                  setTargets(copy);
                }}
                onCopy={() => {
                  const copy = [...targets];
                  copy.splice(index + 1, 0, {
                    ...target,
                    refId: nextRefId(targets, asRecord(target.datasource).type === '__expr__'),
                  });
                  setTargets(copy);
                }}
                onDelete={() => setTargets(targets.filter((_, i) => i !== index))}
              />
            ))}
            <div className="panel-editor-add-row">
              <button type="button" onClick={addQuery}><Plus size={12} /> Query</button>
              <button type="button" onClick={addExpression}><Braces size={12} /> Expression</button>
            </div>

            {transformations.map((transformation, index) => (
              <TransformationCard
                key={`${asString(transformation.id)}-${index}`}
                transformation={transformation}
                onChange={(next) => {
                  const copy = [...transformations];
                  copy[index] = next;
                  setTransformations(copy);
                }}
                onDelete={() => setTransformations(transformations.filter((_, i) => i !== index))}
              />
            ))}
            <button type="button" className="panel-editor-add-transformation" onClick={addTransformation}>
              <Plus size={12} /> Add transformation
            </button>
          </div>
        </aside>
        <button
          type="button"
          className="panel-editor-splitter left"
          aria-label="调整查询栏宽度"
          onPointerDown={e => startResize(e, 'left')}
        />

        <main className="panel-editor-center" ref={centerRef}>
          <div className="panel-query-options">
            <span>Max data points</span>
            <input
              type="number"
              min={50}
              max={2000}
              value={asNumber(panel.raw.maxDataPoints, 500)}
              onChange={e => onChange({ maxDataPoints: clamp(Number(e.target.value), 50, 2000) })}
              aria-label="Max data points"
            />
            <span>Min interval</span>
            <input
              value={asString(panel.raw.interval)}
              onChange={e => onChange({ interval: e.target.value })}
              placeholder="15s"
              aria-label="Min interval"
            />
            <span>Interval</span>
            <code>{effectiveStep ? `${Math.round(effectiveStep / 1000)}s` : '—'}</code>
            <span>Relative time</span>
            <input
              value={asString(asRecord(panel.raw.timeFrom))}
              onChange={e => onChange({ timeFrom: e.target.value || undefined })}
              placeholder="1h"
              aria-label="Relative time"
            />
            <span>Time shift</span>
            <input
              value={asString(panel.raw.timeShift)}
              onChange={e => onChange({ timeShift: e.target.value || undefined })}
              placeholder="-1d"
              aria-label="Time shift"
            />
          </div>
          <div
            className="panel-editor-viz"
            style={{ height: `${vizRatio * 100}%` }}
          >
            <div className="panel-editor-preview-label">
              <span>Preview</span>
              {result?.meta ? <small>{result.meta.seriesReturned} series · {result.meta.durationMs} ms</small> : null}
            </div>
            <div className="panel-editor-preview-body">
              <DashboardPanelCard
                panel={panel}
                result={result}
                loading={loading}
                slow={slow}
                timeRange={range}
                variables={variables}
                actions={{ parentIsRelative }}
              />
            </div>
          </div>
          <button
            type="button"
            className="panel-editor-vsplit"
            aria-label="调整预览与数据区高度"
            onPointerDown={startVizResize}
          />
          <div className="panel-editor-data" style={{ height: `${(1 - vizRatio) * 100}%` }}>
            <header>
              <strong>Data</strong>
              <span>{dataRows.length} rows</span>
              <span className="spacer" />
              <button type="button" onClick={onInspect}><FileSearch size={12} /> Inspect</button>
            </header>
            <div className="panel-editor-data-scroll">
              {dataRows.length ? (
                <table className="tbl panel-editor-table">
                  <thead>
                    <tr><th>Series</th><th>Labels</th><th className="num">Last</th><th className="num">Raw</th></tr>
                  </thead>
                  <tbody>
                    {dataRows.map((row, index) => {
                      const points = asArray(row.points);
                      const last = points.length ? Number(asArray(points[points.length - 1])[1]) : null;
                      const labels = asRecord(row.labels);
                      const display = resolveFieldConfig(fieldConfig, {
                        name: asString(row.name) || `series ${index + 1}`,
                        labels: Object.fromEntries(Object.entries(labels).map(([k, v]) => [k, asString(v)])),
                        refId: asString(row.refId),
                        frameIndex: 0,
                        seriesIndex: index,
                        panelType: panel.type,
                      }).config;
                      const mapped = valueMappings(display, last);
                      return (
                        <tr key={`${asString(row.name)}-${index}`}>
                          <td title={asString(row.name)}>{asString(row.name) || `series ${index + 1}`}</td>
                          <td className="mono">{Object.entries(labels).map(([k, v]) => `${k}=${asString(v)}`).join(', ') || '—'}</td>
                          <td className="num">{last == null ? '—' : formatFieldValue(last, display, mapped)}</td>
                          <td className="num mono">{last == null ? '—' : String(last)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              ) : (
                <div className="panel-editor-data-empty">
                  {loading ? '查询中…' : '运行查询后，规范化数据和 fieldConfig 后结果会显示在这里。'}
                </div>
              )}
            </div>
          </div>
        </main>

        <button
          type="button"
          className="panel-editor-splitter right"
          aria-label="调整选项栏宽度"
          onPointerDown={e => startResize(e, 'right')}
        />
        <aside className="panel-editor-options" aria-label="可视化与字段选项">
          <div className="panel-editor-options-scroll">
            <section>
              <h3>Visualization</h3>
              <select
                className="panel-visualization-select"
                value={panel.type}
                onChange={e => onChange({ type: e.target.value })}
              >
                {VISUALIZATIONS.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </section>

            <section>
              <h3>Panel options</h3>
              <ConfigInput
                label="Title"
                value={asString(panel.raw.title)}
                onChange={value => onChange({ title: value })}
              />
              <ConfigInput
                label="Description"
                value={asString(panel.raw.description)}
                onChange={value => onChange({ description: value })}
              />
              <label className="pe-check">
                <input
                  type="checkbox"
                  checked={asBool(asRecord(options.legend).showLegend, true)}
                  onChange={e => setOptions({ legend: { ...asRecord(options.legend), showLegend: e.target.checked } })}
                />
                Show legend
              </label>
              <ConfigSelect
                label="Draw style"
                value={asString(asRecord(defaults.custom).drawStyle) || 'line'}
                options={[['line', 'Line'], ['area', 'Area'], ['bars', 'Bars']]}
                onChange={value => setDefaults({ custom: { ...asRecord(defaults.custom), drawStyle: value } })}
              />
            </section>

            <section>
              <div className="pe-tabs">
                <button type="button" className={optionsTab === 'defaults' ? 'on' : ''} onClick={() => setOptionsTab('defaults')}>
                  Defaults
                </button>
                <button type="button" className={optionsTab === 'overrides' ? 'on' : ''} onClick={() => setOptionsTab('overrides')}>
                  Overrides <span>{overrides.length}</span>
                </button>
              </div>
              {optionsTab === 'defaults' ? (
                <DefaultsEditor
                  defaults={defaults}
                  onPatch={setDefaults}
                />
              ) : (
                <OverridesEditor
                  overrides={overrides}
                  onChange={setOverrides}
                />
              )}
            </section>
          </div>
        </aside>
      </div>
    </div>
  );
}

function QueryCard({
  target,
  index,
  onChange,
  onCopy,
  onDelete,
}: {
  target: Raw;
  index: number;
  onChange: (next: Raw) => void;
  onCopy: () => void;
  onDelete: () => void;
}) {
  const [open, setOpen] = useState(true);
  const ds = asRecord(target.datasource);
  const expression = asString(ds.type) === '__expr__' || asString(target.type) === 'math';
  return (
    <article className="pe-query-card">
      <header>
        <button type="button" className="pe-collapse" onClick={() => setOpen(v => !v)} aria-label={open ? '折叠查询' : '展开查询'}>
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
        </button>
        <span className="pe-ref">{asString(target.refId) || String.fromCharCode(65 + index)}</span>
        <span>{expression ? 'Expression' : 'Prometheus'}</span>
        <span className="spacer" />
        <button type="button" title={asBool(target.hide) ? '显示查询' : '隐藏查询'} onClick={() => onChange({ ...target, hide: !asBool(target.hide) })}>
          {asBool(target.hide) ? <EyeOff size={12} /> : <Eye size={12} />}
        </button>
        <button type="button" title="复制查询" onClick={onCopy}><Copy size={12} /></button>
        <button type="button" title="删除查询" onClick={onDelete}><Trash2 size={12} /></button>
      </header>
      {open ? (
        expression ? (
          <div className="pe-query-body">
            <textarea
              value={asString(target.expression)}
              onChange={e => onChange({ ...target, type: 'math', expression: e.target.value })}
              spellCheck={false}
              aria-label={`${asString(target.refId)} Math expression`}
              placeholder="$A / $B * 100"
            />
          </div>
        ) : (
          <div className="pe-query-body">
            <textarea
              value={asString(target.expr)}
              onChange={e => onChange({ ...target, expr: e.target.value, editorMode: 'code' })}
              spellCheck={false}
              aria-label={`${asString(target.refId)} PromQL`}
              placeholder="rate(http_requests_total[5m])"
            />
            <div className="pe-query-row">
              <label>Legend <input value={asString(target.legendFormat)} onChange={e => onChange({ ...target, legendFormat: e.target.value })} placeholder="{{service}}" /></label>
              <label>Min step <input value={asString(target.interval)} onChange={e => onChange({ ...target, interval: e.target.value })} placeholder="15s" /></label>
              <button type="button" className={`pe-enable ${asBool(target.disabled) ? '' : 'on'}`} onClick={() => onChange({ ...target, disabled: !asBool(target.disabled) })}>
                {asBool(target.disabled) ? 'Disabled' : 'Enabled'}
              </button>
            </div>
          </div>
        )
      ) : null}
    </article>
  );
}

function TransformationCard({
  transformation,
  onChange,
  onDelete,
}: {
  transformation: Raw;
  onChange: (next: Raw) => void;
  onDelete: () => void;
}) {
  const [draft, setDraft] = useState(() => JSON.stringify(asRecord(transformation.options), null, 2));
  const [error, setError] = useState('');
  useEffect(() => {
    setDraft(JSON.stringify(asRecord(transformation.options), null, 2));
  }, [transformation]);
  return (
    <article className="pe-transformation-card">
      <header>
        <select value={asString(transformation.id)} onChange={e => onChange({ ...transformation, id: e.target.value })}>
          {ALLOWED_TRANSFORMATIONS.map(id => <option value={id} key={id}>{id}</option>)}
        </select>
        <span className="spacer" />
        <button type="button" onClick={onDelete} title="删除转换"><Trash2 size={12} /></button>
      </header>
      <textarea
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => {
          try {
            const parsed = JSON.parse(draft) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('options 必须是对象');
            setError('');
            onChange({ ...transformation, options: parsed });
          } catch (err) {
            setError('JSON 非法：' + (err instanceof Error ? err.message : String(err)));
          }
        }}
        spellCheck={false}
        aria-label="Transformation options JSON"
      />
      {error ? <div className="pe-error">{error}</div> : null}
    </article>
  );
}

function DefaultsEditor({
  defaults,
  onPatch,
}: {
  defaults: Raw;
  onPatch: (patch: Raw) => void;
}) {
  const thresholds = asRecord(defaults.thresholds);
  const steps = asArray(thresholds.steps).map(asRecord);
  const mappings = asArray(defaults.mappings).map(asRecord);
  const links = asArray(defaults.links).map(asRecord);
  return (
    <div className="pe-defaults">
      <ConfigInput label="Unit" value={asString(defaults.unit)} onChange={value => onPatch({ unit: value })} placeholder="percent / reqps / bytes" />
      <ConfigInput label="Decimals" value={defaults.decimals == null ? '' : String(defaults.decimals)} onChange={value => onPatch({ decimals: value === '' ? null : clamp(Number(value), 0, 8) })} />
      <div className="pe-grid2">
        <ConfigInput label="Min" value={defaults.min == null ? '' : String(defaults.min)} onChange={value => onPatch({ min: value === '' ? null : Number(value) })} />
        <ConfigInput label="Max" value={defaults.max == null ? '' : String(defaults.max)} onChange={value => onPatch({ max: value === '' ? null : Number(value) })} />
      </div>
      <ConfigInput label="No value" value={asString(defaults.noValue)} onChange={value => onPatch({ noValue: value })} />

      <h4>Thresholds</h4>
      <ConfigSelect
        label="Mode"
        value={asString(thresholds.mode) || 'absolute'}
        options={[['absolute', 'Absolute'], ['percentage', 'Percentage']]}
        onChange={value => onPatch({ thresholds: { ...thresholds, mode: value, steps } })}
      />
      <div className="pe-thresholds">
        {steps.map((step, index) => (
          <div key={index}>
            <input
              type="color"
              value={normalizeColor(asString(step.color))}
              onChange={e => {
                const next = [...steps];
                next[index] = { ...step, color: e.target.value };
                onPatch({ thresholds: { ...thresholds, steps: next } });
              }}
              aria-label={`阈值 ${index + 1} 颜色`}
            />
            <input
              type="number"
              value={step.value == null ? '' : String(step.value)}
              placeholder={index === 0 ? 'Base' : 'Value'}
              onChange={e => {
                const next = [...steps];
                next[index] = { ...step, value: e.target.value === '' ? null : Number(e.target.value) };
                onPatch({ thresholds: { ...thresholds, steps: next } });
              }}
            />
            {index > 0 ? (
              <button type="button" onClick={() => onPatch({ thresholds: { ...thresholds, steps: steps.filter((_, i) => i !== index) } })}>
                <Trash2 size={11} />
              </button>
            ) : null}
          </div>
        ))}
        <button type="button" className="pe-add-small" onClick={() => {
          const next = [...steps, { color: '#f2495c', value: steps.length ? Number(steps[steps.length - 1].value ?? 0) + 10 : 1 }];
          onPatch({ thresholds: { ...thresholds, steps: next } });
        }}><Plus size={11} /> 阈值</button>
      </div>

      <h4>Value mappings</h4>
      {mappings.map((mapping, index) => (
        <JsonOptionCard
          key={index}
          title={`Mapping ${index + 1} · ${asString(mapping.type) || 'value'}`}
          value={mapping}
          onChange={next => {
            const copy = [...mappings];
            copy[index] = next;
            onPatch({ mappings: copy });
          }}
          onDelete={() => onPatch({ mappings: mappings.filter((_, i) => i !== index) })}
        />
      ))}
      <button type="button" className="pe-add-small" onClick={() => onPatch({
        mappings: [...mappings, { type: 'value', options: { '0': { text: 'OK', color: 'green' } } }],
      })}><Plus size={11} /> Mapping</button>

      <h4>Data links</h4>
      {links.map((link, index) => (
        <div className="pe-link-card" key={index}>
          <input
            value={asString(link.title)}
            onChange={e => {
              const copy = [...links];
              copy[index] = { ...link, title: e.target.value };
              onPatch({ links: copy });
            }}
            placeholder="Title"
          />
          <input
            value={asString(link.url)}
            onChange={e => {
              const copy = [...links];
              copy[index] = { ...link, url: e.target.value };
              onPatch({ links: copy });
            }}
            placeholder="https://example.com?value=${__value.raw}"
          />
          <button type="button" onClick={() => onPatch({ links: links.filter((_, i) => i !== index) })}>
            <Trash2 size={11} />
          </button>
        </div>
      ))}
      <button type="button" className="pe-add-small" onClick={() => onPatch({
        links: [...links, { title: 'Open', url: 'https://example.com?value=${__value.raw}', targetBlank: true }],
      })}><Plus size={11} /> Data link</button>
    </div>
  );
}

function OverridesEditor({
  overrides,
  onChange,
}: {
  overrides: Raw[];
  onChange: (next: Raw[]) => void;
}) {
  return (
    <div className="pe-overrides">
      {overrides.map((rule, index) => {
        const matcher = asRecord(rule.matcher);
        const properties = asArray(rule.properties).map(asRecord);
        return (
          <article className="pe-override-card" key={index}>
            <header>
              <strong>Override {index + 1}</strong>
              <span className="spacer" />
              <button type="button" onClick={() => onChange(overrides.filter((_, i) => i !== index))}><Trash2 size={12} /></button>
            </header>
            <div className="pe-grid2">
              <ConfigSelect
                label="Matcher"
                value={asString(matcher.id) || 'byName'}
                options={[['byName', 'By name'], ['byRegexp', 'By regex'], ['byFrameRefID', 'By refId'], ['byNames', 'By names']]}
                onChange={value => {
                  const copy = [...overrides];
                  copy[index] = { ...rule, matcher: { id: value, options: value === 'byName' ? '.*' : '' } };
                  onChange(copy);
                }}
              />
              <ConfigInput
                label="Options"
                value={typeof matcher.options === 'string' ? matcher.options : JSON.stringify(matcher.options ?? '')}
                onChange={value => {
                  const copy = [...overrides];
                  copy[index] = { ...rule, matcher: { ...matcher, options: value } };
                  onChange(copy);
                }}
              />
            </div>
            {properties.map((property, propIndex) => (
              <div className="pe-property-row" key={propIndex}>
                <select
                  value={asString(property.id)}
                  onChange={e => {
                    const next = [...properties];
                    next[propIndex] = { ...property, id: e.target.value };
                    const copy = [...overrides];
                    copy[index] = { ...rule, properties: next };
                    onChange(copy);
                  }}
                >
                  {['unit', 'decimals', 'min', 'max', 'noValue', 'color', 'thresholds', 'mappings', 'links', 'displayName'].map(id => (
                    <option value={id} key={id}>{id}</option>
                  ))}
                </select>
                <input
                  value={typeof property.value === 'string' ? property.value : JSON.stringify(property.value ?? '')}
                  onChange={e => {
                    const next = [...properties];
                    next[propIndex] = { ...property, value: parseLoose(e.target.value) };
                    const copy = [...overrides];
                    copy[index] = { ...rule, properties: next };
                    onChange(copy);
                  }}
                  placeholder="值或 JSON"
                />
                <button type="button" onClick={() => {
                  const copy = [...overrides];
                  copy[index] = { ...rule, properties: properties.filter((_, i) => i !== propIndex) };
                  onChange(copy);
                }}><Trash2 size={11} /></button>
              </div>
            ))}
            <button type="button" className="pe-add-small" onClick={() => {
              const copy = [...overrides];
              copy[index] = { ...rule, properties: [...properties, { id: 'unit', value: '' }] };
              onChange(copy);
            }}><Plus size={11} /> Property</button>
          </article>
        );
      })}
      <button type="button" className="pe-add-small" onClick={() => onChange([
        ...overrides,
        { matcher: { id: 'byName', options: '.*' }, properties: [] },
      ])}><Plus size={12} /> Add override</button>
    </div>
  );
}

function JsonOptionCard({
  title,
  value,
  onChange,
  onDelete,
}: {
  title: string;
  value: Raw;
  onChange: (next: Raw) => void;
  onDelete: () => void;
}) {
  const [draft, setDraft] = useState(() => JSON.stringify(value, null, 2));
  const [error, setError] = useState('');
  useEffect(() => setDraft(JSON.stringify(value, null, 2)), [value]);
  return (
    <div className="pe-json-card">
      <header>
        <span>{title}</span>
        <span className="spacer" />
        <button type="button" onClick={onDelete}><Trash2 size={11} /></button>
      </header>
      <textarea
        value={draft}
        onChange={e => setDraft(e.target.value)}
        onBlur={() => {
          try {
            const parsed = JSON.parse(draft) as unknown;
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('必须是对象');
            setError('');
            onChange(parsed as Raw);
          } catch (err) {
            setError(err instanceof Error ? err.message : String(err));
          }
        }}
        spellCheck={false}
      />
      {error ? <div className="pe-error">{error}</div> : null}
    </div>
  );
}

function ConfigInput({
  label,
  value,
  onChange,
  placeholder,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
}) {
  return (
    <label className="pe-field">
      <span>{label}</span>
      <input value={value} onChange={e => onChange(e.target.value)} placeholder={placeholder} />
    </label>
  );
}

function ConfigSelect({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: string;
  options: Array<readonly [string, string]>;
  onChange: (value: string) => void;
}) {
  return (
    <label className="pe-field">
      <span>{label}</span>
      <select value={value} onChange={e => onChange(e.target.value)}>
        {options.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
      </select>
    </label>
  );
}

function nextRefId(targets: Raw[], expression: boolean): string {
  const used = new Set(targets.map(item => asString(item.refId)));
  if (expression) {
    for (let i = 1; i <= 99; i++) if (!used.has(`F${i}`)) return `F${i}`;
    return `F${targets.length + 1}`;
  }
  for (let i = 0; i < 26; i++) {
    const ref = String.fromCharCode(65 + i);
    if (!used.has(ref)) return ref;
  }
  return `Q${targets.length + 1}`;
}

function parseLoose(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  if (trimmed !== '' && Number.isFinite(Number(trimmed))) return Number(trimmed);
  if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
    try { return JSON.parse(trimmed); } catch { return value; }
  }
  return value;
}

function normalizeColor(value: string): string {
  if (/^#[0-9a-f]{6}$/i.test(value)) return value;
  const colors: Record<string, string> = {
    green: '#40c565', red: '#ec354b', yellow: '#f99d00', orange: '#f99d00', blue: '#006cc2',
  };
  return colors[value] ?? '#5794f2';
}

function asBool(value: unknown, fallback = false): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

