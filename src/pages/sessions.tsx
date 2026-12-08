import { errText, useAutoRefresh, useUrlState } from '../hooks';
import { useEffect, useRef, useState } from 'react';
import { agentApi, type ASession } from '../data/agentApi';
import { useNavigate } from 'react-router-dom';
import { EntityChip } from '../components/EntityChip';
import { Card, Col, Empty, ErrorState, Kpi, NextSteps, PageWrap, SkeletonRows, Table, TimeRange, TitleRow, nf, pct, toast, ts, usd } from '../ui';

// 一页 50 行：服务端按 start_ms DESC 返回，翻页用 offset（/sessions 没有 nextCursor）。
const PAGE_SIZE = 50;

// 保存视图：localStorage 里的一个数组。每条存“筛选 + 可见列 + 排序”，
// 应用视图 = 一次性把这三样还原（浏览器刷新、换机器都还能用同一份 JSON）。
const VIEWS_KEY = 'obs:session-views';

type SessionFilter = { win: string; min_turns: string; has_error: string; min_cost: string; q: string };
type SessionSort = { key: string; dir: 'asc' | 'desc' } | null;
interface SessionView { name: string; filter: SessionFilter; cols: string[]; sort: SessionSort }

// 列清单：既是表头定义，也是“列选择”的依据；保存视图里存的是 key 数组。
const SESSION_COLS: Col<ASession>[] = [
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
];
const ALL_COL_KEYS = SESSION_COLS.map(c => c.key);

/** URL/视图里的列：只认表头里存在的 key；空 = 全显示（列全关掉会是一张空表）。 */
function parseCols(v: string): string[] {
  const keys = v.split(',').map(s => s.trim()).filter(k => ALL_COL_KEYS.includes(k));
  return keys.length ? keys : ALL_COL_KEYS;
}

/** URL/视图里的排序：`<可排序列>:<asc|desc>`，其它一律当“服务端顺序”。 */
function parseSort(v: string): SessionSort {
  const [key, dir] = v.split(':');
  if (!SESSION_COLS.some(c => c.key === key && c.sortable)) return null;
  return { key, dir: dir === 'asc' ? 'asc' : 'desc' };
}

function loadViews(): SessionView[] {
  try {
    const raw = localStorage.getItem(VIEWS_KEY);
    if (!raw) return [];
    const arr = JSON.parse(raw) as unknown;
    if (!Array.isArray(arr)) return [];
    return arr.filter((v): v is SessionView => {
      const x = v as SessionView;
      return !!x && typeof x.name === 'string' && !!x.filter && typeof x.filter === 'object' && Array.isArray(x.cols);
    });
  } catch {
    return [];
  }
}

function saveViews(views: SessionView[]) {
  try { localStorage.setItem(VIEWS_KEY, JSON.stringify(views)); } catch { /* 隐私模式写不进去：视图只是便利功能 */ }
}

/** 视图一行摘要：窗口 + 生效的筛选 + 排序 + 列数，一眼能分辨同名/近似的视图。 */
function viewSummary(v: SessionView): string {
  const parts = [v.filter.win];
  if (v.filter.has_error === '1') parts.push('含错误');
  if (v.filter.min_turns) parts.push(`≥${v.filter.min_turns} 轮`);
  if (v.filter.min_cost) parts.push(`≥$${v.filter.min_cost}`);
  if (v.filter.q) parts.push(`搜索「${v.filter.q}」`);
  if (v.sort) parts.push(`${SESSION_COLS.find(c => c.key === v.sort!.key)?.label ?? v.sort.key} ${v.sort.dir === 'asc' ? '↑' : '↓'}`);
  parts.push(`列 ${v.cols.length}`);
  return parts.join(' · ');
}

