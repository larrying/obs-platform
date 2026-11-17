// 平台：成本 / 存储 / 管道 / 目录 / 审计 / 密钥（对齐 agentobs 原 Platform 视角）
import { useEffect, useState } from 'react';
import { agentApi, type AAudit, type ACost, type APipeline, type AStorage, type Row } from '../data/agentApi';
import { Card, Chart, Empty, Kpi, nf, PageWrap, pct, Pill, SkeletonRows, Table, TabRow, TitleRow, toast, ts, usd } from '../ui';

const TABS: [string, string][] = [['cost', '成本'], ['pipeline', '管道'], ['onboard', '接入自检'], ['storage', '存储'], ['catalog', '目录'], ['audit', '审计'], ['keys', '密钥']];

export default function Platform() {
  const [tab, setTab] = useState(() => new URLSearchParams(location.hash.split('?')[1] ?? '').get('tab') || 'cost');
  useEffect(() => {
    const t = new URLSearchParams(location.hash.split('?')[1] ?? '').get('tab');
    if (t) setTab(t);
  }, []);
  const [cost, setCost] = useState<Row[]>([]);
  const [costFull, setCostFull] = useState<ACost | null>(null);
  const [costTab, setCostTab] = useState<'Agent' | '模型' | '团队' | '租户'>('Agent');
  const [trend, setTrend] = useState<{ ts_ms: number; cost_usd: number }[]>([]);
  const [verify, setVerify] = useState<{ repaired?: number; at?: number } | null>(null);
  const [pipe, setPipe] = useState<APipeline | null>(null);
  const [st, setSt] = useState<AStorage | null>(null);
  const [cat, setCat] = useState<Record<string, Row[]>>({});
  const [audit, setAudit] = useState<AAudit[]>([]);
  const [keys, setKeys] = useState<{ mode: string; note: string } | null>(null);
  const [self, setSelf] = useState<{ ok?: number; results?: { protocol: string; target: string; ok: boolean; detail: string }[] } | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true; setLoading(true);
    Promise.all([agentApi.cost('24h'), agentApi.pipeline(), agentApi.storage(), agentApi.catalog(), agentApi.audit('168h'), agentApi.keys(), agentApi.series('24h')])
      .then(([c, p, s, g, a, k, sv]) => {
        if (!alive) return;
        setCost(c.by_agent ?? []); setCostFull(c); setPipe(p); setSt(s); setCat(g); setAudit(a.audit ?? []); setKeys(k);
        setTrend(((sv.series ?? []) as unknown as { ts_ms: number; cost_usd: number }[]).map(x => ({ ts_ms: x.ts_ms, cost_usd: x.cost_usd ?? 0 })));
      })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, []);

  const p = pipe?.pipeline;
  return (
    <PageWrap>
      <TitleRow title="平台" actions={<span className="dim" style={{ fontSize: 12 }}>{pipe ? `运行 ${Math.floor((p?.uptime_seconds ?? 0) / 60)} 分钟` : ''}</span>} />
      <TabRow tabs={TABS} value={tab} onChange={setTab} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {tab === 'cost' && (
          <>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="总成本" value={`${usd((costFull?.total_cost_usd ?? 0))}`} foot="近 24 小时" actions={false} />
              <Kpi label="调用" value={nf(cost.reduce((a, r) => a + Number(r.count ?? 0), 0))} foot={`Token ${nf(cost.reduce((a, r) => a + Number(r.tokens ?? 0), 0))}`} actions={false} />
              <Kpi label="最贵 Agent" value={cost.length ? cost[0].key : '—'} foot={cost.length ? `${usd(Number(cost[0].cost_usd ?? 0))} · ${pct(Number(cost[0].share ?? 0))}` : ''} actions={false} />
              <Kpi label="价目条目" value={String(Object.keys(costFull?.price_table ?? {}).length)} foot="按模型单价计费" actions={false} />
            </div>
            {trend.length > 1 && (
              <div style={{ marginBottom: 10 }}>
                <Card title="成本趋势" sub="每 5 分钟桶（USD）">
                  <Chart height={160} series={[{ name: '成本 USD', points: trend.map(x => ({ ts: x.ts_ms, value: x.cost_usd })) }]} />
                </Card>
              </div>
            )}
            <div style={{ marginBottom: 10 }}>
              <Card title="成本分摊" sub={`按${costTab} · 近 24 小时`} right={
                <TabRow
                  tabs={[
                    ['Agent', 'Agent'],
                    ['模型', '模型'],
                    ...((costFull?.by_team ?? []).some(t => t.key && t.key !== '(unknown)') ? [['团队', '团队'] as [string, string]] : []),
                    ['租户', '租户'],
                  ]}
                  value={costTab} onChange={v => setCostTab(v as 'Agent')} />
              }>
                {loading ? <SkeletonRows n={5} /> : (() => {
                  const rows = costTab === 'Agent' ? cost : costTab === '模型' ? (costFull?.by_model ?? []) : costTab === '团队' ? (costFull?.by_team ?? []) : (costFull?.by_tenant ?? []);
                  if (!rows.length) return <Empty main="没有成本数据" why="当前窗口没有模型调用" />;
                  return (
                    <Table<Row> dense cols={[
                      { key: 'key', label: costTab },
                      { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
                      { key: 'tokens', label: 'Token', right: true, sortable: true, render: r => nf(r.tokens) },
                      { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `${usd(Number(r.cost_usd ?? 0))}` },
                      { key: 'share', label: '占比', right: true, sortable: true, render: r => pct(Number(r.share ?? 0)) },
                    ]} rows={rows} />
                  );
                })()}
              </Card>
            </div>
            {(costFull?.by_team ?? []).length > 0 && (costFull?.by_team ?? []).every(t => !t.key || t.key === '(unknown)') && (
              <div className="dim" style={{ fontSize: 11.5, marginBottom: 8 }}>
                成本维度里还没有 team 标签（上报的 span 未带 team 属性），因此暂不展示「团队」分摊；补上 team 属性后会自动出现。
              </div>
            )}
            <Card title="价目表" sub="每百万 Token 单价（输入 / 输出），计费与分摊都用它">
              <Table<{ model: string; in: number; out: number }> dense
                cols={[
                  { key: 'model', label: '模型', render: r => <span className="mono">{r.model}</span> },
                  { key: 'in', label: '输入 $/1M', right: true, sortable: true, render: r => `$${r.in}` },
                  { key: 'out', label: '输出 $/1M', right: true, sortable: true, render: r => `$${r.out}` },
                ]}
                rows={Object.entries(costFull?.price_table ?? {}).map(([model, v]) => ({ model, in: v[0], out: v[1] }))} />
            </Card>
            <div style={{ height: 10 }} />
          </>)}
        {false && (
          <Card title="成本分摊" sub={`${cost.length} 个 Agent · 近 24 小时`}>
            {loading ? <SkeletonRows n={5} /> : cost.length === 0 ? <Empty main="没有成本数据" why="当前窗口没有模型调用" /> : (
              <Table<Row> dense cols={[
                { key: 'key', label: 'Agent' },
                { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
                { key: 'tokens', label: 'Token', right: true, sortable: true, render: r => nf(r.tokens) },
                { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `${usd(r.cost_usd)}` },
                { key: 'share', label: '调用占比', right: true, render: r => pct(r.share) },
              ]} rows={cost} />
            )}
          </Card>
        )}

        {tab === 'pipeline' && (
          <>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="接收 span" value={nf(p?.accepted_spans ?? 0)} foot="自启动累计" actions={false} />
              <Kpi label="拒绝" value={nf(p?.rejected_spans ?? 0)} tone={(p?.rejected_spans ?? 0) > 0 ? 'warn' : 'neutral'} actions={false} />
              <Kpi label="队列深度" value={nf(p?.queue_depth ?? 0)} foot={`上限 ${nf(Number(pipe?.config.queue_size ?? 0))}`} actions={false} />
              <Kpi label="丢弃" value={nf(p?.dropped_spans ?? 0)} tone={(p?.dropped_spans ?? 0) > 0 ? 'bad' : 'neutral'} actions={false} />
              <Kpi label="入站 QPS" value={nf(p?.ingest_qps ?? 0)} actions={false} />
              <Kpi label="落盘延迟" value={`${(p?.flush_latency_ms ?? 0).toFixed(1)}ms`} actions={false} />
            </div>
            <Card title="配置" sub="生效中的采集参数">
              <Table dense cols={[{ key: 'k', label: '参数' }, { key: 'v', label: '值' }]}
                rows={Object.entries(pipe?.config ?? {}).map(([k, v]) => ({ k, v: String(v) }))} />
            </Card>
          </>
        )}

        {tab === 'onboard' && (
          <Card title="接入自检" sub="走真实 OTLP（HTTP protobuf+JSON+gzip，gRPC）发一条测试链路"
            right={<button className="btn btn-primary" onClick={async () => {
              try {
                const res = await fetch('/api/v1/ingest/selftest', { method: 'POST' });
                const j = await res.json();
                setSelf(j);
                toast(j.ok ? `自检通过 ${j.ok}/${(j.results ?? []).length}` : '自检有失败项');
              } catch (e) { toast('自检失败：' + String(e)); }
            }}>跑一次自检</button>}>
            {!self ? (
              <div className="dim" style={{ fontSize: 13, lineHeight: 1.7 }}>
                1. 选择协议：Go/Node 用 OTLP/HTTP，Python/Java 用 OTLP/gRPC<br />
                2. 指向本服务：<code className="mono">http://&lt;host&gt;:4318</code>（HTTP）或 <code className="mono">:4317</code>（gRPC）<br />
                3. 发一条测试链路 → 点右上「跑一次自检」验证全链路（解码/幂等/存储/查询）
              </div>
            ) : (
              <Table dense cols={[
                { key: 'protocol', label: '协议' },
                { key: 'target', label: '目标' },
                { key: 'ok', label: '结果', render: r => <Pill state={r.ok ? 'ok' : 'bad'}>{r.ok ? 'PASS' : 'FAIL'}</Pill> },
                { key: 'detail', label: '详情', render: r => <span className="mono" style={{ fontSize: 11 }}>{String(r.detail ?? '').slice(0, 80)}</span> },
              ]} rows={(self.results ?? []) as unknown as Record<string, unknown>[]} />
            )}
          </Card>
        )}

        {tab === 'storage' && (
          <Card title="存储" sub={st ? `${st.driver} · 元数据 ${st.retention.metadata_days} 天 / 内容 ${st.retention.content_days} 天` : ''}
            right={<div className="row" style={{ gap: 8 }}>
              {verify && <span className="dim" style={{ fontSize: 11.5 }}>上次校验：{ts(verify.at ?? 0)} · 修复 {verify.repaired ?? 0} 分钟</span>}
              <button className="btn" onClick={async () => {
                try {
                  const r = await agentApi.rollupVerify();
                  setVerify({ repaired: r.repaired, at: Date.now() });
                  toast(`已校验并修复 ${r.repaired ?? 0} 个分钟桶`);
                } catch (e) { toast('校验失败：' + String((e as Error).message)); }
              }}>校验聚合</button>
            </div>}>
            {!loading && st && (st.warnings ?? []).length > 0 && (
              <div className="banner-warn" style={{ padding: '8px 10px', marginBottom: 10, borderRadius: 4, border: '1px solid #f3d3e4' }}>
                {(st.warnings ?? []).map((w, i) => <div key={i} style={{ fontSize: 12, color: 'var(--bad)' }}>⚠ {w}</div>)}
              </div>
            )}
            {!loading && st && (
              <div className="kpis" style={{ marginBottom: 10 }}>
                <Kpi label="未聚合分钟" value={nf(st.ungrouped_minutes ?? 0)} tone={(st.ungrouped_minutes ?? 0) > 5 ? 'warn' : 'neutral'} foot="越大说明看板越可能落后" actions={false} />
                <Kpi label="聚合延迟" value={`${Math.round((st.rollup_lag_ms ?? 0) / 1000)}s`} foot="最大 bucket 与当前时间差" actions={false} />
                <Kpi label="库文件" value={st.total_bytes ? `${(st.total_bytes / 1048576).toFixed(0)} MB` : '—'}
                  foot={`原始数据保留 ${st.retention_keep ?? st.retention.content_days + ' 天'}`} actions={false} />
                <Kpi label="总行数" value={nf(st.tables.reduce((a, t) => a + t.rows, 0))} actions={false} />
              </div>
            )}
            {loading ? <SkeletonRows n={6} /> : !st ? <Empty main="没有存储信息" why="" /> : (
              <Table dense cols={[
                { key: 'name', label: '表' },
                { key: 'rows', label: '行数', right: true, sortable: true, render: r => nf(Number(r.rows)) },
                { key: 'bytes', label: '体积', right: true, sortable: true, render: r => {
                  const b = Number(r.bytes);
                  if (!b) return '—';
                  return b < 102400 ? '<0.1 MB' : `${(b / 1048576).toFixed(1)} MB`;
                } },
                { key: 'newest_ms', label: '最新数据', render: r => (Number(r.newest_ms) ? ts(Number(r.newest_ms)) : '—') },
              ]} rows={st.tables as unknown as Record<string, unknown>[]} />
            )}
          </Card>
        )}

        {tab === 'catalog' && (
          <div className="grid2">
            {(['service', 'agent', 'model', 'tool', 'prompt'] as const).map(k => (
              <Card key={k} title={{ service: '服务', agent: 'Agent', model: '模型', tool: '工具', prompt: 'Prompt' }[k]} sub={`${(cat[k] ?? []).length} 个`}>
                <Table dense cols={[
                  { key: 'key', label: '名称' },
                  { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(Number(r.count)) },
                  { key: 'errors', label: '错误', right: true, render: r => (Number(r.errors) ? <span style={{ color: 'var(--bad)' }}>{nf(Number(r.errors))}</span> : '0') },
                ]} rows={cat[k] ?? []} />
              </Card>
            ))}
          </div>
        )}

        {tab === 'audit' && (
          <Card title="审计" sub="近 7 天">
            {audit.length === 0 ? <Empty main="没有审计记录" why="开启鉴权后，所有写操作都会留痕" /> : (
              <Table dense cols={[
                { key: 'ts_ms', label: '时间', render: r => ts(Number(r.ts_ms)) },
                { key: 'actor', label: '操作者' },
                { key: 'action', label: '动作' },
                { key: 'target', label: '对象' },
              ]} rows={audit as unknown as Record<string, unknown>[]} />
            )}
          </Card>
        )}

        {tab === 'keys' && (
          <Card title="密钥" sub="写入与查询凭证">
            <div className="row" style={{ gap: 10, padding: '6px 0' }}>
              <Pill state="plain">鉴权模式 {keys?.mode ?? 'none'}</Pill>
            </div>
            <div className="dim" style={{ fontSize: 12 }}>{keys?.note}</div>
          </Card>
        )}
      </div>
    </PageWrap>
  );
}
