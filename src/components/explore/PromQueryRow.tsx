import { useEffect, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Copy,
  Eye,
  EyeOff,
  MoreHorizontal,
  Play,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { CatalogMetric, MetricLabel, PromQuery } from '../../data/metricPromApi';
import { fetchCatalog } from '../../data/metricPromApi';
import {
  builderOptionsForType,
  buildBuilderExpr,
  metricFromExpr,
  parseMatchers,
  setLabelMatcher,
  type ParsedMatcher,
} from '../../lib/promQuery';

export interface QueryAttemptView {
  loading?: boolean;
  refreshing?: boolean;
  cancelled?: boolean;
  error?: string | null;
}

export function PromQueryRow({
  query,
  index,
  active,
  loading,
  refreshing,
  cancelled,
  error,
  labels,
  metricType,
  onActivate,
  onChange,
  onRun,
  onCancel,
  onDuplicate,
  onDelete,
  onMove,
  onInspect,
  onMetricType,
}: {
  query: PromQuery;
  index: number;
  active: boolean;
  loading: boolean;
  refreshing: boolean;
  cancelled: boolean;
  error?: string | null;
  labels: MetricLabel[];
  metricType: string;
  onActivate: () => void;
  onChange: (patch: Partial<PromQuery>) => void;
  onRun: () => void;
  onCancel: () => void;
  onDuplicate: () => void;
  onDelete: () => void;
  onMove: (delta: -1 | 1) => void;
  onInspect: () => void;
  onMetricType?: (name: string, type: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const [menuOpen, setMenuOpen] = useState(false);
  const [labelDraft, setLabelDraft] = useState('');
  const [valueDraft, setValueDraft] = useState('');
  const [suggestions, setSuggestions] = useState<CatalogMetric[]>([]);
  const isExpression = query.datasource?.type === '__expr__';
  const mode = isExpression || query.editorMode === 'code' ? 'code' : 'builder';
  const metric = isExpression ? '' : metricFromExpr(query.expr);
  const matchers = isExpression ? [] : parseMatchers(query.expr);
  const agg = parseAggregation(query.expr);
  const effectiveType = metricType || suggestions.find(item => item.name === metric)?.type || '';
  const typeOptions = builderOptionsForType(effectiveType);

  useEffect(() => {
    if (!expanded || isExpression || mode !== 'builder') return;
    const ctrl = new AbortController();
    const timer = window.setTimeout(() => {
      fetchCatalog({ q: metric.trim(), limit: 20 }, ctrl.signal)
        .then(page => setSuggestions(page.metrics ?? []))
        .catch(() => { /* suggestions are best-effort */ });
    }, 300);
    return () => {
      ctrl.abort();
      window.clearTimeout(timer);
    };
  }, [expanded, isExpression, mode, metric]);

  const patchExpr = (expr: string) => onChange({ expr, editorMode: mode });
  const rebuild = (patch: {
    metric?: string;
    timeFn?: string;
    timeWindow?: string;
    spaceFn?: string;
    by?: string[];
    matchers?: ParsedMatcher[];
  }) => {
    patchExpr(buildBuilderExpr({
      metric: patch.metric ?? metric,
      type: metricType,
      timeFn: patch.timeFn ?? agg.timeFn,
      timeWindow: patch.timeWindow ?? agg.timeWindow,
      spaceFn: patch.spaceFn ?? agg.spaceFn,
      by: patch.by ?? agg.by,
      matchers: patch.matchers ?? matchers,
    }));
  };

  const addMatcher = () => {
    const label = labelDraft.trim();
    const value = valueDraft.trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(label)) return;
    const next = setLabelMatcher(query.expr, label, { label, op: '=', value });
    patchExpr(next);
    setLabelDraft('');
    setValueDraft('');
  };

  return (
    <article
      className={
        'explore-query-row' +
        (active ? ' is-active' : '') +
        (query.disabled ? ' is-disabled' : '')
      }
      data-testid={`explore-query-row-${query.refId}`}
      data-ref-id={query.refId}
      onMouseDown={onActivate}
    >
      <header className="explore-query-head">
        <button
          type="button"
          className="explore-collapse"
          aria-label={expanded ? '折叠查询' : '展开查询'}
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          {expanded ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
        </button>
        <button
          type="button"
          className="explore-refid"
          title={`查询 ${query.refId}`}
          onClick={onActivate}
        >
          {query.refId}
        </button>
        {isExpression ? (
          <span className="explore-ds-chip">Math expression</span>
        ) : (
          <select
            className="explore-ds-chip"
            value={query.datasource?.type || 'prometheus'}
            onChange={e => onChange({
              datasource: { type: e.target.value, uid: e.target.value === 'prometheus' ? 'prometheus' : e.target.value },
            })}
            aria-label={`${query.refId} 数据源`}
            title="每行保留自己的 datasource ref；Mixed 等更多数据源接入后启用"
            data-testid={`explore-row-ds-${query.refId}`}
          >
            <option value="prometheus">Prometheus</option>
            <option value="mixed" disabled>Mixed（暂无其它数据源）</option>
          </select>
        )}
        {isExpression ? null : (
          <div className="explore-mode-seg" role="group" aria-label={`${query.refId} 编辑模式`}>
            <button
              type="button"
              className={mode === 'builder' ? 'on' : ''}
              aria-pressed={mode === 'builder'}
              onClick={() => onChange({ editorMode: 'builder' })}
            >
              Builder
            </button>
            <button
              type="button"
              className={mode === 'code' ? 'on' : ''}
              aria-pressed={mode === 'code'}
              onClick={() => onChange({ editorMode: 'code' })}
            >
              Code
            </button>
          </div>
        )}
        <span className="explore-query-spacer" />
        <span
          className={'explore-query-status' + (error ? ' bad' : cancelled ? ' warn' : loading ? ' live' : '')}
          title={error || (cancelled ? '查询已取消' : loading ? '查询中' : refreshing ? '刷新中' : '就绪')}
        >
          {error ? '错误' : cancelled ? '已取消' : loading ? '运行中' : refreshing ? '刷新中' : '就绪'}
        </span>
        <button
          type="button"
          className="explore-icon-btn"
          title={query.hide ? '显示查询' : '隐藏结果'}
          aria-label={query.hide ? `显示 ${query.refId}` : `隐藏 ${query.refId}`}
          onClick={() => onChange({ hide: !query.hide })}
        >
          {query.hide ? <EyeOff size={14} /> : <Eye size={14} />}
        </button>
        <button
          type="button"
          className={'explore-run-btn' + (loading ? ' is-cancel' : '')}
          onClick={loading ? onCancel : onRun}
          title={loading ? `取消 ${query.refId}` : `运行 ${query.refId}`}
          data-testid={`explore-run-${query.refId}`}
        >
          {loading ? <Square size={11} fill="currentColor" /> : <Play size={12} fill="currentColor" />}
          {loading ? '取消' : '运行'}
        </button>
        <div className="explore-row-menu">
          <button
            type="button"
            className="explore-icon-btn"
            aria-label={`${query.refId} 更多操作`}
            aria-expanded={menuOpen}
            onClick={() => setMenuOpen(v => !v)}
          >
            <MoreHorizontal size={15} />
          </button>
          {menuOpen ? (
            <div className="explore-menu" role="menu" onMouseLeave={() => setMenuOpen(false)}>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onInspect(); }}>
                检查查询
              </button>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onDuplicate(); }}>
                <Copy size={13} /> 复制查询
              </button>
              <button type="button" role="menuitem" disabled={index === 0} onClick={() => { setMenuOpen(false); onMove(-1); }}>
                <ChevronUp size={13} /> 上移
              </button>
              <button type="button" role="menuitem" onClick={() => { setMenuOpen(false); onMove(1); }}>
                <ChevronDown size={13} /> 下移
              </button>
              <button
                type="button"
                role="menuitem"
                onClick={() => { setMenuOpen(false); onChange({ disabled: !query.disabled }); }}
              >
                {query.disabled ? '启用查询' : '禁用查询'}
              </button>
              <span className="explore-menu-sep" />
              <button type="button" role="menuitem" className="danger" onClick={() => { setMenuOpen(false); onDelete(); }}>
                <Trash2 size={13} /> 删除查询
              </button>
            </div>
          ) : null}
        </div>
      </header>

      {expanded ? (
        <div className="explore-query-body">
          {isExpression ? (
            <div className="explore-expression" data-testid={`explore-expression-${query.refId}`}>
              <label>
                <span>Expression</span>
                <textarea
                  value={query.expression ?? ''}
                  onChange={e => onChange({ expression: e.target.value, type: 'math' })}
                  onKeyDown={e => {
                    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                      e.preventDefault();
                      onRun();
                    }
                  }}
                  spellCheck={false}
                  aria-label={`${query.refId} 表达式`}
                  placeholder="$A / $B * 100"
                />
              </label>
              <code>Grafana __expr__ math · 引用 $A / $B</code>
            </div>
          ) : mode === 'builder' ? (
            <div className="explore-builder" data-testid={`explore-builder-${query.refId}`}>
              <label className="explore-builder-metric">
                <span>指标</span>
                <input
                  value={metric}
                  list={`metric-names-${query.refId}`}
                  onChange={e => {
                    const nextMetric = e.target.value.trim();
                    const suggestion = suggestions.find(item => item.name === nextMetric);
                    const nextType = suggestion?.type || (nextMetric === metric ? effectiveType : '');
                    if (suggestion) onMetricType?.(suggestion.name, suggestion.type);
                    if (!nextMetric) {
                      onChange({ expr: '' });
                      return;
                    }
                    const defaults = builderOptionsForType(nextType);
                    patchExpr(buildBuilderExpr({
                      metric: nextMetric,
                      type: nextType,
                      timeFn: defaults.defaultTimeFn,
                      spaceFn: defaults.defaultSpaceFn,
                      timeWindow: agg.timeWindow || '5m',
                      by: agg.by,
                      matchers,
                    }));
                  }}
                  placeholder="选择或输入指标名"
                  spellCheck={false}
                  aria-label={`${query.refId} 指标`}
                />
                <datalist id={`metric-names-${query.refId}`}>
                  {suggestions.map(item => (
                    <option value={item.name} key={item.name}>{item.type || 'unknown'} {item.unit ? `· ${item.unit}` : ''}</option>
                  ))}
                </datalist>
              </label>
              {metric && !metricType ? (
                <div className="explore-builder-warning" role="status">
                  指标类型未知：Builder 只使用 avg 默认值，不会自动当 counter；请确认类型后再保存。
                </div>
              ) : null}
              <div className="explore-builder-matchers">
                {matchers.map(m => (
                  <span className="explore-matcher-chip" key={`${m.label}-${m.op}-${m.value}`}>
                    <code>{m.label}{m.op}"{m.value}"</code>
                    <button
                      type="button"
                      aria-label={`移除 ${m.label}`}
                      onClick={() => patchExpr(setLabelMatcher(query.expr, m.label, null))}
                    >
                      <X size={11} />
                    </button>
                  </span>
                ))}
                <input
                  value={labelDraft}
                  onChange={e => setLabelDraft(e.target.value)}
                  list={`label-names-${query.refId}`}
                  placeholder="标签"
                  aria-label="标签名"
                  spellCheck={false}
                />
                <datalist id={`label-names-${query.refId}`}>
                  {labels.map(l => <option value={l.name} key={l.name} />)}
                </datalist>
                <span>=</span>
                <input
                  value={valueDraft}
                  onChange={e => setValueDraft(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Enter') addMatcher();
                  }}
                  placeholder="值"
                  aria-label="标签值"
                  spellCheck={false}
                />
                <button type="button" className="explore-mini-btn" onClick={addMatcher}>添加</button>
              </div>
              <div className="explore-builder-options">
                <label>
                  <span>时间聚合</span>
                  <select
                    value={typeOptions.timeFns.includes(agg.timeFn || '') ? (agg.timeFn || '') : '__unsupported'}
                    onChange={e => rebuild({ timeFn: e.target.value })}
                    aria-label="时间聚合"
                    data-testid={`explore-time-agg-${query.refId}`}
                  >
                    {typeOptions.timeFns.map(fn => <option value={fn} key={fn}>{fn || '不叠加'}</option>)}
                    {!typeOptions.timeFns.includes(agg.timeFn || '') ? (
                      <option value="__unsupported" disabled>{agg.timeFn}（当前类型不支持）</option>
                    ) : null}
                  </select>
                </label>
                <label>
                  <span>窗口</span>
                  <input
                    value={agg.timeWindow || '5m'}
                    onChange={e => rebuild({ timeWindow: e.target.value.trim() || '5m' })}
                    aria-label="时间聚合窗口"
                    spellCheck={false}
                  />
                </label>
                <label>
                  <span>空间聚合</span>
                  <select
                    value={typeOptions.spaceFns.includes(agg.spaceFn || 'avg') ? (agg.spaceFn || 'avg') : '__unsupported'}
                    onChange={e => rebuild({ spaceFn: e.target.value })}
                    aria-label="空间聚合"
                    data-testid={`explore-space-agg-${query.refId}`}
                  >
                    {typeOptions.spaceFns.map(fn => <option value={fn} key={fn}>{fn}</option>)}
                    {!typeOptions.spaceFns.includes(agg.spaceFn || 'avg') ? (
                      <option value="__unsupported" disabled>{agg.spaceFn}（当前类型不支持）</option>
                    ) : null}
                  </select>
                </label>
                <label>
                  <span>分组 by</span>
                  <input
                    value={agg.by.join(', ')}
                    onChange={e => rebuild({ by: e.target.value.split(',').map(v => v.trim()).filter(Boolean) })}
                    placeholder="service, method"
                    aria-label="分组标签"
                    spellCheck={false}
                  />
                </label>
              </div>
            </div>
          ) : (
            <textarea
              className="explore-code-editor"
              value={query.expr}
              onChange={e => onChange({ expr: e.target.value, editorMode: 'code' })}
              onKeyDown={e => {
                if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
                  e.preventDefault();
                  onRun();
                }
              }}
              spellCheck={false}
              aria-label={`${query.refId} PromQL`}
              placeholder="输入 PromQL，例如 sum(rate(http_requests_total[5m]))"
              data-testid={`explore-expr-${query.refId}`}
            />
          )}
          <div className="explore-query-options">
            <label>
              <span>Legend</span>
              <input
                value={query.legendFormat ?? ''}
                onChange={e => onChange({ legendFormat: e.target.value })}
                placeholder="{{service}}"
                spellCheck={false}
              />
            </label>
            <label>
              <span>Max data points</span>
              <input
                type="number"
                min={50}
                max={2000}
                value={query.maxDataPoints ?? 500}
                onChange={e => onChange({ maxDataPoints: Number(e.target.value) || 500 })}
              />
            </label>
            <label>
              <span>Min interval</span>
              <input
                value={query.interval ?? ''}
                onChange={e => onChange({ interval: e.target.value })}
                placeholder="15s"
                spellCheck={false}
              />
            </label>
            <label className="explore-query-preview">
              <span>PromQL</span>
              <code title={query.expr}>{query.expr || '—'}</code>
            </label>
          </div>
          {error ? <div className="explore-inline-error">{error}</div> : null}
        </div>
      ) : null}
    </article>
  );
}

function parseAggregation(expr: string): {
  spaceFn: string;
  by: string[];
  timeFn: string;
  timeWindow: string;
} {
  const timeMatch = /\b(rate|irate|increase|avg_over_time|sum_over_time|min_over_time|max_over_time|count_over_time)\s*\([^)]*\[([^\]]+)\]/.exec(expr);
  const spaceMatch = /^\s*([a-z_]+)(?:\s+by\s*\(([^)]*)\))?\s*\(/i.exec(expr);
  return {
    timeFn: timeMatch?.[1] ?? '',
    timeWindow: timeMatch?.[2] ?? '5m',
    spaceFn: spaceMatch?.[1] && /^(sum|avg|min|max|count|stddev|stdvar|p90)$/.test(spaceMatch[1].toLowerCase())
      ? spaceMatch[1].toLowerCase()
      : 'avg',
    by: (spaceMatch?.[2] ?? '').split(',').map(v => v.trim()).filter(Boolean),
  };
}

