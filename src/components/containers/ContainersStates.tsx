// 容器页的 P5 三件套：骨架屏 / 原地错误条 / 空态。
//
// 三者的 testid 是 DOM 契约（containers-skeleton / containers-error / containers-empty），
// 主线测试直接按它们断言「慢请求出骨架、503 出错误条并保留上次结果、无数据出空态」。
//
// 几何按 docs/ui-review.md R6：三者都是「表格里的一块」，不是整屏大卡片——
// 骨架与表格同高（表头 32 + 行 28），错误是一条 32px 单行黄条，空态是一行说明 + 一个主行动。
// 错误条/空态仍挂 .empty（状态块语义，外部检查按 `.empty button` 找可操作按钮），
// 但 .empty 的 40px 留白与居中全被行内样式覆盖。
import type { ReactNode } from 'react';
import type { ContainersFailure } from './useContainers';

/** 骨架屏：表头 32 + n 行 28，高度与正常表格一致，加载完成时不跳。 */
export function ContainersSkeleton({ n = 8 }: { n?: number }) {
  return (
    <div data-testid="containers-skeleton" aria-busy="true">
      <div className="skel" style={{ height: 32 }} />
      {Array.from({ length: n }).map((_, i) => (
        <div key={i} className="skel" style={{ height: 28, marginTop: 1 }} />
      ))}
    </div>
  );
}

/**
 * 错误条：一行高（32px），状态码 + 后端中文原因 + 重试。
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
  const msg = failure.status ? `HTTP ${failure.status} · ${failure.message}` : failure.message;
  return (
    <div
      className="empty"
      data-testid="containers-error"
      role="alert"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        height: 32,
        padding: '0 10px',
        background: 'color-mix(in srgb, var(--warn) 12%, var(--surface))',
        borderBottom: '1px solid var(--line)',
        fontSize: 12,
        color: 'var(--t1)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
      }}
    >
      <b style={{ flex: '0 0 auto', fontWeight: 600, color: 'var(--warn)' }}>
        {failure.status === 503 ? '数据源未配置' : '加载失败'}
      </b>
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }} title={`${msg}｜${hint}`}>
        {msg} · {hint}
      </span>
      <span className="spacer" />
      <button className="sg-btn" onClick={onRetry} style={{ flex: '0 0 auto' }}>重试</button>
    </div>
  );
}

/** 空态：一行说明 + 一个可执行动作（P5 只留一个动作），不套大卡片。 */
export function ContainersEmpty({ main, why, action }: { main: string; why: string; action: ReactNode }) {
  return (
    <div
      className="empty"
      data-testid="containers-empty"
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 10,
        height: 44,
        padding: '0 10px',
        fontSize: 12.5,
        color: 'var(--t2)',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
      }}
    >
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }} title={why}>
        <b style={{ fontWeight: 600, color: 'var(--t1)' }}>{main}</b>
        <span className="dim"> · {why}</span>
      </span>
      <span className="spacer" />
      <span style={{ flex: '0 0 auto' }}>{action}</span>
    </div>
  );
}
