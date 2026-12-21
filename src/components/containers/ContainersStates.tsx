// 容器页四态：骨架屏 / 错态 / 未配置态 / 空态。
//
// 三者的 testid 是 DOM 契约（containers-skeleton / containers-error / containers-empty），
// 主线测试直接按它们断言「慢请求出骨架、503 出错误条并保留上次结果、无数据出空态」。
//
// R7 起外观由 src/ui.tsx 的同一组组件（SkeletonRows / FailureLine / EmptyBlock）决定：
// 骨架是表头 32 + 行 28，错态是 ≤56px 横条（503 = 黄条单行 40），空态是 24px 留白 + 一个主行动。
// 错误条/空态仍挂 .empty（外部走查按 `.empty button` 找可操作按钮），留白与居中由行内样式覆盖。
import type { ReactNode } from 'react';
import { EmptyBlock, FailureLine, SkeletonRows } from '../../ui';
import type { ContainersFailure } from './useContainers';

/** 表格行高（表头 32 + 行 28），与真实表格一致，加载完成时不跳。 */
const CONTAINER_ROW_H = 28;

/** 骨架屏：表头 32 + n 行 28。 */
export function ContainersSkeleton({ n = 8 }: { n?: number }) {
  return <SkeletonRows n={n} head rowH={CONTAINER_ROW_H} testId="containers-skeleton" />;
}

/**
 * 错态：503 = 「数据源未配置：OBS_PROM_URL」（黄条单行 40），其余 = 红条两行 56。
 * 503 的原因必须原样说清楚：退化成空表会被误读成「这个窗口真的没有容器」。
 */
export function ContainersError({ failure, onRetry }: { failure: ContainersFailure; onRetry: () => void }) {
  return (
    <FailureLine
      failure={failure}
      subject="容器列表查询"
      endpoint="/api/v1/infra/container/kubernetes/instances"
      onRetry={onRetry}
      testId="containers-error"
    />
  );
}

/** 空态：一句说明 + 一个可执行动作（只留一个动作），不套大卡片。 */
export function ContainersEmpty({ main, why, action }: { main: string; why: string; action: ReactNode }) {
  return <EmptyBlock title={main} desc={why} action={action} testId="containers-empty" />;
}
