// P5 三件套：骨架屏 / 原地错误块 / 空态。三者都占满结果区高度，加载完成时页面不跳。
import type { ReactNode } from 'react';
import { Button, Empty, Skeleton } from '@obs/ui';
import { CircleAlert, LineChart } from 'lucide-react';
import type { ApiFailure } from './useMetrics';

/** 骨架屏：图表区 + 图例行的骨架，高度与正常布局一致。 */
export function MetricsSkeleton() {
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" aria-busy="true" data-testid="metrics-skeleton">
      <div className="flex flex-1 flex-col gap-2 rounded-lg border border-line bg-card p-3">
        <Skeleton className="h-4 w-40" />
        <Skeleton className="min-h-[160px] flex-1" />
      </div>
      <div className="flex flex-col gap-1.5 rounded-lg border border-line bg-card p-3">
        {Array.from({ length: 4 }).map((_, i) => (
          <div key={i} className="flex items-center gap-3">
            <Skeleton className="h-3 w-3 rounded-full" />
            <Skeleton className="h-3 w-56" />
            <Skeleton className="ml-auto h-3 w-14" />
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-3 w-14" />
            <Skeleton className="h-3 w-14" />
          </div>
        ))}
      </div>
    </div>
  );
}

/**
 * 原地错误块：状态码 + 后端中文原因 + 重试。
 * 503 是本项目最常见的失败（后端没有配置 Prometheus 地址），原因必须原样展示，
 * 不能退化成空图——空图会被误读成「这段时间真的没有数据」。
 */
export function MetricsError({ failure, onRetry, hint }: { failure: ApiFailure; onRetry: () => void; hint?: ReactNode }) {
  const defaultHint =
    failure.status === 503
      ? '数据源未配置：后端进程没有指向 Prometheus 协议地址（OBS_PROM_URL）。属于部署配置问题，不是表达式写错。'
      : failure.status === 400
        ? 'PromQL 不合法：按上面后端给出的原因修改表达式后重试。'
        : failure.status === 0
          ? '无法连接后端：确认服务在 127.0.0.1:18700 运行，或检查网络。'
          : '可以重试；若持续失败请检查表达式与时间范围。';
  return (
    <div
      className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-4 py-10 text-center"
      role="alert"
      data-testid="metrics-error"
    >
      <CircleAlert className="h-8 w-8 text-bad" />
      <div className="font-sans text-ctl font-medium text-t1">指标查询失败</div>
      <div className="max-w-2xl font-mono text-note break-all text-t2">
        {failure.status ? `HTTP ${failure.status} · ` : ''}
        {failure.message}
      </div>
      <div className="max-w-xl text-note text-t3">{hint ?? defaultHint}</div>
      <Button onClick={onRetry} className="mt-1">
        重试
      </Button>
    </div>
  );
}

/** 空态：图标 + 一句解释 + 一个可执行动作（P5 只留一个动作，避免选择困难）。 */
export function MetricsEmpty({
  title,
  desc,
  actionLabel,
  onAction,
  extra,
}: {
  title: string;
  desc: string;
  actionLabel: string;
  onAction: () => void;
  extra?: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center" data-testid="metrics-empty">
      <Empty
        icon={<LineChart className="h-6 w-6" />}
        title={title}
        desc={desc}
        action={
          <div className="flex flex-col items-center gap-2">
            <Button onClick={onAction}>{actionLabel}</Button>
            {extra}
          </div>
        }
      />
    </div>
  );
}
