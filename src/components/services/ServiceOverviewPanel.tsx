// 服务详情 · 概览：顶部是指标条（RPS / 错误率 / P50 / P90 / P99 / Apdex，来自
// /services/{name}/metrics），下面仍是 RED 卡片 + 流量曲线 + 依赖（上下游）。
// RED 卡片与依赖取自 /breakdown(scope=trace)、/series(scope=trace)、/servicemap。
//
// 指标条自己取数、自己给四态：它挂在最上面，不能因为 /breakdown 挂了就整块消失，
// 否则「概览页打不开」会连「这个服务 RPS 多少」一起吞掉。
import { useEffect, useState, type ReactNode } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type AMap } from '../../data/agentApi';
import { Card, Chart, Empty, ErrorState, Kpi, ms, nf, pct, Pill, SkeletonRows, Table, usd, winToRange } from '../../ui';
import { serviceErrorRate, serviceHealth } from './health';
import { ServiceKpiStrip } from './ServiceKpiStrip';
import { throughputPerSec, useServiceRed, weightedPercentile, type ServiceRed } from './useServiceRed';

export function ServiceOverviewPanel({ name, win, goTab }: { name: string; win: string; goTab: (t: string) => void }) {
  const [red, retry] = useServiceRed(win, name);
  const [map, setMap] = useState<AMap | null>(null);
  const [llmCalls, setLlmCalls] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    agentApi.serviceMap(win).then(m => { if (alive) setMap(m); }).catch(() => {});
    // LLM 调用次数：本服务带 model 的 span 数（与列表「LLM 调用/成本」同一口径）
    agentApi.analytics(win, 'model', `service:${name}`)
      .then(r => { if (alive) setLlmCalls((r.rows ?? []).reduce((a, x) => a + x.count, 0)); })
      .catch(() => { if (alive) setLlmCalls(null); });
    return () => { alive = false; };
  }, [win, name]);

  let body: ReactNode;
  if (red.error) {
    body = <ErrorState msg={red.error} onRetry={retry} hint="服务概览取自 /breakdown 与 /series" />;
  } else if (red.loading && !red.row) {
    body = <SkeletonRows n={6} />;
  } else if (!red.row) {
    body = <NoTraces name={name} win={win} />;
  } else {
    body = <RedBody name={name} win={win} goTab={goTab} red={red} row={red.row} map={map} llmCalls={llmCalls} />;
  }

  return (
    <>
      <ServiceKpiStrip name={name} win={win} />
      {body}
    </>
  );
}

function NoTraces({ name, win }: { name: string; win: string }) {
  const nav = useNavigate();
  return (
    <Empty
      main="当前窗口没有这个服务的链路"
      why={`${name} 在 ${win} 内没有任何 trace。换一个时间范围，或去链路探索按服务过滤。`}
      action={<div className="row" style={{ gap: 8 }}>
        <button className="btn btn-primary" onClick={() => nav('/traces?filter=' + encodeURIComponent(`service:${name}`))}>去链路探索</button>
        <button className="btn" onClick={() => nav('/topology')}>看服务地图</button>
      </div>}
    />
  );
}

