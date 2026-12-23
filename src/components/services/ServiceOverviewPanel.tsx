// 服务详情 · 概览：所有数字来自单一聚合端点 GET /api/v1/apm/services/{name}/overview。
// 后端一次返回 KPI（RPS/错误率/分位/Apdex）、RED 分桶序列、依赖上下游、成本/Token/LLM 调用与 warnings；
// 页面不再拼 legacy /breakdown、/series、/servicemap、/analytics。
import type { ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { Card, Chart, Empty, ErrorState, Kpi, ms, nf, pct, Pill, SkeletonRows, Table, usd, winToRange } from '../../ui';
import { serviceHealth } from './health';
import { ServiceKpiStrip } from './ServiceKpiStrip';
import { useServiceOverview } from './useServiceApm';
import { ensureLlmTraceFilter, traceListPath, type SurfaceProfile } from '../../lib/surfaceRoutes';

export function ServiceOverviewPanel({ name, win, goTab, profile = 'apm' }: { name: string; win: string; goTab: (t: string) => void; profile?: SurfaceProfile }) {
  const nav = useNavigate();
  const [state, retry] = useServiceOverview(name, win);
  const d = state.data;
  const traceFilter = profile === 'llm' ? ensureLlmTraceFilter(`service:${name}`) : `service:${name}`;
  const noTraces = !!d && d.total === 0 && (d.series?.length ?? 0) === 0;
  const deps = d?.dependencies ?? [];
  const series = d?.series ?? [];

  let body: ReactNode;
  if (state.error) {
    body = <ErrorState msg={state.error} onRetry={retry} hint="服务概览取自 /api/v1/apm/services/{name}/overview" />;
  } else if (state.loading && !d) {
    body = <SkeletonRows n={6} />;
  } else if (noTraces) {
    body = <Empty main="当前窗口没有这个服务的链路"
      why={`${name} 在 ${win} 内没有任何 trace。换一个时间范围，或去链路探索按服务过滤。`}
      action={<div className="row" style={{ gap: 8 }}>
        <button className="btn btn-primary" onClick={() => nav(traceListPath(profile) + '?filter=' + encodeURIComponent(traceFilter))}>去链路探索</button>
        <button className="btn" onClick={() => nav('/apm/service-map')}>看服务地图</button>
      </div>} />;
  } else if (!d) {
    body = null;
  } else {
    const errRate = d.error_rate_pct;
    const health = serviceHealth(errRate);
    const p95 = d.p90_ms ?? d.p99_ms ?? 0;
    body = (
      <>
        {(d.warnings?.length ?? 0) > 0 && (
          <div className="banner-warn" data-testid="svc-overview-warnings" style={{ marginBottom: 10, fontSize: 12 }}>
            {d.warnings.join(' · ')}
          </div>
        )}
        <div className="kpis" style={{ marginBottom: 10, flexWrap: 'wrap' }}>
          <Kpi label="请求" value={nf(d.total)} foot={`${win} · 请求级`} />
          <Kpi label="错误率" value={pct(errRate, 2)} tone={health === 'bad' ? 'bad' : health === 'warn' ? 'warn' : 'neutral'} foot={`${nf(Math.round(d.error_rate_pct / 100 * d.total))} 条失败`} />
          <Kpi label="P50 / P95 / P99" value={ms(d.p50_ms ?? 0)} foot={`P95 ${ms(p95)} · P99 ${ms(d.p99_ms ?? 0)}`} />
          <Kpi label="吞吐" value={d.rps >= 1 ? `${d.rps.toFixed(1)}/s` : `${(d.rps * 60).toFixed(2)}/分`} foot={`${nf(d.total)} 请求 / 窗口`} />
          <Kpi label="成本" value={usd(d.cost_usd ?? 0)} foot="按模型价目表估算" />
          <Kpi label="LLM 调用" value={nf(d.llm_calls ?? 0)} foot={`${nf(d.tokens ?? 0)} Token (${nf(d.tokens_in ?? 0)} 入 / ${nf(d.tokens_out ?? 0)} 出)`} />
        </div>

        <div style={{ marginBottom: 10 }}>
          <Card title="请求流量 · 错误 · 延迟分位" sub={`${name} · ${win} · 链路口径（单接口 overview）`} data-testid="svc-overview-red">
            {series.length === 0 ? <Empty main="窗口内没有时间序列" why="该服务有链路，但分桶为空；确认链路时间范围。" /> : (
              <Chart height={200} range={winToRange(win)} series={[
                { name: '请求数', points: series.map(p => ({ ts: p.ts_ms, value: p.count })) },
                { name: '错误数', points: series.map(p => ({ ts: p.ts_ms, value: p.errors })) },
                { name: 'P95 (ms)', axis: 'right', points: series.map(p => ({ ts: p.ts_ms, value: p.p95_ms })) },
              ]} />
            )}
          </Card>
        </div>

        <Card title="依赖 · 上下游" sub={`${deps.length} 条调用边 · 与 overview 同源`}
          right={<button className="lnk" onClick={() => nav('/apm/service-map')}>服务地图<span className="nx-ar">→</span></button>}>
          {deps.length === 0 ? (
            <Empty main="窗口内没有跨服务调用"
              why="overview 的依赖来自 service_dependency_1m rollup（缺失时回退全窗口 span 扫描）：没有节点说明窗口内没有跨服务调用边。"
              action={<div className="row" style={{ gap: 8 }}>
                <button className="btn" onClick={() => nav('/apm/service-map')}>打开服务地图</button>
                <button className="btn" onClick={() => goTab('operations')}>看端点操作</button>
              </div>} />
          ) : (
            <Table dense rows={deps as unknown as Record<string, unknown>[]} rowTone={r => serviceHealth(Number(r.error_rate))}
              cols={[
                { key: 'direction', label: '方向', render: r => <Pill state="plain">{r.direction === 'upstream' ? '上游' : '下游'}</Pill> },
                { key: 'service', label: '服务', render: r => <span className="mono">{String(r.service)}</span> },
                { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(Number(r.count)) },
                { key: 'errors', label: '错误', right: true, sortable: true, render: r => nf(Number(r.errors)) },
                { key: 'error_rate', label: '错误率', right: true, sortable: true, render: r => pct(Number(r.error_rate), 2) },
                { key: 'p99_ms', label: 'P99', right: true, sortable: true, render: r => Number(r.count) > 0 ? ms(Number(r.p99_ms)) : '—' },
              ]} />
          )}
        </Card>
      </>
    );
  }
  return (
    <>
      <ServiceKpiStrip name={name} win={win} />
      {body}
    </>
  );
}
