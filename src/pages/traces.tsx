// 链路浏览：查询语言 + facet 面板 + 直方图 + 可展开表格 + 保存视图（对标 Datadog Trace Explorer）
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { agentApi, type ATrace, type SeriesPoint } from '../data/agentApi';
import { Card, Chart, ColumnChooser, Empty, Facets, PageWrap, Pill, SkeletonRows, Table, TitleRow, TagChip, ms, nf, ts } from '../ui';
import type { FacetGroup } from '../ui';

const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];
const SAVED_KEY = 'obs:savedViews';
const ALL_COLS = [
  { key: 'trace_id', label: '链路 ID' }, { key: 'service', label: '服务' }, { key: 'agent', label: 'Agent' },
  { key: 'name', label: '入口' }, { key: 'duration_ms', label: '耗时' }, { key: 'span_count', label: 'Span' },
  { key: 'error_count', label: '错误' }, { key: 'cost_usd', label: '成本' }, { key: 'start_ms', label: '开始' },
];

interface SavedView { name: string; query: string; win: string }

export default function Traces() {
  const nav = useNavigate();
  const [sp, setSp] = useSearchParams();
  const [win, setWin] = useState(sp.get('win') ?? '6h');
  const [q, setQ] = useState(sp.get('query') ?? '');
  const [rows, setRows] = useState<ATrace[]>([]);
  const [offset, setOffset] = useState(0);
  const [total, setTotal] = useState(0);
  const [pts, setPts] = useState<SeriesPoint[]>([]);
  const [facets, setFacets] = useState<FacetGroup[]>([]);
  const [loading, setLoading] = useState(true);
  const [active, setActive] = useState<string[]>([]);
  const [expanded, setExpanded] = useState<string>('');
  const [range, setRange] = useState<{ from: number; to: number } | null>(null);
  const [hidden, setHidden] = useState<Set<string>>(() => {
    try { return new Set(JSON.parse(localStorage.getItem('obs:traceCols') ?? '[]')); } catch { return new Set(); }
  });
  const toggleCol = (k: string) => {
    setHidden(prev => {
      const next = new Set(prev);
      next.has(k) ? next.delete(k) : next.add(k);
      localStorage.setItem('obs:traceCols', JSON.stringify([...next]));
      return next;
    });
  };
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '/' && !(e.target as HTMLElement)?.closest('input,textarea')) {
        e.preventDefault();
        document.querySelector<HTMLInputElement>('.qbox input')?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const [saved, setSaved] = useState<SavedView[]>(() => {
    try { return JSON.parse(localStorage.getItem(SAVED_KEY) ?? '[]'); } catch { return []; }
  });

  // URL 是唯一真源：刷新/分享都能还原
  useEffect(() => {
    const next = new URLSearchParams();
    if (win !== '6h') next.set('win', win);
    if (q) next.set('query', q);
    setSp(next, { replace: true });
  }, [win, q, setSp]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    Promise.all([
      agentApi.tracesQuery(win, q, 60, 0, range),
      agentApi.series(win, { ...(q ? { query: q } : {}) }),
      agentApi.facets(win),
    ]).then(([t, s, f]) => {
      if (!alive) return;
      setRows(t.traces ?? []); setTotal(t.total ?? 0); setOffset((t.traces ?? []).length); setPts(s.series ?? []);
      setFacets((f.facets ?? []).map(g => ({
        title: g.field,
        items: g.items.slice(0, 8).map(i => ({ label: i.value, count: i.count, on: active.includes(`${g.field}:${i.value}`) })),
      })));
    }).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win, q, range]); // eslint-disable-line react-hooks/exhaustive-deps

  const hist = useMemo(() => pts.map(p => ({ ts: p.ts_ms, value: p.count })), [pts]);
  const errs = useMemo(() => pts.map(p => ({ ts: p.ts_ms, value: p.errors })), [pts]);

  const toggle = (field: string, value: string) => {
    const term = `${field}:${value}`;
    const next = active.includes(term) ? active.filter(x => x !== term) : [...active, term];
    setActive(next);
    // 同字段多值用 OR 表达，跨字段用空格（后端 DSL 支持 OR/括号）
    const byField = new Map<string, string[]>();
    next.forEach(t => { const [f, v] = t.split(':'); byField.set(f, [...(byField.get(f) ?? []), v]); });
    const parts = [...byField.entries()].map(([f, vs]) => (vs.length > 1 ? `(${vs.map(v => `${f}:${v}`).join(' OR ')})` : `${f}:${vs[0]}`));
    setQ(parts.join(' '));
  };

  return (
    <PageWrap>
      <TitleRow title="链路" actions={<>
        <ColumnChooser all={ALL_COLS} hidden={hidden} onToggle={toggleCol} storageKey="obs:traceCols" />
        <button className="btn" onClick={() => {
          const name = prompt('视图名称', `${q || '全部链路'} · ${win}`)?.trim();
          if (!name) return;
          const next = [...saved.filter(v => v.name !== name), { name, query: q, win }];
          setSaved(next); localStorage.setItem(SAVED_KEY, JSON.stringify(next));
        }}>保存视图</button>
        <a className="btn" href={`/api/v1/export/traces.csv?from=${win}${q ? '&query=' + encodeURIComponent(q) : ''}`} download>导出 CSV</a>
        <span className="dim" style={{ fontSize: 12, marginLeft: 8 }}>{nf(total)} 条链路</span>
      </>} />

      <div className="queryrow">
        <div className="qbox">
          <span className="dim" style={{ fontSize: 12 }}>查询</span>
          <input value={q} onChange={e => setQ(e.target.value)} placeholder="输入查询，如 service:cs-agent status:error" />
          {!q && (
            <button className="btn btn-ghost" style={{ height: 24, fontSize: 11, color: 'var(--primary)' }}
              onClick={() => setQ('status:error')}>示例：只看错误</button>
          )}
          {q && <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => { setQ(''); setActive([]); }}>清空</button>}
        </div>
        <div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l.replace('过去 ', '')}</button>)}</div>
      </div>

      {saved.length > 0 && (
        <div className="viewsbar">
          <span className="dim" style={{ fontSize: 11 }}>视图</span>
          {saved.map(v => (
            <button key={v.name} className="btn btn-ghost" style={{ height: 26 }} onClick={() => { setQ(v.query); setWin(v.win); }}>{v.name}</button>
          ))}
          <span className="spacer" />
          <button className="btn btn-ghost" style={{ height: 26 }} onClick={() => { setSaved([]); localStorage.removeItem(SAVED_KEY); }}>清空视图</button>
        </div>
      )}

      <div style={{ padding: '4px 12px 0', borderBottom: '1px solid var(--line)', width: '100%', boxSizing: 'border-box' }}>
        {range && (
          <div className="row" style={{ gap: 8, marginBottom: 4 }}>
            <span className="pill plain">已选时段 {new Date(range.from).toLocaleTimeString('zh-CN', { hour12: false })}–{new Date(range.to).toLocaleTimeString('zh-CN', { hour12: false })}</span>
            <button className="btn btn-ghost" style={{ height: 22 }} onClick={() => setRange(null)}>清除时段</button>
          </div>
        )}
        <div className="dim" style={{ fontSize: 11, marginBottom: 2 }}>
          曲线：{pts.length > 1 ? `${new Date(pts[0].ts_ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}–${new Date(pts[pts.length - 1].ts_ms).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })}` : '—'} · 分面计数按 Span 统计
        </div>
        <div style={{ position: 'relative', cursor: 'crosshair', width: '100%', height: 96, overflow: 'hidden' }} title="点击任意位置钻取该时段"
          onClick={(e) => {
            const box = (e.currentTarget as HTMLDivElement).getBoundingClientRect();
            const frac = Math.min(1, Math.max(0, (e.clientX - box.left) / box.width));
            if (pts.length < 2) return;
            const t0 = pts[0].ts_ms, t1 = pts[pts.length - 1].ts_ms;
            const ts = t0 + (t1 - t0) * frac;
            setRange({ from: Math.round(ts - 150000), to: Math.round(ts + 150000) });
          }}>
          <Chart height={92} series={[
            { name: 'span', points: hist.map(p => ({ ts: p.ts, value: p.value })), chart: 'bar', color: '#a78bd8' },
            { name: '错误', points: errs.map(p => ({ ts: p.ts, value: p.value })), chart: 'bar', color: '#ec354b' },
          ]} />
        </div>
      </div>

      <div className="split" style={{ flex: 1, minHeight: 0 }}>
        <Facets groups={facets} total={total} unit="按 Span 计数" onToggle={toggle} />
        <div className="maincol">
          {loading && <div className="pad"><SkeletonRows n={8} /></div>}
          {!loading && rows.length === 0 && <Empty main="没有匹配的链路" why="清空查询条件或换一个时间范围" action={<button className="btn" onClick={() => { setQ(''); setActive([]); }}>清空筛选</button>} />}
          {!loading && rows.length > 0 && (
            <Table<ATrace>
              dense
              rowTone={r => (r.error_count ? 'bad' : 'ok')}
              onRow={r => setExpanded(expanded === r.trace_id ? '' : r.trace_id)}
              cols={([
                { key: 'trace_id', label: '链路 ID', render: (r: ATrace) => <span className="mono">{r.trace_id.slice(0, 16)}</span> },
                { key: 'service', label: '服务' },
                { key: 'agent', label: 'Agent' },
                { key: 'name', label: '入口' },
                { key: 'duration_ms', label: '耗时', right: true, sortable: true, render: (r: ATrace) => ms(r.duration_ms) },
                { key: 'span_count', label: 'Span', right: true, sortable: true },
                { key: 'error_count', label: '错误', right: true, render: (r: ATrace) => (r.error_count ? <span style={{ color: 'var(--bad)', fontWeight: 700 }}>{r.error_count}</span> : '0') },
                { key: 'cost_usd', label: '成本', right: true, sortable: true, render: (r: ATrace) => (r.cost_usd ? `$${r.cost_usd.toFixed(4)}` : '—') },
                { key: 'start_ms', label: '开始', sortable: true, render: (r: ATrace) => ts(r.start_ms) },
              ] as Parameters<typeof Table<ATrace>>[0]['cols']).filter(c => !hidden.has(c.key))}
              rows={rows}
              rowActions={r => <button onClick={() => nav('/trace/' + r.trace_id)}>打开</button>}
            />
          )}
          {!loading && rows.length > 0 && rows.length < total && (
            <div className="pad">
              <button className="btn" onClick={async () => {
                const more = await agentApi.tracesQuery(win, q, 60, offset);
                setRows(r => [...r, ...(more.traces ?? [])]); setOffset(o => o + (more.traces ?? []).length);
              }}>加载更多（已显示 {rows.length} / {nf(total)}）</button>
            </div>
          )}
          {expanded && (() => {
            const t = rows.find(r => r.trace_id === expanded);
            if (!t) return null;
            return (
              <div className="pad" style={{ borderTop: '1px solid var(--line)' }}>
                <Card title="链路摘要" sub={`${t.span_count} span · ${t.error_count} 错误`}
                  right={<button className="btn btn-primary" onClick={() => nav('/trace/' + t.trace_id)}>打开瀑布 →</button>}>
                  <div className="row" style={{ gap: 6, flexWrap: 'wrap', marginBottom: 8 }}>
                    {(t.models ?? []).map(m => <TagChip key={m} k="model" v={m} />)}
                    {(t.tools ?? []).slice(0, 6).map(x => <TagChip key={x} k="tool" v={x} />)}
                  </div>
                  <dl className="kv" style={{ padding: 0 }}>
                    <dt>session</dt><dd className="mono">{t.session_id}</dd>
                    <dt>user</dt><dd>{t.user_id}</dd>
                    <dt>token</dt><dd>{nf(t.input_tokens)} / {nf(t.output_tokens)}</dd>
                    <dt>状态</dt><dd><Pill state={t.error_count ? 'bad' : 'ok'}>{t.error_count ? 'error' : 'ok'}</Pill></dd>
                  </dl>
                </Card>
              </div>
            );
          })()}
        </div>
      </div>
    </PageWrap>
  );
}
