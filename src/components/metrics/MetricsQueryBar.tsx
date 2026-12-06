// P1 查询条：`[指标名] [PromQL 表达式] [运行]` + `[聚合] [分组 by] [步长] [公式]`。
//
// 照搬 SigNoz MetricsExplorer 的部分：表达式可编辑、聚合/分组是下拉、图上有图例统计；
// 我们的改造：聚合/分组/步长每次改动都**重写一次可见的 PromQL**（不藏"魔法表达式"），
// 用户能直接在框里看明白页面替他写了什么，再手改。
import { Input, Textarea } from '@obs/ui';
import { Play, RefreshCw } from 'lucide-react';
import { AGGREGATIONS, STEP_OPTIONS, type Aggregation } from '../../data/metrics';

export interface MetricsQueryBarProps {
  /** 当前选中的目录指标名；空串 = 手写 PromQL，聚合/分组只作为下次生成时的偏好。 */
  metric: string;
  metricType: string;
  expr: string;
  onExprChange: (v: string) => void;
  onRun: () => void;
  agg: Aggregation;
  onAgg: (v: Aggregation) => void;
  group: string;
  onGroup: (v: string) => void;
  /** 分组下拉候选：元数据标签 ∪ 本次结果里出现的标签（都是真实标签名）。 */
  groupOptions: string[];
  step: string;
  /** 自动步长解析出的实际值，用于在「自动」旁边标出真实步长。 */
  resolvedStep: string;
  onStep: (v: string) => void;
  formula: string;
  onFormula: (v: string) => void;
  formulaError: string | null;
  loading: boolean;
  onOpenDetail: () => void;
}

const selectClass =
  'h-7 rounded-md border border-line-2 bg-surface px-1.5 font-sans text-note text-t1 focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-primary/30 focus-visible:outline-none';

export function MetricsQueryBar(p: MetricsQueryBarProps) {
  const stepValue = p.step === 'auto' ? `自动（${p.resolvedStep}）` : undefined;
  return (
    <div className="sg-toolbar flex shrink-0 flex-col gap-1.5 border-b border-line bg-surface px-3 py-2">
      <div className="flex items-center gap-2">
        <button
          type="button"
          data-testid="metrics-metric-name"
          onClick={p.onOpenDetail}
          title={p.metric ? `查看 ${p.metric} 的元数据` : '还没有选中指标（从左侧目录选一个）'}
          className="sg-btn inline-flex h-ctl max-w-[220px] shrink-0 items-center gap-1 rounded-ctl border border-line-2 bg-surface px-2 text-note text-t2 hover:bg-surface-2"
        >
          <span className="text-t3">指标</span>
          <span className="mono sg-mono truncate font-medium text-t1">{p.metric || '（手写 PromQL）'}</span>
        </button>

        <Textarea
          rows={1}
          value={p.expr}
          onChange={e => p.onExprChange(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              p.onRun();
            } else if (e.key === 'Escape') {
              e.currentTarget.blur();
            }
          }}
          spellCheck={false}
          aria-label="PromQL 表达式"
          data-testid="metrics-expr"
          placeholder="PromQL，例如 sum by (service) (rate(http_requests_total[5m]))（回车运行，Shift+回车换行）"
          className="h-ctl min-h-0 flex-1 resize-none py-1.5 font-mono text-note"
        />

        <button
          type="button"
          data-testid="metrics-run"
          onClick={p.onRun}
          title="运行查询（Enter）"
          className="sg-btn inline-flex h-ctl shrink-0 items-center gap-1 rounded-ctl border border-transparent bg-primary px-3 text-note font-medium text-white hover:bg-primary/90"
        >
          {p.loading ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
          运行
        </button>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-note text-t3">
        <label className="flex items-center gap-1">
          聚合
          <select
            data-testid="metrics-agg"
            aria-label="聚合函数"
            className={selectClass}
            value={p.agg}
            onChange={e => p.onAgg(e.target.value as Aggregation)}
          >
            {AGGREGATIONS.map(a => (
              <option key={a} value={a}>
                {a}
              </option>
            ))}
          </select>
        </label>

        <label className="flex items-center gap-1">
          分组 by
          <select
            data-testid="metrics-group"
            aria-label="分组标签"
            className={selectClass}
            value={p.group}
            onChange={e => p.onGroup(e.target.value)}
          >
            <option value="">不分组</option>
            {p.groupOptions.map(g => (
              <option key={g} value={g}>
                {g}
              </option>
            ))}
          </select>
        </label>

        <label className="flex items-center gap-1">
          步长
          <select
            data-testid="metrics-step"
            aria-label="步长"
            className={selectClass}
            value={p.step}
            onChange={e => p.onStep(e.target.value)}
          >
            {STEP_OPTIONS.map(o => (
              <option key={o.value} value={o.value}>
                {o.label}
              </option>
            ))}
          </select>
          {stepValue ? <span className="text-[11px] text-t3">实际 {stepValue}</span> : null}
        </label>

        <label className="flex items-center gap-1">
          公式
          <Input
            data-testid="metrics-formula"
            aria-label="公式"
            className="h-7 w-[190px] font-mono text-note"
            value={p.formula}
            onChange={e => p.onFormula(e.target.value)}
            placeholder="#1/#2*100（可选）"
          />
        </label>

        <span className="text-[11px]">
          {p.metric ? '改聚合/分组会用目录指标重写表达式' : '手写表达式；改聚合/分组不会重写它'}
          {p.metricType ? ` · 类型 ${p.metricType}` : ''}
        </span>
        {p.formulaError ? (
          <span className="text-bad" role="alert">
            公式无法解析：{p.formulaError}
          </span>
        ) : p.formula.trim() ? (
          <span className="text-t3">公式 #n 指本次查询返回的第 n 条序列（客户端四则运算）</span>
        ) : null}
      </div>
    </div>
  );
}
