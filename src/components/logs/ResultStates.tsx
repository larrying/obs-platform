// 日志页四态：骨架屏 / 原地错态 / 未配置态 / 空态。
//
// R7 起这四种状态都由 src/ui.tsx 里的同一组组件（SkeletonRows / FailureLine / EmptyBlock）
// 渲染：几何与文案结构（原因 → 可做什么 → 重试）不再由本文件各自定义，本文件只保留
// 日志页自己的文案、行高常量与 data-testid。
//
// 三个状态都必须保持结果区高度，否则加载完成时整页会跳一下（日志页最容易出现的就是这种跳动）。
import type { ReactNode } from 'react';
import { EmptyBlock as EmptyState, SkeletonRows, FailureLine } from '../../ui';
import type { ApiFailure } from './useLogQuery';

/** 列表行高（R4：26px）——虚拟滚动、骨架屏、键盘滚动三处共用同一个常量。 */
export const LOG_ROW_H = 26;

/** 结果区计数条（.sg-panel-h）高度：与表头同为 32px。 */
export const RESULT_HEAD_H = 32;

/** 骨架屏：表头 32 + n 行 26，与真实日志行同高，加载完成时不跳动。 */
export function ResultSkeleton({ rows = 12 }: { rows?: number }) {
  return <SkeletonRows n={rows} head rowH={LOG_ROW_H} testId="logs-skeleton" />;
}

/**
 * 原地错态：503 = 数据源未配置（黄条单行 40），其余 = 红条两行 56（原因 + 可做什么 + 重试）。
 * 不弹 toast、不整页白屏——错误必须留在结果区里，和「没有数据」区分开。
 */
export function ErrorBlock({ failure, onRetry }: { failure: ApiFailure; onRetry: () => void }) {
  return (
    <FailureLine
      failure={failure}
      subject="日志查询"
      endpoint="POST /api/v1/query（signal=logs）"
      example="过滤表达式"
      onRetry={onRetry}
      testId="logs-error"
    />
  );
}

/** 顶部错误条：已有上一次结果时不清空结果，只在结果上方提示本次刷新失败（与错态同一个组件）。 */
export function ErrorBanner({ failure, onRetry }: { failure: ApiFailure; onRetry: () => void }) {
  return (
    <FailureLine
      failure={failure}
      subject="日志刷新"
      endpoint="POST /api/v1/query（signal=logs）"
      example="过滤表达式"
      next="下方仍是上一次成功的结果；点重试重新查询"
      onRetry={onRetry}
      testId="logs-error-banner"
    />
  );
}

/** 空态：一句解释 + 一个可执行动作（只允许一个动作，避免选择困难）。 */
export function EmptyBlock({
  title,
  desc,
  actionLabel,
  onAction,
  testId,
}: {
  title: string;
  desc: string;
  actionLabel: string;
  onAction: () => void;
  testId?: string;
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
      testId={testId ?? 'logs-empty'}
    />
  );
}

/**
 * 数字自证：`N` 不是行数估算，而是「原样取自接口的哪个字段」。
 * 详情写在 source 里（rows.length / scalar.value），页面底部与报告可以逐字对照。
 */
export function HitCount({ n, source, extra }: { n: number; source: string; extra?: ReactNode }) {
  return (
    <div className="flex min-w-0 items-center gap-2 text-note">
      <span data-testid="logs-hit-count" className="shrink-0 font-medium text-t1">
        本次查询命中 <b className="sg-num font-semibold tabular-nums">{n.toLocaleString('zh-CN')}</b> 条
      </span>
      <span className="min-w-0 truncate text-t3" data-testid="logs-hit-source" title={source}>
        {source}
      </span>
      {extra}
    </div>
  );
}
