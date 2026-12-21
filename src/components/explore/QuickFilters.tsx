import { useEffect, useMemo, useState } from 'react';
import { ChevronDown, ChevronRight, Filter, RotateCcw } from 'lucide-react';
import type {
  MetricMetadata,
  PromQuery,
  QueryResult,
} from '../../data/metricPromApi';
import { fetchMetricMetadata } from '../../data/metricPromApi';
import {
  metricFromExpr,
  parseMatchers,
  setLabelMatcher,
  type ParsedMatcher,
} from '../../lib/promQuery';
import { metricMetadataCache } from '../../lib/resourceCache';

export function QuickFilters({
  query,
  result,
  onExprChange,
}: {
  query: PromQuery;
  result?: QueryResult;
  onExprChange: (expr: string) => void;
}) {
  const metric = metricFromExpr(query.expr);
  const [metadata, setMetadata] = useState<MetricMetadata | null>(null);
  const [openLabel, setOpenLabel] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!metric) {
      setMetadata(null);
      return;
    }
    let alive = true;
    setLoading(true);
    metricMetadataCache.load(`metadata:${metric}`, () => fetchMetricMetadata(metric))
      .then((meta) => {
        if (!alive) return;
        setMetadata(meta);
        setLoading(false);
      })
      .catch(() => {
        if (!alive) return;
        setMetadata(null);
        setLoading(false);
      });
    return () => { alive = false; };
  }, [metric]);

  const allMatchers = useMemo(() => parseMatchers(query.expr), [query.expr]);
  const repeated = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of allMatchers) counts.set(m.label, (counts.get(m.label) ?? 0) + 1);
    return counts;
  }, [allMatchers]);

  if (!metric) {
    return (
      <section className="explore-quick" data-testid="explore-quick-filters">
        <div className="explore-side-head"><span>Quick Filters</span></div>
        <div className="explore-side-empty">先选择或输入一个指标，标签过滤器会显示在这里。</div>
      </section>
    );
  }

  return (
    <section className="explore-quick" data-testid="explore-quick-filters">
      <div className="explore-side-head">
        <span><Filter size={13} /> Quick Filters</span>
        <code title={metric}>{metric}</code>
      </div>
      {loading ? <div className="explore-muted">加载标签…</div> : null}
      {!loading && metadata?.labels.length === 0 ? (
        <div className="explore-muted">该指标没有可用的标签过滤器。</div>
      ) : null}
      {metadata?.labels.map(label => {
        const ms = allMatchers.filter(m => m.label === label.name);
        const duplicate = (repeated.get(label.name) ?? 0) > 1;
        const matcher = ms[0];
        const negative = matcher?.op === '!=' || matcher?.op === '!~';
        const values = matcher ? parseMatcherValues(matcher) : [];
        const selected = new Set(values);
        const fromResults = valuesFromResult(result, label.name);
        const related = fromResults.filter(v => !selected.has(v));
        const all = mergeUnique(label.values, fromResults, values);
        const open = openLabel === label.name;
        const showAll = expanded[label.name] === true;
        return (
          <div className="quick-group" key={label.name} data-testid={`quick-filter-${label.name}`}>
            <div className="quick-group-head">
              <button
                type="button"
                className="quick-toggle"
                aria-expanded={open}
                disabled={duplicate}
                title={duplicate ? `过滤表达式中 ${label.name} 出现多次，Quick Filter 无法唯一映射` : undefined}
                onClick={() => setOpenLabel(v => v === label.name ? '' : label.name)}
              >
                {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>{label.name}</span>
                <small>{values.length ? `${values.length} selected` : `${label.values.length} values`}</small>
              </button>
              {matcher ? (
                <button
                  type="button"
                  className="explore-icon-btn"
                  title={`清除 Quick Filter 管理的 ${label.name} 条件`}
                  aria-label={`清除 ${label.name} 过滤`}
                  onClick={() => onExprChange(setLabelMatcher(query.expr, label.name, null))}
                >
                  <RotateCcw size={12} />
                </button>
              ) : null}
            </div>
            {duplicate ? <div className="quick-disabled">同一标签出现多次，已禁用。</div> : null}
            {open && !duplicate ? (
              <div className="quick-panel">
                <div className="quick-mode">
                  <button
                    type="button"
                    className={!negative ? 'on' : ''}
                    onClick={() => {
                      if (!matcher) return;
                      onExprChange(setLabelMatcher(query.expr, label.name, matcherFromValues(label.name, values, false)));
                    }}
                  >
                    IN
                  </button>
                  <button
                    type="button"
                    className={negative ? 'on' : ''}
                    onClick={() => {
                      const next = values.length ? values : label.values.slice(0, 1);
                      onExprChange(setLabelMatcher(query.expr, label.name, matcherFromValues(label.name, next, true)));
                    }}
                  >
                    NOT IN
                  </button>
                  <button
                    type="button"
                    className="quick-only"
                    disabled={!values.length}
                    onClick={() => onExprChange(setLabelMatcher(query.expr, label.name, {
                      label: label.name, op: '=', value: values[0],
                    }))}
                  >
                    仅此项
                  </button>
                </div>
                <FilterSection
                  title="Selected"
                  values={values}
                  selected={selected}
                  mode={negative ? 'exclude' : 'include'}
                  onToggle={(value) => {
                    const next = new Set(selected);
                    if (next.has(value)) next.delete(value);
                    else next.add(value);
                    onExprChange(setLabelMatcher(
                      query.expr, label.name, matcherFromValues(label.name, [...next], negative),
                    ));
                  }}
                />
                <FilterSection
                  title="Related"
                  values={related}
                  selected={selected}
                  mode={negative ? 'exclude' : 'include'}
                  onToggle={(value) => {
                    const next = new Set(selected);
                    next.add(value);
                    onExprChange(setLabelMatcher(
                      query.expr, label.name, matcherFromValues(label.name, [...next], negative),
                    ));
                  }}
                />
                <FilterSection
                  title="All values"
                  values={showAll ? all : all.slice(0, 10)}
                  selected={selected}
                  mode={negative ? 'exclude' : 'include'}
                  onToggle={(value) => {
                    const next = new Set(selected);
                    if (next.has(value)) next.delete(value);
                    else next.add(value);
                    onExprChange(setLabelMatcher(
                      query.expr, label.name, matcherFromValues(label.name, [...next], negative),
                    ));
                  }}
                />
                {all.length > 10 ? (
                  <button
                    type="button"
                    className="quick-more"
                    onClick={() => setExpanded(prev => ({ ...prev, [label.name]: !showAll }))}
                  >
                    {showAll ? '收起' : `显示全部（${all.length}）`}
                  </button>
                ) : null}
              </div>
            ) : null}
          </div>
        );
      })}
    </section>
  );
}

