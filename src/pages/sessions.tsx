import { errText, useAutoRefresh, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { agentApi, type ASession } from '../data/agentApi';
import { useNavigate } from 'react-router-dom';
import { EntityChip } from '../components/EntityChip';
// 类型文案与链路列表共用同一份映射（定义在链路列定义里），避免两页各写一套导致文案漂移
import { agentTypeLabel } from '../components/traces/TraceTableView';
import PaginationBar, { DEFAULT_PAGE_SIZE } from '../components/PaginationBar';
import { Card, type Col, Empty, ErrorState, PageWrap, Pill, SkeletonRows, Table, TimeRange, TitleRow, ms, nf, ts, usd } from '../ui';

// 列清单：表头定义（表格固定展示全部列；服务端按开始时间倒序返回，没有排序参数，所以列头不摆排序箭头）。
const SESSION_COLS: Col<ASession>[] = [
  { key: 'session_id', label: '会话 ID', render: r => (
    // 整行仍可点进详情；芯片自己 stopPropagation，点芯片只走它自己的 href
    // （同一个 会话详情页，但会把 namespace/时间窗带到目标 URL，链接可分享）。
    <span onClick={e => e.stopPropagation()}><EntityChip kind="session" id={r.session_id} /></span>
  ) },
  { key: 'user_id', label: '用户' },
  { key: 'agent', label: '智能体' },
  // 对齐 Dify 监控截图的类型/状态列：类型是智能体的编排形态（workflow/chatflow/agent，空值 —），
  // 状态是会话级派生值：正常（绿）/ 异常（红）。
  { key: 'type', label: '类型', render: r => agentTypeLabel(r.type) },
  { key: 'status', label: '状态', render: r => (
    r.status === 'normal' ? <Pill state="ok">正常</Pill>
      : r.status === 'error' ? <Pill state="bad">异常</Pill>
      : <span className="dim">—</span>
  ) },
  { key: 'turns', label: '轮次', right: true },
  { key: 'traces', label: '链路', right: true },
  { key: 'error_count', label: '错误', right: true, render: r => (r.error_count ? <span style={{ color: 'var(--bad)', fontWeight: 700 }}>{r.error_count}</span> : '0') },
  { key: 'duration', label: '时长', right: true, render: r => {
    const d = r.end_ms - r.start_ms;
    return d > 0 ? <span className="tnum">{ms(d)}</span> : <span className="dim">—</span>;
  } },
  { key: 'tokens', label: 'Token 入/出', right: true, render: r => (
    r.input_tokens || r.output_tokens
      ? <span className="tnum" title={`输入 ${nf(r.input_tokens)} / 输出 ${nf(r.output_tokens)}`}>{nf(r.input_tokens)} / {nf(r.output_tokens)}</span>
      : <span className="dim">—</span>
  ) },
  { key: 'cost_usd', label: '成本', right: true, render: r => `${usd((r.cost_usd ?? 0))}` },
  { key: 'start_ms', label: '开始', render: r => ts(r.start_ms) },
];

export default function Sessions() {
  const nav = useNavigate();
  // 筛选/搜索/分页都写进 URL；q 走服务端搜索（不是只过滤当前页）。
  const [winObj, setWinObj] = useUrlState({ win: '6h', min_turns: '', has_error: '', min_cost: '', q: '', page: '', size: '' });
  const win = winObj.win;
  const minTurns = winObj.min_turns;
  const hasError = winObj.has_error;
  const minCost = winObj.min_cost;
  const qApplied = winObj.q;
  const size = Math.min(500, Math.max(1, Number(winObj.size) || DEFAULT_PAGE_SIZE));
  const page = Math.max(1, Math.floor(Number(winObj.page) || 1));
  const offset = (page - 1) * size;

  const [rows, setRows] = useState<ASession[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [qDraft, setQDraft] = useState(qApplied);
  const [err, setErr] = useState('');
  // 重试用：只改 URL 不会重新拉数据（参数没变），所以用一个本地计数当重拉开关
  const [reload, setReload] = useState(0);
  const tick = useAutoRefresh(10_000);

  // 搜索防抖：输入停顿 300ms 再写 URL → 服务端过滤（q 立刻生效会每键一发请求）
  useEffect(() => {
    const next = qDraft.trim();
    if (next === qApplied) return;
    const t = setTimeout(() => setWinObj({ q: next, page: '' }), 300);
    return () => clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [qDraft]);

  // URL 的 q 被外部改（清空筛选/深链）时同步输入框
  useEffect(() => { setQDraft(qApplied); }, [qApplied]);

  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.sessionsFiltered({
      from: win, limit: size, offset,
      ...(qApplied ? { q: qApplied } : {}),
      min_turns: minTurns, has_error: hasError === '1' ? '1' : '', min_cost: minCost,
    })
      .then(r => {
        if (!alive) return;
        setRows(r.sessions ?? []); setTotal(r.total ?? 0); setErr('');
        // 视图/分享链接里的页码可能超出总页数（数据过期）：退回到最后一页，别显示“空”
        const n = r.total ?? 0;
        const lastPage = Math.max(1, Math.ceil(n / size));
        if (page > lastPage) setWinObj({ page: lastPage > 1 ? String(lastPage) : '' });
      })
      .catch(e => alive && setErr(errText(e)))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [win, minTurns, hasError, minCost, qApplied, page, size, tick, reload]);

  const setFilter = (patch: { min_turns?: string; has_error?: string; min_cost?: string }) =>
    setWinObj({ ...patch, page: '' });
  const clearFilters = () => {
    setQDraft('');
    setWinObj({ min_turns: '', has_error: '', min_cost: '', q: '', page: '' });
  };
  const hasFilter = !!(qApplied || minTurns || hasError || minCost);

  return (
    <PageWrap>
      <TitleRow title="会话" actions={<span className="dim" style={{ fontSize: 12 }}>{nf(total)} 个会话</span>} />
      <div className="queryrow">
        <TimeRange value={win} onChange={v => setWinObj({ win: v, page: '' })} />
        <input className="input" style={{ maxWidth: 200 }} value={qDraft}
          onChange={e => setQDraft(e.target.value)}
          placeholder="搜索 会话 ID / 用户 / 智能体…" />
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
        {hasFilter && (
          <button className="btn btn-ghost" onClick={clearFilters}>清除筛选</button>
        )}
        <span className="spacer" />
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="多轮会话" sub={`${win} · 成本与错误按会话聚合`}>
          {err ? <ErrorState msg={err} onRetry={() => setReload(n => n + 1)} /> : loading ? <SkeletonRows n={8} /> : (
            <>
              {rows.length === 0
                ? <Empty main="没有会话"
                    why={hasFilter
                      ? '当前搜索/筛选条件下没有会话：换关键词或放宽轮次/成本/错误条件'
                      : '当前时间窗内没有带 session.id 的链路。SDK 要设置 session.id（或 Langfuse 的 sessionId）才会出现在这里'}
                    action={<div className="row" style={{ gap: 8, marginTop: 4 }}>
                      {hasFilter ? (
                        <button className="btn btn-primary" data-testid="sessions-clear-filters"
                          onClick={clearFilters}>清空筛选</button>
                      ) : null}
                      <button className="btn" data-testid="sessions-to-traces" onClick={() => nav('/traces?panel=table&filter=' + encodeURIComponent('kind:llm'))}>看 LLM 链路</button>
                      <button className="btn btn-ghost" onClick={() => nav('/datasources')}>看接入与数据源</button>
                    </div>} />
                : (
                  <Table<ASession>
                    dense
                    rowTone={r => (r.error_count ? 'warn' : 'ok')}
                    cols={SESSION_COLS}
                    rows={rows}
                    onRow={r => nav('/sessions/' + r.session_id)}
                  />
                )}
            </>
          )}
          {!err && (
            <div style={{ paddingTop: 8 }}>
              <PaginationBar
                testId="sessions" total={total} page={page} pageSize={size} loading={loading}
                onPageChange={n => setWinObj({ page: n > 1 ? String(n) : '' })}
                onPageSizeChange={n => setWinObj({ size: n === DEFAULT_PAGE_SIZE ? '' : String(n), page: '' })}
              />
            </div>
          )}
        </Card>
      </div>
    </PageWrap>
  );
}
