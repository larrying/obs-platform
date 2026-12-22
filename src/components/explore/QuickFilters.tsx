import { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronDown, ChevronRight, Filter, RotateCcw } from 'lucide-react';
import type {
  MetricLabel,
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
import {
  duplicateLabelSet,
  filterValues,
  matcherFromValues,
  mergeUnique,
  parseMatcherValues,
  valuesFromResult,
  visibleResultValues,
  visibleSlice,
} from '../../lib/quickFilters';
import { metricMetadataCache } from '../../lib/resourceCache';

export function QuickFilters({
  query,
  result,
  refreshing = false,
  onExprChange,
}: {
  query: PromQuery;
  result?: QueryResult;
  refreshing?: boolean;
  onExprChange: (expr: string) => void;
}) {
  const metric = metricFromExpr(query.expr);
  const [metadata, setMetadata] = useState<MetricMetadata | null>(null);
  const [openLabel, setOpenLabel] = useState('');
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
  const duplicates = useMemo(() => duplicateLabelSet(allMatchers), [allMatchers]);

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
      {metadata?.labels.map(label => (
        <QuickFilterGroup
          key={label.name}
          label={label}
          matchers={allMatchers.filter(m => m.label === label.name)}
          duplicate={duplicates.has(label.name)}
          open={openLabel === label.name}
          onToggleOpen={() => setOpenLabel(v => v === label.name ? '' : label.name)}
          queryExpr={query.expr}
          result={result}
          refreshing={refreshing}
          onExprChange={onExprChange}
        />
      ))}
    </section>
  );
}

function QuickFilterGroup({
  label,
  matchers,
  duplicate,
  open,
  onToggleOpen,
  queryExpr,
  result,
  refreshing,
  onExprChange,
}: {
  label: MetricLabel;
  matchers: ParsedMatcher[];
  duplicate: boolean;
  open: boolean;
  onToggleOpen: () => void;
  queryExpr: string;
  result?: QueryResult;
  refreshing: boolean;
  onExprChange: (expr: string) => void;
}) {
  const matcher = matchers[0];
  const managed = Boolean(matcher && (matcher.op === '=' || matcher.op === '!='));
  const negative = matcher?.op === '!=' || matcher?.op === '!~';
  const values = matcher ? parseMatcherValues(matcher) : [];
  const selected = new Set(values);
  const [searchInput, setSearchInput] = useState('');
  const [search, setSearch] = useState('');
  const [visibleCount, setVisibleCount] = useState(10);
  const previousResultValues = useRef<string[]>([]);

  useEffect(() => {
    const timer = window.setTimeout(() => setSearch(searchInput.trim().toLowerCase()), 300);
    return () => window.clearTimeout(timer);
  }, [searchInput]);

  const freshResultValues = valuesFromResult(result, label.name);
  const resultValues = visibleResultValues(refreshing, previousResultValues.current, freshResultValues);
  if (!refreshing) previousResultValues.current = freshResultValues;
  const related = resultValues.filter(v => !selected.has(v));
  const all = mergeUnique(label.values, resultValues, values);
  const filteredAll = filterValues(all, search);
  const shownAll = visibleSlice(filteredAll, visibleCount);
  const update = (next: string[], isNegative = negative) => {
    onExprChange(setLabelMatcher(queryExpr, label.name, matcherFromValues(label.name, next, isNegative)));
  };
  const clearManaged = () => {
    if (managed) onExprChange(setLabelMatcher(queryExpr, label.name, null));
  };

  return (
    <div className="quick-group" key={label.name} data-testid={`quick-filter-${label.name}`}>
      <div className="quick-group-head">
        <button
          type="button"
          className="quick-toggle"
          aria-expanded={open}
          disabled={duplicate}
          title={duplicate ? `过滤表达式中 ${label.name} 出现多次，Quick Filter 无法唯一映射` : undefined}
          onClick={onToggleOpen}
        >
          {open ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span>{label.name}</span>
          <small>
            {values.length
              ? `${values.length} selected`
              : `${label.value_count ?? label.values.length} values`}
          </small>
        </button>
        {matcher ? (
          <button
            type="button"
            className="explore-icon-btn"
            title={managed ? `清除 Quick Filter 管理的 ${label.name} 条件` : '当前是手写正则条件，Quick Filter 不自动清除'}
            aria-label={`清除 ${label.name} 过滤`}
            disabled={!managed}
            onClick={clearManaged}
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
                onExprChange(setLabelMatcher(queryExpr, label.name, matcherFromValues(label.name, values, false)));
              }}
            >
              IN
            </button>
            <button
              type="button"
              className={negative ? 'on' : ''}
              onClick={() => {
                const next = values.length ? values : label.values.slice(0, 1);
                onExprChange(setLabelMatcher(queryExpr, label.name, matcherFromValues(label.name, next, true)));
              }}
            >
              NOT IN
            </button>
            <button
              type="button"
              className="quick-only"
              disabled={!values.length}
              onClick={() => onExprChange(setLabelMatcher(queryExpr, label.name, {
                label: label.name, op: '=', value: values[0],
              }))}
            >
              仅此项
            </button>
            <button
              type="button"
              className="quick-only"
              disabled={!all.length}
              onClick={() => update(all)}
              data-testid={`quick-select-all-${label.name}`}
            >
              全选
            </button>
            <button
              type="button"
              className="quick-only"
              disabled={!managed}
              onClick={clearManaged}
              data-testid={`quick-clear-${label.name}`}
            >
              清除
            </button>
          </div>
          <input
            className="quick-search"
            value={searchInput}
            onChange={e => setSearchInput(e.target.value)}
            placeholder="搜索值（300ms）"
            aria-label={`搜索 ${label.name} 值`}
            data-testid={`quick-search-${label.name}`}
          />
          <FilterSection
            title="Selected"
            values={values}
            selected={selected}
            mode={negative ? 'exclude' : 'include'}
            onToggle={(value) => {
              const next = new Set(selected);
              if (next.has(value)) next.delete(value);
              else next.add(value);
              update([...next]);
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
              update([...next]);
            }}
          />
          <FilterSection
            title="All values"
            values={shownAll}
            selected={selected}
            mode={negative ? 'exclude' : 'include'}
            onToggle={(value) => {
              const next = new Set(selected);
              if (next.has(value)) next.delete(value);
              else next.add(value);
              update([...next]);
            }}
          />
          {filteredAll.length > visibleCount ? (
            <button
              type="button"
              className="quick-more"
              onClick={() => setVisibleCount(v => v + 20)}
              data-testid={`quick-load-more-${label.name}`}
            >
              加载更多（{visibleCount}/{filteredAll.length}）
            </button>
          ) : null}
          {filteredAll.length === 0 && search ? (
            <div className="explore-muted">没有匹配「{search}」的值。</div>
          ) : null}
        </div>
      ) : null}
    </div>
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
