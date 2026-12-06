// 容器页的 P5 三件套：骨架屏 / 原地错误块 / 空态。
//
// 三者的 testid 是 DOM 契约（containers-skeleton / containers-error / containers-empty），
// 主线测试直接按它们断言「慢请求出骨架、503 出错误块并保留上次结果、无数据出空态」。
import type { ReactNode } from 'react';
import { Empty, ErrorState, SkeletonRows } from '../../ui';
import type { ContainersFailure } from './useContainers';

/** 骨架屏：表头 + n 行骨架，高度与正常表格一致，加载完成时不跳。 */
export function ContainersSkeleton({ n = 8 }: { n?: number }) {
  return (
    <div data-testid="containers-skeleton" aria-busy="true">
      <div className="skel skel-row" style={{ height: 28 }} />
      <SkeletonRows n={n} />
    </div>
  );
}

/**
 * 错误块：状态码 + 后端中文原因 + 重试。
 * 503 的原因（指标数据源未配置：请设置 PROM_URL）必须原样展示：
 * 退化成空表会被误读成「这个窗口真的没有容器」。
 */
export function ContainersError({ failure, onRetry }: { failure: ContainersFailure; onRetry: () => void }) {
  const hint =
    failure.status === 503
      ? '指标数据源未配置：后端进程没有指向 Prometheus 协议地址（PROM_URL）。属于部署配置问题，不是筛选写错；配好 PROM_URL 后本页自动恢复。'
      : failure.status === 404
        ? '后端没有这个接口（HTTP 404）：容器页只展示 /api/v1/infra/containers 的真实返回，接口上线前不填任何占位数据。'
        : failure.status === 400
          ? '请求参数被后端拒绝（时间范围或筛选不合法）：调整时间范围后重试。'
          : failure.status === 502
            ? '指标上游（Prometheus 协议端点）查询失败：上面的原因是上游原样返回的，稍后重试；持续失败说明采集端或指标名有问题。'
          : failure.status === 0
            ? '没有拿到后端响应：确认后端进程在运行，或稍后重试。'
            : '可以重试；若持续失败请检查后端日志里的 /api/v1/infra/containers。';
  return (
    <div data-testid="containers-error">
      <ErrorState msg={failure.status ? `HTTP ${failure.status} · ${failure.message}` : failure.message} hint={hint} onRetry={onRetry} />
    </div>
  );
}

/** 空态：一句解释 + 一个可执行动作（P5 只留一个动作）。 */
export function ContainersEmpty({ main, why, action }: { main: string; why: string; action: ReactNode }) {
  return (
    <div data-testid="containers-empty">
      <Empty main={main} why={why} action={action} />
    </div>
  );
}
