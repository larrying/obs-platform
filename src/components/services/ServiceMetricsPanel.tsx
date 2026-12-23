// 服务详情 · 指标：分桶 RED（每桶请求/错误/错误率/P50/P95/P99）+ 分位曲线。
// 与概览的区别是「看得见每一分钟」：概览回答「现在怎么样」，指标回答「什么时候变坏」。
import { useNavigate } from 'react-router-dom';
import { Card, Chart, Empty, ErrorState, ms, pct, SkeletonRows, Table, winToRange } from '../../ui';
import { useServiceRed } from './useServiceRed';
import { ensureLlmTraceFilter, traceListPath, type SurfaceProfile } from '../../lib/surfaceRoutes';

export function ServiceMetricsPanel({ name, win, goTab, profile = 'apm' }: { name: string; win: string; goTab: (t: string) => void; profile?: SurfaceProfile }) {
  const nav = useNavigate();
  const [red, retry] = useServiceRed(win, name);

  if (red.error) return <ErrorState msg={red.error} onRetry={retry} hint="指标取自 /series?scope=trace（按请求分桶）" />;
  if (red.loading) return <SkeletonRows n={6} />;
  if (red.series.length === 0) {
    return (
      <Empty
        main="这个窗口没有可画的指标"
        why={`${name} 在 ${win} 内没有链路桶数据；换一个更长的时间范围，或先确认服务是否在上报。`}
        action={<div className="row" style={{ gap: 8 }}>
          <button className="btn btn-primary" onClick={() => goTab('overview')}>回到概览</button>
          <button className="btn" onClick={() => nav(traceListPath(profile) + '?filter=' + encodeURIComponent(profile === 'llm' ? ensureLlmTraceFilter(`service:${name}`) : `service:${name}`))}>去链路探索</button>
        </div>}
      />
    );
  }

  const buckets = red.series.map(p => ({
    ts: p.ts_ms,
    count: p.count,
    errors: p.errors,
    errRate: p.count ? (p.errors / p.count) * 100 : 0,
    p50: p.p50,
    p95: p.p95,
    p99: p.p99,
  }));

  return (
    <>
      <div style={{ marginBottom: 10 }}>
        <Card title="延迟分位 · 逐桶" sub={`${name} · ${win} · 每个桶的 P50/P95/P99 与请求量`}>
          <Chart height={200} range={winToRange(win)} series={[
            { name: 'P50 (ms)', points: red.series.map(p => ({ ts: p.ts_ms, value: p.p50 })) },
            { name: 'P95 (ms)', points: red.series.map(p => ({ ts: p.ts_ms, value: p.p95 })), axis: 'right' },
            { name: 'P99 (ms)', points: red.series.map(p => ({ ts: p.ts_ms, value: p.p99 })), axis: 'right' },
          ]} />
        </Card>
      </div>
      <Card title="逐桶 RED" sub={`${buckets.length} 个桶 · 数字取自 /series，可与曲线逐点核对`}>
        <Table<(typeof buckets)[number]>
          dense
          rowTone={r => (r.errRate >= 12 ? 'bad' : r.errRate > 0 ? 'warn' : 'ok')}
          rows={buckets}
          initialSort={{ key: 'ts', dir: 'desc' }}
          cols={[
            { key: 'ts', label: '时间', sortable: true, render: r => <span className="mono">{new Date(r.ts).toLocaleTimeString('zh-CN', { hour12: false })}</span> },
            { key: 'count', label: '请求', right: true, sortable: true },
            { key: 'errors', label: '错误', right: true, sortable: true },
            { key: 'errRate', label: '错误率', right: true, sortable: true, render: r => pct(r.errRate, 2) },
            { key: 'p50', label: 'P50', right: true, sortable: true, render: r => ms(r.p50) },
            { key: 'p95', label: 'P95', right: true, sortable: true, render: r => ms(r.p95) },
            { key: 'p99', label: 'P99', right: true, sortable: true, render: r => ms(r.p99) },
          ]}
        />
      </Card>
      <div className="row" style={{ gap: 8, marginTop: 10 }}>
        <button className="btn" onClick={() => goTab('operations')}>端点级视角<span className="nx-ar">→</span></button>
        <span className="dim" style={{ fontSize: 11.5 }}>窗口内请求 {buckets.reduce((a, b) => a + b.count, 0)}，错误 {buckets.reduce((a, b) => a + b.errors, 0)}</span>
      </div>
    </>
  );
}