function FilterSection({
  title,
  values,
  selected,
  mode,
  onToggle,
}: {
  title: string;
  values: string[];
  selected: Set<string>;
  mode: 'include' | 'exclude';
  onToggle: (value: string) => void;
}) {
  if (!values.length) return null;
  return (
    <div className="quick-section">
      <div className="quick-section-title">{title} <span>{values.length}</span></div>
      <div className="quick-values">
        {values.map(value => (
          <label key={value} title={value}>
            <input
              type="checkbox"
              checked={selected.has(value)}
              onChange={() => onToggle(value)}
            />
            <span>{value || '（空）'}</span>
            {mode === 'exclude' && selected.has(value) ? <small>排除</small> : null}
          </label>
        ))}
      </div>
    </div>
  );
}

function matcherFromValues(label: string, values: string[], negative: boolean): ParsedMatcher | null {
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

function parseMatcherValues(m: ParsedMatcher): string[] {
  if (m.op === '=' || m.op === '!=') return [m.value];
  return m.value.split(/(?<!\\)\|/).map(v => v.replace(/\\(.)/g, '$1')).filter(Boolean);
}

function valuesFromResult(result: QueryResult | undefined, label: string): string[] {
  const set = new Set<string>();
  for (const series of result?.series ?? []) {
    const value = series.labels?.[label];
    if (value) set.add(value);
  }
  return [...set].sort();
}

function mergeUnique(...lists: string[][]): string[] {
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

