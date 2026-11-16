// 看板：真实数据的小部件网格（Timeseries / Query Value / Top List / Table）
// 数据全部来自 /series 与 /analytics，和链路页、应用页同源——看板不会出现第二套数字。
import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { agentApi, type ADashboard, type ADashboardWidget, type ASlo, type Row, type SeriesPoint } from '../data/agentApi';
import { Card, Chart, Empty, Field, Input, Kpi, Modal, PageWrap, Pill, Select, SkeletonRows, Table, TitleRow, ms, nf, toast, ts } from '../ui';

const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

const METRICS: Record<string, { label: string; unit: string; get: (p: SeriesPoint) => number }> = {
  // /series 是 span 级计数：标签就叫 Span，避免和链路页的“请求数”对不上
  traces: { label: 'Span 数', unit: '', get: p => p.count },
  errors: { label: '错误数', unit: '', get: p => p.errors },
  p95: { label: 'P95 延迟', unit: 'ms', get: p => p.p95 },
  p99: { label: 'P99 延迟', unit: 'ms', get: p => p.p99 },
  cost: { label: '成本', unit: 'USD', get: p => p.cost_usd },
  tokens: { label: 'Token', unit: '', get: p => p.tokens },
};

const DEFAULT_WIDGETS: ADashboardWidget[] = [
  { id: 'w1', type: 'timeseries', title: 'Span 量', metric: 'traces' },
  { id: 'w2', type: 'timeseries', title: '错误数', metric: 'errors' },
  { id: 'w3', type: 'timeseries', title: 'P95 延迟', metric: 'p95' },
  { id: 'w4', type: 'query_value', title: '错误率', metric: 'errors' },
  { id: 'w5', type: 'toplist', title: '错误最多的服务', metric: 'errors', group_by: 'service' },
  { id: 'w6', type: 'toplist', title: '成本最高的模型', metric: 'cost', group_by: 'model' },
  { id: 'w7', type: 'slo', title: 'SLO 状态', metric: 'traces' },
  { id: 'w8', type: 'distribution', title: '延迟分布', metric: 'p95' },
];

export default function Dashboards() {
  const { id } = useParams();
  const nav = useNavigate();
  const [list, setList] = useState<ADashboard[]>([]);
  const [loading, setLoading] = useState(true);
  const [dlg, setDlg] = useState(false);
  const [name, setName] = useState('');

  const load = () => agentApi.dashboards().then(r => setList(r.dashboards ?? []));
  useEffect(() => { setLoading(true); load().finally(() => setLoading(false)); }, []);

  if (id) return <DashboardView id={id} onBack={() => nav('/dashboards')} />;

  return (
    <PageWrap>
      <TitleRow title="看板" actions={<button className="btn btn-primary" onClick={() => setDlg(true)}>+ 新建看板</button>} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {loading ? <Card title="看板"><SkeletonRows n={4} /></Card> : list.length === 0 ? (
          <Card title="看板">
            <Empty main="还没有看板" why="把常用的几张图（请求量/错误/P95/成本）存成看板，值班时一眼看完"
              action={<div className="row" style={{ gap: 8 }}>
                <button className="btn" onClick={() => setDlg(true)}>新建空白看板</button>
                <button className="btn btn-primary" onClick={async () => {
                  try {
                    const r = await agentApi.saveDashboard({ name: '服务总览', description: '请求/错误/延迟/成本 一屏', widgets: DEFAULT_WIDGETS });
                    toast('已创建示例看板');
                    nav('/dashboards/' + (r.dashboard?.id ?? ''));
                  } catch (e) { toast('创建失败：' + String((e as Error).message)); }
                }}>用示例小部件创建</button>
              </div>} />
          </Card>
        ) : (
          <div className="grid2">
            {list.map(d => (
              <Card key={d.id} title={d.name} sub={d.description || '未填写说明'}
                right={<button className="btn btn-ghost" onClick={async () => {
                  if (!window.confirm(`删除看板「${d.name}」？`)) return;
                  await agentApi.deleteDashboard(d.id); toast('已删除'); load();
                }}>删除</button>}>
                <div className="row" style={{ gap: 8, marginBottom: 8 }}>
                  <Pill state="plain">{(d.widgets ?? []).length} 个小部件</Pill>
                  <span className="dim" style={{ fontSize: 11.5 }}>更新于 {ts(d.updated_ms ?? 0)}</span>
                </div>
                <button className="btn" onClick={() => nav('/dashboards/' + d.id)}>打开看板</button>
              </Card>
            ))}
          </div>
        )}
      </div>

      {dlg && (
        <Modal title="新建看板" onClose={() => setDlg(false)} footer={<>
          <button className="btn" onClick={() => setDlg(false)}>取消</button>
          <button className="btn btn-primary" disabled={!name.trim()} onClick={async () => {
            try {
              const r = await agentApi.saveDashboard({ name: name.trim(), description: '', widgets: DEFAULT_WIDGETS });
              setDlg(false); setName(''); load(); nav('/dashboards/' + (r.dashboard?.id ?? ''));
            } catch (e) { toast('创建失败：' + String((e as Error).message)); }
          }}>创建</button>
        </>}>
          <Field label="看板名称"><Input value={name} onChange={setName} placeholder="如：值班总览" /></Field>
          <div className="dim" style={{ fontSize: 12 }}>创建后会自动带上请求量/错误/P95/成本 6 个示例小部件，可再增删。</div>
        </Modal>
      )}
    </PageWrap>
  );
}

