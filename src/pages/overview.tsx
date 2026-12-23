import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, currentNamespace, type AOverview, type AProblem, type Row, type SeriesPoint } from '../data/agentApi';
import { Card, Chart, Empty, Kpi, ms, nf, PageWrap, pct, Pill, SkeletonRows, Table, TitleRow, usd, winToRange } from '../ui';
import { useAutoRefresh, useGlobalWin } from '../hooks';


export default function Overview() {
  const nav = useNavigate();
  const [win] = useGlobalWin('6h');
  const [ov, setOv] = useState<AOverview | null>(null);
  const [pts, setPts] = useState<SeriesPoint[]>([]);
  const [probs, setProbs] = useState<AProblem[]>([]);
  const [svcs, setSvcs] = useState<Row[]>([]);
  const [models, setModels] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState<string | null>(null);
  // 10s 自动刷新：首页是落地页，发完 OTLP 停在这里必须能自己看到数据。
  // useAutoRefresh 会跳过后台标签页/全局关闭/正在操作（弹窗、输入框）。
  const autoTick = useAutoRefresh(10_000);
  const [tick, setTick] = useState(0);
  useEffect(() => { if (autoTick) setTick(v => v + 1); }, [autoTick]);
  const [at, setAt] = useState<number>(0);

  // 命名空间作用域来自 URL（顶栏是唯一真源）。它变化时必须重新取数：
  // 之前依赖数组里没有 namespace，切命名空间后概览会一直显示上一个命名空间的数字
  // （实测：切到 S支付平台后 p95 仍显示全量的 3040ms，而接口是 2100ms）。
  const [sys, setSys] = useState(() => new URLSearchParams(location.hash.split('?')[1] || '').get('namespace') || currentNamespace());
  useEffect(() => {
    const onHash = () => setSys(new URLSearchParams(location.hash.split('?')[1] || '').get('namespace') || currentNamespace());
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr(null);
    Promise.all([agentApi.overview(win), agentApi.series(win), agentApi.problems(win), agentApi.breakdown(win, 'service'), agentApi.breakdown(win, 'model')])
      .then(([o, s, p, b, m]) => { if (!alive) return; setOv(o); setPts(s.series ?? []); setProbs(p.problems ?? []); setSvcs(b.rows ?? []); setModels((m.rows ?? []).filter(r => r.key && r.key !== '(unknown)')); setAt(Date.now()); })
      .catch(e => alive && setErr(String(e.message ?? e)))
      .finally(() => alive && setLoading(false));
  
  return () => { alive = false; };
  }, [win, tick, sys]);

  const o = ov?.overview;
  const active = probs.filter(p => p.status !== 'closed');

  // 聚合覆盖不足时，概览与链路页的数字会不同（链路页走明细表）。显式说明，别让两页互相打脸。
  const coverageNote = (() => {
    if (pts.length < 2) return '';
    const covered = (pts[pts.length - 1].ts_ms - pts[0].ts_ms) / 3600_000;
    const want = win.endsWith('h') ? Number(win.slice(0, -1)) : win.endsWith('d') ? Number(win.slice(0, -1)) * 24 : 24;
    return covered < want * 0.9 ? `聚合覆盖 ${covered.toFixed(1)}h / ${want}h，明细以链路页为准` : '';
  })();

  // /series 返回的是 span 级计数（metrics_1m），图里必须叫 Span，不能叫链路
  const series = [
    { name: 'Span 数', points: pts.map(p => ({ ts: p.ts_ms, value: p.count })) },
    { name: '错误 span', color: '#ec354b', points: pts.map(p => ({ ts: p.ts_ms, value: p.errors })) },
  ];
  const lat = [
    { name: 'p50', points: pts.map(p => ({ ts: p.ts_ms, value: p.p50 })) },
    { name: 'p95', points: pts.map(p => ({ ts: p.ts_ms, value: p.p95 })) },
  ];
  // 图的时间轴跟数据走：6h 窗口只有最近 20 分钟有数据时，按整窗口画会
  // 把曲线挤到最右边（刻度 04:00–09:00，数据却在 08:00–08:20）。
  const dataRange = pts.length > 1
    ? { from: pts[0].ts_ms - 60_000, to: pts[pts.length - 1].ts_ms + 60_000 }
    : winToRange(win);


  return (
    <PageWrap>
      <TitleRow title="概览" actions={<><span className="dim" style={{ fontSize: 12, marginRight: 8 }} title="数据写入到可视的延迟">{pts.length ? (() => {
          const bucket = pts.length > 1 ? pts[1].ts_ms - pts[0].ts_ms : 5 * 60000;
          const lastTs = pts[pts.length - 1].ts_ms + bucket; // 桶的末端
          const staleMin = (Date.now() - lastTs) / 60000;
          const hhmm = new Date(lastTs).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
          return `数据截至 ${hhmm}${staleMin > 12 ? ` · 停更 ${staleMin < 60 ? Math.round(staleMin) + ' 分钟' : (staleMin / 60).toFixed(1) + ' 小时'}` : ''}`;
        })() : (at ? `更新于 ${new Date(at).toLocaleTimeString('zh-CN', { hour12: false })}` : '')}</span><button className="lnk" onClick={() => setTick(t => t + 1)}>刷新</button></>} />
      <div className="pad fill" style={{ overflow: 'auto' }}>
        {err && <Card title="加载失败"><span style={{ color: 'var(--bad)' }}>{err}</span></Card>}

        <div style={{ marginBottom: 10 }}>
          <Card title="可用性" sub={`目标 99% · ${win}`}>
            <div className="row" style={{ gap: 16, alignItems: 'baseline' }}>
              <div style={{ fontSize: 32, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>{o ? pct(100 - o.error_rate, 2) : '—'}</div>
              <span className="dim" style={{ fontSize: 12 }}>成功率 · {o ? `${nf(o.errors)} 条失败 / ${nf(o.traces)} 条链路` : ''}</span>
              <span className="spacer" />
              <Pill state={o && 100 - o.error_rate >= 99 ? 'ok' : 'bad'}>{o && 100 - o.error_rate >= 99 ? '达标' : '低于目标'}</Pill>
            </div>
            {/* 只有一根满色条时看不出“离目标差多少”：补一条目标刻度和差值说明 */}
            <div style={{ position: 'relative', height: 8, background: 'var(--surface-2)', borderRadius: 4, marginTop: 10 }}>
              <div style={{ height: 8, borderRadius: 4, background: o && 100 - o.error_rate >= 99 ? 'var(--ok)' : 'var(--bad)', width: `${Math.min(100, Math.max(0, o ? (100 - o.error_rate) : 0))}%` }} />
              <div title="目标 99%"
                style={{ position: 'absolute', top: -3, bottom: -3, left: '99%', width: 2, background: 'var(--t1)', borderRadius: 1 }} />
            </div>
            <div className="dim" style={{ fontSize: 11, marginTop: 4 }}>
              目标线 99%{o ? ` · 当前 ${pct(100 - o.error_rate, 2)}（${(100 - o.error_rate) >= 99 ? '达标' : `差 ${(99 - (100 - o.error_rate)).toFixed(2)}pt`}）` : ''}
            </div>
          </Card>
        </div>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="链路" value={o ? nf(o.traces) : '—'} foot={coverageNote || win} />
          <Kpi label="Span" value={o ? nf(o.spans) : '—'} foot="含子 span" />
          <Kpi label="链路错误率" value={o ? pct(o.error_rate) : '—'} tone={o && o.error_rate > 10 ? 'bad' : 'warn'} foot={o ? `${nf(o.errors)} 条失败链路` : ''} />
          <Kpi label="p95 延迟" value={o ? ms(o.p95) : '—'} foot="端到端" />
          <Kpi label="成本" value={o ? `${usd(o.cost_usd)}` : '—'} foot="按模型价目表" />
          <Kpi label="Token" value={o ? nf(o.tokens) : '—'} foot="输入 + 输出" />
        </div>

        {ov?.by_kind && ov.by_kind.length > 0 && (
          <div style={{ marginBottom: 10 }}>
            <Card title="按类型的调用分布" sub={`${ov.by_kind.length} 类 · 占比`}>
              <div className="hbars">
                {ov.by_kind.slice(0, 6).map(k => (
                  <div key={k.key} className="hbar">
                    <span className="hbar-label">{k.key}</span>
                    <span className="hbar-track"><i className="hbar-fill" style={{ width: `${Math.min(100, k.share)}%` }} /></span>
                    <span className="hbar-val">{pct(k.share)}</span>
                  </div>
                ))}
              </div>
            </Card>
          </div>
        )}
        <div className="grid2" style={{ marginBottom: 10 }}>
          <Card title="Span 流量与错误 span" sub={pts.length > 1 ? `${new Date(pts[0].ts_ms).toLocaleTimeString("zh-CN",{hour12:false,hour:"2-digit",minute:"2-digit"})}–${new Date(pts[pts.length-1].ts_ms).toLocaleTimeString("zh-CN",{hour12:false,hour:"2-digit",minute:"2-digit"})} · ${Math.round((pts[1].ts_ms-pts[0].ts_ms)/60000)} 分钟粒度` : win}>
            {loading ? <SkeletonRows n={4} /> : <Chart height={200} range={dataRange} series={series} onPick={(ts) => {
              const d = new Date(ts);
              const from = d.getTime();
              nav(`/apm/traces?from=${from}&to=${from + 15 * 60000}`);
            }} />}
          </Card>
          <Card title="延迟分位" sub="p50 / p95 · 与左图同区间">
            {loading ? <SkeletonRows n={4} /> : <Chart height={200} range={dataRange} series={lat} />}
          </Card>
        </div>

        <div className="grid2">
          <Card title="服务分布" sub={`${svcs.length} 个服务 · 按 Span 统计`}>
            <Table
              dense
              cols={[
                { key: 'key', label: '服务', render: r => <a onClick={() => nav('/apm/services/' + r.key)}>{String(r.key)}</a> },
                { key: 'count', label: 'Span', right: true, sortable: true, render: r => nf(Number(r.count)) },
                { key: 'errors', label: '错误', right: true, render: r => (Number(r.errors) ? <span style={{ color: 'var(--bad)' }}>{nf(Number(r.errors))}</span> : '0') },
                { key: 'p95', label: 'p95', right: true, render: r => ms(Number(r.p95)) },
                { key: 'share', label: '占比', right: true, render: r => pct(Number(r.share)) },
              ]}
              rows={svcs as unknown as Record<string, unknown>[]}
            />
          </Card>
          <Card title="模型分布" sub={models.length ? `${models.length} 个模型 · 按 Span 统计` : '当前窗口没有模型调用'}>
            {models.length === 0 ? <Empty main="没有模型调用" why="窗口内没有带 model 的 span（LLM 服务才会产生）" /> : (
              <Table<Row> dense
                cols={[
                  { key: 'key', label: '模型', render: r => <span className="mono">{r.key}</span> },
                  { key: 'count', label: '调用', right: true, sortable: true, render: r => nf(r.count) },
                  { key: 'errors', label: '错误', right: true, render: r => (r.errors ? <span style={{ color: 'var(--bad)' }}>{nf(r.errors)}</span> : '0') },
                  { key: 'p95', label: 'p95', right: true, render: r => ms(r.p95) },
                  { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => usd(r.cost_usd) },
                ]}
                rows={models.slice(0, 8)} />
            )}
          </Card>
          <Card title="最近问题" sub={`${active.length} 个活跃`} right={<button className="lnk" onClick={() => nav('/apm/exceptions')}>查看全部<span className="nx-ar">→</span></button>}>
            {loading && <SkeletonRows n={4} />}
            {!loading && active.length === 0 && <Empty main="没有活跃问题" why="当前窗口内未触发规则" />}
            {!loading && active.slice(0, 4).map(p => (
              <div key={p.id} className="row" style={{ padding: '8px 0', borderBottom: '1px solid var(--line)', gap: 8 }}>
                <Pill state={p.severity === 'critical' ? 'bad' : 'warn'}>{p.severity === 'critical' ? 'CRITICAL' : 'WARN'}</Pill>
                <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{p.title}</span>
              </div>
            ))}
          </Card>
        </div>
      </div>
    </PageWrap>
  );
}
