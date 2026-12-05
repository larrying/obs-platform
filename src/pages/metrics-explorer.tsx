// 指标探索：Datadog Metrics Explorer 的等价（查询栏 + 图形类型 + 多条查询 + 图例
// + 公式 formulas + Watchdog 异常横幅）
// 数据源按内部约定只有 Prometheus；页面标「示例数据」，接入后把 mock 换成 /api/v1/query_range 代理。
import { useMemo, useState } from 'react';
import { series as mockSeries } from '../data/mock';
import { AnomalyBanner, detectSpikes, evalFormula, type Spike } from '../components/MetricFormula';
import { Card, Chart, Empty, Kpi, PageWrap, Pill, Table, TimeRange, TitleRow, toast, winToRange } from '../ui';
import { useGlobalWin } from '../hooks';
import { useNavigate } from 'react-router-dom';

interface Q { id: number; expr: string; agg: string; metric: string; group: string; color: string; formula: string }

const COLORS = ['#632ca6', '#006cc2', '#2f9e44', '#c2410c', '#b5179e'];
const CATALOG = [
  { metric: 'http.server.request.duration', unit: 'ms', desc: 'HTTP 请求耗时（直方图）' },
  { metric: 'http.server.requests', unit: 'req/s', desc: 'HTTP 请求速率' },
  { metric: 'gen_ai.client.token.usage', unit: 'token', desc: 'LLM Token 用量（OTel 语义约定）' },
  { metric: 'process.cpu.utilization', unit: '%', desc: '进程 CPU 使用率' },
  { metric: 'pg.stat_activity.count', unit: 'conn', desc: 'PostgreSQL 连接数' },
  { metric: 'redis.commands.processed', unit: 'ops/s', desc: 'Redis 处理命令数' },
  { metric: 'kafka.consumer.lag', unit: 'msg', desc: 'Kafka 消费滞后' },
];

const AGG = ['avg', 'max', 'min', 'sum', 'p95', 'p99'];
const GRAPH: [string, string][] = [['line', '折线'], ['area', '面积'], ['bars', '柱状']];
const GROUP_BY = ['', 'service', 'pod', 'host', 'model'];

