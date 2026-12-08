// 指标页四态：骨架屏 / 错态 / 未配置态 / 空态。//
// R7 起四种状态都由 src/ui.tsx 的同一组组件（SkeletonRows / FailureLine / EmptyBlock）渲染，
// 几何与文案结构（原因 → 可做什么 → 重试）不再由本文件各自定义；本文件只保留指标页的
// 文案、testid 与「表达式示例」这类页面参数。
import { EmptyBlock as EmptyState, FailureLine, SkeletonRows } from '../../ui';
import type { ApiFailure } from './useMetrics';

/** 图表区行高：与指标明细表行高一致（表头 32 + 行 28），加载完成时不跳。 */
const METRIC_ROW_H = 28;

/** 骨架屏：8 行 28（图表区没有表头，不画表头骨条，否则加载完会多出一条幽灵条）。 */
export function MetricsSkeleton() {
  return <SkeletonRows n={8} rowH={METRIC_ROW_H} testId="metrics-skeleton" />;
}

/**
 * 错态：503 = 「数据源未配置」（黄条单行 40，固定文案指出要设的环境变量），
 * 其余 = 红条两行 56。原因必须原样可查，不能退化成空图——
 * 空图会被误读成「这段时间真的没有数据」。
 */
export function MetricsError({ failure, onRetry }: { failure: ApiFailure; onRetry: () => void }) {
  return (
    <FailureLine
      failure={failure}
      subject="指标查询"
      endpoint="POST /api/v1/query_range"
      example="rate(http_requests_total[5m])"
      onRetry={onRetry}
      testId="metrics-error"
    />
  );
}

/** 空态：一句解释 + 一个可执行动作（只留一个动作，避免选择困难）。 */
export function MetricsEmpty({
  title,
  desc,
  actionLabel,
  onAction,
}: {
  title: string;
  desc: string;
  actionLabel: string;
  onAction: () => void;
}) {
  return (
    <EmptyState
      title={title}
      desc={desc}
      action={
        <button type="button" className="sg-btn primary" onClick={onAction}>
          {actionLabel}
        </button>
      }
      testId="metrics-empty"
    />
  );
}
