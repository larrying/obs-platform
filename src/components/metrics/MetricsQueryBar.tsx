// P1 查询条：两行，控件不再往上铺。
//   第一行：[指标名] [表达式（32px，回车运行）] [聚合] [分组 by] [步长] [运行]
//   第二行：[已运行的 PromQL 预览（等宽 11px 灰）] [公式] [图例统计开关]
// 聚合/分组/步长每次改动都**重写一次可见的 PromQL**（不藏"魔法表达式"），
// 用户能直接在框里看明白页面替他写了什么，再手改。原先靠在控件旁边堆提示语的说明，
// 现在只保留在 title 里（悬停可见），行内不再重复。
import { Button, Input, Textarea } from '@obs/ui';
import { Play, RefreshCw } from 'lucide-react';
import { AGGREGATIONS, STEP_OPTIONS, type Aggregation } from '../../data/metrics';

export interface MetricsQueryBarProps {
  /** 当前选中的目录指标名；空串 = 手写 PromQL，聚合/分组只作为下次生成时的偏好。 */
  metric: string;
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
  /** 自动步长解析出的实际值：只在 title 里出现（步长本身在上方统计行里已显示一次）。 */
  resolvedStep: string;
  onStep: (v: string) => void;
  /** 已提交（图上正在展示的那次）表达式：第二行只预览它，不跟草稿混在一起。 */
  submittedExpr: string;
  formula: string;
  onFormula: (v: string) => void;
  formulaError: string | null;
  /** 图例是否显示 avg/min/max/last。 */
  showStats: boolean;
  onShowStats: (v: boolean) => void;
  loading: boolean;
  onOpenDetail: () => void;
}

const selectClass =
  'h-ctl rounded-md border border-line-2 bg-surface px-1 font-sans text-note text-t1 focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-primary/30 focus-visible:outline-none';

export function MetricsQueryBar(p: MetricsQueryBarProps) {
  // 预览只描述「图上正在跑的那次查询」；草稿没跑过时补一个标记，避免两个框内容不一致却不说原因。
  const draftDirty = p.expr.trim() !== p.submittedExpr.trim();
  return (
    <div className="flex shrink-0 flex-col gap-[4px] border-b border-line bg-surface px-3 py-[4px]">
      <div className="flex h-ctl items-center gap-2">
        <Button
          type="button"
          variant="outline"
          data-testid="metrics-metric-name"
          onClick={p.onOpenDetail}
          title={p.metric ? `查看 ${p.metric} 的元数据` : '还没有选中指标（从左侧目录选一个）'}
          className="max-w-[180px] min-w-0 justify-start gap-1 bg-surface px-2"
        >
          <span className="shrink-0 text-note font-normal text-t3">指标</span>
          <span className="mono sg-mono min-w-0 truncate font-medium text-t1">{p.metric || '（手写 PromQL）'}</span>
        </Button>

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
          placeholder="PromQL，例如 sum by (service) (rate(http_requests_total[5m]))（回车运行）"
          className="h-ctl min-h-0 min-w-0 flex-1 resize-none py-1.5 font-mono text-note"
        />

        <label className="flex shrink-0 items-center gap-1 text-note text-t3">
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

        <label className="flex shrink-0 items-center gap-1 text-note text-t3">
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

        <label
          className="flex shrink-0 items-center gap-1 text-note text-t3"
          title={p.step === 'auto' ? `自动步长：${p.resolvedStep}` : undefined}
        >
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
        </label>

        <Button data-testid="metrics-run" onClick={p.onRun} title="运行查询（Enter）">
          {p.loading ? <RefreshCw className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
          运行
        </Button>
      </div>

      <div className="flex min-w-0 items-center gap-2 text-[11px] text-t3">
        <span
          data-testid="metrics-expr-preview"
          className="min-w-0 flex-1 truncate font-mono"
          title={p.submittedExpr || undefined}
        >
          {p.submittedExpr || '还没有运行的表达式'}
        </span>
        {draftDirty && p.submittedExpr ? <span className="shrink-0 text-warn">草稿未运行</span> : null}

        <label className="flex shrink-0 items-center gap-1">
          公式
          <Input
            data-testid="metrics-formula"
            aria-label="公式"
            className="h-[20px] w-[160px] py-0 font-mono text-[11px]"
            value={p.formula}
            onChange={e => p.onFormula(e.target.value)}
            placeholder="#1/#2*100"
            title="公式 #n 指本次查询返回的第 n 条序列（客户端四则运算，可选）"
          />
        </label>

        {p.formulaError ? (
          <span className="max-w-[220px] shrink-0 truncate text-bad" role="alert" title={p.formulaError}>
            公式无法解析：{p.formulaError}
          </span>
        ) : null}

        <label className="flex shrink-0 items-center gap-1" title="图例显示 avg/min/max/last（由接口 points 现算）">
          <input
            type="checkbox"
            data-testid="metrics-legend-stats"
            className="h-3 w-3 accent-primary"
            checked={p.showStats}
            onChange={e => p.onShowStats(e.target.checked)}
          />
          图例统计
        </label>
      </div>
    </div>
  );
}
