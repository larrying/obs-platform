// 窗口对比：同口径两窗口并排（错误率 / p95 / 请求 / 成本）
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { agentApi, type AOverview, type AProblemContext } from '../data/agentApi';
import { Card, Kpi, PageWrap, SkeletonRows, TitleRow, ms, nf, pct, Table } from '../ui';

const PAIRS: [string, string, string, string][] = [
  ['1h', '过去 1 小时', '6h', '过去 6 小时'],
  ['6h', '过去 6 小时', '24h', '过去 24 小时'],
  ['24h', '过去 24 小时', '168h', '过去 7 天'],
];

// 问题并排对比：/problems/compare?ids=a,b,c —— 每个问题一列，先看差异再看共性。
function ProblemCompare({ ids }: { ids: string[] }) {
  const nav = useNavigate();
  const [cols, setCols] = useState<(AProblemContext | null)[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all(ids.map(id => agentApi.problemContext(id).catch(() => null)))
      .then(list => { if (alive) setCols(list); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [ids.join(',')]); // eslint-disable-line react-hooks/exhaustive-deps

  const metrics: [string, (c: AProblemContext) => string][] = [
    ['级别', c => c.problem.severity],
    ['状态', c => c.problem.status],
    ['症状', c => c.root_cause.category ?? '—'],
    ['根因实体', c => `${c.root_cause.root_entity?.type ?? ''}:${c.root_cause.root_entity?.name ?? '—'}`],
    ['请求', c => nf(c.root_cause.requests ?? 0)],
    ['失败', c => nf(c.root_cause.errors ?? 0)],
    ['错误率', c => (c.root_cause.requests ? `${((c.root_cause.errors ?? 0) / c.root_cause.requests * 100).toFixed(1)}%` : '—')],
    ['首要候选', c => c.root_cause.hypotheses?.[0]?.title ?? '—'],
    ['置信度', c => c.root_cause.hypotheses?.[0] ? `${(c.root_cause.hypotheses[0].confidence * 100).toFixed(0)}%` : '—'],
  ];
  return (
    <PageWrap>
      <TitleRow crumb={<button className="btn btn-ghost" onClick={() => nav('/problems')}>问题 ›</button>} title={`并排对比 ${ids.length} 个问题`} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="关键指标" sub={loading ? '加载中…' : '逐行对齐，便于找共性与差异'}>
          {loading ? <SkeletonRows n={6} /> : (
            <table className="tbl">
              <thead><tr><th style={{ width: 130 }}>指标</th>{cols.map((c, i) => (
                <th key={i}><button className="btn btn-ghost" onClick={() => c && nav('/problems/' + c.problem.id)}>{c?.problem.title ?? ids[i]}</button></th>
              ))}</tr></thead>
              <tbody>{metrics.map(([label, fn]) => (
                <tr key={label}><td>{label}</td>{cols.map((c, i) => <td key={i} className="mono">{c ? fn(c) : '—'}</td>)}</tr>
              ))}</tbody>
            </table>
          )}
        </Card>
      </div>
    </PageWrap>
  );
}

export default function Compare() {
  const nav = useNavigate();
  const [sp] = useSearchParams();
  // 先跑完所有 hooks，再做分支渲染，避免 hooks 顺序随 URL 变化
  const [pair, setPair] = useState(0);
  const [a, setA] = useState<AOverview | null>(null);
  const [b, setB] = useState<AOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const ids = (sp.get('ids') ?? '').split(',').filter(Boolean);

  const [winA, labelA, winB, labelB] = PAIRS[pair];
  const single = ids.length === 1 ? ids[0] : '';
  const picked = single;
  const [others, setOthers] = useState<{ id: string; title: string }[]>([]);
  useEffect(() => {
    if (!picked) return;
    let alive = true;
    agentApi.problems('168h').then(r => {
      if (alive) setOthers((r.problems ?? []).filter(x => x.id !== picked).slice(0, 8).map(x => ({ id: x.id, title: x.title })));
    }).catch(() => {});
    return () => { alive = false; };
  }, [picked]);
  useEffect(() => {
    let alive = true; setLoading(true);
    Promise.all([agentApi.overview(winA), agentApi.overview(winB)])
      .then(([x, y]) => { if (!alive) return; setA(x); setB(y); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [winA, winB]);

  if (ids.length >= 2) return <ProblemCompare ids={ids} />;
  if (single) {
    return (
      <PageWrap>
        <TitleRow crumb={<button className="btn btn-ghost" onClick={() => nav('/problems')}>问题 ›</button>} title="并排对比：选第二个问题" />
        <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
          <Card title="选择一个要对比的问题" sub="两列对齐同一组指标，便于找共性">
            {others.length === 0 ? <SkeletonRows n={4} /> : (
              <Table<{ id: string; title: string }> dense
                cols={[{ key: 'title', label: '问题' }, { key: 'id', label: 'ID', render: r => <span className="mono">{r.id}</span> }]}
                rows={others}
                onRow={r => nav(`/problems/compare?ids=${picked},${r.id}`)} />
            )}
          </Card>
        </div>
      </PageWrap>
    );
  }

  const row = (label: string, va: number, vb: number, fmt: (v: number) => string) => {
    const diff = vb ? ((va - vb) / vb) * 100 : 0;
    return (
      <tr>
        <td>{label}</td>
        <td className="num">{fmt(va)}</td>
        <td className="num">{fmt(vb)}</td>
        <td className="num" style={{ color: diff > 0 ? 'var(--bad)' : diff < 0 ? 'var(--ok)' : 'var(--t3)' }}>
          {diff === 0 ? '—' : (diff > 0 ? '+' : '') + diff.toFixed(1) + '%'}
        </td>
      </tr>
    );
  };

  const oa = a?.overview, ob = b?.overview;
  return (
    <PageWrap>
      <TitleRow title="窗口对比" actions={<button className="btn" onClick={() => nav(-1)}>返回</button>} />
      <div className="queryrow">
        <div className="seg">{PAIRS.map(([, la], i) => <button key={la} className={i === pair ? 'on' : ''} onClick={() => setPair(i)}>{la.replace('过去 ', '')} vs ...</button>)}</div>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading && <Card title="对比"><SkeletonRows n={5} /></Card>}
        {!loading && oa && ob && (
          <>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="窗口 A" value={nf(oa.traces)} foot={`${labelA} 链路`} actions={false} />
              <Kpi label="窗口 B" value={nf(ob.traces)} foot={`${labelB} 链路`} actions={false} />
              <Kpi label="错误率 A → B" value={`${pct(oa.error_rate)} → ${pct(ob.error_rate)}`} tone={oa.error_rate > ob.error_rate ? 'bad' : 'neutral'} actions={false} />
              <Kpi label="p95 A → B" value={`${ms(oa.p95)} → ${ms(ob.p95)}`} actions={false} />
            </div>
            <Card title="指标对比" sub="差值 = A 相对 B">
              <table className="tbl">
                <thead><tr><th>指标</th><th className="num">A（{labelA}）</th><th className="num">B（{labelB}）</th><th className="num">变化</th></tr></thead>
                <tbody>
                  {row('链路数', oa.traces, ob.traces, nf)}
                  {row('Span 数', oa.spans, ob.spans, nf)}
                  {row('错误率 %', oa.error_rate, ob.error_rate, (v) => pct(v))}
                  {row('p95 延迟', oa.p95, ob.p95, ms)}
                  {row('成本', oa.cost_usd, ob.cost_usd, (v) => `$${v.toFixed(2)}`)}
                  {row('Token', oa.tokens, ob.tokens, nf)}
                </tbody>
              </table>
            </Card>
          </>
        )}
      </div>
    </PageWrap>
  );
}
