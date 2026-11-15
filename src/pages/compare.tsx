// 窗口对比：同口径两窗口并排（错误率 / p95 / 请求 / 成本）
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, type AOverview } from '../data/agentApi';
import { Card, Kpi, PageWrap, SkeletonRows, TitleRow, ms, nf, pct } from '../ui';

const PAIRS: [string, string, string, string][] = [
  ['1h', '过去 1 小时', '6h', '过去 6 小时'],
  ['6h', '过去 6 小时', '24h', '过去 24 小时'],
  ['24h', '过去 24 小时', '168h', '过去 7 天'],
];

export default function Compare() {
  const nav = useNavigate();
  const [pair, setPair] = useState(0);
  const [a, setA] = useState<AOverview | null>(null);
  const [b, setB] = useState<AOverview | null>(null);
  const [loading, setLoading] = useState(true);

  const [winA, labelA, winB, labelB] = PAIRS[pair];
  useEffect(() => {
    let alive = true; setLoading(true);
    Promise.all([agentApi.overview(winA), agentApi.overview(winB)])
      .then(([x, y]) => { if (!alive) return; setA(x); setB(y); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [winA, winB]);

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
