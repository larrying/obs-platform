import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useHashTab } from '../hooks';
import { SERVICE_DEPS, logs as mockLogs } from '../data/mock';
import { agentApi, type AMap, type ATrace, type Row, type SeriesPoint } from '../data/agentApi';
import { Card, Chart, Empty, Kpi, ms, nf, PageWrap, pct, Pill, SkeletonRows, Table, TabRow, TimeRange, TitleRow, ts, usd, p95Text, NextSteps } from '../ui';


export default function ServicePage() {
  const { name = '' } = useParams();
  const nav = useNavigate();
  const [sp] = useSearchParams();
  const type = sp.get('type') === 'llm' ? 'llm' : sp.get('type') === 'standard' ? 'standard' : '';
  const [win, setWin] = useState('6h');
  const [tab, setTab] = useHashTab('traces');
  // LLM 维度：模型分布 / 工具失败 / token 效率 / prompt 版本（真实接口，窗口一致）
  const [endpoints, setEndpoints] = useState<Row[]>([]);
  const [excClusters, setExcClusters] = useState<{ type: string; message: string; count: number }[]>([]);
  const [apps, setApps] = useState<{ app: string; requests: number; tokens: number }[]>([]);
  const [llmModels, setLlmModels] = useState<Row[]>([]);
  const [llmTools, setLlmTools] = useState<Row[]>([]);
  const [llmPrompts, setLlmPrompts] = useState<{ name?: string; version?: string; count: number }[]>([]);
  useEffect(() => {
    let alive = true;
    agentApi.analytics(win, 'name', `service:${name}`).then(r => alive && setEndpoints((r.rows ?? []) as Row[])).catch(() => {});
    fetch(`/api/v1/exceptions?from=${encodeURIComponent(win)}&service=${encodeURIComponent(name)}`)
      .then(r => r.json())
      .then(j => { if (alive) setExcClusters((j.clusters ?? []) as { type: string; message: string; count: number }[]); })
      .catch(() => {});
    agentApi.applications(win).then(r => alive && setApps((r.applications ?? [])
      .filter(a => (a.services ?? []).includes(name))
      .map(a => ({ app: a.app, requests: a.requests, tokens: a.tokens })))).catch(() => {});
    agentApi.analytics(win, 'model', `service:${name}`).then(r => alive && setLlmModels((r.rows ?? []) as Row[])).catch(() => {});
    agentApi.analytics(win, 'tool', `service:${name}`).then(r => alive && setLlmTools((r.rows ?? []) as Row[])).catch(() => {});
    agentApi.prompts().then(p => {
      if (!alive) return;
      const rows = (p.usage ?? []).filter((u: { name?: string }) => true).map((u: { name?: string; version?: string; count?: number }) => ({ name: u.name, version: u.version, count: u.count ?? 0 }));
      setLlmPrompts(rows);
    }).catch(() => {});
    return () => { alive = false; };
  }, [win, name]);
  const svcLogs = useMemo(
    () => mockLogs(win).filter(r => r.service === name).slice(0, 20)
      .map(r => ({ id: r.id, ts: r.ts, level: r.level, body: r.body })),
    [name, win]);
  const [row, setRow] = useState<Row | null>(null);
  const [series, setSeries] = useState<SeriesPoint[]>([]);
  const [traces, setTraces] = useState<ATrace[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [map, setMap] = useState<AMap | null>(null);
  // Token 效率：与表格同源（traces + total）
  const avgTokens = total ? Math.round(traces.reduce((a, t) => a + (t.input_tokens ?? 0) + (t.output_tokens ?? 0), 0) / total) : 0;
  const avgCost = total ? traces.reduce((a, t) => a + (t.cost_usd ?? 0), 0) / total : 0;
  const maxCost = traces.reduce((a, t) => Math.max(a, t.cost_usd ?? 0), 0);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([
      agentApi.breakdown(win, 'service', { scope: 'trace' }),
      agentApi.series(win, { service: name, scope: 'trace' }),
      agentApi.traceOf(win, name, 50),
      agentApi.serviceMap(win),
    ]).then(([b, s, t, m]) => {
      if (!alive) return;
      setRow((b.rows ?? []).find(r => r.key === name) ?? null);
      setSeries(s.series ?? []);
      setTraces(t.traces ?? []);
      setTotal(t.total ?? 0);
      setMap(m);
    }).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [name, win]);

  const errRate = row ? (row.errors / Math.max(1, row.count)) * 100 : 0;
  // 分位与吞吐从 /series 聚合（按 count 加权，避免空桶把均值拉低）
  const winMs = win.endsWith('h') ? Number(win.slice(0, -1)) * 3600_000 : Number(win.slice(0, -1)) * 86400_000;
  const reqTotal = series.reduce((a, p) => a + p.count, 0);
  const reqPerSec = winMs > 0 ? reqTotal / (winMs / 1000) : 0;
  const wAvg = (k: 'p50' | 'p95' | 'p99') => {
    const tot = series.reduce((a, p) => a + p.count, 0);
    if (!tot) return 0;
    return series.reduce((a, p) => a + Number(p[k] ?? 0) * p.count, 0) / tot;
  };
  const p50 = wAvg('p50'), p99 = wAvg('p99');
  // 依赖：服务地图里 from/to 命中本服务的边
  // 服务地图的节点 id 形如 service:cs-agent / tool:query_order，比对时用 id 而不是裸名字
  const selfId = `service:${name}`;
  const nodeName = new Map((map?.nodes ?? []).map(n => [n.id, n.name]));
  const peerName = (id: string) => nodeName.get(id) ?? id.replace(/^[a-z]+:/, '');
  const deps = (map?.edges ?? [])
    .filter(e => e.from === selfId || e.to === selfId)
    .map(e => {
      const dir = e.to === selfId ? '上游' : '下游';
      const peer = peerName(e.from === selfId ? e.to : e.from);
      return { dir, peer, count: e.count, errors: e.errors, rate: e.count ? (e.errors / e.count) * 100 : 0 };
    })
    .sort((a, b) => b.count - a.count);

  return (
    <PageWrap>
      <TitleRow
        title={<span className="row" style={{ gap: 8 }}>{name}
          {type && <Pill state="plain">{type === 'llm' ? 'LLM 应用' : '普通应用'}</Pill>}
          <Pill state={errRate > 12 ? 'bad' : errRate > 1 ? 'warn' : 'ok'}>{errRate > 12 ? 'ALERT' : errRate > 1 ? 'WARN' : 'OK'}</Pill></span>}
        crumb={<button className="btn btn-ghost" onClick={() => nav('/apps' + (type ? '?type=' + type : ''))}>应用 ›</button>}
        actions={<>
          <button className="btn" title="这个服务上报的 LLM 应用（ml_app）"
            onClick={() => nav('/llm/apps?service=' + encodeURIComponent(name))}>LLM 应用<span className="nx-ar">→</span></button>
          <button className="btn" onClick={() => nav('/apps' + (type ? '?type=' + type : ''))}>返回列表</button>
        </>}
      />
      <div className="queryrow">
        <TimeRange value={win} onChange={setWin} />
      </div>
      <div className="statusbar">
        <span style={{ background: 'var(--bad)', flexGrow: Math.max(1, row?.errors ?? 0) }}>错误 {nf(row?.errors ?? 0)}</span>
        <span style={{ background: 'var(--ok)', flexGrow: Math.max(1, (row?.count ?? 1) - (row?.errors ?? 0)) }}>正常 {nf((row?.count ?? 0) - (row?.errors ?? 0))}</span>
      </div>

      <div className="pad fill" style={{ overflow: 'auto' }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="请求" value={row ? nf(row.count) : '—'} foot={`${win} · 请求级`} actions={false} />
          <Kpi label="错误率" value={row ? pct(errRate, 2) : '—'} tone={errRate > 12 ? 'bad' : errRate > 1 ? 'warn' : 'neutral'} foot={row ? `${nf(row.errors)} 条失败` : ''} actions={false} />
          <Kpi label="P50 / P95 / P99" value={row ? ms(p50) : '—'} foot={row ? `P95 ${ms(row.p95)} · P99 ${ms(p99)}` : ''} actions={false} />
          <Kpi label="吞吐" value={row ? (reqPerSec >= 1 ? `${reqPerSec.toFixed(1)}/s` : `${(reqPerSec * 60).toFixed(2)}/分`) : '—'} foot={`${nf(row?.count ?? 0)} 请求 / 窗口`} actions={false} />
          <Kpi label="成本" value={row ? `${usd(row.cost_usd)}` : '—'} foot="按模型价目表" actions={false} />
          <Kpi label="Token" value={row ? nf(row.tokens) : '—'} foot="输入 + 输出" actions={false} />
        </div>

        <div style={{ marginBottom: 10 }}>
          <Card title="请求流量 · 错误 · 延迟分位" sub={`${name} · ${win}`}>
            {loading ? <SkeletonRows n={4} /> : <Chart height={200} series={[
              { name: '请求数', points: series.map(p => ({ ts: p.ts_ms, value: p.count })) },
              { name: '错误数', points: series.map(p => ({ ts: p.ts_ms, value: p.errors })) },
              // P95 是毫秒量级（上千），和请求数（个位数）同轴会把两条小曲线压成 0
              { name: 'P95 (ms)', axis: 'right', points: series.map(p => ({ ts: p.ts_ms, value: p.p95 })) },
            ]} />}
          </Card>
        </div>

        {apps.length > 0 && (
          <>
            <Card title="该服务的 LLM 应用" sub={`${apps.length} 个 · 点击进入应用清单（ml_app 维度）`}
              right={<button className="lnk" onClick={() => nav('/llm/apps?service=' + encodeURIComponent(name))}>全部应用<span className="nx-ar">→</span></button>}>
              <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                {apps.map(a => (
                  <button key={a.app} className="chip" onClick={() => nav('/llm/traces?query=' + encodeURIComponent(`ml_app:${a.app}`))}>
                    <b className="mono">{a.app}</b>
                    <span className="dim">{nf(a.requests)} 次 · {nf(a.tokens)} Token</span>
                  </button>
                ))}
              </div>
            </Card>
            <div style={{ height: 10 }} />
          </>
        )}

        <TabRow tabs={[
          ['traces', '链路', nf(total)],
          ['errors', '失败链路', String(traces.filter(t => t.error_count > 0).length)],
          ['resources', '资源', String(endpoints.length)],
          ['exceptions', '错误聚类', String(excClusters.length)],
          ['deps', '依赖', String(deps.length)],
          ['logs', '日志', String(svcLogs.length)],
        ]} value={tab} onChange={setTab} />
        <div style={{ paddingTop: 10 }}>
          {tab === 'traces' && (
            <Card title="最近链路" sub={`${nf(total)} 条 · 点击查看瀑布`}>
              {loading ? <SkeletonRows n={8} /> : traces.length === 0 ? <Empty main="没有链路" why="换一个时间范围" /> : (
                <Table<ATrace>
                  dense
                  rowTone={r => (r.error_count ? 'bad' : 'ok')}
                  cols={[
                    { key: 'trace_id', label: '链路 ID', render: r => <span className="mono" title={r.trace_id}>…{r.trace_id.slice(-12)}</span> },
                    { key: 'agent', label: 'Agent' },
                    { key: 'name', label: '入口 span' },
                    { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: r => ms(r.duration_ms) },
                    { key: 'span_count', label: 'Span', right: true, sortable: true },
                    { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `${usd((r.cost_usd ?? 0))}` },
                    { key: 'start_ms', label: '开始', render: r => ts(r.start_ms) },
                  ]}
                  rows={traces}
                  onRow={r => nav('/trace/' + r.trace_id + (type === 'llm' ? '?type=llm' : ''))}
                />
              )}
            </Card>
          )}
          {tab === 'exceptions' && (
            <Card title="错误聚类" sub="按错误类型 + 消息聚合，点一行看该错误类型的链路">
              {excClusters.length === 0 ? <Empty main="没有错误聚类" why="窗口内没有失败 span" /> : (
                <Table<{ type: string; message: string; count: number; service?: string; trace_id?: string }> dense
                  onRow={r => nav('/traces?query=' + encodeURIComponent(`service:${name} status:error`))}
                  cols={[
                    { key: 'type', label: '类型', render: r => <Pill state="bad">{r.type || 'error'}</Pill> },
                    { key: 'message', label: '消息', render: r => <span className="mono clamp1" style={{ maxWidth: 620 }}>{r.message || '—'}</span> },
                    { key: 'count', label: '次数', right: true, sortable: true, render: r => nf(r.count) },
                  ]}
                  rows={excClusters} />
              )}
            </Card>
          )}
          {tab === 'resources' && (
            <Card title="资源（Endpoint）" sub="按 span 名称聚合的端点级 RED（Datadog Service Page 的 Resources）">
              {endpoints.length === 0 ? <Empty main="没有端点数据" why="窗口内没有该服务的 span" /> : (
                <Table<Row> dense
                  onRow={r => nav('/traces?query=' + encodeURIComponent(`service:${name} name:${r.key}`))}
                  cols={[
                    { key: 'key', label: '端点', render: r => <span className="mono">{r.key}</span> },
                    { key: 'count', label: '请求', right: true, sortable: true, render: r => nf(r.count) },
                    { key: 'errors', label: '错误率', right: true, sortable: true, render: r => pct(r.count ? (r.errors / r.count) * 100 : 0, 2) },
                    { key: 'p95', label: 'p95', right: true, sortable: true, render: r => p95Text(r.p95, win) },
                    { key: 'tokens', label: 'Token', right: true, render: r => nf(r.tokens) },
                    { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => usd(r.cost_usd) },
                  ]}
                  rows={endpoints} />
              )}
            </Card>
          )}
          {tab === 'deps' && (
            <>
            <Card title="外部依赖 · 数据库/中间件" sub="示例数据（真实环境由链路 span 的 db.system / peer.service 推导）">
              {(SERVICE_DEPS[name] ?? []).length === 0 ? (
                <Empty main="没有外部依赖" why="该服务窗口内没有 DB / 缓存 / 消息队列调用" />
              ) : (
                <Table<{ kind: 'db' | 'middleware'; instance: string; type: string; ops: number; p95: string; errors: number }> dense
                  onRow={r => nav(r.kind === 'db' ? '/databases' : '/middleware')}
                  cols={[
                    { key: 'instance', label: '实例', render: r => <span className="mono">{r.instance}</span> },
                    { key: 'type', label: '类型' },
                    { key: 'ops', label: '调用/分钟', right: true },
                    { key: 'p95', label: 'p95', right: true },
                    { key: 'errors', label: '错误率', right: true, render: r => `${r.errors}%` },
                    { key: 'kind', label: '入口', render: r => <span className="dim">{r.kind === 'db' ? '基础设施 › 数据库' : '基础设施 › 中间件'} →</span> },
                  ]}
                  rows={SERVICE_DEPS[name] ?? []} />
              )}
            </Card>
            <div style={{ height: 10 }} />
            <Card title="上下游依赖" sub="来自服务地图的调用边（同一时间窗）">
              {deps.length === 0 ? <Empty main="没有依赖数据" why="窗口内没有跨服务调用" /> : (
                <Table<{ dir: string; peer: string; count: number; errors: number; rate: number }> dense
                  rowTone={r => (r.rate > 5 ? 'bad' : 'ok')}
                  cols={[
                    { key: 'dir', label: '方向', render: r => <Pill state={r.dir === '上游' ? 'plain' : 'ok'}>{r.dir}</Pill> },
                    { key: 'peer', label: '对端服务', render: r => <span className="mono">{r.peer}</span> },
                    { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
                    { key: 'errors', label: '错误', right: true, sortable: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{nf(r.errors)}</span> : '0') },
                    { key: 'rate', label: '错误率', right: true, sortable: true, render: r => `${r.rate.toFixed(1)}%` },
                  ]}
                  rows={deps}
                  onRow={r => nav('/apps/' + r.peer)} />
              )}
            </Card>
            </>
          )}
          {tab === 'llm' && (
            <>
              <div className="grid2">
                <Card title="模型分布" sub="按调用数与成本">
                  {llmModels.length === 0 ? <Empty main="没有模型调用" why="该服务窗口内没有 LLM span" /> : (
                    <Table<Row> dense cols={[
                      { key: 'key', label: '模型', render: r => <span className="mono">{r.key}</span> },
                      { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
                      { key: 'errors', label: '错误率', right: true, render: r => pct(r.count ? (r.errors / r.count) * 100 : 0) },
                      { key: 'p95', label: 'p95', right: true, render: r => p95Text(r.p95, win) },
                      { key: 'tokens', label: 'Token', right: true, render: r => nf(r.tokens) },
                      { key: 'cost_usd', label: '成本', right: true, render: r => usd(r.cost_usd) },
                    ]} rows={llmModels} />
                  )}
                </Card>
                <Card title="工具调用" sub="失败率最高的工具先修">
                  {llmTools.length === 0 ? <Empty main="没有工具调用" why="该服务没有 tool span" /> : (
                    <Table<Row> dense cols={[
                      { key: 'key', label: '工具', render: r => <span className="mono">{r.key}</span> },
                      { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
                      { key: 'errors', label: '失败率', right: true, render: r => pct(r.count ? (r.errors / r.count) * 100 : 0) },
                      { key: 'p95', label: 'p95', right: true, render: r => p95Text(r.p95, win) },
                    ]} rows={llmTools} />
                  )}
                </Card>
              </div>
              <div style={{ height: 10 }} />
              <div className="grid2">
                <Card title="Token 效率" sub="每条链路平均 token 与成本">
                  <div className="kpis">
                    <Kpi label="平均 Token/链路" value={nf(avgTokens)} foot={`${nf(total)} 条链路`} actions={false} />
                    <Kpi label="平均成本/链路" value={usd(avgCost)} actions={false} />
                    <Kpi label="最贵链路" value={usd(maxCost)} actions={false} />
                  </div>
                </Card>
                <Card title="Prompt 版本" sub="按使用量">
                  {llmPrompts.length === 0 ? <Empty main="没有 Prompt 版本信息" why="span 上未带 gen_ai.prompt.name/version" /> : (
                    <Table<Row> dense cols={[
                      { key: 'name', label: 'Prompt', render: r => <span className="mono">{String((r as unknown as { name?: string }).name ?? '')}</span> },
                      { key: 'version', label: '版本', render: r => <Pill state="plain">{String((r as unknown as { version?: string }).version ?? '—')}</Pill> },
                      { key: 'count', label: '使用', right: true, render: r => nf(r.count) },
                    ]} rows={llmPrompts as unknown as Row[]} />
                  )}
                </Card>
              </div>
              <NextSteps items={[
                ['看该服务的 LLM 链路', () => nav('/llm/traces?query=' + encodeURIComponent(`service:${name}`))],
                ['看评估通过率', () => nav('/quality?tab=scores')],
              ]} />
            </>
          )}
          {tab === 'logs' && (
            <Card title="该服务最近日志" sub="示例数据：接入 Doris/ES 后显示真实日志"
              right={<button className="lnk" onClick={() => nav('/logs?q=' + encodeURIComponent(name))}>在日志探索里打开<span className="nx-ar">→</span></button>}>
              {svcLogs.length === 0 ? (
                <Empty main="没有日志" why="该服务在当前数据源里没有日志；接入 Doris/ES 后自动关联"
                  action={<button className="btn btn-primary" onClick={() => nav('/logs')}>去日志探索</button>} />
              ) : (
                <Table<{ id: string; ts: number; level: string; body: string }> dense
                  rowTone={r => (r.level === 'ERROR' ? 'bad' : r.level === 'WARN' ? 'warn' : 'ok')}
                  onRow={r => nav('/logs?q=' + encodeURIComponent(r.body.slice(0, 24)))}
                  cols={[
                    { key: 'ts', label: '时间', render: r => <span className="mono">{ts(r.ts)}</span> },
                    { key: 'level', label: '级别', render: r => <Pill state={r.level === 'ERROR' ? 'bad' : r.level === 'WARN' ? 'warn' : 'ok'}>{r.level}</Pill> },
                    { key: 'body', label: '内容', render: r => <span className="clamp1 mono" style={{ maxWidth: 620 }}>{r.body}</span> },
                  ]}
                  rows={svcLogs} />
              )}
            </Card>
          )}
          {tab === 'errors' && (
            <Card title="失败链路" sub={`最近 ${traces.filter(t => t.error_count > 0).length} 条`}>
              <Table<ATrace>
                dense
                cols={[
                  { key: 'trace_id', label: '链路 ID', render: r => <span className="mono" title={r.trace_id}>…{r.trace_id.slice(-12)}</span> },
                  { key: 'agent', label: 'Agent' },
                  { key: 'error_count', label: '错误 span', right: true, render: r => <span style={{ color: 'var(--bad)', fontWeight: 700 }}>{r.error_count}</span> },
                  { key: 'duration_ms', label: '耗时', right: true, render: r => ms(r.duration_ms) },
                  { key: 'start_ms', label: '开始', render: r => ts(r.start_ms) },
                ]}
                rows={traces.filter(t => t.error_count > 0)}
                onRow={r => nav('/trace/' + r.trace_id + (type === 'llm' ? '?type=llm' : ''))}
              />
            </Card>
          )}
        </div>
      </div>
    </PageWrap>
  );
}
