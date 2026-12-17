// TanStack Query v5 的全局默认值与查询键工厂。
import { QueryClient } from '@tanstack/react-query';
import { isApiError } from './errors';

/** 15s 内重复挂载/切换页面不重新打网络；超过 15s 才认为数据可能过期。 */
export const STALE_TIME_MS = 15_000;

export function createObsQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        staleTime: STALE_TIME_MS,
        // 看板是“回到页面时该更新”而不是“窗口一聚焦就闪一次”。
        refetchOnWindowFocus: false,
        // retry 1 次：5xx/网络抖动重试一次（后端 /series 自己也重试一次 SQLITE_BUSY）；
        // 4xx 是请求本身不对（参数/权限/404），重试只会把同样的错误再打一遍。
        retry: (failureCount, error) => {
          if (isApiError(error) && error.isClientError) return false;
          return failureCount < 1;
        },
      },
    },
  });
}

/** 列表/时序查询的参数集合（win、env、service、query...）。 */
export type ListParams = Record<string, string | number | boolean | undefined>;

/**
 * 查询键工厂：键是缓存身份，不是端点清单。
 * 同一个资源的所有键都以资源名开头，方便按前缀失效（invalidateQueries({queryKey: qk.traces.all})）。
 */
export const qk = {
  logs: {
    all: ['logs'] as const,
    list: (params: ListParams = {}) => ['logs', 'list', params] as const,
    histogram: (params: ListParams = {}) => ['logs', 'histogram', params] as const,
  },
  metrics: {
    all: ['metrics'] as const,
    series: (params: ListParams = {}) => ['metrics', 'series', params] as const,
    breakdown: (field: string, params: ListParams = {}) => ['metrics', 'breakdown', field, params] as const,
    topErrors: (params: ListParams = {}) => ['metrics', 'top-errors', params] as const,
    slo: (params: ListParams = {}) => ['metrics', 'slo', params] as const,
  },
  traces: {
    all: ['traces'] as const,
    list: (params: ListParams = {}) => ['traces', 'list', params] as const,
    detail: (traceId: string) => ['traces', 'detail', traceId] as const,
    spans: (params: ListParams = {}) => ['traces', 'spans', params] as const,
    distribution: (params: ListParams = {}) => ['traces', 'distribution', params] as const,
  },
  services: {
    all: ['services'] as const,
    /** GET /api/v1/service-types（llm / standard 分类）。 */
    types: () => ['services', 'types'] as const,
    /** GET /api/v1/applications（ml_app 口径的应用清单）。 */
    apps: (params: ListParams = {}) => ['services', 'apps', params] as const,
    /** GET /api/v1/namespaces（命名空间注册表）。 */
    namespaces: (params: ListParams = {}) => ['services', 'namespaces', params] as const,
    /** GET /api/v1/servicemap。 */
    map: (params: ListParams = {}) => ['services', 'map', params] as const,
  },
  infra: {
    all: ['infra'] as const,
    /** GET /api/v1/platform/pipeline。 */
    pipeline: () => ['infra', 'pipeline'] as const,
    /** GET /api/v1/platform/storage。 */
    storage: () => ['infra', 'storage'] as const,
    /** GET /api/v1/platform/catalog。 */
    catalog: () => ['infra', 'catalog'] as const,
    /** GET /api/v1/platform/cost。 */
    cost: (params: ListParams = {}) => ['infra', 'cost', params] as const,
    /** GET /api/v1/platform/audit。 */
    audit: (params: ListParams = {}) => ['infra', 'audit', params] as const,
    /** GET /api/v1/platform/self-cost。 */
    selfCost: (params: ListParams = {}) => ['infra', 'self-cost', params] as const,
  },
  alerts: {
    all: ['alerts'] as const,
    /** GET /api/v1/alerts?status=... */
    list: (params: ListParams = {}) => ['alerts', 'list', params] as const,
    /** GET /api/v1/alert-rules。 */
    rules: () => ['alerts', 'rules'] as const,
    /** GET /api/v1/alert-deliveries。 */
    deliveries: (params: ListParams = {}) => ['alerts', 'deliveries', params] as const,
    /** GET /api/v1/alert-channels。 */
    channels: () => ['alerts', 'channels'] as const,
    /** GET /api/v1/silences。 */
    silences: () => ['alerts', 'silences'] as const,
    /** GET /api/v1/alerts/{id}/context。 */
    context: (alertId: string) => ['alerts', 'context', alertId] as const,
  },
  dashboards: {
    all: ['dashboards'] as const,
    /** GET /api/v1/overview（KPI + series + by_* 的落地页聚合）。 */
    overview: (params: ListParams = {}) => ['dashboards', 'overview', params] as const,
    /** GET /api/v1/facets（scope=trace 时按链路去重）。 */
    facets: (params: ListParams = {}) => ['dashboards', 'facets', params] as const,
  },
} as const;