export default function Metrics() {
  const nav = useNavigate();
  const [win, setWin] = useGlobalWin('6h');
  const [graph, setGraph] = useState<'line' | 'area' | 'bars'>('line');
  // 对比周期（Datadog 的 Compare to）：把主序列整体平移 + 少量 hash 差异，画成虚线叠加
  const [cmp, setCmp] = useState<'off' | '1d' | '1w'>('off');
  // 保存视图（localStorage）：与日志页同一套交互，演示不需要后端
  const [views, setViews] = useState<{ name: string; qs: Q[]; graph: 'line' | 'area' | 'bars' }[]>(() => {
    try { return JSON.parse(localStorage.getItem('obs:metric-views') || '[]'); } catch { return []; }
  });
  const [qs, setQs] = useState<Q[]>([
    { id: 1, expr: '', agg: 'avg', metric: 'http.server.request.duration', group: 'service', color: COLORS[0], formula: '' },
    { id: 2, expr: '', agg: 'p95', metric: 'gen_ai.client.token.usage', group: 'model', color: COLORS[1], formula: '' },
  ]);
  // 点 Watchdog 横幅里的异常 → 只改传给 Chart 的 range，不碰 Chart 组件
  const [zoom, setZoom] = useState<{ from: number; to: number } | null>(null);

  const patch = (id: number, p: Partial<Q>) => setQs(list => list.map(x => (x.id === id ? { ...x, ...p } : x)));

  // mock：按 metric 名字生成稳定序列；group 只是显示用
  // expr 参与过滤：{tag:value} 里的 tag 必须能在 mock 的标签集里命中，
  // 命中失败就返回空序列（而不是假装过滤生效）。接入 Prometheus 后这段换成
  // 真实 /api/v1/query_range，过滤语义不变。
  // 返回值与 qs 一一对应（命中失败为 null）：公式的 #n 就是第 n 条查询，
  // 所以不能先过滤再编号。
  const perQuery = useMemo(() => qs.map((x, i) => {
    const tags = parseTags(x.expr);
    if (tags && !mockTagMatches(x.metric, tags)) return null;
    return {
      name: `${x.agg}:${x.metric}${x.group ? ` by {${x.group}}` : ''}${tags ? ` ${x.expr}` : ''}`,
      color: x.color,
      chart: (graph === 'bars' ? 'bar' : graph) as 'line' | 'area' | 'bar',
      points: mockSeries(x.metric + (tags ? JSON.stringify(tags) : ''), win, 40 + i * 25, 18,
        x.metric.includes('utilization') ? [0, 100] : undefined).map(p => ({ ts: p.ts, value: p.value })),
    };
  }), [qs, win, graph]);
  const series = useMemo(() => perQuery.flatMap(s => (s ? [s] : [])), [perQuery]);

  // 公式（M3）：每条查询后面可写一条可选公式，结果作为新序列叠加，名称就是公式原文；
  // 解析失败时只留错误文案、不画线。颜色从 COLORS 里还没被占用的开始取。
  const formulas = useMemo(() => {
    const refs = perQuery.map(s => s?.points ?? []);
    const usedColors = new Set(qs.map(q => q.color));
    const rows: { qid: number; error: string; series: { name: string; color: string; chart: 'line' | 'area' | 'bar'; points: { ts: number; value: number }[] } | null }[] = [];
    for (const q of qs) {
      const expr = (q.formula ?? '').trim();
      if (!expr) continue;
      const r = evalFormula(expr, refs);
      if (!r.ok) { rows.push({ qid: q.id, error: r.error, series: null }); continue; }
      const color = COLORS.find(c => !usedColors.has(c)) ?? COLORS[usedColors.size % COLORS.length];
      usedColors.add(color);
      rows.push({ qid: q.id, error: '', series: { name: expr, color, chart: (graph === 'bars' ? 'bar' : graph) as 'line' | 'area' | 'bar', points: r.points } });
    }
    return rows;
  }, [qs, perQuery, graph]);
  const formulaSeries = useMemo(() => formulas.flatMap(f => (f.series ? [f.series] : [])), [formulas]);
  const formulaError = useMemo(() => new Map(formulas.filter(f => f.error).map(f => [f.qid, f.error])), [formulas]);
  // 图、图例/统计表、Watchdog 共用这一份；没有公式时它恒等于 series
  const plotBase = useMemo(() => [...series, ...formulaSeries], [series, formulaSeries]);

  const seriesWithCmp = useMemo(() => {
    if (cmp === 'off') return plotBase;
    const shift = cmp === '1d' ? 24 * 3600_000 : 7 * 86400_000;
    const label = cmp === '1d' ? '昨日同期' : '上周同期';
    // 对比周期只平移查询序列：公式是对查询的派生运算，再画一条虚线同期会把图弄乱
    return [...plotBase, ...series.map((s, i) => ({
      name: `${s.name} · ${label}`,
      color: s.color,
      dashed: true,
      chart: 'line' as const,
      // 平移 + 稳定抖动（与主序列确定性一致，演示可复现）
      points: s.points.map(p => ({ ts: p.ts, value: p.value * (0.82 + 0.3 * (Math.sin(p.ts / shift + i) * 0.5 + 0.5) * 0.4) })),
    }))];
  }, [plotBase, series, cmp]);
  void series;

  const total = series.reduce((a, s) => a + (s.points.at(-1)?.value ?? 0), 0);
  const allVals = series.flatMap(s => s.points.map(p => p.value));

  // Watchdog（M4）：对每条序列（含公式）在可见窗口内算 z-score，取最显著的前 3 个尖峰
  const spikes = useMemo(() => detectSpikes(plotBase), [plotBase]);
  const zoomTo = (sp: Spike) => {
    const base = winToRange(win);
    const half = Math.max(5 * 60_000, Math.min(45 * 60_000, Math.round((base.to - base.from) / 8)));
    setZoom({ from: sp.ts - half, to: sp.ts + half });
    toast(`已缩放到 ${new Date(sp.ts).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' })} 附近`);
  };

  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>指标探索<Pill state="plain">示例数据</Pill>
        <span className="dim" style={{ fontSize: 12, fontWeight: 400 }}>数据源 Prometheus（PromQL）</span></span>}
        actions={<>
          <button className="btn" onClick={() => nav('/alerts?metric=metric_query')}>从查询建监控器</button>
          <button className="btn btn-ghost" onClick={() => {
            // 真保存（Datadog Saved Views 等价）：查询列表 + 图形类型存 localStorage，可一键恢复
            const name = `视图 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
            const next = [...views.slice(-5), { name, qs, graph }];
            setViews(next);
            try { localStorage.setItem('obs:metric-views', JSON.stringify(next)); } catch { /* ignore */ }
            toast(`已保存视图：${name}`);
          }}>保存视图</button>
        </>} />
      <div className="queryrow">
        <TimeRange value={win} onChange={w => { setWin(w); setZoom(null); }} />
        <div className="seg">{GRAPH.map(([k, l]) => <button key={k} className={graph === k ? 'on' : ''} onClick={() => setGraph(k as 'line' | 'area' | 'bars')}>{l}</button>)}</div>
        <div className="seg" aria-label="对比周期">
          {([['off', '不对比'], ['1d', '昨日同期'], ['1w', '上周同期']] as const).map(([k, l]) => (
            <button key={k} className={cmp === k ? 'on' : ''} onClick={() => setCmp(k)}>{l}</button>
          ))}
        </div>
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>支持多查询（最多 3 条）与 by {groupByHint()}</span>
      </div>

      {views.length > 0 && (
        <div className="viewsbar" style={{ padding: '4px 12px', gap: 6 }}>
          <span className="dim" style={{ fontSize: 11.5 }}>已存视图</span>
          {views.map(v => (
            <button key={v.name} className="chip" onClick={() => { setQs(v.qs.map((q, i) => ({ ...q, id: Date.now() + i, formula: q.formula ?? '' }))); setGraph(v.graph); setZoom(null); toast(`已恢复：${v.name}`); }}>{v.name}</button>
          ))}
          <button className="btn btn-ghost" style={{ height: 22 }} onClick={() => { setViews([]); localStorage.removeItem('obs:metric-views'); }}>清空</button>
        </div>
      )}
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="查询" sub="PromQL 语法：agg:metric{tag:value} by {group}；公式里用 #n 引用第 n 条查询"
          right={<button className="lnk" disabled={qs.length >= 3} onClick={() => setQs(l => [...l, { id: Date.now(), expr: '', agg: 'avg', metric: CATALOG[0].metric, group: '', color: COLORS[l.length % COLORS.length], formula: '' }])}>+ 添加查询</button>}>
          {qs.map((x, i) => (
            <div key={x.id} className="promq" style={{ flexWrap: 'wrap' }}>
              <span className="promq-dot" style={{ background: x.color }} />
              <select className="btn" style={{ height: 26 }} value={x.agg} onChange={e => patch(x.id, { agg: e.target.value })}>
                {AGG.map(a => <option key={a} value={a}>{a}</option>)}
              </select>
              <span className="dim">:</span>
              <select className="btn" style={{ height: 26, minWidth: 280 }} value={x.metric} onChange={e => patch(x.id, { metric: e.target.value })}>
                {CATALOG.map(c => <option key={c.metric} value={c.metric}>{c.metric}</option>)}
              </select>
              <span className="dim">by</span>
              <select className="btn" style={{ height: 26 }} value={x.group} onChange={e => patch(x.id, { group: e.target.value })}>
                {GROUP_BY.map(g => <option key={g} value={g}>{g || '—'}</option>)}
              </select>
              <input className="input" style={{ flex: 1, minWidth: 160 }} value={x.expr} onChange={e => patch(x.id, { expr: e.target.value })}
                placeholder='{service:cs-agent, status:error}（可选过滤）' />
              <input className="input" style={{ width: 200 }} value={x.formula ?? ''} onChange={e => patch(x.id, { formula: e.target.value })}
                placeholder='公式 #1/#2*100（可选）' />
              {qs.length > 1 && <button className="btn btn-ghost" onClick={() => setQs(l => l.filter(y => y.id !== x.id))}>移除</button>}
              <span className="dim mono" style={{ fontSize: 11 }}>#{i + 1}</span>
              {formulaError.get(x.id) && (
                <div style={{ flex: '0 0 100%', fontSize: 11.5, color: 'var(--bad, #ec354b)', padding: '2px 0 0 14px' }}>
                  公式无法解析：{formulaError.get(x.id)}
                </div>
              )}
            </div>
          ))}
        </Card>

        <div style={{ height: 10 }} />
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="当前合计" value={total ? total.toFixed(1) : "—"} foot={`${qs.length} 条查询`} />
          <Kpi label="最高" value={allVals.length ? Math.max(...allVals).toFixed(1) : '—'} />
          <Kpi label="最低" value={allVals.length ? Math.min(...allVals).toFixed(1) : '—'} />
          <Kpi label="指标目录" value={String(CATALOG.length)} foot="常用指标" />
        </div>

        {spikes.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            <AnomalyBanner spikes={spikes} activeTs={zoom ? (zoom.from + zoom.to) / 2 : undefined} onPick={zoomTo} />
          </div>
        )}

        <Card title="图形" sub={`${win} · ${graph === 'bars' ? '柱状' : graph === 'area' ? '面积' : '折线'}${cmp === 'off' ? '' : ' · 虚线=' + (cmp === '1d' ? '昨日同期' : '上周同期')}`}
          right={zoom ? (
            <span className="row" style={{ gap: 6 }}>
              <span className="dim" style={{ fontSize: 11.5 }}>已缩放到异常时刻附近</span>
              <button className="btn btn-ghost" style={{ height: 22 }} onClick={() => setZoom(null)}>重置缩放</button>
            </span>
          ) : undefined}>
          {plotBase.every(s => s.points.length === 0) ? <Empty main="没有数据" why="换个查询或时间窗" /> :
            <Chart height={260} range={zoom ?? winToRange(win)} series={seriesWithCmp.map(s => ({ name: s.name, points: s.points, color: s.color, dashed: 'dashed' in s, chart: s.chart }))} />}
        </Card>

        <div style={{ height: 10 }} />
        <div className="grid2">
          <Card title="图例与统计" sub="每条查询/公式的当前/均值/峰值">
            <Table<{ name: string; color: string; last: number; avg: number; max: number }> dense
              cols={[
                { key: 'name', label: '查询', render: r => <span className="row" style={{ gap: 6 }}><i className="dot" style={{ background: r.color }} /><span className="mono clamp1" style={{ maxWidth: 320 }}>{r.name}</span></span> },
                { key: 'last', label: '当前', right: true, render: r => r.last.toFixed(1) },
                { key: 'avg', label: '均值', right: true, render: r => r.avg.toFixed(1) },
                { key: 'max', label: '峰值', right: true, render: r => r.max.toFixed(1) },
              ]}
              rows={plotBase.map(s => {
                const vals = s.points.map(p => p.value);
                return { name: s.name, color: s.color, last: vals.at(-1) ?? 0, avg: vals.reduce((a, b) => a + b, 0) / Math.max(1, vals.length), max: Math.max(...vals, 0) };
              })} />
          </Card>
          <Card title="指标目录" sub="点一行加到查询">
            <Table<{ metric: string; unit: string; desc: string }> dense
              cols={[
                { key: 'metric', label: '指标', render: r => <span className="mono">{r.metric}</span> },
                { key: 'unit', label: '单位', render: r => <span className="dim">{r.unit}</span> },
                { key: 'desc', label: '说明' },
              ]}
              rows={CATALOG}
              onRow={r => setQs(l => [...l.slice(0, 2), { id: Date.now(), expr: '', agg: 'avg', metric: r.metric, group: '', color: COLORS[l.length % COLORS.length], formula: '' }])} />
          </Card>
        </div>
        <div className="dim" style={{ fontSize: 11, marginTop: 8 }}>
          示例数据：接入 Prometheus 后这里走 <span className="mono">/api/v1/query_range</span>，指标名与标签来自实际抓取。
        </div>
      </div>
    </PageWrap>
  );
}

function groupByHint() { return 'service/pod/host/model'; }

// 极简 PromQL 标签解析：只认 {k:v, k2:v2}
function parseTags(expr: string): Record<string, string> | null {
  const m = /\{([^}]*)\}/.exec(expr.trim());
  if (!m || !m[1].trim()) return null;
  const out: Record<string, string> = {};
  for (const part of m[1].split(',')) {
    const [k, v] = part.split(':');
    if (k && v) out[k.trim()] = v.trim();
  }
  return out;
}

// mock 世界里的标签集合：过滤不到东西时就该显示“没有数据”，而不是曲线照旧
function mockTagMatches(metric: string, tags: Record<string, string>): boolean {
  const known: Record<string, string[]> = {
    service: ['cs-agent', 'dev-assistant', 'sales-copilot'],
    pod: ['cs-agent-7d9f', 'dev-assistant-2b1c', 'sales-copilot-88ae'],
    host: ['node-1', 'node-2', 'node-3', 'node-4'],
    model: ['gpt-4o', 'qwen-max', 'deepseek-chat', 'claude-3-5-sonnet'],
    status: ['ok', 'error'],
  };
  return Object.entries(tags).every(([k, v]) => (known[k] ?? []).includes(v));
}
