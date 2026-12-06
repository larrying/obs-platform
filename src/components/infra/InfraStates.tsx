// P5 四态里的三件套（骨架 / 原地错误 / 空态）：正常态由 InfraTable 负责。
// 三者都占满结果区高度，加载完成时页面不跳。
import { Skeleton } from '@obs/ui';
import { Empty, ErrorState } from '../../ui';
import { INFRA_PATH, type InfraKind } from './infraApi';
import type { ApiFailure } from './useInfra';

/** 骨架：与 .tbl.dense 的行高（--h-row-dense = 32px）一致，加载完成时布局不跳。 */
export function InfraSkeleton({ rows = 8 }: { rows?: number }) {
  return (
    <div className="flex flex-col gap-1 p-2" aria-busy="true" data-testid="infra-skeleton">
      <div className="flex items-center gap-3 px-1 pb-1">
        <Skeleton className="h-3 w-32" />
        <Skeleton className="h-3 w-16" />
        <Skeleton className="ml-auto h-3 w-24" />
      </div>
      {Array.from({ length: rows }).map((_, i) => (
        <Skeleton key={i} className="h-8 w-full" />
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

/** 原地错误块：状态码 + 后端中文原因 + 重试；有旧数据时由调用方保留旧表格。 */
export function InfraError({ failure, kind, onRetry }: { failure: ApiFailure; kind: InfraKind; onRetry: () => void }) {
  return (
    <div data-testid="infra-error" role="alert">
      <ErrorState
        msg={`${failure.status ? `HTTP ${failure.status} · ` : ''}${failure.message}`}
        hint={infraErrorHint(failure, kind)}
        onRetry={onRetry}
      />
    </div>
  );
}

/** 空态：一句解释 + 一个可执行动作（P5 只留一个动作，避免选择困难）。 */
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
    <div data-testid="infra-empty">
      <Empty
        main={title}
        why={desc}
        action={
          <button className="btn btn-primary" onClick={onAction}>
            {actionLabel}
          </button>
        }
      />
    </div>
  );
}
