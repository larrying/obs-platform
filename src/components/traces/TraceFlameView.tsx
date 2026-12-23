// Flame 视图：选中一条链路，直接画它的火焰图。
//
// 火焰图不重写：用链路详情页同一个组件（src/components/TraceStats.tsx 的 FlameView），
// 所以「列表里的火焰图」和「详情页的火焰图」永远是同一张图、同一份自身耗时口径。
// 数据也只走一个既定接口（agentApi.trace → GET /api/v1/apm/traces/{id}），不新增端点。
import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type ASpan, type ATraceDetail } from '../../data/agentApi';
import { Empty, SkeletonRows, ms, nf, tsFull } from '../../ui';
import type { Span } from '../../types';
import { FlameView } from '../TraceStats';
import type { TraceRow } from './traceQuery';
import { shortTraceId } from './TraceListView';

import { traceDetailPath } from '../../lib/surfaceRoutes';
const KINDS = ['llm', 'tool', 'agent', 'chain', 'db', 'cache', 'mq', 'rpc', 'entry'];

/** ASpan → 详情页用的 Span（字段映射与 src/pages/trace.tsx 保持一致，避免两边算出两张图）。 */
function toSpans(spans: ASpan[]): Span[] {
  return spans.map(s => ({
    spanId: s.span_id,
    parentSpanId: s.parent_span_id,
    name: s.tool_name ? `${s.name} · ${s.tool_name}` : s.name,
    service: s.service,
    kind: (KINDS.includes(s.kind) ? s.kind : 'internal') as Span['kind'],
    start: s.start_ms,
    duration: s.duration_ms,
    status: (s.status === 'error' ? 'error' : 'ok') as Span['status'],
    source: 'obs' as Span['source'],
    attrs: { model: s.model ?? '', tool: s.tool_name ?? '' },
  }));
}

export function TraceFlameView({
  rows,
  traceId,
  llm,
  onSelect,
}: {
  rows: TraceRow[];
  /** 当前选中的链路（URL ?trace=）。 */
  traceId: string;
  /** 来自 LLM 视图：详情链接使用 /llm/traces/:id，左栏/面包屑才不会掉回 APM。 */
  llm?: boolean;
  onSelect: (id: string) => void;
}) {
  const nav = useNavigate();
  const [detail, setDetail] = useState<ATraceDetail | null>(null);
  const [err, setErr] = useState('');
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!traceId) {
      setDetail(null);
      setErr('');
      return;
    }
    let alive = true;
    setLoading(true);
    setErr('');
    agentApi
      .trace(traceId)
      .then(d => {
        if (!alive) return;
        setDetail(d);
      })
      .catch(e => {
        if (!alive) return;
        setDetail(null);
        setErr(String((e as Error)?.message ?? e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [traceId]);

  const spans = useMemo(() => toSpans(detail?.spans ?? []), [detail]);

  if (rows.length === 0 && !traceId) {
    return <Empty main="没有可画火焰图的链路" why="当前查询在这个时间窗里没有命中链路" />;
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" data-testid="traces-flame">
      <div className="sg-toolbar shrink-0 text-note">
        <span className="sg-sub">链路</span>
        <select
          className="h-7 max-w-[520px] rounded-ctl border border-line-2 bg-surface px-1.5 text-note text-t1"
          value={traceId}
          data-testid="traces-flame-picker"
          onChange={e => onSelect(e.target.value)}
        >
          <option value="">选择一条链路…</option>
          {rows.map(r => (
            <option key={r.trace_id} value={r.trace_id}>
              …{shortTraceId(r.trace_id)} · {r.service} · {r.name} · {ms(r.duration_ms)}
            </option>
          ))}
        </select>
        {traceId ? (
          <button type="button" className="sg-link text-primary hover:underline" onClick={() => nav(traceDetailPath(llm ? 'llm' : 'apm', traceId))}>
            打开完整链路详情
          </button>
        ) : null}
        <span className="sg-sub ml-auto">火焰图与链路详情页同一个组件（按自身耗时）</span>
      </div>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3">
        {!traceId ? (
          <Empty main="先选一条链路" why="上方下拉里是当前查询命中的链路（最多 500 条）" />
        ) : loading ? (
          <SkeletonRows n={5} />
        ) : err ? (
          <div className="rounded-ctl border border-bad/40 bg-bad/5 p-3 text-note text-bad" role="alert">
            链路 {shortTraceId(traceId)} 读取失败：{err}
          </div>
        ) : detail ? (
          <>
            <div className="flex flex-wrap items-center gap-2 text-note text-t2">
              <span className="sg-mono" title={traceId}>
                …{shortTraceId(traceId)}
              </span>
              <span>{detail.summary.service}</span>
              <span>{detail.summary.name}</span>
              <span className="sg-num">{ms(detail.summary.duration_ms)}</span>
              <span className="sg-num">{nf(detail.summary.span_count)} span</span>
              {detail.summary.error_count ? <span className="sg-badge bad">{detail.summary.error_count} 个错误</span> : null}
              <span className="sg-sub">{tsFull(detail.summary.start_ms)}</span>
              {detail.spans?.length < detail.summary.span_count ? (
                <span className="text-warn">接口只回了 {detail.spans?.length ?? 0} / {detail.summary.span_count} 个 span，图不完整</span>
              ) : null}
            </div>
            <FlameView spans={spans} />
          </>
        ) : null}
      </div>
    </div>
  );
}