const REFRESH_MS: Record<string, number> = { '1h': 20_000, '6h': 60_000, '24h': 300_000, '168h': 300_000 };

function DashboardView({ id, onBack }: { id: string; onBack: () => void }) {
  const [sp, setSp] = useSearchParams();
  const [dash, setDash] = useState<ADashboard | null>(null);
  const [win, setWin] = useState(sp.get('range') ?? '6h');
  const [vars, setVars] = useState<{ service: string; env: string }>({ service: '', env: '' });
  const [tv, setTv] = useState(false);
  const [auto, setAuto] = useState(true);
  const [updatedAt, setUpdatedAt] = useState(0);
  const [loading, setLoading] = useState(true);
  const [series, setSeries] = useState<SeriesPoint[]>([]);
  const [groups, setGroups] = useState<Record<string, Row[]>>({});
  const [slos, setSlos] = useState<ASlo[]>([]);
  const [dist, setDist] = useState<{ from_ms: number; to_ms: number; count: number; errors: number }[]>([]);
  const [dlg, setDlg] = useState(false);
  const [form, setForm] = useState<{ type: string; title: string; metric: string; group_by: string }>({ type: 'timeseries', title: '', metric: 'traces', group_by: 'service' });

  const widgets = useMemo(() => dash?.widgets ?? [], [dash]);
  const [serviceOptions, setServiceOptions] = useState<string[]>([]);
  useEffect(() => {
    agentApi.breakdown('24h', 'service', { scope: 'trace' })
      .then(r => setServiceOptions((r.rows ?? []).map(x => x.key).filter(Boolean).slice(0, 30)))
      .catch(() => {});
  }, []);
  const latestTs = series.length ? series[series.length - 1].ts_ms : 0;
  // 数据滞后超过 3 个桶就是停更（ingest 挂了/agent 掉线），看板必须显式提示
  const stale = latestTs > 0 && Date.now() - latestTs > 3 * 60_000;
  // 时间窗写进 URL：值班时直接分享 /#/dashboards/{id}?range=6h&service=cs-agent
  useEffect(() => {
    const next = new URLSearchParams(sp);
    if (win !== '6h') next.set('range', win); else next.delete('range');
    if (vars.service) next.set('service', vars.service); else next.delete('service');
    setSp(next, { replace: true });
  }, [win, vars.service]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    const sync = () => {
      const q = new URLSearchParams(location.hash.split('?')[1] ?? '');
      const sv = q.get('service') ?? '';
      const rg = q.get('range') ?? '6h';
      setVars(v => (v.service === sv ? v : { ...v, service: sv }));
      setWin(w => (w === rg ? w : rg));
    };
    sync();
    window.addEventListener('hashchange', sync);
    return () => window.removeEventListener('hashchange', sync);
  }, []);
  // 值班模式：隐藏侧栏与页头，只留小部件
  useEffect(() => {
    document.body.classList.toggle('tv-mode', tv);
    return () => document.body.classList.remove('tv-mode');
  }, [tv]);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    agentApi.dashboards().then(r => {
      if (!alive) return;
      setDash((r.dashboards ?? []).find(x => x.id === id) ?? null);
    }).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [id]);

  // 一个时间窗拉一次曲线；分组小部件按需拉（同一次请求能覆盖多张小部件）
  const loadData = () => {
    agentApi.series(win, { ...(vars.service ? { service: vars.service } : {}) })
      .then(s => { setSeries(s.series ?? []); setUpdatedAt(Date.now()); })
      .catch(() => setSeries([]));
    if (widgets.some(w => w.type === 'slo')) {
      agentApi.slos().then(r => setSlos(r.slos ?? [])).catch(() => setSlos([]));
    }
    if (widgets.some(w => w.type === 'distribution')) {
      agentApi.tracesDistribution(win).then(r => setDist(r.buckets ?? [])).catch(() => setDist([]));
    }
    const need = [...new Set(widgets.filter(w => w.group_by).map(w => w.group_by!))].sort();
    Promise.all(need.map(g => agentApi.analytics(win, g, '', vars.service)
      .then(r => [g, r.rows ?? []] as const).catch(() => [g, []] as const)))
      .then(pairs => setGroups(Object.fromEntries(pairs)));
  };

  useEffect(() => {
    let alive = true;
    agentApi.series(win, { ...(vars.service ? { service: vars.service } : {}) })
      .then(s => { if (alive) { setSeries(s.series ?? []); setUpdatedAt(Date.now()); } })
      .catch(() => { if (alive) setSeries([]); });
    if (widgets.some(w => w.type === 'slo')) {
      agentApi.slos().then(r => setSlos(r.slos ?? [])).catch(() => setSlos([]));
    }
    if (widgets.some(w => w.type === 'distribution')) {
      agentApi.tracesDistribution(win).then(r => setDist(r.buckets ?? [])).catch(() => setDist([]));
    }
    const need = [...new Set(widgets.filter(w => w.group_by).map(w => w.group_by!))].sort();
    Promise.all(need.map(g => agentApi.analytics(win, g, '', vars.service)
      .then(r => [g, r.rows ?? []] as const).catch(() => [g, []] as const)))
      .then(pairs => { if (alive) setGroups(Object.fromEntries(pairs)); });
    return () => { alive = false; };
  }, [win, vars.service, widgets.map(w => w.group_by ?? '').join(','), id]); // eslint-disable-line react-hooks/exhaustive-deps
  // 自动刷新：窗口越短刷新越快（值班看板不能手动刷）
  useEffect(() => {
    if (!auto) return;
    const t = setInterval(() => { loadData(); }, REFRESH_MS[win] ?? 60_000);
    return () => clearInterval(t);
  }, [auto, win, vars.service]); // eslint-disable-line react-hooks/exhaustive-deps

  const persist = async (next: ADashboardWidget[]) => {
    if (!dash) return;
    try {
      const r = await agentApi.saveDashboard({ ...dash, widgets: next });
      setDash(r.dashboard ?? { ...dash, widgets: next });
      toast('已保存');
    } catch (e) { toast('保存失败：' + String((e as Error).message)); }
  };

  if (loading) return <PageWrap><TitleRow title="看板" /><div className="pad"><SkeletonRows n={6} /></div></PageWrap>;
  if (!dash) return <PageWrap><TitleRow title="看板" /><div className="pad"><Empty main="找不到这个看板" why="可能已被删除" action={<button className="btn" onClick={onBack}>返回列表</button>} /></div></PageWrap>;

  return (
    <PageWrap>
      {!tv && <TitleRow crumb={<button className="btn btn-ghost" onClick={onBack}>看板 ›</button>} title={dash.name}
        actions={<>
          <button className="btn" onClick={() => setDlg(true)}>+ 添加小部件</button>
          <button className="btn" disabled={widgets.length === 0} onClick={() => persist(DEFAULT_WIDGETS)}>重置为示例</button>
        </>} />}
      <div className="queryrow">
        <div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div>
        <span className="dim" style={{ fontSize: 11.5 }}>service</span>
        <select className="btn" style={{ height: 26, minWidth: 150 }} value={vars.service} onChange={e => setVars(v => ({ ...v, service: e.target.value }))}>
          <option value="">$service（全部）</option>
          {serviceOptions.map(sv => <option key={sv} value={sv}>{sv}</option>)}
        </select>
        <button className={'btn' + (auto ? ' btn-primary' : ' btn-ghost')} style={{ height: 26 }} onClick={() => setAuto(v => !v)} title={`每 ${Math.round((REFRESH_MS[win] ?? 60000) / 1000)}s 自动刷新`}>
          {auto ? '● 自动刷新' : '○ 已暂停'}
        </button>
        <button className="btn" style={{ height: 26 }} onClick={() => setTv(v => !v)}>{tv ? '退出值班' : '值班模式'}</button>
        <span className="spacer" />
        {stale ? (
          <Pill state="warn">数据停更：最新桶 {Math.round((Date.now() - latestTs) / 60000)} 分钟前</Pill>
        ) : (
          <span className="dim" style={{ fontSize: 11.5 }}>数据截至 {ts(latestTs)} · 刷新于 {updatedAt ? ts(updatedAt).slice(11, 19) : '—'}</span>
        )}
        <button className="btn btn-ghost" style={{ height: 26 }} onClick={() => loadData()}>立即刷新</button>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {widgets.length === 0 ? (
          <Card title="空看板"><Empty main="还没有小部件" why="点右上「+ 添加小部件」开始" /></Card>
        ) : (
          <div className="dash-grid">
            {widgets.map(w => (
              <div key={w.id} className={'dash-w' + (w.type === 'query_value' ? ' small' : '')}>
                <Card title={w.title || METRICS[w.metric]?.label || w.metric}
                  sub={w.group_by ? `按 ${w.group_by}` : METRICS[w.metric]?.label}
                  right={<button className="btn btn-ghost" style={{ height: 22, fontSize: 11 }}
                    onClick={() => persist(widgets.filter(x => x.id !== w.id))}>移除</button>}>
                  <Widget w={w} series={series} groups={groups} slos={slos} dist={dist} />
                </Card>
              </div>
            ))}
          </div>
        )}
      </div>

      {dlg && (
        <Modal title="添加小部件" onClose={() => setDlg(false)} footer={<>
          <button className="btn" onClick={() => setDlg(false)}>取消</button>
          <button className="btn btn-primary" onClick={() => {
            const w: ADashboardWidget = {
              id: 'w' + Date.now(), type: form.type as ADashboardWidget['type'],
              title: form.title.trim() || METRICS[form.metric]?.label || '小部件',
              metric: form.metric,
              ...(form.type === 'toplist' || form.type === 'table' ? { group_by: form.group_by } : {}),
            };
            persist([...widgets, w]); setDlg(false);
            setForm({ type: 'timeseries', title: '', metric: 'traces', group_by: 'service' });
          }}>添加</button>
        </>}>
          <Field label="类型">
            <Select value={form.type} onChange={v => setForm({ ...form, type: v })}
              options={[['timeseries', '时序图'], ['query_value', '数值'], ['toplist', 'Top 列表'], ['table', '表格'], ['slo', 'SLO 状态'], ['distribution', '延迟分布']]} />
          </Field>
          <Field label="指标">
            <Select value={form.metric} onChange={v => setForm({ ...form, metric: v })}
              options={Object.entries(METRICS).map(([k, m]) => [k, m.label])} />
          </Field>
          {(form.type === 'toplist' || form.type === 'table') && (
            <Field label="分组维度">
              <Select value={form.group_by} onChange={v => setForm({ ...form, group_by: v })}
                options={[['service', 'service'], ['model', 'model'], ['agent', 'agent'], ['tool', 'tool'], ['kind', 'kind']]} />
            </Field>
          )}
          <Field label="标题" hint="留空用指标名"><Input value={form.title} onChange={v => setForm({ ...form, title: v })} placeholder="如：请求量" /></Field>
        </Modal>
      )}
    </PageWrap>
  );
}

