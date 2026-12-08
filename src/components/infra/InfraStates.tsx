// P5 四态里的三件套（骨架 / 原地错误 / 空态）：正常态由 InfraTable 负责。
//
// 三者都按 R6 的几何压成「表格里的一块」而不是「整屏的大卡片」：
//   - 骨架：表头 32 + 行 28，加载完成时布局不跳；
//   - 错误：一条单行黄条（原因 + 重试），横向占满、纵向 32px，不遮住下面的旧数据；
//   - 空态：一行说明 + 一个主行动，没有 .empty 的大留白与 48px 图标框。
//
// 两条都仍挂 .empty（状态块语义）：外部检查按 `.empty button` 找「这一页有可操作内容」，
// 而 .empty 的 40px 留白与居中由行内样式覆盖，所以不会再拦成一块大留白。
import { Skeleton } from '@obs/ui';
import { INFRA_PATH, type InfraKind } from './infraApi';
import type { ApiFailure } from './useInfra';

/** 骨架：与表格同高（表头 32 + 8 行 28），加载完成时布局不跳。 */
export function InfraSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div aria-busy="true" data-testid="infra-skeleton">
      <Skeleton className="w-full" style={{ height: 32 }} />
      {Array.from({ length: rows }).map((_, i) => (
        <div key={i} style={{ padding: '0 8px' }}>
          <Skeleton className="w-full" style={{ height: 28, marginTop: 1 }} />
        </div>
      ))}
    </div>
  );
}

/**
 * 失败提示按状态码分档。503 是本项目最常见的失败（后端没有配置 Prometheus 地址），
 * 必须明说「数据源未配置」并指出这是部署配置问题；404 说明端点还没上线（契约由后端车道
 * 实现）。两种情况都只给「重试」，不给任何伪造的空表。
 */
export function infraErrorHint(failure: ApiFailure, kind: InfraKind): string {
  switch (failure.status) {
    case 503:
      return '数据源未配置：后端进程没有指向 Prometheus 协议地址（PROM_URL）。这是部署配置问题，不是页面查询写错；配好后点重试即可。';
    case 404:
      return `接口不存在：后端还没有 /api/v1/infra/${INFRA_PATH[kind]} 端点。端点上线后点重试即可，本页不显示伪造的空表。`;
    case 0:
      return '无法连接后端：确认服务在 127.0.0.1:18700 运行，或检查网络。';
    default:
      return `可以重试；若持续失败，确认 Prometheus 正在抓取该${kind === 'host' ? '主机' : '实例'}的 exporter。`;
  }
}

/** 单行错误条：一行高（32px），原因超出宽度时省略号 + title 全文；有旧数据时表格照旧显示在下面。 */
export function InfraError({ failure, kind, onRetry }: { failure: ApiFailure; kind: InfraKind; onRetry: () => void }) {
  const hint = infraErrorHint(failure, kind);
  const msg = `${failure.status ? `HTTP ${failure.status} · ` : ''}${failure.message}`;
  return (
    <div
      className="empty"
      data-testid="infra-error"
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

/** 空态：一行说明 + 一个主行动（P5 只留一个动作，避免选择困难；也不再套大卡片）。 */
export function InfraEmpty({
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
    <div
      className="empty"
      data-testid="infra-empty"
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
      <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis' }} title={desc}>
        <b style={{ fontWeight: 600, color: 'var(--t1)' }}>{title}</b>
        <span className="dim"> · {desc}</span>
      </span>
      <span className="spacer" />
      <button className="sg-btn primary" onClick={onAction} style={{ flex: '0 0 auto' }}>{actionLabel}</button>
    </div>
  );
}
