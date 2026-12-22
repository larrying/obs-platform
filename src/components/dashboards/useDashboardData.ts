import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { SetURLSearchParams } from 'react-router-dom';
import {
  queryDashboard,
  queryDashboardVariable,
  type DashboardPanelResult,
  type DashboardVariableValue,
} from '../../data/dashboardsApi';
import {
  asNumber,
  asString,
  panelQueryTarget,
  panelUnsupportedReason,
  readPanels,
  readVariables,
  urlVariableValues,
  variableDependencyInfo,
  variableInitialValues,
  variableReferences,
  variableValuesForDisplay,
  type DashboardPanel,
  type DashboardVariableModel,
  type Raw,
} from './model';
import { resolvePanelTime } from './timeRange';

export interface DashboardVariableState {
  vars: DashboardVariableModel[];
  values: Record<string, string[]>;
  options: Record<string, string[]>;
  backendVars: Record<string, DashboardVariableValue>;
  loading: boolean;
  ready: boolean;
  setValue: (name: string, values: string[]) => void;
}

export function useDashboardVariables(
  doc: Raw,
  sp: URLSearchParams,
  setSp: SetURLSearchParams,
  range?: { from: number; to: number },
): DashboardVariableState {
  const vars = useMemo(() => readVariables(doc), [doc]);
  const queryVars = useMemo(
    () => vars.filter((v) => v.type === 'query' && v.query.trim() !== ''),
    [vars],
  );
  const dependencyInfo = useMemo(() => variableDependencyInfo(vars), [vars]);
  const [options, setOptions] = useState<Record<string, string[]>>({});
  const [values, setValues] = useState<Record<string, string[]>>(() => initialValues(vars, sp));
  const [loading, setLoading] = useState(queryVars.length > 0);
  const completedSignatures = useRef<Record<string, string>>({});

  const queryDefinitionKey = useMemo(
    () => queryVars
      .map((v) => `${v.name}=${v.query}=${v.refresh}=${v.dependsOn.join(',')}`)
      .join('|'),
    [queryVars],
  );

  const urlVarKey = useMemo(
    () => vars.map((v) => `${v.name}=${sp.getAll(`var-${v.name}`).join(',')}`).join('|'),
    [vars, sp],
  );

  useEffect(() => {
    setValues((prev) => {
      const next: Record<string, string[]> = {};
      for (const v of vars) {
        const fromURL = urlVariableValues(sp, v.name);
        const available = variableValuesForDisplay(v, options[v.name]);
        let current = fromURL.length ? fromURL : (prev[v.name]?.length ? prev[v.name] : variableInitialValues(v, sp));
        if (!current.length && available.length) current = [available[0]];
        next[v.name] = current;
      }
      return sameValues(prev, next) ? prev : next;
    });
    // urlVarKey covers repeated URL values without depending on unrelated search params.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vars, urlVarKey, options]);

  const setValue = useCallback((name: string, selected: string[]) => {
    const next = Array.isArray(selected) ? selected.filter(Boolean) : [];
    setValues((prev) => ({ ...prev, [name]: next }));
    setSp((prev) => {
      const out = new URLSearchParams(prev);
      out.delete(`var-${name}`);
      for (const v of next) out.append(`var-${name}`, v === '__all__' ? '$__all' : v);
      return out;
    }, { replace: true });
  }, [setSp]);

  const backendVars = useMemo(() => {
    const out: Record<string, DashboardVariableValue> = {};
    for (const v of vars) {
      const selected = values[v.name] ?? [];
      const available = variableValuesForDisplay(v, options[v.name]);
      if (selected.includes('__all__')) {
        if (v.allValue.trim()) {
          out[v.name] = { values: [v.allValue.trim()], multi: false };
        } else {
          out[v.name] = { values: available, multi: available.length > 1 };
        }
      } else {
        out[v.name] = { values: selected, multi: v.multi };
      }
    }
    return out;
  }, [vars, values, options]);

  const queryDependencyKey = useMemo(
    () => queryVars.map((v) => {
      const refs = variableReferences(v.query);
      return `${v.name}=${refs.map((name) => {
        const resolved = backendVars[name];
        return `${name}:${(resolved?.values ?? []).join(',')}:${resolved?.multi ? 1 : 0}`;
      }).join(';')}`;
    }).join('|'),
    [queryVars, backendVars],
  );
  const rangeKey = range ? `${range.from}:${range.to}` : '';

  useEffect(() => {
    if (!queryVars.length) {
      setOptions({});
      setLoading(false);
      return;
    }

    const cycleNames = new Set(dependencyInfo.cycleNames);
    const pending = queryVars.map((variable) => {
      const refs = variableReferences(variable.query);
      const dependencyValues = refs.map((name) => {
        const resolved = backendVars[name];
        return `${name}:${(resolved?.values ?? []).join(',')}:${resolved?.multi ? 1 : 0}`;
      }).join(';');
      const cycle = cycleNames.has(variable.name);
      const refresh = variable.refresh;
      const signature = JSON.stringify({
        query: variable.query,
        dependencyValues: cycle || refresh === 0 ? '' : dependencyValues,
        range: refresh === 2 && !cycle ? rangeKey : '',
      });
      return { variable, refs, signature };
    }).filter((item) => completedSignatures.current[item.variable.name] !== item.signature);

    if (!pending.length) {
      setLoading(false);
      return;
    }

    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    const requests = pending.map((item) => {
      const scopedVars = Object.fromEntries(
        item.refs.filter((ref) => backendVars[ref]).map((ref) => [ref, backendVars[ref]]),
      );
      return {
        ...item,
        promise: queryDashboardVariable(item.variable.query, ctrl.signal, scopedVars),
      };
    });

    Promise.allSettled(requests.map((item) => item.promise)).then((settled) => {
      if (!alive) return;
      const nextOptions: Record<string, string[]> = {};
      settled.forEach((result, index) => {
        const item = requests[index];
        completedSignatures.current[item.variable.name] = item.signature;
        if (result.status === 'fulfilled') {
          nextOptions[item.variable.name] = filterVariableOptions(
            result.value.values,
            item.variable.regex,
          );
        }
      });
      if (Object.keys(nextOptions).length) {
        setOptions((prev) => ({ ...prev, ...nextOptions }));
      }
      setLoading(false);
    });
    return () => {
      alive = false;
      ctrl.abort();
    };
    // These keys capture definitions, dependency values and refresh=2 time range.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [queryDefinitionKey, queryDependencyKey, rangeKey, queryVars.length]);

  const ready = !loading && vars.every(variable => Object.hasOwn(values, variable.name));
  return { vars, values, options, backendVars, loading, ready, setValue };
}

function initialValues(vars: DashboardVariableModel[], sp: URLSearchParams): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const v of vars) {
    const fromURL = urlVariableValues(sp, v.name);
    out[v.name] = fromURL.length ? fromURL : variableInitialValues(v, sp);
  }
  return out;
}

function sameValues(a: Record<string, string[]>, b: Record<string, string[]>): boolean {
  const ak = Object.keys(a);
  const bk = Object.keys(b);
  if (ak.length !== bk.length) return false;
  for (const key of ak) {
    const av = a[key] ?? [];
    const bv = b[key] ?? [];
    if (av.length !== bv.length || av.some((value, i) => value !== bv[i])) return false;
  }
  return true;
}

export interface DashboardQueryState {
  results: Record<string, DashboardPanelResult>;
  loading: boolean;
  slow: boolean;
  error: { status: number; message: string } | null;
  retry: () => void;
}

export function useDashboardResults(
  doc: Raw,
  range: { from: number; to: number },
  backendVars: Record<string, DashboardVariableValue>,
  variablesLoading: boolean,
  parentRelative = true,
): DashboardQueryState {
  const panels = useMemo(() => readPanels(doc), [doc]);
  const queryPanels = useMemo(
    () => panels.filter((p) => panelCanQuery(p)),
    [panels],
  );
  const requestPanels = useMemo(
    () => queryPanels.map(panel => panelRequest(panel, range, parentRelative)),
    [queryPanels, range, parentRelative],
  );
  const requestKey = useMemo(
    () => JSON.stringify({ range, vars: backendVars, panels: requestPanels }),
    [range, backendVars, requestPanels],
  );

  const [results, setResults] = useState<Record<string, DashboardPanelResult>>({});
  const [loading, setLoading] = useState(false);
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState<{ status: number; message: string } | null>(null);
  const [tick, setTick] = useState(0);

  useEffect(() => {
    if (variablesLoading || !requestPanels.length) {
      setLoading(false);
      if (!requestPanels.length) setResults({});
      return;
    }
    const ctrl = new AbortController();
    let alive = true;
    setLoading(true);
    setSlow(false);
    setError(null);
    const slowTimer = window.setTimeout(() => {
      if (alive) setSlow(true);
    }, 800);
    queryDashboard({
      from: range.from,
      to: range.to,
      vars: backendVars,
      panels: requestPanels,
    }, ctrl.signal)
      .then((res) => {
        if (!alive) return;
        setResults(res.results);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (!alive || (err as { name?: string } | null)?.name === 'AbortError') return;
        const e = err as { status?: number; message?: string };
        setError({ status: e.status ?? 0, message: e.message ?? String(err) });
        setLoading(false);
      })
      .finally(() => window.clearTimeout(slowTimer));
    return () => {
      alive = false;
      ctrl.abort();
      window.clearTimeout(slowTimer);
    };
    // requestKey is the canonical serialization of all request fields.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestKey, tick, variablesLoading]);

  const retry = useCallback(() => setTick((v) => v + 1), []);
  return { results, loading, slow, error, retry };
}

export function panelCanQuery(panel: DashboardPanel): boolean {
  if (panelUnsupportedReason(panel)) return false;
  if (![
    'timeseries', 'stat', 'table', 'gauge', 'bargauge', 'piechart',
    'barchart', 'histogram', 'heatmap',
  ].includes(panel.type)) return false;
  return panelQueryTarget(panel).length > 0;
}

function panelRequest(
  panel: DashboardPanel,
  parentRange: { from: number; to: number },
  parentRelative: boolean,
) {
  const targets = panelQueryTarget(panel);
  const timing = resolvePanelTime(panel.raw, parentRange, parentRelative);
  return {
    id: panel.pathId,
    targets,
    from: timing.from,
    to: timing.to,
    compareFrom: timing.compareFrom,
    compareTo: timing.compareTo,
    maxDataPoints: asNumber(panel.raw.maxDataPoints, 0) || undefined,
    minInterval: asString(panel.raw.interval) || undefined,
    step: asString(panel.raw.step) || undefined,
  };
}

function filterVariableOptions(values: string[], regex: string): string[] {
  const expr = regex.trim();
  if (!expr) return [...values].sort((a, b) => a.localeCompare(b));
  try {
    const re = new RegExp(expr);
    const out: string[] = [];
    for (const value of values) {
      const m = re.exec(value);
      if (m) out.push(m[1] ?? value);
    }
    return out.sort((a, b) => a.localeCompare(b));
  } catch {
    return [...values].sort((a, b) => a.localeCompare(b));
  }
}
