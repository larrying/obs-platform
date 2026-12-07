// P5 三件套（链路版）：空态 / 800ms 骨架屏 / 原地错误块 + 「命中数取自哪个接口字段」。
//
// 与日志页的 ResultStates 同规格，只把文案和 testid 换成链路的：日志页的组件里写死了
// 「日志查询失败」「logs-hit-count」，链路页直接复用会让人以为点错了页面。
import type { ReactNode } from 'react';
import { Button, Empty, Skeleton } from '@obs/ui';
import { CircleAlert, RefreshCw, Search } from 'lucide-react';
import type { ApiFailure } from '../logs/useLogQuery';

/** 列表卡片高度（骨架屏与真实卡片同高，加载完成时不跳动）。 */
export const TRACE_CARD_H = 40;

export function TraceSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div className="flex flex-1 flex-col gap-2 p-3" aria-busy="true" data-testid="traces-skeleton">
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 rounded-ctl border border-line px-3" style={{ height: TRACE_CARD_H }}>
          <Skeleton className="h-3 w-40" />
          <Skeleton className="h-3 w-20" />
          <Skeleton className="h-2 flex-1" />
          <Skeleton className="h-3 w-16" />
        </div>
      ))}
    </div>
  );
}

/** 原地错误块：状态码 + 中文原因 + 重试；不整页白屏、不弹 toast 了事（P5）。 */
export function TraceErrorBlock({ failure, onRetry }: { failure: ApiFailure; onRetry: () => void }) {
  return (
    <div
      className="flex flex-1 flex-col items-center justify-center gap-2 px-4 py-10 text-center"
      role="alert"
      data-testid="traces-error"
    >
      <CircleAlert className="h-8 w-8 text-bad" />
      <div className="font-sans text-ctl font-medium text-t1">链路查询失败</div>
      <div className="max-w-2xl font-mono text-note text-t2 break-all">
        {failure.status ? `HTTP ${failure.status} · ` : ''}
        {failure.message}
      </div>
      <div className="max-w-xl text-note text-t3">
        {failure.status === 0
          ? '无法连接后端：确认服务已在 127.0.0.1:18700 运行。'
          : '可以重试；若持续失败请检查过滤表达式与时间范围。'}
      </div>
      <Button onClick={onRetry} className="sg-btn mt-1 gap-1.5">
        <RefreshCw className="h-3.5 w-3.5" />
        重试
      </Button>
    </div>
  );
}

/** 已有上一次结果时不清空结果，只在结果上方提示本次刷新失败。 */
export function TraceErrorBanner({ failure, onRetry }: { failure: ApiFailure; onRetry: () => void }) {
  return (
    <div
      className="flex items-center gap-2 border-b border-bad/40 bg-bad/10 px-4 py-1.5 text-note text-bad"
      role="alert"
      data-testid="traces-error-banner"
    >
      <CircleAlert className="h-3.5 w-3.5 shrink-0" />
      <span className="min-w-0 truncate">
        刷新失败{failure.status ? `（HTTP ${failure.status}）` : ''}：{failure.message}；下方仍是上一次成功的结果
      </span>
      <button type="button" className="sg-link ml-auto shrink-0 text-primary hover:underline" onClick={onRetry}>
        重试
      </button>
    </div>
  );
}

/** 空态：一句解释 + 一个可执行动作（P5 只给一个动作，避免选择困难）。 */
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
    <div className="flex flex-1 items-center justify-center" data-testid={testId ?? 'traces-empty'}>
      <Empty
        icon={<Search className="h-6 w-6" />}
        title={title}
        desc={desc}
        action={<Button className="sg-btn" onClick={onAction}>{actionLabel}</Button>}
      />
    </div>
  );
}

/**
 * 命中数自证：N 原样取自接口字段（rows→total、series→分桶之和、scalar→value），
 * 并在旁边写清取的是哪一个，便于用 curl 手工核对。
 */
export function TraceHitCount({ n, source, extra }: { n: number; source: string; extra?: ReactNode }) {
  return (
    <div className="flex items-center gap-2 text-note">
      <span data-testid="traces-hit-count" className="font-medium text-t1">
        本次查询命中 <b className="sg-num font-semibold">{n.toLocaleString('zh-CN')}</b> 条
      </span>
      <span className="sg-sub" data-testid="traces-hit-source">
        {source}
      </span>
      {extra}
    </div>
  );
}
