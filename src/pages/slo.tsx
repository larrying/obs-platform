// SLO：可用性目标 / 错误预算 / 燃尽（后端 /slo 真数据）
import { useEffect, useState } from 'react';
import { agentApi, type ASlo } from '../data/agentApi';
import { Card, Empty, Kpi, PageWrap, Pill, SkeletonRows, TitleRow, pct } from '../ui';

const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

export default function Slo() {
  const [win, setWin] = useState('24h');
  const [target, setTarget] = useState(99.9);
  const [s, setS] = useState<ASlo | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.slo(win, target).then(x => alive && setS(x)).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, target]);

  const bad = s ? (s.availability < target) : false;
  return (
    <PageWrap>
      <TitleRow title="SLO" actions={<>
        <select className="btn" value={target} onChange={e => setTarget(Number(e.target.value))}>
          {[99, 99.5, 99.9, 99.95].map(t => <option key={t} value={t}>目标 {t}%</option>)}
        </select>
      </>} />
      <div className="queryrow"><div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div></div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading && <Card title="SLO"><SkeletonRows n={4} /></Card>}
        {!loading && !s && <Card title="SLO"><Empty main="没有 SLO 数据" why="窗口内没有请求" /></Card>}
        {!loading && s && (
          <>
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="可用性" value={pct(s.availability, 2)} tone={bad ? 'bad' : 'neutral'} foot={`目标 ${s.target}%`} actions={false} />
              <Kpi label="请求" value={s.requests.toLocaleString()} actions={false} />
              <Kpi label="错误" value={s.errors.toLocaleString()} tone={s.errors ? 'warn' : 'neutral'} actions={false} />
              <Kpi label="错误预算剩余" value={pct(s.budget_left_pct, 0)} tone={s.budget_left_pct < 0 ? 'bad' : 'neutral'} foot={`允许 ${Math.round(s.requests * (1 - s.target / 100))} 条失败`} actions={false} />
            </div>
            <Card title="预算与燃尽" sub={`窗口 ${win} · 目标 ${s.target}%`}>
              <div className="row" style={{ gap: 8, marginBottom: 8 }}>
                <Pill state={bad ? 'bad' : 'ok'}>{bad ? '已超出预算' : '预算内'}</Pill>
                <span className="dim" style={{ fontSize: 12 }}>可用性 {pct(s.availability, 2)} · 允许失败 {Math.round(s.requests * (1 - s.target / 100))} 条</span>
              </div>
              <div style={{ height: 8, background: 'var(--surface-2)', borderRadius: 4, overflow: 'hidden' }}>
                <div style={{
                  height: 8,
                  width: `${Math.min(100, Math.max(0, 100 - s.budget_left_pct))}%`,
                  background: bad ? 'var(--bad)' : 'var(--ok)',
                }} />
              </div>
              <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>已消耗 {pct(Math.min(100, Math.max(0, 100 - s.budget_left_pct)), 1)} 预算</div>
            </Card>
          </>
        )}
      </div>
    </PageWrap>
  );
}
