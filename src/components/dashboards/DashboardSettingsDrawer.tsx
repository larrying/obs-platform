import { useState } from 'react';
import { Plus, Settings2, Trash2, X } from 'lucide-react';
import {
  asArray,
  asBool,
  asNumber,
  asRecord,
  asString,
  readVariables,
  variableDependencyInfo,
  variableUsageInfo,
  type Raw,
} from './model';

const VARIABLE_TYPES = ['query', 'custom', 'constant', 'textbox', 'interval'] as const;

export function DashboardSettingsDrawer({
  doc,
  initialTab,
  onChange,
  onClose,
}: {
  doc: Raw;
  initialTab: 'general' | 'variables';
  onChange: (next: Raw) => void;
  onClose: () => void;
}) {
  const [tab, setTab] = useState<'general' | 'variables'>(initialTab);
  const templating = asRecord(doc.templating);
  const variables = asArray(templating.list).map(asRecord);
  const variableModels = readVariables(doc);
  const dependencyInfo = variableDependencyInfo(variableModels);
  const usageInfo = variableUsageInfo(doc, variableModels);
  const variableWarnings = [
    ...dependencyInfo.warnings,
    ...usageInfo.unknown
      .filter(item => !dependencyInfo.unknown.some(unknown =>
        unknown.name === item.name && `variable:${unknown.variable}` === item.source))
      .map(item => `${item.source} 引用了未定义变量 ${item.name}`),
  ];

  const patch = (value: Raw) => onChange({ ...doc, ...value });
  const patchTemplating = (list: Raw[]) => patch({ templating: { ...templating, list } });
  const updateVariable = (index: number, value: Raw) => {
    const next = [...variables];
    next[index] = value;
    patchTemplating(next);
  };
  const removeVariable = (index: number) => patchTemplating(variables.filter((_, i) => i !== index));
  const addVariable = (type: typeof VARIABLE_TYPES[number] = 'custom') => {
    let index = variables.length + 1;
    let name = `var${index}`;
    while (variables.some(item => asString(item.name) === name)) {
      index++;
      name = `var${index}`;
    }
    patchTemplating([...variables, {
      name,
      type,
      label: name,
      query: type === 'custom' ? 'one,two' : type === 'interval' ? '1m,5m,1h' : '',
      multi: false,
      includeAll: type !== 'constant' && type !== 'textbox',
      allValue: '',
      defaultToAll: false,
      hide: 0,
      refresh: type === 'query' ? 1 : type === 'interval' ? 2 : 0,
      regex: '',
      options: [],
      current: {},
    }]);
  };

  return (
    <div className="dash-settings-layer" role="dialog" aria-modal="true" aria-label="Dashboard settings">
      <button type="button" className="dash-settings-mask" onClick={onClose} aria-label="关闭设置" />
      <aside className="dash-settings-drawer" data-testid="dashboard-settings">
        <header>
          <Settings2 size={16} />
          <strong>Dashboard settings</strong>
          <button type="button" className="explore-icon-btn" onClick={onClose} aria-label="关闭"><X size={16} /></button>
        </header>
        <nav>
          <button type="button" className={tab === 'general' ? 'on' : ''} onClick={() => setTab('general')}>General</button>
          <button type="button" className={tab === 'variables' ? 'on' : ''} onClick={() => setTab('variables')}>
            Variables <span>{variables.length}</span>
          </button>
        </nav>
        <div className="dash-settings-body">
          {tab === 'general' ? (
            <GeneralSettings doc={doc} onPatch={patch} />
          ) : (
            <div className="dash-settings-variables">
              {variableWarnings.length || usageInfo.unused.length ? (
                <section className="dash-variable-checks" aria-label="变量依赖与使用检查">
                  {variableWarnings.map(warning => (
                    <div className="dash-variable-warning" key={warning}>{warning}</div>
                  ))}
                  {usageInfo.unused.length ? (
                    <div className="dash-variable-unused">
                      未被面板、链接或变量查询使用：{usageInfo.unused.join('、')}
                    </div>
                  ) : null}
                </section>
              ) : null}
              {variables.map((variable, index) => (
                <VariableEditor
                  key={`${asString(variable.name)}-${index}`}
                  variable={variable}
                  usage={usageInfo.usages[asString(variable.name)] ?? []}
                  dependsOn={dependencyInfo.dependsOn[asString(variable.name)] ?? []}
                  onChange={next => updateVariable(index, next)}
                  onDelete={() => removeVariable(index)}
                />
              ))}
              <div className="dash-settings-add">
                {VARIABLE_TYPES.map(type => (
                  <button type="button" key={type} onClick={() => addVariable(type)}>
                    <Plus size={12} /> {type}
                  </button>
                ))}
              </div>
            </div>
          )}
        </div>
        <footer>
          修改直接进入 Dashboard 工作副本，关闭后仍需保存 Dashboard。
        </footer>
      </aside>
    </div>
  );
}