/** RED 卡片 + 曲线 + 依赖：只有拿到 red.row 才渲染（窗口内没流量时不画假 0 曲线）。 */
function RedBody({ name, win, goTab, red, row, map, llmCalls }: {
  name: string; win: string; goTab: (t: string) => void; red: ServiceRed;
  row: NonNullable<ServiceRed['row']>; map: AMap | null; llmCalls: number | null;
}) {
  const nav = useNavigate();
  const errRate = serviceErrorRate(row.errors, row.count);
  const health = serviceHealth(errRate);
  const p50 = weightedPercentile(red.series, 'p50');
  const p99 = weightedPercentile(red.series, 'p99');
  const perSec = throughputPerSec(red.series, win);

  const self = `service:${name}`;
  const nodeName = new Map((map?.nodes ?? []).map(n => [n.id, n.name]));
  const peerName = (id: string) => nodeName.get(id) ?? id.replace(/^[a-z]+:/, '');
  const deps = (map?.edges ?? [])
    .filter(e => e.from === self || e.to === self)
    .map(e => {
      const dir = e.to === self ? '上游' : '下游';
      const peer = peerName(e.from === self ? e.to : e.from);
      return { dir, peer, count: e.count, errors: e.errors, rate: e.count ? (e.errors / e.count) * 100 : 0 };
    })
    .sort((a, b) => b.count - a.count);

  return (
    <>
      <div className="kpis" style={{ marginBottom: 10 }}>
        <Kpi label="请求" value={nf(row.count)} foot={`${win} · 请求级`} />
        <Kpi label="错误率" value={pct(errRate, 2)} tone={health === 'bad' ? 'bad' : health === 'warn' ? 'warn' : 'neutral'} foot={`${nf(row.errors)} 条失败`} />
        <Kpi label="P50 / P95 / P99" value={ms(p50)} foot={`P95 ${ms(row.p95)} · P99 ${ms(p99)}`} />
        <Kpi label="吞吐" value={perSec >= 1 ? `${perSec.toFixed(1)}/s` : `${(perSec * 60).toFixed(2)}/分`} foot={`${nf(row.count)} 请求 / 窗口`} />
        <Kpi label="成本" value={usd(row.cost_usd ?? 0)} foot="按模型价目表估算" />
        <Kpi label="LLM 调用" value={llmCalls === null ? '—' : nf(llmCalls)} foot={`${nf(row.tokens ?? 0)} Token`} />
      </div>

      <div style={{ marginBottom: 10 }}>
        <Card title="请求流量 · 错误 · 延迟分位" sub={`${name} · ${win} · 链路口径`}>
          <Chart height={200} range={winToRange(win)} series={[
            { name: '请求数', points: red.series.map(p => ({ ts: p.ts_ms, value: p.count })) },
            { name: '错误数', points: red.series.map(p => ({ ts: p.ts_ms, value: p.errors })) },
            // P95 是毫秒量级，和请求数同轴会把两条小曲线压成 0
            { name: 'P95 (ms)', axis: 'right', points: red.series.map(p => ({ ts: p.ts_ms, value: p.p95 })) },
          ]} />
        </Card>
      </div>

      <Card
        title="依赖 · 上下游"
        sub={`${deps.length} 条调用边 · 来自服务地图（同一时间窗）`}
        right={<button className="lnk" onClick={() => nav('/topology')}>服务地图<span className="nx-ar">→</span></button>}
      >
        {deps.length === 0 ? (
          <Empty
            main="窗口内没有跨服务调用"
            why="服务地图里没有与该服务相连的边：可能它只调用模型/工具，或链路里没有 peer.service。"
            action={<button className="btn" onClick={() => nav('/topology')}>打开服务地图</button>}
          />
        ) : (
          <Table<{ dir: string; peer: string; count: number; errors: number; rate: number }>
            dense
            rowTone={r => (r.rate > 5 ? 'bad' : 'ok')}
            rows={deps}
            onRow={r => nav('/apps/' + encodeURIComponent(r.peer))}
            cols={[
              { key: 'dir', label: '方向', render: r => <Pill state={r.dir === '上游' ? 'plain' : 'ok'}>{r.dir}</Pill> },
              { key: 'peer', label: '对端', render: r => <span className="mono">{r.peer}</span> },
              { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
              { key: 'errors', label: '错误', right: true, sortable: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{nf(r.errors)}</span> : '0') },
              { key: 'rate', label: '错误率', right: true, sortable: true, render: r => pct(r.rate) },
            ]}
          />
        )}
      </Card>

      <div className="row" style={{ gap: 8, marginTop: 10 }}>
        <button className="btn" onClick={() => goTab('traces')}>看最近链路<span className="nx-ar">→</span></button>
        <button className="btn" onClick={() => goTab('operations')}>看端点级 RED<span className="nx-ar">→</span></button>
        <button className="btn" onClick={() => goTab('external')}>看外部调用<span className="nx-ar">→</span></button>
        <button className="btn" onClick={() => goTab('db')}>看数据库调用<span className="nx-ar">→</span></button>
        <span className="dim" style={{ fontSize: 11.5 }}>最近失败：{nf(row.errors)} 条 · {failedHint(map, self)}</span>
      </div>
    </>
  );
}

/** 服务地图里这个服务有多少条边带错误：给「失败从哪来」一个可核对的说法。 */
function failedHint(map: AMap | null, self: string): string {
  const bad = (map?.edges ?? []).filter(e => (e.from === self || e.to === self) && e.errors > 0).length;
  return bad ? `${bad} 条依赖边有错误` : '所有依赖边都没有错误';
}