/** 会话保存视图下拉：搜索、应用、删除、保存当前；列显示开关也在这里（视图存列）。 */
function SessionViews({ views, current, onChange, onApply, onToggleCol }: {
  views: SessionView[];
  current: { filter: SessionFilter; cols: string[]; sort: SessionSort };
  onChange: (next: SessionView[]) => void;
  onApply: (v: SessionView) => void;
  onToggleCol: (key: string) => void;
}) {
  const [open, setOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [name, setName] = useState('');
  const [filter, setFilter] = useState('');
  const boxRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDoc = (e: MouseEvent) => { if (!boxRef.current?.contains(e.target as Node)) setOpen(false); };
    document.addEventListener('mousedown', onDoc);
    return () => document.removeEventListener('mousedown', onDoc);
  }, []);

  const upsert = (v: SessionView) => {
    onChange([...views.filter(x => x.name !== v.name), v]);
    toast(`已保存视图「${v.name}」`);
  };
  const shown = views.filter(v => !filter || v.name.toLowerCase().includes(filter.toLowerCase()));

  return (
    <div className="sv" ref={boxRef} data-testid="sessions-views">
      <button className={'btn' + (views.length ? '' : ' btn-ghost')} onClick={() => { setOpen(o => !o); setName(''); setSaving(false); }}>
        视图{views.length ? ` ${views.length}` : ''} ▾
      </button>
      {open && (
        <div className="sv-panel">
          <div className="sv-head">
            <input className="input" placeholder="搜索视图…" value={filter} onChange={e => setFilter(e.target.value)} />
          </div>
          <div className="sv-list">
            {shown.length === 0 && (
              <div className="sv-empty">还没有保存的视图
                <div className="dim">把「窗口 + 筛选 + 排序 + 列」存下来，下次一键还原</div>
              </div>
            )}
            {shown.map(v => (
              <div key={v.name} className="sv-row" onClick={() => { onApply(v); setOpen(false); }}>
                <div className="sv-main">
                  <div className="sv-name">{v.name}</div>
                  <div className="sv-q mono">{viewSummary(v)}</div>
                </div>
                <button className="sv-del" title="删除视图"
                  onClick={e => { e.stopPropagation(); onChange(views.filter(x => x.name !== v.name)); }}>✕</button>
              </div>
            ))}
          </div>
          <div className="sv-head" style={{ borderBottom: 0, borderTop: '1px solid var(--line)' }}>
            <div className="dim" style={{ fontSize: 11.5, marginBottom: 4 }}>显示列</div>
            <div className="row" style={{ gap: 10, flexWrap: 'wrap' }}>
              {SESSION_COLS.map(c => (
                <label key={c.key} className="row dim" style={{ gap: 4, fontSize: 12, cursor: 'pointer' }}>
                  <input type="checkbox" readOnly checked={current.cols.includes(c.key)} onClick={() => onToggleCol(c.key)} />
                  {c.label}
                </label>
              ))}
            </div>
          </div>
          <div className="sv-foot">
            {!saving ? (
              <button className="btn btn-ghost" style={{ flex: 1 }} data-testid="sessions-view-save"
                onClick={() => {
                  setSaving(true);
                  setName([current.filter.win, current.filter.has_error === '1' ? '含错误' : '', current.filter.min_turns ? `≥${current.filter.min_turns}轮` : ''].filter(Boolean).join(' · '));
                }}>保存当前视图</button>
            ) : (
              <>
                <input className="input" autoFocus value={name} onChange={e => setName(e.target.value)}
                  onKeyDown={e => {
                    if (e.key === 'Escape') setSaving(false);
                    if (e.key !== 'Enter' || !name.trim()) return;
                    upsert({ name: name.trim(), filter: current.filter, cols: current.cols, sort: current.sort });
                    setSaving(false); setOpen(false);
                  }} placeholder="视图名称" />
                <button className="btn btn-primary" data-testid="sessions-view-save-confirm" disabled={!name.trim()}
                  onClick={() => {
                    upsert({ name: name.trim(), filter: current.filter, cols: current.cols, sort: current.sort });
                    setSaving(false); setOpen(false);
                  }}>保存</button>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export default function Sessions() {
  const nav = useNavigate();
  // 会话筛选：写进 URL，刷新/分享链接不丢（服务端过滤，不是只过滤当前 100 行）。
  // off/sort/cols 也进 URL：保存视图应用后浏览器前进后退仍停在同一个视图。
  const [winObj, setWinObj] = useUrlState({ win: '6h', min_turns: '', has_error: '', min_cost: '', off: '', sort: '', cols: '' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v, off: '' });
  const minTurns = winObj.min_turns;
  const hasError = winObj.has_error;
  const minCost = winObj.min_cost;
  // 任何筛选变化都回到第一页：否则“第 4 页 + 新筛选”会显得结果为空
  const setFilter = (patch: { min_turns?: string; has_error?: string; min_cost?: string }) => setWinObj({ ...patch, off: '' });
  const offset = Math.max(0, Number(winObj.off) || 0);
  const sort = parseSort(winObj.sort);
  const visibleCols = parseCols(winObj.cols);
  const [rows, setRows] = useState<ASession[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState('');
  const [views, setViews] = useState<SessionView[]>(() => loadViews());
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

  const cols = SESSION_COLS.filter(c => visibleCols.includes(c.key));
  const currentFilter: SessionFilter = { win, min_turns: minTurns, has_error: hasError, min_cost: minCost, q };
  const updateViews = (next: SessionView[]) => { setViews(next); saveViews(next); };
  const applyView = (v: SessionView) => {
    setQ(v.filter.q ?? '');
    setWinObj({
      win: v.filter.win || '6h', min_turns: v.filter.min_turns ?? '', has_error: v.filter.has_error ?? '',
      min_cost: v.filter.min_cost ?? '', cols: v.cols.join(','),
      sort: v.sort ? `${v.sort.key}:${v.sort.dir}` : '', off: '',
    });
    toast(`已应用视图「${v.name}」`);
  };
  const toggleCol = (key: string) => {
    const next = visibleCols.includes(key) ? visibleCols.filter(k => k !== key) : [...visibleCols, key];
    // 列全开时写空串：URL 回到干净状态，和默认行为等价
    setWinObj({ cols: next.length === ALL_COL_KEYS.length ? '' : next.join(','), off: '' });
  };

  const shownRows = rows.filter(r => !q || (r.session_id + ' ' + (r.user_id ?? '') + ' ' + (r.agent ?? '')).toLowerCase().includes(q.toLowerCase()));
  const firstRow = rows.length ? offset + 1 : 0;
  const lastRow = offset + rows.length;

  return (
    <PageWrap>
      <TitleRow title="会话" actions={<span className="dim" style={{ fontSize: 12 }}>{nf(total)} 个会话</span>} />
      <div className="queryrow">
        <TimeRange value={win} onChange={setWin} />
        <SessionViews views={views} current={{ filter: currentFilter, cols: visibleCols, sort }}
          onChange={updateViews} onApply={applyView} onToggleCol={toggleCol} />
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
          {err ? <ErrorState msg={err} onRetry={() => setReload(n => n + 1)} /> : loading ? <SkeletonRows n={8} /> : (
            <>
              {rows.length === 0
                ? <Empty main="没有会话" why={minTurns || hasError || minCost ? '当前筛选条件下没有会话：放宽轮次/成本/错误条件' : '换一个时间范围'} />
                : (
                  <Table<ASession>
                    dense
                    rowTone={r => (r.error_count ? 'warn' : 'ok')}
                    cols={cols}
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
        <NextSteps items={[['看这个话题聚类', () => nav('/patterns')], ['看低分评估', () => nav('/quality?tab=scores')]]} />
    </PageWrap>
  );
}