function GeneralSettings({ doc, onPatch }: { doc: Raw; onPatch: (patch: Raw) => void }) {
  const timepicker = asRecord(doc.timepicker);
  const links = asArray(doc.links).map(asRecord);
  const patchLinks = (next: Raw[]) => onPatch({ links: next });
  const updateLink = (index: number, patch: Raw) => {
    const next = [...links];
    next[index] = { ...next[index], ...patch };
    patchLinks(next);
  };
  return (
    <div className="dash-settings-general">
      <label>
        <span>Title</span>
        <input value={asString(doc.title)} onChange={e => onPatch({ title: e.target.value })} />
      </label>
      <label>
        <span>Description</span>
        <textarea value={asString(doc.description)} onChange={e => onPatch({ description: e.target.value })} />
      </label>
      <label>
        <span>Tags</span>
        <input
          value={asArray(doc.tags).map(asString).join(', ')}
          onChange={e => onPatch({ tags: e.target.value.split(',').map(v => v.trim()).filter(Boolean) })}
        />
      </label>
      <div className="dash-settings-grid">
        <label>
          <span>Timezone</span>
          <input value={asString(doc.timezone) || 'browser'} onChange={e => onPatch({ timezone: e.target.value })} />
        </label>
        <label>
          <span>Week start</span>
          <select value={asString(doc.weekStart) || 'monday'} onChange={e => onPatch({ weekStart: e.target.value })}>
            {['monday', 'sunday', 'saturday'].map(day => <option value={day} key={day}>{day}</option>)}
          </select>
        </label>
        <label>
          <span>Fiscal year start month</span>
          <input
            type="number"
            min={0}
            max={11}
            value={asNumber(doc.fiscalYearStartMonth, 0)}
            onChange={e => onPatch({ fiscalYearStartMonth: clamp(Number(e.target.value), 0, 11) })}
          />
        </label>
        <label>
          <span>Refresh interval</span>
          <select value={asString(doc.refresh)} onChange={e => onPatch({ refresh: e.target.value })}>
            <option value="">Off</option>
            <option value="10s">10s</option>
            <option value="30s">30s</option>
            <option value="1m">1m</option>
            <option value="5m">5m</option>
            <option value="15m">15m</option>
          </select>
        </label>
      </div>
      <fieldset>
        <legend>Time picker</legend>
        <label className="dash-save-check">
          <input
            type="checkbox"
            checked={asBool(timepicker.hidden, false)}
            onChange={e => onPatch({ timepicker: { ...timepicker, hidden: e.target.checked } })}
          />
          隐藏顶栏时间选择器
        </label>
        <label>
          <span>Refresh intervals</span>
          <input
            value={asArray(timepicker.refresh_intervals).map(asString).join(', ')}
            disabled
            title="使用平台标准刷新选项"
          />
        </label>
      </fieldset>

      <fieldset className="dash-settings-links" data-testid="dashboard-links-editor">
        <legend>Dashboard links</legend>
        {links.map((link, index) => (
          <div className="dash-link-editor" key={index}>
            <input
              value={asString(link.title)}
              onChange={e => updateLink(index, { title: e.target.value })}
              placeholder="Link title"
              aria-label={`Link ${index + 1} title`}
            />
            <select
              value={asString(link.type) || 'link'}
              onChange={e => updateLink(index, { type: e.target.value })}
              aria-label={`Link ${index + 1} type`}
            >
              <option value="link">Link</option>
              <option value="dashboards">Dashboards</option>
            </select>
            <input
              value={asString(link.url)}
              onChange={e => updateLink(index, { url: e.target.value })}
              placeholder="https://example.com?var=${cluster}"
              aria-label={`Link ${index + 1} url`}
              disabled={(asString(link.type) || 'link') === 'dashboards'}
            />
            <input
              value={asString(link.tooltip)}
              onChange={e => updateLink(index, { tooltip: e.target.value })}
              placeholder="Tooltip"
              aria-label={`Link ${index + 1} tooltip`}
            />
            <label className="dash-save-check">
              <input
                type="checkbox"
                checked={asBool(link.targetBlank, false)}
                onChange={e => updateLink(index, { targetBlank: e.target.checked })}
              />
              targetBlank
            </label>
            <label className="dash-save-check">
              <input
                type="checkbox"
                checked={asBool(link.includeVars, false)}
                onChange={e => updateLink(index, { includeVars: e.target.checked })}
              />
              includeVars
            </label>
            <label className="dash-save-check">
              <input
                type="checkbox"
                checked={asBool(link.keepTime, false)}
                onChange={e => updateLink(index, { keepTime: e.target.checked })}
              />
              keepTime
            </label>
            <button type="button" disabled={index === 0} onClick={() => {
              const next = [...links];
              [next[index - 1], next[index]] = [next[index], next[index - 1]];
              patchLinks(next);
            }} title="上移">↑</button>
            <button type="button" disabled={index === links.length - 1} onClick={() => {
              const next = [...links];
              [next[index + 1], next[index]] = [next[index], next[index + 1]];
              patchLinks(next);
            }} title="下移">↓</button>
            <button type="button" onClick={() => patchLinks(links.filter((_, i) => i !== index))} title="删除链接"><Trash2 size={12} /></button>
          </div>
        ))}
        <button type="button" className="btn btn-ghost btn-sm" onClick={() => patchLinks([...links, { type: 'link', title: 'Link', url: '', targetBlank: false, tooltip: '' }])}>
          <Plus size={12} /> 添加 Dashboard link
        </button>
      </fieldset>
    </div>
  );
}

