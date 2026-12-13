import { errText, useAutoRefresh, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { agentApi, type ASession } from '../data/agentApi';
import { useNavigate } from 'react-router-dom';
import { EntityChip } from '../components/EntityChip';
// 类型文案与链路列表共用同一份映射（定义在链路列定义里），避免两页各写一套导致文案漂移
import { agentTypeLabel } from '../components/traces/TraceTableView';
import { Card, type Col, Empty, ErrorState, Kpi, PageWrap, Pill, SkeletonRows, Table, TimeRange, TitleRow, nf, pct, ts, usd } from '../ui';

// 一页 50 行：服务端按 start_ms DESC 返回，翻页用 offset（/sessions 没有 nextCursor）。
const PAGE_SIZE = 50;

type SessionSort = { key: string; dir: 'asc' | 'desc' } | null;

// 列清单：表头定义（表格固定展示全部列）。
const SESSION_COLS: Col<ASession>[] = [
  { key: 'session_id', label: '会话 ID', render: r => (
    // 整行仍可点进详情；芯片自己 stopPropagation，点芯片只走它自己的 href
    // （同一个 会话详情页，但会把 namespace/env/时间窗带到目标 URL，链接可分享）。
    // 会话聚合行里没有 app / namespace 字段（ASession 不返回），所以这里没有应用芯片。
    <span onClick={e => e.stopPropagation()}><EntityChip kind="session" id={r.session_id} /></span>
  ) },
  { key: 'user_id', label: '用户' },
  { key: 'agent', label: 'Agent' },
  // 对齐 Dify 监控截图的类型/状态列：类型是智能体的编排形态（workflow/chatflow/agent，空值 —），
  // 状态是会话级派生值：正常（绿）/ 异常（红）。两列都不提供排序箭头——
  // 服务端 /sessions 固定按 start_ms DESC 返回，没有按类型/状态的排序白名单。
  { key: 'type', label: '类型', render: r => agentTypeLabel(r.type) },
  { key: 'status', label: '状态', render: r => (
    r.status === 'normal' ? <Pill state="ok">正常</Pill>
      : r.status === 'error' ? <Pill state="bad">异常</Pill>
      : <span className="dim">—</span>
  ) },
  { key: 'turns', label: '轮次', right: true, sortable: true },
  { key: 'traces', label: '链路', right: true, sortable: true },
  { key: 'error_count', label: '错误', right: true, render: r => (r.error_count ? <span style={{ color: 'var(--bad)', fontWeight: 700 }}>{r.error_count}</span> : '0') },
  { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `${usd((r.cost_usd ?? 0))}` },
  { key: 'start_ms', label: '开始', render: r => ts(r.start_ms) },
];

/** URL/视图里的列：只认表头里存在的 key；空 = 全显示（列全关掉会是一张空表）。 */

/** URL/视图里的排序：`<可排序列>:<asc|desc>`，其它一律当“服务端顺序”。 */
function parseSort(v: string): SessionSort {
  const [key, dir] = v.split(':');
  if (!SESSION_COLS.some(c => c.key === key && c.sortable)) return null;
  return { key, dir: dir === 'asc' ? 'asc' : 'desc' };
}

export default function Sessions() {
  const nav = useNavigate();
  // 会话筛选：写进 URL，刷新/分享链接不丢（服务端过滤，不是只过滤当前 100 行）。
  // off/sort 也进 URL：翻页/排序后浏览器前进后退仍停在同一个视图。
  const [winObj, setWinObj] = useUrlState({ win: '6h', min_turns: '', has_error: '', min_cost: '', off: '', sort: '' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v, off: '' });
  const minTurns = winObj.min_turns;
  const hasError = winObj.has_error;
  const minCost = winObj.min_cost;
  // 任何筛选变化都回到第一页：否则“第 4 页 + 新筛选”会显得结果为空
  const setFilter = (patch: { min_turns?: string; has_error?: string; min_cost?: string }) => setWinObj({ ...patch, off: '' });
  const offset = Math.max(0, Number(winObj.off) || 0);
  const sort = parseSort(winObj.sort);
  const [rows, setRows] = useState<ASession[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [err, setErr] = useState('');
  // 重试用：只改 URL 不会重新拉数据（参数没变），所以用一个本地计数当重拉开关
  const [reload, setReload] = useState(0);
  const tick = useAutoRefresh(10_000);
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.sessionsFiltered({ from: win, limit: PAGE_SIZE, offset, min_turns: minTurns, has_error: hasError === '1' ? '1' : '', min_cost: minCost })
      .then(r => {
        if (!alive) return;
        setRows(r.sessions ?? []); setTotal(r.total ?? 0); setErr('');
        // 视图/分享链接里的 offset 可能超出总数（数据过期）：退回到最后一页，别显示“空”
        const total = r.total ?? 0;
        if (offset > 0 && offset >= total) setWinObj({ off: total > 0 ? String(Math.max(0, Math.floor((total - 1) / PAGE_SIZE) * PAGE_SIZE)) : '' });
      })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, minTurns, hasError, minCost, offset, tick, reload]); // eslint-disable-line react-hooks/exhaustive-deps

  const shownRows = rows.filter(r => !q || (r.session_id + ' ' + (r.user_id ?? '') + ' ' + (r.agent ?? '')).toLowerCase().includes(q.toLowerCase()));
  const firstRow = rows.length ? offset + 1 : 0;
  const lastRow = offset + rows.length;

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
          {err ? <ErrorState msg={err} onRetry={() => setReload(n => n + 1)} /> : loading ? <SkeletonRows n={8} /> : (
            <>
              {rows.length === 0
                ? <Empty main="没有会话"
                    why={minTurns || hasError || minCost
                      ? '当前筛选条件下没有会话：放宽轮次/成本/错误条件'
                      : '当前时间窗内没有带 session.id 的链路。SDK 要设置 session.id（或 Langfuse 的 sessionId）才会出现在这里'}
                    action={<div className="row" style={{ gap: 8, marginTop: 4 }}>
                      {(minTurns || hasError || minCost) ? (
                        <button className="btn btn-primary" data-testid="sessions-clear-filters"
                          onClick={() => setWinObj({ min_turns: '', has_error: '', min_cost: '', off: '' })}>清空筛选</button>
                      ) : null}
                      <button className="btn" data-testid="sessions-to-traces" onClick={() => nav('/traces?panel=table&filter=' + encodeURIComponent('kind:llm'))}>看 LLM 链路</button>
                      <button className="btn btn-ghost" onClick={() => nav('/datasources')}>看接入与数据源</button>
                    </div>} />
                : (
                  <Table<ASession>
                    dense
                    rowTone={r => (r.error_count ? 'warn' : 'ok')}
                    cols={SESSION_COLS}
                    rows={shownRows}
                    sort={sort}
                    onSort={s => setWinObj({ sort: `${s.key}:${s.dir}`, off: '' })}
                    onRow={r => nav('/sessions/' + r.session_id)}
                  />
                )}
              {/* 分页：/sessions 只有 total 没有 nextCursor，所以用 offset 翻页，并永远显示“共 N 条”（
                  空结果也显示 0，否则无法区分“没数据”和“分页坏了”）。
                  排序是页内排序（服务端按开始时间倒序返回），所以页码与排序都明说作用范围。 */}
              <div className="row" data-testid="sessions-pager" style={{ gap: 8, paddingTop: 8, flexWrap: 'wrap' }}>
                <span className="dim" style={{ fontSize: 12 }}>共 {nf(total)} 条</span>
                {rows.length > 0 && <span className="dim" style={{ fontSize: 11.5 }}>当前 {firstRow}–{lastRow}</span>}
                {q && <span className="dim" style={{ fontSize: 11.5 }}>本页命中 {shownRows.length}</span>}
                <span className="spacer" />
                <span className="dim" style={{ fontSize: 11 }}>排序只作用于当前页 · 服务端按开始时间倒序</span>
                {/* 禁用态必须说明原因（UX 审计硬规则：不能有"点了没反应、也没提示"的按钮） */}
                <button className="btn btn-ghost" style={{ height: 24 }}
                  disabled={offset === 0 || loading}
                  title={loading ? '正在加载，稍候' : offset === 0 ? '已经是第一页' : `看第 ${Math.floor(offset / PAGE_SIZE)} 页`}
                  data-testid="sessions-prev"
                  onClick={() => setWinObj({ off: offset - PAGE_SIZE > 0 ? String(offset - PAGE_SIZE) : '' })}>← 上一页</button>
                <button className="btn btn-ghost" style={{ height: 24 }}
                  disabled={lastRow >= total || loading}
                  title={loading ? '正在加载，稍候' : lastRow >= total ? `已经是最后一页（共 ${total} 条）` : `看第 ${Math.floor(offset / PAGE_SIZE) + 2} 页`}
                  data-testid="sessions-next"
                  onClick={() => setWinObj({ off: String(offset + PAGE_SIZE) })}>下一页 →</button>
              </div>
            </>
          )}
        </Card>
      </div>
    </PageWrap>
  );
}
