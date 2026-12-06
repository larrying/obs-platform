import { errText, useAutoRefresh, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { agentApi, type ASession } from '../data/agentApi';
import { useNavigate } from 'react-router-dom';
import { EntityChip } from '../components/EntityChip';
import { Card, Empty, ErrorState, Kpi, NextSteps, PageWrap, SkeletonRows, Table, TimeRange, TitleRow, nf, pct, ts, usd } from '../ui';


export default function Sessions() {
  const nav = useNavigate();
  const [winObj, setWinObj] = useUrlState({ win: '6h', min_turns: '', has_error: '', min_cost: '' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  // 会话筛选：写进 URL，刷新/分享链接不丢（服务端过滤，不是只过滤当前 100 行）
  const minTurns = winObj.min_turns;
  const hasError = winObj.has_error;
  const minCost = winObj.min_cost;
  const setFilter = (patch: { min_turns?: string; has_error?: string; min_cost?: string }) => setWinObj(patch);
  const [rows, setRows] = useState<ASession[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [err, setErr] = useState('');
  const tick = useAutoRefresh(10_000);
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.sessionsFiltered({ from: win, limit: 100, min_turns: minTurns, has_error: hasError === '1' ? '1' : '', min_cost: minCost })
      .then(r => { if (!alive) return; setRows(r.sessions ?? []); setTotal(r.total ?? 0); setErr(''); })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, minTurns, hasError, minCost, tick]);
  return (
    <PageWrap>
      <TitleRow title="会话" actions={<span className="dim" style={{ fontSize: 12 }}>{nf(total)} 个会话</span>} />
      <div className="queryrow">
        <TimeRange value={win} onChange={setWin} />
        <input className="input" style={{ maxWidth: 200 }} value={q} onChange={e => setQ(e.target.value)} placeholder="搜索 会话 ID / 用户 / Agent…" />
        <input className="input" style={{ maxWidth: 96 }} inputMode="numeric" value={minTurns}
          onChange={e => setFilter({ min_turns: e.target.value.replace(/\D/g, '') })}
          placeholder="最少轮次" title="只显示轮次不少于该值的会话" />
        <label className="row dim" style={{ gap: 4, fontSize: 12, cursor: 'pointer' }} title="只显示有失败链路的会话">
          <input type="checkbox" checked={hasError === '1'} onChange={e => setFilter({ has_error: e.target.checked ? '1' : '' })} />
          含错误
        </label>
        <input className="input" style={{ maxWidth: 96 }} inputMode="decimal" value={minCost}
          onChange={e => setFilter({ min_cost: e.target.value.replace(/[^\d.]/g, '') })}
          placeholder="最小成本 $" title="只显示估算成本不低于该值的会话（美元）" />
        {(minTurns || hasError || minCost) && (
          <button className="btn btn-ghost" onClick={() => setFilter({ min_turns: '', has_error: '', min_cost: '' })}>清除筛选</button>
        )}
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
              <Kpi label="会话" value={nf(total)} foot={`窗口内 ${win}`} />
              <Kpi label="链路" value={nf(traces)} foot={`平均 ${(turns / Math.max(1, rows.length)).toFixed(1)} 轮/会话`} />
              <Kpi label="错误率" value={pct((errs / Math.max(1, traces)) * 100)} foot={`${nf(errs)} 条失败`}
                tone={errs / Math.max(1, traces) > 0.1 ? 'bad' : 'neutral'} />
              <Kpi label="成本" value={usd(cost)} foot="按模型价目估算" />
            </div>
          );
        })()}
        <Card title="多轮会话" sub={`${win} · 成本与错误按会话聚合`}>
          {err ? <ErrorState msg={err} onRetry={() => setWin(win)} /> : loading ? <SkeletonRows n={8} /> : rows.length === 0 ? <Empty main="没有会话" why={minTurns || hasError || minCost ? '当前筛选条件下没有会话：放宽轮次/成本/错误条件' : '换一个时间范围'} /> : (
            <Table<ASession>
              dense
              rowTone={r => (r.error_count ? 'warn' : 'ok')}
              cols={[
                { key: 'session_id', label: '会话 ID', render: r => (
                  // 整行仍可点进详情；芯片自己 stopPropagation，点芯片只走它自己的 href
                  // （同一个 会话详情页，但会把 system/env/时间窗带到目标 URL，链接可分享）。
                  // 会话聚合行里没有 app / system 字段（ASession 不返回），所以这里没有应用芯片。
                  <span onClick={e => e.stopPropagation()}><EntityChip kind="session" id={r.session_id} /></span>
                ) },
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