function VariableEditor({
  variable,
  usage,
  dependsOn,
  onChange,
  onDelete,
}: {
  variable: Raw;
  usage: string[];
  dependsOn: string[];
  onChange: (next: Raw) => void;
  onDelete: () => void;
}) {
  const type = asString(variable.type) || 'query';
  const dependency = asRecord(variable.variableDependency);
  const explicitDependencies = asArray(
    dependency.variableNames ?? dependency.variables ?? dependency.dependsOn,
  ).map(asString).filter(Boolean);
  return (
    <article className="dash-variable-editor">
      <header>
        <strong>{asString(variable.name) || 'variable'}</strong>
        <span>{type}</span>
        <span className="spacer" />
        <button type="button" title="删除变量" onClick={onDelete}><Trash2 size={12} /></button>
      </header>
      <div className="dash-variable-relations">
        {dependsOn.length ? <span title={dependsOn.join(', ')}>依赖：{dependsOn.join('、')}</span> : null}
        <span title={usage.join(', ')}>
          引用：{usage.length
            ? `${usage.slice(0, 3).join('、')}${usage.length > 3 ? ` 等 ${usage.length} 处` : ''}`
            : '未使用'}
        </span>
      </div>
      <div className="dash-settings-grid">
        <label>
          <span>Name</span>
          <input value={asString(variable.name)} onChange={e => onChange({ ...variable, name: e.target.value })} />
        </label>
        <label>
          <span>Label</span>
          <input value={asString(variable.label)} onChange={e => onChange({ ...variable, label: e.target.value })} />
        </label>
        <label>
          <span>Type</span>
          <select value={type} onChange={e => onChange({ ...variable, type: e.target.value })}>
            {VARIABLE_TYPES.map(item => <option value={item} key={item}>{item}</option>)}
          </select>
        </label>
        <label>
          <span>Hide</span>
          <select value={String(asNumber(variable.hide, 0))} onChange={e => onChange({ ...variable, hide: Number(e.target.value) })}>
            <option value="0">显示 label 与控件</option>
            <option value="1">隐藏 label</option>
            <option value="2">隐藏变量</option>
          </select>
        </label>
      </div>
      <label>
        <span>{type === 'query' ? 'Query' : type === 'textbox' || type === 'constant' ? 'Value' : 'Options / intervals'}</span>
        <input
          value={asString(variable.query)}
          onChange={e => onChange({ ...variable, query: e.target.value })}
          placeholder={type === 'query' ? 'label_values(metric, label)' : 'a,b,c'}
        />
      </label>
      <label>
        <span>Explicit variable dependencies</span>
        <input
          value={explicitDependencies.join(', ')}
          onChange={event => onChange({
            ...variable,
            variableDependency: {
              ...dependency,
              enabled: true,
              variableNames: event.target.value.split(',').map(value => value.trim()).filter(Boolean),
            },
          })}
          placeholder="upstreamA, upstreamB"
        />
      </label>
      {type === 'query' ? (
        <label>
          <span>Regex</span>
          <input value={asString(variable.regex)} onChange={e => onChange({ ...variable, regex: e.target.value })} placeholder="/prod.*/" />
        </label>
      ) : null}
      <div className="dash-settings-grid">
        <label>
          <span>Refresh</span>
          <select value={String(asNumber(variable.refresh, type === 'interval' ? 2 : type === 'query' ? 1 : 0))} onChange={e => onChange({ ...variable, refresh: Number(e.target.value) })}>
            <option value="0">Never</option>
            <option value="1">On dashboard load</option>
            <option value="2">On time range change</option>
          </select>
        </label>
        <label>
          <span>All value</span>
          <input value={asString(variable.allValue)} onChange={e => onChange({ ...variable, allValue: e.target.value })} placeholder="留空使用全部值 regex" />
        </label>
      </div>
      <div className="dash-variable-flags">
        <label><input type="checkbox" checked={asBool(variable.multi, false)} onChange={e => onChange({ ...variable, multi: e.target.checked })} /> Multi-value</label>
        <label><input type="checkbox" checked={asBool(variable.includeAll, false)} onChange={e => onChange({ ...variable, includeAll: e.target.checked })} /> Include All</label>
        <label><input type="checkbox" checked={asBool(variable.defaultToAll, false)} onChange={e => onChange({ ...variable, defaultToAll: e.target.checked })} /> Default to All</label>
      </div>
    </article>
  );
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

