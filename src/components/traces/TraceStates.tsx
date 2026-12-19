// 链路页四态：空态 / 骨架屏 / 错态 / 未配置态 +「命中数取自哪个接口字段」。
//
// R7 起四种状态都由 src/ui.tsx 的同一组组件（SkeletonRows / FailureLine / EmptyBlock）渲染，
// 与日志页同规格：错态 ≤56px 横条（503 = 黄条单行 40）、空态 24px 留白 + 一个主行动、
// 骨架与真实行同高。日志页的组件里写死了「日志查询失败」「logs-hit-count」，
// 链路页复用会让人以为点错了页面，所以文案与 testid 仍由本文件给出。
import type { ReactNode } from 'react';
import { EmptyBlock, FailureLine, SkeletonRows } from '../../ui';
import type { ApiFailure } from '../logs/useLogQuery';

/** 列表卡片高度（骨架屏与真实卡片同高，加载完成时不跳动）。 */
export const TRACE_CARD_H = 40;

/**
 * 骨架屏：n 行 TRACE_CARD_H（列表视图没有表头，所以不画表头骨条）。
 * 行高跟随链路列表的 40px 真行（不是表格的 28px）——骨架的意义就是不跳，
 * 所以这里按列表视图的真实行高画。
 */
export function TraceSkeleton({ rows = 8 }: { rows?: number }) {
  return <SkeletonRows n={rows} rowH={TRACE_CARD_H} testId="traces-skeleton" />;
}

/** 错态：503 = 数据源未配置（黄条单行 40），其余 = 红条两行 56；不整页白屏、不弹 toast 了事。 */
export function TraceErrorBlock({ failure, onRetry }: { failure: ApiFailure; onRetry: () => void }) {
  return (
    <FailureLine
      failure={failure}
      subject="链路查询"
      endpoint="POST /api/v1/query（signal=traces）"
      example="过滤表达式"
      onRetry={onRetry}
      testId="traces-error"
    />
  );
}

/** 已有上一次结果时不清空结果，只在结果上方提示本次刷新失败（与错态同一个组件）。 */
export function TraceErrorBanner({ failure, onRetry }: { failure: ApiFailure; onRetry: () => void }) {
  return (
    <FailureLine
      failure={failure}
      subject="链路刷新"
      endpoint="POST /api/v1/query（signal=traces）"
      example="过滤表达式"
      next="下方仍是上一次成功的结果；点重试重新查询"
      onRetry={onRetry}
      testId="traces-error-banner"
    />
  );
}

/** 空态：一句解释 + 一个可执行动作（只给一个动作，避免选择困难）。 */
export function TraceEmpty({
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
    <EmptyBlock
      title={title}
      desc={desc}
      action={
        <button type="button" className="sg-btn primary" onClick={onAction}>
          {actionLabel}
        </button>
      }
      testId={testId ?? 'traces-empty'}
    />
  );
}

/**
 * 命中数：N 原样取自接口字段（rows→total、series→分桶之和、scalar→value），
 * 页面用自然的统计口径说明，不暴露接口字段名。
 */
export function TraceHitCount({ n, source, extra }: { n: number; source: string; extra?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-note">
      <span data-testid="traces-hit-count" className="font-medium text-t1">
        本次查询命中 <b className="sg-num font-semibold">{n.toLocaleString('zh-CN')}</b> 条
      </span>
      {source ? (
        <span className="sg-sub" data-testid="traces-hit-source" title={source}>
          {source}
        </span>
      ) : null}
      {extra}
    </div>
  );
}
