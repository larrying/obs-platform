// P5 三件套：骨架屏 / 原地错误块 / 空态。三个状态都必须保持结果区高度，
// 否则加载完成时整页会跳一下（日志页最容易出现的就是这种跳动）。
import type { ReactNode } from 'react';
import { Button, Empty, Skeleton } from '@obs/ui';
import { CircleAlert, RefreshCw, Search } from 'lucide-react';
import type { ApiFailure } from './useLogQuery';

/** 列表行高（R4：26px）——虚拟滚动、骨架屏、键盘滚动三处共用同一个常量。 */
export const LOG_ROW_H = 26;

/** 结果区计数条（.sg-panel-h）高度：与表头同为 32px。 */
export const RESULT_HEAD_H = 32;

/** 骨架屏：行高与真实列表一致（26px），保持布局高度不跳动。 */
export function ResultSkeleton({ rows = 12 }: { rows?: number }) {
  return (
    <div className="flex flex-1 flex-col" aria-busy="true" data-testid="logs-skeleton">
      <div className="flex items-center gap-3 border-b border-line px-3" style={{ height: RESULT_HEAD_H }}>
        <Skeleton className="h-4 w-44" />
        <Skeleton className="h-4 w-24" />
        <Skeleton className="ml-auto h-4 w-16" />
      </div>
      <div className="flex flex-col">
        {Array.from({ length: rows }).map((_, i) => (
          <div key={i} className="flex items-center gap-3 border-b border-line px-4" style={{ height: LOG_ROW_H }}>
            <Skeleton className="h-3 w-6" />
            <Skeleton className="h-3 w-24" />
            <Skeleton className="h-3 w-12" />
            <Skeleton className="h-3 w-28" />
            <Skeleton className="h-3 flex-1" />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * 原地错误块：状态码 + 中文原因 + 重试按钮。
 * 不弹 toast、不整页白屏——错误必须留在结果区里，和「没有数据」区分开。
 */
export function ErrorBlock({ failure, onRetry, hint }: { failure: ApiFailure; onRetry: () => void; hint?: string }) {
  const unreachable = failure.status === 0;
  return (
    <div
      className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-10 text-center"
      role="alert"
      data-testid="logs-error"
    >
      <CircleAlert className="h-8 w-8 text-bad" />
      <div className="font-sans text-ctl font-medium text-t1">日志查询失败</div>
      <div className="max-w-2xl font-mono text-note text-t2 break-all">
        {failure.status ? `HTTP ${failure.status} · ` : ''}
        {failure.message}
      </div>
      <div className="max-w-xl text-note text-t3">
        {hint ?? (unreachable ? '无法连接后端：确认服务已在 127.0.0.1:18700 运行。' : '可以重试；若持续失败请检查过滤条件与时间范围。')}
      </div>
      <Button onClick={onRetry} className="mt-1 gap-1.5">
        <RefreshCw className="h-3.5 w-3.5" />
        重试
      </Button>
    </div>
  );
}

/** 顶部错误条：已有上一次结果时不清空结果，只在结果上方提示本次刷新失败。 */
export function ErrorBanner({ failure, onRetry }: { failure: ApiFailure; onRetry: () => void }) {
  return (
    <div
      className="flex items-center gap-2 border-b border-bad/40 bg-bad/10 px-4 py-1.5 text-note text-bad"
      role="alert"
      data-testid="logs-error-banner"
    >
      <CircleAlert className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 truncate">
        刷新失败{failure.status ? `（HTTP ${failure.status}）` : ''}：{failure.message}；下方仍是上一次成功的结果
      </span>
      <button type="button" className="ml-auto shrink-0 text-primary hover:underline" onClick={onRetry}>
        重试
      </button>
    </div>
  );
}

/** 空态：图标 + 一句解释 + 一个可执行动作（P5 只允许一个动作，避免选择困难）。 */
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
    <div className="flex flex-1 items-center justify-center" data-testid={testId ?? 'logs-empty'}>
      <Empty
        icon={<Search className="h-6 w-6" />}
        title={title}
        desc={desc}
        action={<Button onClick={onAction}>{actionLabel}</Button>}
      />
    </div>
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
