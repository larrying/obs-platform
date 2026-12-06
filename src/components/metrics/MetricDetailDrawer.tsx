// P3 详情抽屉：点图例项 / 点指标名 → 右侧抽屉显示 metadata，不跳页，Esc 关闭。
//
// 数据只有一条来源：GET /api/v1/metrics/{name}/metadata。标签取值原样展示（后端已按
// 真实抓取序列汇总），页面不自行补全取值的样本。
import { Button, Drawer, DrawerBody, DrawerContent, DrawerHeader, DrawerTitle, Skeleton } from '@obs/ui';
import { CircleAlert } from 'lucide-react';
import type { MetricMetadata } from '../../data/metrics';
import type { ResourceState } from './useMetrics';

/** 每个标签最多展示多少个取值：高基数标签（trace_id 级）全渲染会卡死抽屉。 */
const MAX_VALUES = 24;

export interface MetricDetailDrawerProps {
  /** 空串 = 抽屉关闭。 */
  metric: string;
  onClose: () => void;
  state: ResourceState<MetricMetadata>;
}

export function MetricDetailDrawer({ metric, onClose, state }: MetricDetailDrawerProps) {
  const meta = state.data;
  return (
    <Drawer
      open={!!metric}
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <DrawerContent data-testid="metrics-detail" aria-describedby={undefined} className="max-w-lg">
        <DrawerHeader>
          <div className="flex items-center gap-2 pr-6">
            <DrawerTitle className="mono min-w-0 truncate text-ctl font-semibold">{metric || '指标详情'}</DrawerTitle>
            <Button
              size="icon-sm"
              variant="ghost"
              data-testid="metrics-close"
              onClick={onClose}
              title="关闭（Esc）"
              aria-label="关闭"
              className="ml-auto"
            >
              ✕
            </Button>
          </div>
          <div className="text-note text-t3">元数据来自 Prometheus 协议的数据源，只读。</div>
        </DrawerHeader>

        <DrawerBody className="flex flex-col gap-3">
          {state.error ? (
            <div className="flex flex-col items-start gap-2 rounded-ctl border border-bad/40 bg-bad/10 p-2 text-note" role="alert">
              <span className="flex items-center gap-1.5 font-medium text-bad">
                <CircleAlert className="h-3.5 w-3.5" />
                元数据加载失败
              </span>
              <span className="font-mono break-all text-t2">
                {state.error.status ? `HTTP ${state.error.status} · ` : ''}
                {state.error.message}
              </span>
              <Button size="sm" variant="outline" onClick={state.retry}>
                重试
              </Button>
            </div>
          ) : null}

          {state.loading && !meta ? (
            <div className="flex flex-col gap-2" aria-busy="true">
              <Skeleton className="h-4 w-40" />
              <Skeleton className="h-4 w-56" />
              <Skeleton className="h-16 w-full" />
            </div>
          ) : null}

          <dl className="m-0 grid grid-cols-[72px_minmax(0,1fr)] gap-x-2 gap-y-1.5 text-note" data-testid="metrics-detail-meta">
            <dt className="text-t3">指标</dt>
            <dd className="mono m-0 break-all text-t1">{meta?.name || metric || '—'}</dd>
            <dt className="text-t3">类型</dt>
            <dd className="m-0 text-t1">{meta?.type || '—'}</dd>
            <dt className="text-t3">单位</dt>
            <dd className="m-0 text-t1">{meta?.unit || '—'}</dd>
            <dt className="text-t3">说明</dt>
            <dd className="m-0 text-t2">{meta?.help || '（数据源没有提供说明）'}</dd>
          </dl>

          <div className="flex flex-col gap-1.5">
            <div className="flex items-center gap-2 text-note font-medium text-t1">
              标签
              <span className="text-t3">{meta ? `${meta.labels.length} 个` : '—'}</span>
            </div>
            {meta && meta.labels.length === 0 ? (
              <div className="text-note text-t3">该指标没有标签：只能用聚合而不带 by() 查询。</div>
            ) : null}
            {meta?.labels.map(l => (
              <div key={l.name} className="flex flex-col gap-1 rounded-ctl border border-line p-2">
                <div className="flex items-center gap-2 text-note">
                  <span className="mono font-medium text-t1">{l.name}</span>
                  <span className="text-t3">{l.values.length} 个取值</span>
                </div>
                <div className="flex flex-wrap gap-1">
                  {l.values.slice(0, MAX_VALUES).map(v => (
                    <span key={v} className="mono rounded-ctl border border-line bg-surface-2 px-1 text-[11px] text-t2">
                      {v}
                    </span>
                  ))}
                  {l.values.length > MAX_VALUES ? (
                    <span className="text-[11px] text-t3">…还有 {l.values.length - MAX_VALUES} 个</span>
                  ) : null}
                </div>
              </div>
            ))}
          </div>
        </DrawerBody>
      </DrawerContent>
    </Drawer>
  );
}
