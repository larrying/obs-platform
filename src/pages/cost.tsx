// 成本与用量：LLM 成本（真数据）+ 数据源用量（未接入计量时明确标注）
// 口径：成本 = Σ(span 的 model 单价 × token)；按 Agent 的成本来自链路归属（不是根 span）。
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { agentApi, type ACost, type Row, type SeriesPoint } from '../data/agentApi';
import { errText, useGlobalWin } from '../hooks';
import { namespaceName, useNamespaces } from '../data/namespaces';
import { modelApi, type ModelDocument } from '../components/models/modelApi';
import { Card, Chart, Empty, ErrorState, Kpi, NextSteps, PageWrap, pct, Pill, SkeletonRows, Table, TimeRange, TitleRow, nf, ts, usd, winToRange, winLabel, toast } from '../ui';

type Dim = 'Agent' | '模型' | '服务' | '应用' | '命名空间';

// 数据源用量：接入计量后展示实际用量，未接入时明确标注
const SOURCE_USAGE = [
  { key: '链路 Span（OTel）', unit: '条', note: '按链路明细统计' },
  { key: '日志存储', unit: 'GB', note: '按日志存储量统计' },
  { key: '指标（Prometheus）', unit: '点', note: '暂未接入' },
];

export default function Cost() {
  useNamespaces(); // 订阅命名空间注册表：加载完成后把 id 渲染成中文名
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const appFilter = sp.get('app') ?? '';
  const [win, setWin] = useGlobalWin('6h');
  // 价目表编辑（A9）：接口已有 POST /prices，页面此前只读。
  // 价格表已经是模型定义文档（可能带 unit / cache_read / 分档），所以这里编辑
  // 的是定义里的 input/output 两个数，其余字段原样带回 —— 否则在这里保存一次
  // 就会把 /models 配好的分档和缓存价默默冲掉。
  const [priceEdit, setPriceEdit] = useState(false);
  const [draft, setDraft] = useState<Record<string, { in: number; out: number }>>({});
  const [priceDefs, setPriceDefs] = useState<ModelDocument | null>(null);
  const [dim, setDim] = useState<Dim>('Agent');
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [full, setFull] = useState<ACost | null>(null);
  const [trend, setTrend] = useState<SeriesPoint[]>([]);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    // 完整定义单独取：失败只影响“在成本页调价”，不影响成本展示（所以 catch 成 null）
    modelApi.load()
      .then(r => { if (alive) setPriceDefs(r.models ?? {}); })
      .catch(() => { if (alive) setPriceDefs(null); });
    Promise.all([agentApi.cost(win, appFilter || undefined), agentApi.series(win, appFilter ? { app: appFilter } : {})])
      .then(([c, sv]) => { if (!alive) return; setFull(c); setTrend(sv.series ?? []); })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, appFilter]);

  const rows: Row[] = useMemo(() => {
    if (!full) return [];
    if (dim === '应用') return (full.by_app ?? []).map(a => ({
      // 应用主键是 (命名空间, 应用)：只显示 app 会分不清两个命名空间里的同名应用
      key: a.namespace ? `${namespaceName(a.namespace)} / ${a.app}` : a.app,
      count: a.requests, errors: a.errors, avg_ms: 0, p95: a.p95, tokens: a.tokens, cost_usd: a.cost_usd, share: 0 } as Row));
    if (dim === '命名空间') return (full.by_namespace ?? []).map(x => ({ ...x, key: namespaceName(x.key), share: 0 } as Row));
    if (dim === '模型') return full.by_model ?? [];
    if (dim === '服务') return full.by_service ?? full.by_model ?? [];
    return full.by_agent ?? [];
  }, [full, dim]);

  const total = full?.total_cost_usd ?? 0;
  const calls = rows.reduce((a, r) => a + Number(r.count ?? 0), 0);
  const tokens = rows.reduce((a, r) => a + Number(r.tokens ?? 0), 0);
  // 占比必须按“成本占比”算，后端的 share 是调用条数占比（成本页语境下会误导）
  const costSum = rows.reduce((a, r) => a + Number(r.cost_usd ?? 0), 0);
  const costShare = (r: Row) => (costSum > 0 ? (Number(r.cost_usd ?? 0) / costSum) * 100 : 0);
  const top = rows.slice().sort((a, b) => Number(b.cost_usd) - Number(a.cost_usd))[0];
  // 后端对空维度返回 "(unknown)"（原始占位值）：页面显示成「未归属」，但下钻过滤仍用原始 key
  const dimLabel = (k: string) => (k === '(unknown)' || k === '' ? '未归属' : k);
  const topLabel = top ? (dim === 'Agent' ? dimLabel(top.key) : top.key) : '—';
  const teamMissing = (full?.by_team ?? []).every(t => !t.key || t.key === '(unknown)');

  return (
    <PageWrap>
      <TitleRow title="成本与用量" actions={<TimeRange value={win} onChange={setWin} />} />
      <div className="queryrow">
        <div className="seg" role="group" aria-label="成本维度">
          {(['Agent', '模型', '服务', '应用', '命名空间'] as Dim[]).map(d => (
            <button key={d} className={dim === d ? 'on' : ''} onClick={() => setDim(d)} aria-pressed={dim === d}>{d}</button>
          ))}
        </div>
        {appFilter && <Pill state="plain">应用：{appFilter}</Pill>}
        {appFilter && <button className="btn btn-ghost" onClick={() => {
          const next = new URLSearchParams(sp);
          next.delete('app');
          setSp(next, { replace: true });
        }}>清除筛选</button>}
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>成本 = Σ(模型单价 × token)，窗口 {winLabel(win)}</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {err && <Card title="加载失败"><ErrorState msg={err} onRetry={() => setWin(win)} /></Card>}
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="总成本" value={usd(total)} foot={`${winLabel(win)} · 价目表计费`} />
          <Kpi label="调用" value={nf(calls)} foot={`按 ${dim} 汇总`} />
          <Kpi label="Token" value={nf(tokens)} foot="输入 + 输出" />
          <Kpi label="最贵" value={topLabel} foot={top ? `${usd(Number(top.cost_usd ?? 0))} · ${pct(costShare(top))}（按成本）` : ''} />
        </div>

        {trend.length > 1 && (
          <div style={{ marginBottom: 10 }}>
            <Card title="成本趋势" sub={`${win} · 每桶 USD`}>
              <Chart height={160} range={winToRange(win)} valueFmt={usd} series={[{ name: '成本（USD）', points: trend.map(x => ({ ts: x.ts_ms, value: x.cost_usd ?? 0 })) }]} />
            </Card>
          </div>
        )}

        <div style={{ marginBottom: 10 }}>
          <Card title={`成本分摊 · 按${dim}`} sub={`${rows.length} 项 · ${win}`}>
            {loading ? <SkeletonRows n={5} /> : rows.length === 0 ? (
              <Empty main="没有成本数据" why="当前窗口没有模型调用（LLM 应用才会产生成本）"
                action={<button className="btn" onClick={() => nav('/llm/traces')}>看 LLM 调用</button>} />
            ) : (
              <Table<Row> dense
                onRow={r => nav(dim === 'Agent' ? '/traces?filter=' + encodeURIComponent(`agent:${r.key}`) : '/traces?filter=' + encodeURIComponent(`${dim === '模型' ? 'model' : 'service'}:${r.key}`))}
                cols={[
                  { key: 'key', label: dim, render: r => <b className="mono" title={r.key}>{dim === 'Agent' ? dimLabel(r.key) : r.key}</b> },
                  { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
                  { key: 'tokens', label: 'Token', right: true, sortable: true, render: r => nf(r.tokens) },
                  { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => usd(Number(r.cost_usd ?? 0)) },
                  { key: 'share', label: '成本占比', right: true, sortable: true, render: r => pct(costShare(r)) },
                ]} rows={rows} />
            )}
          </Card>
        </div>

        {teamMissing && (
          <div className="dim" style={{ fontSize: 11.5, marginBottom: 8 }}>
            当前数据没有携带团队信息，因此暂不展示「团队」维度。
          </div>
        )}

        <div className="grid2">
          <Card title="模型价格表" sub="每百万 Token 的输入 / 输出价格；分档与缓存价格可在「模型定义」中编辑"
            right={<>
              <button className="btn btn-ghost" onClick={() => nav('/models')}>管理模型定义</button>
              <button className="btn" onClick={() => {
                if (priceEdit) { setPriceEdit(false); setDraft({}); return; }
                // 没有完整定义就开不了编辑：这时保存会把分档/缓存价冲掉
                if (!priceDefs) { toast('模型定义未加载，请稍后重试或到「模型定义」页编辑'); return; }
                setPriceEdit(true);
              }}>{priceEdit ? '收起' : '编辑价格'}</button>
            </>}>
            {loading ? <SkeletonRows n={4} /> : (<>
              <Table<{ model: string; in: number; out: number }> dense
                cols={[
                  { key: 'model', label: '模型', render: r => <span className="mono">{r.model}</span> },
                  { key: 'in', label: '输入 $/1M', right: true, sortable: true, render: r => priceEdit
                    ? <input className="input tnum" style={{ width: 90, height: 26, textAlign: 'right' }} defaultValue={r.in}
                        onChange={e => setDraft(d => ({ ...d, [r.model]: { in: Number(e.target.value) || 0, out: d[r.model]?.out ?? r.out } }))} />
                    : `$${r.in}` },
                  { key: 'out', label: '输出 $/1M', right: true, sortable: true, render: r => priceEdit
                    ? <input className="input tnum" style={{ width: 90, height: 26, textAlign: 'right' }} defaultValue={r.out}
                        onChange={e => setDraft(d => ({ ...d, [r.model]: { in: d[r.model]?.in ?? r.in, out: Number(e.target.value) || 0 } }))} />
                    : `$${r.out}` },
                ]}
                rows={Object.entries(full?.price_table ?? {}).map(([model, v]) => ({ model, in: v[0], out: v[1] }))} />
              {priceEdit && (
                <div className="row" style={{ gap: 8, marginTop: 8, justifyContent: 'flex-end' }}>
                  <span className="dim" style={{ fontSize: 11.5 }}>保存后立即用于成本计算</span>
                  <button className="btn" onClick={() => { setPriceEdit(false); setDraft({}); }}>取消</button>
                  <button className="btn btn-primary" onClick={async () => {
                    // 以完整定义为底，只覆盖改过的 input/output：这里保存一次
                    // 不能把 /models 配的分档、cache_read、unit 一起抹了。
                    const next: ModelDocument = { ...(priceDefs ?? {}) };
                    for (const [m, v] of Object.entries(draft)) {
                      next[m] = { ...(next[m] ?? { input: v.in, output: v.out }), input: v.in, output: v.out };
                    }
                    try {
                      const res = await modelApi.save(next);
                      setPriceDefs(res.models ?? next);
                    toast('价格表已保存');
                      setPriceEdit(false); setDraft({});
                      setWin(win); // 触发重取，成本与价目表同步
                    } catch (e) { toast('保存失败：' + errText(e)); }
                  }}>保存价格表</button>
                </div>
              )}
            </>)}
          </Card>
          {/* U7：数据源计量永远“未接入”，占半屏没有信息量 → 收成脚注 */}
          <Card title="按数据源用量" sub="接入计量后展示实际用量" right={<Pill state="plain">未接入计量</Pill>}>
            <div className="dim" style={{ fontSize: 12, lineHeight: 1.9 }}>
              {SOURCE_USAGE.map(r => `${r.key}（${r.unit}）：${r.note}`).join(' · ')}
              <div style={{ marginTop: 6 }}>接入计量后，这里会展示各数据源的实际用量。</div>
            </div>
          </Card>
        </div>

        <NextSteps items={[
          ['按模型看 LLM 链路', () => nav('/llm/traces')],
          ['容量与保留', () => nav('/platform/storage')],
          ['建一个成本监控器', () => nav('/alerts')],
        ]} />
        <div className="dim" style={{ fontSize: 11.5, marginTop: 6 }}>最近刷新 {ts(Date.now())}</div>
      </div>
    </PageWrap>
  );
}
