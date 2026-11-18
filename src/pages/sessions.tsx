import { errText, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { agentApi, type ASession } from '../data/agentApi';
import { useNavigate } from 'react-router-dom';
import { Card, Empty, ErrorState, Kpi, NextSteps, PageWrap, SkeletonRows, Table, TimeRange, TitleRow, nf, pct, ts, usd } from '../ui';


export default function Sessions() {
  const nav = useNavigate();
  const [winObj, setWinObj] = useUrlState({ win: '6h' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [rows, setRows] = useState<ASession[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick(v => v + 1), 10_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.sessions(win, 100).then(r => { if (!alive) return; setRows(r.sessions ?? []); setTotal(r.total ?? 0); setErr(''); }).catch(e => alive && setErr(errText(e))).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, tick]);
  return (
    <PageWrap>
      <TitleRow title="会话" actions={<span className="dim" style={{ fontSize: 12 }}>{nf(total)} 个会话</span>} />
      <div className="queryrow">
        <TimeRange value={win} onChange={setWin} />
        <input className="input" style={{ maxWidth: 260 }} value={q} onChange={e => setQ(e.target.value)} placeholder="搜索 会话 ID / 用户 / Agent…" />
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>{rows.length} 个会话</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {/* 会话页也补 KPI：和链路/应用页一致，时间窗一改就能看出规模变化 */}
        {!loading && rows.length > 0 && (() => {
          const traces = rows.reduce((a, r) => a + r.traces, 0);
          const errs = rows.reduce((a, r) => a + r.error_count, 0);
          const cost = rows.reduce((a, r) => a + r.cost_usd, 0);
          const turns = rows.reduce((a, r) => a + r.turns, 0);
          return (
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label="会话" value={nf(total)} foot={`窗口内 ${win}`} actions={false} />
              <Kpi label="链路" value={nf(traces)} foot={`平均 ${(turns / Math.max(1, rows.length)).toFixed(1)} 轮/会话`} actions={false} />
              <Kpi label="错误率" value={pct((errs / Math.max(1, traces)) * 100)} foot={`${nf(errs)} 条失败`}
                tone={errs / Math.max(1, traces) > 0.1 ? 'bad' : 'neutral'} actions={false} />
              <Kpi label="成本" value={usd(cost)} foot="按模型价目估算" actions={false} />
            </div>
          );
        })()}
        <Card title="多轮会话" sub={`${win} · 成本与错误按会话聚合`}>
          {err ? <ErrorState msg={err} onRetry={() => setWin(win)} /> : loading ? <SkeletonRows n={8} /> : rows.length === 0 ? <Empty main="没有会话" why="换一个时间范围" /> : (
            <Table<ASession>
              dense
              rowTone={r => (r.error_count ? 'warn' : 'ok')}
              cols={[
                { key: 'session_id', label: '会话 ID', render: r => <span className="mono">{r.session_id.slice(0, 20)}</span> },
                { key: 'user_id', label: '用户' },
                { key: 'agent', label: 'Agent' },
                { key: 'turns', label: '轮次', right: true, sortable: true },
                { key: 'traces', label: '链路', right: true, sortable: true },
                { key: 'error_count', label: '错误', right: true, render: r => (r.error_count ? <span style={{ color: 'var(--bad)', fontWeight: 700 }}>{r.error_count}</span> : '0') },
                { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `${usd((r.cost_usd ?? 0))}` },
                { key: 'start_ms', label: '开始', render: r => ts(r.start_ms) },
              ]}
              rows={rows.filter(r => !q || (r.session_id + ' ' + (r.user_id ?? '') + ' ' + (r.agent ?? '')).toLowerCase().includes(q.toLowerCase()))}
              onRow={r => nav('/sessions/' + r.session_id)}
            />
          )}
        </Card>
      </div>
        <NextSteps items={[['看这个话题聚类', () => nav('/patterns')], ['看低分评估', () => nav('/quality?tab=scores')]]} />
    </PageWrap>
  );
}