function Widget({ w, series, groups, slos, dist }: {
  w: ADashboardWidget; series: SeriesPoint[]; groups: Record<string, Row[]>; slos: ASlo[];
  dist: { from_ms: number; to_ms: number; count: number; errors: number }[];
}) {
  const m = METRICS[w.metric] ?? METRICS.traces;
  if (w.type === 'slo') {
    if (!slos.length) return <Empty main="没有 SLO" why="先去 SLO 页建一个目标" />;
    return (
      <div className="toplist">
        {slos.slice(0, 5).map(x => (
          <div key={x.id} className="tl-item">
            <span className="tl-key">{x.name}</span>
            <span className={'pill ' + (x.status === 'breached' ? 'bad' : x.status === 'warning' ? 'warn' : x.status === 'nodata' ? 'plain' : 'ok')}>
              {x.status === 'breached' ? '已破目标' : x.status === 'warning' ? '预算告急' : x.status === 'nodata' ? '无数据' : '达标'}
            </span>
            <span className="tl-val">{x.availability?.toFixed(2)}%</span>
          </div>
        ))}
      </div>
    );
  }
  if (w.type === 'distribution') {
    const max = Math.max(...dist.map(b => b.count), 1);
    if (!dist.length) return <Empty main="没有延迟分布" why="窗口内没有请求" />;
    return (
      <div className="histo-mini">
        {dist.map(b => (
          <div key={b.from_ms} className="hm-col" title={`${b.from_ms}–${b.to_ms} ms · ${b.count} 次`}>
            <div className="hm-bar" style={{ height: `${(b.count / max) * 100}%` }} />
            <div className="hm-label">{b.from_ms >= 1000 ? `${b.from_ms / 1000}s` : `${b.from_ms}ms`}</div>
          </div>
        ))}
      </div>
    );
  }
  if (w.type === 'query_value') {
    // 计数类看整窗合计（最后一桶可能是半分钟，显示末值会误导成 0）；
    // 分位与延迟看加权平均；成本看合计。
    const pts = series.map(p => m.get(p));
    const total = pts.reduce((a, b) => a + b, 0);
    const wsum = series.reduce((a, p) => a + p.count, 0) || 1;
    const avgLatency = series.reduce((a, p) => a + (m.get(p) * p.count), 0) / wsum;
    const isLatency = w.metric === 'p95' || w.metric === 'p99';
    const value = isLatency ? avgLatency : total;
    const shown = w.metric === 'cost' ? `$${value.toFixed(2)}` : isLatency ? ms(value) : nf(value);
    const foot = isLatency ? `窗口加权平均 · ${nf(wsum)} 请求` : w.metric === 'cost' ? '窗口合计' : '窗口合计';
    return <Kpi label={m.label} value={shown} foot={foot} actions={false} />;
  }
  if (w.type === 'toplist' || w.type === 'table') {
    const metricOf = (r: Row) => (w.metric === 'cost' ? r.cost_usd : w.metric === 'p95' ? r.p95 : w.metric === 'errors' ? r.errors : w.metric === 'tokens' ? r.tokens : r.count);
    const all = [...(groups[w.group_by ?? 'service'] ?? [])].sort((a, b) => metricOf(b) - metricOf(a));
    // 错误/成本类小部件不该被 0 值的长尾服务占满
    const nonzero = all.filter(r => metricOf(r) > 0);
    const rows = (nonzero.length >= 3 ? nonzero : all).slice(0, 8);
    if (!rows.length) return <Empty main="没有数据" why="该维度在窗口内为空" />;
    const val = (r: Row) => (w.metric === 'cost' ? `$${r.cost_usd.toFixed(2)}` : w.metric === 'p95' ? ms(r.p95) : w.metric === 'errors' ? nf(r.errors) : w.metric === 'tokens' ? nf(r.tokens) : nf(r.count));
    void val;
    if (w.type === 'toplist') {
      const max = Math.max(...rows.map(metricOf), 1);
      return (
        <div className="toplist">
          {rows.map(r => {
            const v = metricOf(r);
            return (
              <div key={r.key} className="tl-item">
                <span className="tl-key mono">{r.key}</span>
                <span className="tl-bar"><i style={{ width: `${(v / max) * 100}%` }} /></span>
                <span className="tl-val">{val(r)}</span>
              </div>
            );
          })}
        </div>
      );
    }
    return (
      <Table<Row> dense cols={[
        { key: 'key', label: w.group_by ?? 'key', render: r => <span className="mono">{r.key}</span> },
        { key: 'count', label: '请求', right: true, render: r => nf(r.count) },
        { key: 'errors', label: '错误', right: true, render: r => nf(r.errors) },
        { key: 'p95', label: 'P95', right: true, render: r => ms(r.p95) },
        { key: 'cost_usd', label: '成本', right: true, render: r => `$${r.cost_usd.toFixed(2)}` },
      ]} rows={rows} />
    );
  }
  // timeseries
  const points = series.map(p => ({ ts: p.ts_ms, value: m.get(p) }));
  if (!points.length) return <Empty main="没有数据" why="该窗口内没有请求" />;
  return <Chart height={170} series={[{ name: m.label, points }]} />;
}
