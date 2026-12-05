import { useMemo, useState, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { logs as mockLogs, logHistogram, templateOf, type LogRow } from '../data/mock';
import { useUrlState, useGlobalWin } from '../hooks';
import { AskAI } from '../components/AskAI';
import { Card, Drawer, Empty, Facets, Histogram, PageWrap, Pill, ResultsHeader, Table, TagChip, TimeRange, TitleRow, toast, ts, tsFull, winToRange } from '../ui';
import type { FacetGroup } from '../ui';

const IDX: [string, string][] = [['all', '全部'], ['doris', 'Doris'], ['es', 'ES']];

/** 日志行着色：数字/耗时、引号字符串、key=value 的 key、错误关键词。
 * 纯前端按 token 着色（Datadog Log Explorer 的等价值），不引第三方高亮库。 */
function highlight(body: string) {
  const parts: (string | { t: string; c: string })[] = [];
  const re = /("[^"]*"|'[^']*'|\b\d+(?:\.\d+)?(?:ms|s|GB|MB|KB)?\b|\b[A-Za-z_][\w.]*=(?=[^\s])|\b(?:ERROR|WARN|FATAL|failed|timeout|refused|denied|exceeded)\b)/g;
  let last = 0;
  for (const m of body.matchAll(re)) {
    const i = m.index ?? 0;
    if (i > last) parts.push(body.slice(last, i));
    const v = m[0];
    const c = /^(ERROR|WARN|FATAL|failed|timeout|refused|denied|exceeded)$/.test(v) ? 'var(--bad)'
      : /^["']/.test(v) ? 'var(--primary)'
        : /=$/.test(v) ? 'var(--t2)'
          : '#0e7490';
    parts.push({ t: v, c });
    last = i + v.length;
  }
  if (last < body.length) parts.push(body.slice(last));
  return parts.map((x, k) => (typeof x === 'string' ? <span key={k}>{x}</span> : <span key={k} style={{ color: x.c }}>{x.t}</span>));
}

export default function Logs() {
  // 筛选全部进 URL：刷新不丢、可分享、可后退（之前只在 useState 里）
  const [gwin] = useGlobalWin('6h');
  const [u, setU] = useUrlState({ win: gwin, q: '', group: 'fields', idx: 'all', pattern: '', trace: '' });
  const win = u.win;
  const q = u.q;
  const group = u.group;
  const idx = (u.idx as 'all' | 'doris' | 'es') || 'all';
  const pattern = u.pattern;
  const trace = u.trace;
  const setWin = (v: string) => setU({ win: v });
  const setQ = (v: string) => setU({ q: v });
  const setGroup = (v: string) => setU({ group: v });
  const setIdx = (v: 'all' | 'doris' | 'es') => setU({ idx: v });
  const setPattern = (v: string) => setU({ pattern: v });
  const setTrace = (v: string) => setU({ trace: v });
  const nav = useNavigate();
  const [sel, setSel] = useState<LogRow | null>(null);
  const [facet, setFacet] = useState<Record<string, string[]>>({});
  // 保存视图（Datadog Saved Views 的等价）：查询+分面+分组+列一起存 localStorage，
  // 点视图名一键恢复整组筛选；演示环境不落库，刷新不丢。
  const [range, setRange] = useState<{ from: number; to: number } | null>(null);
  const [cols, setCols] = useState<Record<string, boolean>>({ ts: true, level: true, service: true, body: true, source: true, pod: false, trace: false });
  interface SavedView { name: string; state: Record<string, string>; facet: Record<string, string[]>; cols: Record<string, boolean> }
  const [views, setViews] = useState<SavedView[]>(() => {
    try { return JSON.parse(localStorage.getItem('obs:log-views') || '[]'); } catch { return []; }
  });
  const saveView = () => {
    const name = `视图 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}${q ? ' · ' + q.slice(0, 16) : ''}`;
    const next = [...views.slice(-5), { name, state: { q, idx, group, pattern, trace }, facet, cols }];
    setViews(next);
    try { localStorage.setItem('obs:log-views', JSON.stringify(next)); } catch { /* ignore */ }
    toast(`已保存视图：${name}`);
  };
  const applyView = (v: SavedView) => {
    setU({ ...v.state, win });
    setFacet(v.facet); setCols(v.cols);
    toast(`已恢复视图：${v.name}`);
  };
  const [ctxOpen, setCtxOpen] = useState(false);
  // M1 Live Tail（演示）：本地模拟流，不改后端。开启后每 2s 追加 3 条到列表顶部。
  const [live, setLive] = useState(false);
  const [liveRows, setLiveRows] = useState<LogRow[]>([]);
  useEffect(() => {
    if (!live) return;
    const t = setInterval(() => {
      const svc = ['cs-agent', 'dev-assistant', 'sales-copilot'][Math.floor(Math.random() * 3)];
      const lv: LogRow['level'] = Math.random() > 0.85 ? 'ERROR' : Math.random() > 0.6 ? 'WARN' : 'INFO';
      const body = lv === 'ERROR'
        ? `upstream pay-gateway failed: deadline exceeded after ${80 + Math.floor(Math.random() * 900)}ms`
        : lv === 'WARN'
          ? `slow query SELECT orders WHERE user_id=? took ${120 + Math.floor(Math.random() * 500)}ms`
          : `handled GET /api/v1/orders in ${10 + Math.floor(Math.random() * 90)}ms status=200`;
      setLiveRows(prev => [{
        id: 'live-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6),
        ts: Date.now(), level: lv, service: svc, pod: 'pod-' + Math.floor(Math.random() * 12),
        traceId: '', body, source: 'doris' as const,
      }, ...prev].slice(0, 40));
    }, 2000);
    return () => clearInterval(t);
  }, [live]);
  useEffect(() => { if (!sel) setCtxOpen(false); }, [sel]);

  const rows = useMemo(() => {
    const all = mockLogs(win)
      .filter(r => !range || (r.ts >= range.from && r.ts <= range.to))
      .filter(r => !q || (r.body + r.service + r.level).toLowerCase().includes(q.toLowerCase()))
      // 模式过滤用与"模式"页同一个模板函数，保证点进来一定有结果
      .filter(r => !pattern || templateOf(r.body) === pattern)
      .filter(r => !trace || r.traceId === trace);
    return all
      .filter(r => idx === 'all' || r.source === idx)
      .filter(r => Object.entries(facet).every(([g, vs]) => !vs.length || (g === '级别' ? vs.includes(r.level) : g === '服务' ? vs.includes(r.service) : g === '来源' ? vs.includes(r.source) : true)));
  }, [win, q, idx, facet, range, pattern, trace]);
  const hist = useMemo(() => logHistogram(rows), [rows]);

  const facets: FacetGroup[] = [
    { title: '来源', items: (['doris', 'es'] as const).map(k => ({ label: k, count: rows.filter(r => r.source === k).length, on: (facet['来源'] ?? []).includes(k) })) },
    { title: '级别', items: (['ERROR', 'WARN', 'INFO'] as const).map(l => ({ label: l, count: rows.filter(r => r.level === l).length, on: (facet['级别'] ?? []).includes(l) })) },
    { title: '服务', items: [...new Set(rows.map(r => r.service))].map(s => ({ label: s, count: rows.filter(r => r.service === s).length, on: (facet['服务'] ?? []).includes(s) })) },
  ];

  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>日志<Pill state="plain">示例数据</Pill></span>} actions={<>
        <button className="btn" onClick={saveView} title="保存当前查询+分面+列配置">保存视图</button>
        <button className="btn" onClick={() => nav('/alerts?metric=log_error')} title="基于当前查询创建日志告警规则">新建告警</button>
      </>} />
      <div className="queryrow">
        <div className="qbox">
          <span className="dim">搜索</span>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder='搜索内容 / 服务 / 级别' />
        </div>
        <div className="seg">{IDX.map(([k, l]) => <button key={k} className={k === idx ? 'on' : ''} onClick={() => setIdx(k as 'all' | 'doris' | 'es')}>{l}</button>)}</div>
        <button className={'btn' + (live ? ' btn-primary' : '')} onClick={() => setLive(v => !v)}
          title="演示：每 2 秒追加模拟日志（不写后端）">{live ? '● LIVE' : '○ LIVE'}</button>
        <TimeRange value={win} onChange={setWin} />
      </div>
      {views.length > 0 && (
        <div className="viewsbar" style={{ padding: '4px 12px', gap: 6 }}>
          <span className="dim" style={{ fontSize: 11.5 }}>已存视图</span>
          {views.map(v => (
            <button key={v.name} className="chip" onClick={() => applyView(v)} title="点击恢复该视图的全部筛选">
              {v.name}
            </button>
          ))}
          <button className="btn btn-ghost" style={{ height: 22 }} onClick={() => { setViews([]); localStorage.removeItem('obs:log-views'); }}>清空</button>
        </div>
      )}
      <div className="ctrlrows">
        <div className="ctrlrow">
          <span className="ctrl-label">分组</span>
          <div className="seg" style={{ height: 28 }}>{[['fields', '字段'], ['patterns', '模式'], ['transactions', '事务']].map(([k, l]) => <button key={k} className={k === group ? 'on' : ''} onClick={() => setGroup(k)} style={{ padding: '0 10px' }}>{l}</button>)}</div>
          <span className="ctrl-hint">{group === 'fields' ? '按字段分组' : group === 'patterns' ? '变量段替换为 <*>' : '按链路聚合'}</span>
        </div>
      </div>
      {(pattern || trace) && (
        <div className="viewsbar" style={{ padding: '4px 12px' }}>
          <Pill state="plain">{pattern ? '模式' : '链路'}：{pattern || trace}</Pill>
          <button className="btn btn-ghost" style={{ height: 22 }} onClick={() => { setPattern(''); setTrace(''); }}>清除分组过滤</button>
          <span className="dim" style={{ fontSize: 11 }}>从分组表点一行会收窄到这里</span>
        </div>
      )}
      {range && (
        <div className="viewsbar" style={{ padding: '4px 12px' }}>
          <Pill state="plain">已选时段 {new Date(range.from).toLocaleTimeString('zh-CN', { hour12: false })}–{new Date(range.to).toLocaleTimeString('zh-CN', { hour12: false })}</Pill>
          <button className="btn btn-ghost" style={{ height: 22 }} onClick={() => setRange(null)}>清除时段</button>
          <span className="dim" style={{ fontSize: 11 }}>拖动直方图可直接缩放到该区间</span>
        </div>
      )}
      <Histogram range={range ?? winToRange(win)} points={hist.map(h => ({ ts: h.ts, value: h.value }))} errors={hist.map(h => ({ ts: h.ts, value: h.errors }))} height={104}
        onSelect={(from, to) => setRange({ from, to })} />
      <div className="split" style={{ flex: 1, minHeight: 0 }}>
        <Facets groups={facets} total={rows.length} onToggle={(g, v) => setFacet(f => {
          const cur = f[g] ?? [];
          return { ...f, [g]: cur.includes(v) ? cur.filter(x => x !== v) : [...cur, v] };
        })} />
        <div className="maincol">
          {group !== 'fields' && (
            <Card title={group === 'patterns' ? '按模式分组' : '按事务（链路）分组'} sub="点一行收窄到该分组">
              <Table<{ key: string; count: number; errors: number; sample: string }> dense
                cols={[
                  { key: 'key', label: group === 'patterns' ? '模式' : '链路', render: r => <span className="mono clamp1" style={{ maxWidth: 520 }}>{r.key}</span> },
                  { key: 'count', label: '条数', right: true, sortable: true },
                  { key: 'errors', label: '错误', right: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{r.errors}</span> : '0') },
                  { key: 'sample', label: '示例', render: r => <span className="dim clamp1" style={{ maxWidth: 300 }}>{r.sample}</span> },
                ]}
                rows={(() => {
                  const m = new Map<string, { count: number; errors: number; sample: string }>();
                  for (const r of rows) {
                    const k = group === 'patterns' ? templateOf(r.body) : (r.traceId || '(无链路)');
                    const cur = m.get(k) ?? { count: 0, errors: 0, sample: r.body };
                    cur.count++; if (r.level === 'ERROR') cur.errors++;
                    m.set(k, cur);
                  }
                  return [...m.entries()].map(([key, v]) => ({ key, ...v })).sort((a, b) => b.count - a.count).slice(0, 30);
                })()}
                onRow={r => { if (group === 'patterns') setPattern(r.key); else setTrace(r.key); }} />
            </Card>
          )}
          <ResultsHeader label={`${rows.length} 条`} right={<><button className="btn btn-ghost" onClick={() => {
            const head = ['ts', 'level', 'service', 'pod', 'source', 'trace_id', 'body'];
            const esc = (v: string | number) => `"${String(v).replace(/"/g, '""')}"`;
            const csv = [head.join(','), ...rows.map(r => [tsFull(r.ts), r.level, r.service, r.pod, r.source, r.traceId, r.body].map(esc).join(','))].join('\n');
            const url = URL.createObjectURL(new Blob(['\ufeff' + csv], { type: 'text/csv;charset=utf-8' }));
            const a = document.createElement('a'); a.href = url; a.download = `logs-${Date.now()}.csv`; a.click();
            URL.revokeObjectURL(url);
            toast(`已导出 ${rows.length} 条日志`);
          }}>下载 CSV</button><div className="row" style={{ gap: 4 }}>
              <span className="dim" style={{ fontSize: 11 }}>列</span>
              {[['pod', 'Pod'], ['trace', '链路'], ['source', '来源'], ['body', '内容']].map(([k, l]) => (
                <label key={k} className="chk" style={{ fontSize: 11 }}>
                  <input type="checkbox" checked={!!cols[k]} onChange={e => setCols(c => ({ ...c, [k]: e.target.checked }))} />{l}
                </label>
              ))}
            </div></>} />
          {rows.length === 0 && (
            <div className="pad">
              <Empty main="没有匹配的日志" why="换个关键词，或清空筛选条件"
                action={<button className="btn" onClick={() => { setU({ q: '', idx: 'all', pattern: '', trace: '' }); setFacet({}); }}>清空筛选</button>} />
            </div>
          )}
          {rows.length > 0 && <Table<LogRow>
            logs
            rowTone={r => (r.level === 'ERROR' ? 'bad' : r.level === 'WARN' ? 'warn' : undefined)}
            rowActions={r => (<>
              <button onClick={() => setSel(r)}>详情</button>
              {/* 示例日志的 trace_id 是随机生成的，跳过去必然 404：只提示，不做假跳转 */}
              {r.traceId && <button disabled title="示例数据：trace_id 未关联真实链路">链路</button>}
            </>)}
            cols={[
              { key: 'ts', label: '时间', sortable: true, render: r => <span className="tnum">{ts(r.ts)}</span> },
              { key: 'level', label: '级别', render: r => <span style={{ color: r.level === 'ERROR' ? 'var(--bad)' : r.level === 'WARN' ? '#c47a00' : 'var(--t2)', fontWeight: 700, fontSize: 12 }}>{r.level}</span> },
              { key: 'service', label: '服务' },
              ...(cols.pod ? [{ key: 'pod', label: 'Pod', render: (r: LogRow) => <span className="mono dim">{r.pod}</span> }] : []),
              ...(cols.body ? [{ key: 'body', label: '内容', render: (r: LogRow) => <span className="clamp1 mono" style={{ maxWidth: 620, fontSize: 12 }}>{highlight(r.body)}</span> }] : []),
              ...(cols.trace ? [{ key: 'trace', label: '链路', render: (r: LogRow) => (r.traceId ? <span className="mono dim" title="示例数据：未关联真实链路">{r.traceId.slice(0, 12)}</span> : <span className="dim">—</span>) }] : []),
              ...(cols.source ? [{ key: 'source', label: '来源', render: (r: LogRow) => <Pill state="plain">{r.source}</Pill> }] : []),
            ]}
            rows={live ? [...liveRows, ...rows] : rows}
            onRow={setSel}
          />}
        </div>
      </div>
      {sel && (
        <Drawer title={<span className="row" style={{ gap: 8 }}><Pill state={sel.level === 'ERROR' ? 'bad' : sel.level === 'WARN' ? 'warn' : 'ok'}>{sel.level}</Pill><span className="mono" style={{ fontSize: 12 }}>{tsFull(sel.ts)}</span></span>} onClose={() => setSel(null)}>
          <div className="row" style={{ gap: 6, padding: '10px 16px', flexWrap: 'wrap', borderBottom: '1px solid var(--line)' }}>
            <TagChip k="service" v={sel.service} /><TagChip k="pod" v={sel.pod} /><TagChip k="source" v={sel.source} />
            {sel.traceId ? <TagChip k="trace_id" v={sel.traceId.slice(0, 18)} /> : <Pill state="warn">无链路关联</Pill>}
            <Pill state="plain">示例数据：trace_id 未关联真实链路</Pill>
            <span className="spacer" />
            <AskAI label="问这条日志" entity={{ kind: '日志', label: `${sel.service} · ${sel.level}`, to: '/logs?q=' + encodeURIComponent(sel.service) }} prompt={`日志（${sel.level} · ${sel.service}）：${sel.body.slice(0, 160)}。这条日志说明什么问题？下一步怎么查？`}
              facts={{ chips: [sel.level, sel.service] }} />
          </div>
          <div className="pad mono" style={{ fontSize: 12, whiteSpace: 'pre-wrap', borderBottom: '1px solid var(--line)' }}>{sel.body}</div>
          <dl className="kv">
            <dt>时间</dt><dd>{tsFull(sel.ts)}</dd>
            <dt>服务</dt><dd>{sel.service}</dd>
            <dt>Pod</dt><dd>{sel.pod}</dd>
            <dt>来源</dt><dd>{sel.source === 'doris' ? 'Doris' : 'Elasticsearch'}</dd>
          </dl>
          {sel.traceId && <div className="pad"><Card title="关联链路"><div className="dim" style={{ fontSize: 12 }}>示例日志的 trace_id 未关联真实链路；接入 Doris/ES 后这里会显示对应的 OTel 链路。</div></Card></div>}
          {/* 上下文（Grafana/Datadog 的 Context 视图）：同 Pod 前后各 10 行，便于看“出错前后发生了什么” */}
          <div className="pad" style={{ paddingTop: 0 }}>
            <Card title="上下文" sub={`${sel.pod} · 前后各 10 行`} right={<button className="btn" onClick={() => setCtxOpen(o => !o)}>{ctxOpen ? '收起' : '展开'}</button>}>
              {ctxOpen && (() => {
                const same = mockLogs(win).filter(r => r.pod === sel.pod).sort((a, b) => a.ts - b.ts);
                const i = same.findIndex(r => r.id === sel.id);
                const ctx = same.slice(Math.max(0, i - 10), i + 11);
                return <div className="mono" style={{ fontSize: 11.5, lineHeight: '20px', maxHeight: 300, overflow: 'auto' }}>
                  {ctx.map(r => <div key={r.id} style={{ background: r.id === sel.id ? 'var(--surface-3)' : undefined, color: r.level === 'ERROR' ? 'var(--bad)' : r.level === 'WARN' ? '#c47a00' : 'var(--t2)' }}>
                    {ts(r.ts)} [{r.level}] {r.body}
                  </div>)}
                </div>;
              })()}
            </Card>
          </div>
        </Drawer>
      )}
    </PageWrap>
  );
}
