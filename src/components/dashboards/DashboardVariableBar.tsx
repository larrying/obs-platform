import { useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, Search } from 'lucide-react';
import {
  variableOptionText,
  variableValuesForDisplay,
  type DashboardVariableModel,
} from './model';
import type { DashboardVariableState } from './useDashboardData';

export function DashboardVariableBar({ state }: { state: DashboardVariableState }) {
  const visible = state.vars.filter(variable => variable.hide !== 2);
  if (!visible.length) return null;
  return (
    <div className="dash-variable-bar" data-testid="dashboard-variables">
      {visible.map(variable => (
        <VariableControl key={variable.name} variable={variable} state={state} />
      ))}
      {state.loading ? <span className="dash-variable-loading" role="status" title="变量加载中" /> : null}
    </div>
  );
}

function VariableControl({
  variable,
  state,
}: {
  variable: DashboardVariableModel;
  state: DashboardVariableState;
}) {
  const selected = state.values[variable.name] ?? [];
  const available = variableValuesForDisplay(variable, state.options[variable.name]);
  const choices = unique([...available, ...selected.filter(value => value !== '__all__')]);
  const label = variable.hide === 1 ? '' : (variable.label || variable.name);
  const textFor = (value: string, index = 0) => variableOptionText(variable, value, index);

  if (variable.type === 'constant') {
    return (
      <div className="dash-variable">
        {label ? <span className="dash-variable-label">{label}</span> : null}
        <span className="dash-variable-constant" title={variable.query}>{variable.query || '—'}</span>
      </div>
    );
  }

  if (variable.type === 'textbox') {
    return (
      <div className="dash-variable">
        {label ? <span className="dash-variable-label">{label}</span> : null}
        <TextboxControl
          value={selected[0] ?? ''}
          onChange={(value) => state.setValue(variable.name, value ? [value] : [])}
        />
      </div>
    );
  }

  if (variable.multi) {
    return (
      <div className="dash-variable">
        {label ? <span className="dash-variable-label">{label}</span> : null}
        <MultiVariablePicker
          variable={variable}
          values={selected}
          choices={choices}
          textFor={textFor}
          onChange={(values) => state.setValue(variable.name, values)}
        />
      </div>
    );
  }

  const values = variable.includeAll ? unique(['__all__', ...choices]) : choices;
  return (
    <div className="dash-variable">
      {label ? <span className="dash-variable-label">{label}</span> : null}
      <select
        className="dash-variable-select"
        value={selected[0] ?? ''}
        onChange={(event) => state.setValue(variable.name, event.target.value ? [event.target.value] : [])}
      >
        {!selected[0] ? <option value="">—</option> : null}
        {values.map((value, index) => (
          <option key={value} value={value}>{textFor(value, index)}</option>
        ))}
      </select>
    </div>
  );
}

function TextboxControl({
  value,
  onChange,
}: {
  value: string;
  onChange: (value: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const commit = () => {
    if (draft !== value) onChange(draft);
  };
  return (
    <input
      className="dash-variable-input"
      value={draft}
      onChange={event => setDraft(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key === 'Enter') {
          commit();
          event.currentTarget.blur();
        }
      }}
    />
  );
}

function MultiVariablePicker({
  variable,
  values,
  choices,
  textFor,
  onChange,
}: {
  variable: DashboardVariableModel;
  values: string[];
  choices: string[];
  textFor: (value: string, index?: number) => string;
  onChange: (values: string[]) => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const rootRef = useRef<HTMLDivElement>(null);
  const allSelected = values.includes('__all__');

  useEffect(() => {
    if (!open) return;
    const onDown = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [open]);

  const shown = useMemo(() => {
    const needle = query.trim().toLowerCase();
    if (!needle) return choices;
    return choices.filter(value => value.toLowerCase().includes(needle));
  }, [choices, query]);

  const summary = allSelected
    ? 'All'
    : values.length === 0
      ? '—'
      : values.length === 1
        ? textFor(values[0])
        : `已选 ${values.length} 项`;

  const toggleOption = (value: string) => {
    const base = allSelected ? [] : values;
    const next = base.includes(value)
      ? base.filter(item => item !== value)
      : [...base, value];
    onChange(next);
  };

  return (
    <div className="dash-multivar" ref={rootRef}>
      <button
        type="button"
        className="dash-variable-trigger"
        aria-haspopup="listbox"
        aria-expanded={open}
        title={allSelected ? 'All' : values.map((value, index) => textFor(value, index)).join(', ')}
        onClick={() => setOpen(value => !value)}
      >
        <span>{summary}</span>
        <ChevronDown size={13} aria-hidden />
      </button>
      {open ? (
        <div className="dash-variable-menu" role="listbox" aria-multiselectable="true">
          {choices.length > 8 ? (
            <label className="dash-variable-search">
              <Search size={12} aria-hidden />
              <input
                value={query}
                onChange={event => setQuery(event.target.value)}
                placeholder="筛选"
                aria-label={`筛选 ${variable.name}`}
              />
            </label>
          ) : null}
          {variable.includeAll ? (
            <button
              type="button"
              className={'dash-variable-option' + (allSelected ? ' on' : '')}
              role="option"
              aria-selected={allSelected}
              onClick={() => onChange(allSelected ? [] : ['__all__'])}
            >
              <span className="dash-variable-check">{allSelected ? <Check size={11} /> : null}</span>
              <span>All</span>
            </button>
          ) : null}
          {shown.map(value => {
            const checked = !allSelected && values.includes(value);
            return (
              <button
                type="button"
                className={'dash-variable-option' + (checked ? ' on' : '')}
                role="option"
                aria-selected={checked}
                key={value}
                title={value}
                onClick={() => toggleOption(value)}
              >
                <span className="dash-variable-check">{checked ? <Check size={11} /> : null}</span>
              <span>{textFor(value)}</span>
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
