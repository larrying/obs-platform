// 右侧链路列表：显示当前选中那一步的样本链路，点一行直达链路详情。
//
// 这里**只**渲染接口给的样本（每步最近 50 条）：列表头写「最近 N 条 / 共 M 条」，
// 而不是把 50 条说成「这一步的链路」。要全量就回链路页按同一 filter 查。
import { Empty, EmptyBlock, ms, nf, serviceColor, Table, ts, type Col } from '../../ui';
import { shortTraceId } from '../traces/TraceListView';
import type { FunnelStepResult, FunnelTraceRow } from './funnelApi';

const COLS: Col<FunnelTraceRow>[] = [
  {
    key: 'trace_id',
    label: '链路 ID',
    render: r => <span className="sg-mono" title={r.trace_id}>…{shortTraceId(r.trace_id)}</span>,
  },
  { key: 'service', label: '入口服务', render: r => <span style={{ color: serviceColor(r.service) }}>{r.service || '—'}</span> },
  { key: 'name', label: '入口 / 操作', render: r => <span className="sg-mono">{r.name || '—'}</span> },
  {
    key: 'status',
    label: '状态',
    render: r => r.error_count > 0 || r.status === 'error'
      ? <span className="text-bad">错误</span>
      : <span className="text-t3">ok</span>,
  },
  { key: 'span_count', label: 'Span', right: true, render: r => <span className="sg-num">{nf(r.span_count)}</span> },
  { key: 'duration_ms', label: '耗时', right: true, render: r => <span className="sg-num">{ms(r.duration_ms)}</span> },
  { key: 'start_ms', label: '开始', render: r => <span className="sg-mono sg-num">{r.start_ms ? ts(r.start_ms) : '—'}</span> },
];

export function FunnelTraces({ step, index, onOpen }: {
  /** 选中的那一步；null = 还没有结果。 */
  step: FunnelStepResult | null;
  index: number;
  onOpen: (traceId: string) => void;
}) {
  if (!step) {
    return <Empty main="还没有选中步骤" why="点左侧任意一步，看走到这一步的链路" />;
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="funnel-trace-list">
      <div className="sg-panel-h" style={{ flex: '0 0 auto' }}>
        <span style={{ fontWeight: 600 }}>第 {index + 1} 步 · {step.name || '未命名'}</span>
        <span className="sg-sub" style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {nf(step.count)} 条走到这一步
          {step.traces.length < step.count ? ` · 列表只列最近 ${step.traces.length} 条` : ''}
        </span>
        <span className="spacer" />
        <span className="sg-mono sg-sub" title={step.filter} style={{ maxWidth: 220, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {step.filter || '（无 filter）'}
        </span>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {step.traces.length === 0 ? (
          <EmptyBlock
            title="这一步没有可展示的链路"
            desc={step.count === 0 ? '这一步的 filter 在本窗口内没有任何链路命中。' : '接口没有返回样本行，点「运行」重试。'}
            testId="funnel-trace-empty"
          />
        ) : (
          <Table<FunnelTraceRow>
            skin="sg"
            dense
            cols={COLS}
            rows={step.traces}
            onRow={r => onOpen(r.trace_id)}
          />
        )}
      </div>
    </div>
  );
}
