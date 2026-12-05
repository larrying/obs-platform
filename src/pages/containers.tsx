import { useGlobalWin } from '../hooks';
// 容器：Datadog Containers 的最小等价（mock；等 Prometheus/cAdvisor 接入后替换）
import { useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { series } from '../data/mock';
import { Card, Chart, Facets, Kpi, PageWrap, Pill, Table, TabRow, TimeRange, TitleRow, nf, pct } from '../ui';

import { CTRS, NODES, type Ctr } from '../data/mock';
import { AskAI } from '../components/AskAI';

// ---------- M5：透视矩阵 + 散点图（示例数据，等 cAdvisor / Prometheus 接入后替换） ----------

/** kube_service：镜像名去掉 registry 与 tag（obs/cs-agent:v1.42 → cs-agent）。 */
const kubeService = (c: Ctr) => c.image.replace(/^.*\//, '').replace(/[:@].*$/, '');

/** 绿 → 红：与主机页 Host Map 同一套取色（0% 绿、100% 红）。 */
const loadColor = (v: number) => {
  const t = Math.min(100, Math.max(0, v)) / 100;
  return `hsl(${120 - 115 * t}, 62%, ${48 - 8 * t}%)`;
};

const STATUS_COLOR: Record<Ctr['status'], string> = { running: 'var(--ok)', crash: 'var(--bad)', pending: 'var(--warn)' };
const isAbnormal = (c: Ctr) => c.cpu > 80 || c.mem > 85;

interface PivotCell { node: string; count: number; maxCpu: number }
interface PivotRow { service: string; cells: PivotCell[] }

/** 透视矩阵：行 = kube_service、列 = 宿主节点。CTRS 是静态清单，模块加载时算一次。 */
const PIVOT_ROWS: PivotRow[] = [...new Set(CTRS.map(kubeService))]
  .sort((a, b) => a.localeCompare(b))
  .map(service => ({
    service,
    cells: NODES.map(node => {
      const list = CTRS.filter(c => kubeService(c) === service && c.node === node);
      return { node, count: list.length, maxCpu: list.length ? Math.max(...list.map(c => c.cpu)) : 0 };
    }),
  }));

/** 散点图：X = CPU%、Y = 内存%，一点一个容器；按 status 着色，异常点红描边。
 *  自绘 SVG 而不用 ECharts：只有几十个点，悬停标签/描边比新增一种图表类型更直接。 */
function CtrScatter() {
  const [hover, setHover] = useState<string | null>(null);
  const W = 640, H = 300, L = 48, R = 18, T = 16, B = 36;
  const px = (v: number) => L + (Math.min(100, Math.max(0, v)) / 100) * (W - L - R);
  const py = (v: number) => T + (1 - Math.min(100, Math.max(0, v)) / 100) * (H - T - B);
  const ticks = [0, 25, 50, 75, 100];
  const bad = CTRS.filter(isAbnormal).length;
  return (
    <>
      <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label="容器 CPU 与内存散点图"
        style={{ width: '100%', maxWidth: 760, height: 'auto', display: 'block' }}>
        {ticks.map(t => (
          <g key={'x' + t}>
            <line x1={px(t)} y1={py(0)} x2={px(t)} y2={py(100)} stroke="var(--line)" strokeWidth={1} />
            <text x={px(t)} y={H - 18} fontSize={10} fill="var(--t3)" textAnchor="middle">{t}%</text>
          </g>
        ))}
        {ticks.map(t => (
          <g key={'y' + t}>
            <line x1={px(0)} y1={py(t)} x2={px(100)} y2={py(t)} stroke="var(--line)" strokeWidth={1} />
            <text x={px(0) - 8} y={py(t) + 3.5} fontSize={10} fill="var(--t3)" textAnchor="end">{t}%</text>
          </g>
        ))}
        {/* 异常阈值参考线：CPU 80% 与 内存 85% */}
        <line x1={px(80)} y1={py(0)} x2={px(80)} y2={py(100)} stroke="var(--bad)" strokeWidth={1} strokeDasharray="4 4" opacity={0.45} />
        <line x1={px(0)} y1={py(85)} x2={px(100)} y2={py(85)} stroke="var(--bad)" strokeWidth={1} strokeDasharray="4 4" opacity={0.45} />
        <text x={px(80) + 4} y={py(0) - 6} fontSize={10} fill="var(--bad)">CPU 80%</text>
        <text x={px(0) + 4} y={py(85) - 6} fontSize={10} fill="var(--bad)">内存 85%</text>
        <text x={px(50)} y={H - 3} fontSize={10} fill="var(--t3)" textAnchor="middle">CPU %</text>
        <text x={13} y={py(50)} fontSize={10} fill="var(--t3)" textAnchor="middle" transform={`rotate(-90 13 ${py(50)})`}>内存 %</text>
        {CTRS.map(c => {
          const cx = px(c.cpu), cy = py(c.mem);
          const abnormal = isAbnormal(c);
          const on = hover === c.name;
          // 靠右的点把名字放左边，避免标签超出画布
          const flip = cx > W - 150;
          return (
            <g key={c.name} onMouseEnter={() => setHover(c.name)} onMouseLeave={() => setHover(null)}>
              <title>{`${c.name} · CPU ${c.cpu}% · 内存 ${c.mem}% · ${c.status}`}</title>
              <circle cx={cx} cy={cy} r={on ? 7 : 5.5} fill={STATUS_COLOR[c.status]}
                stroke={abnormal ? 'var(--bad)' : 'var(--surface)'} strokeWidth={abnormal ? 2 : 1.5} />
              {/* 透明大命中区：小点也能悬停到 */}
              <circle cx={cx} cy={cy} r={13} fill="transparent" />
              {on && (
                <text x={flip ? cx - 11 : cx + 11} y={cy - 9} fontSize={11} fill="var(--t1)"
                  textAnchor={flip ? 'end' : 'start'} className="mono">{c.name}</text>
              )}
            </g>
          );
        })}
      </svg>
      <div className="row" style={{ gap: 14, fontSize: 11.5, marginTop: 6, flexWrap: 'wrap' }}>
        {(['running', 'crash', 'pending'] as const).map(s => (
          <span key={s} className="row" style={{ gap: 5 }}>
            <i style={{ width: 9, height: 9, borderRadius: 5, background: STATUS_COLOR[s], display: 'inline-block' }} />
            <span className="dim">{s} · {CTRS.filter(c => c.status === s).length} 个</span>
          </span>
        ))}
        <span className="dim">红描边 = 异常（CPU &gt; 80% 或 内存 &gt; 85%）· 共 {bad} 个</span>
      </div>
    </>
  );
}

export default function Containers() {
  const { name } = useParams();
  const nav = useNavigate();
  const [win, setWin] = useGlobalWin('6h');
  const pts = useMemo(() => series('ctr_cpu', win, 46, 18, [0, 100], '%'), [win]);
  const [facets, setFacets] = useState<Record<string, string[]>>({});
  // 透视矩阵的格子筛选：与 facet 一样作用在容器列表上，两者同时生效
  const [pivot, setPivot] = useState<{ service: string; node: string } | null>(null);
  const [tab, setTab] = useState('overview');
  const rows = CTRS.filter(c => Object.entries(facets).every(([g, vs]) => !vs.length || (g === '节点' ? vs.includes(c.node) : g === '状态' ? vs.includes(c.status) : g === '镜像' ? vs.includes(c.image) : true))
    && (!pivot || (kubeService(c) === pivot.service && c.node === pivot.node)));

  if (name) {
    const c = CTRS.find(x => x.name === name);
    if (!c) return <PageWrap><TitleRow title="容器" /><div className="pad">找不到容器 {name}</div></PageWrap>;
    const cpu = series('ctr_' + c.name + '_cpu', win, c.cpu, 12, [0, 100], '%');
    const mem = series('ctr_' + c.name + '_mem', win, c.mem, 8, [0, 100], '%');
    return (
      <PageWrap>
        <TitleRow crumb={<button className="btn btn-ghost" onClick={() => nav('/containers')}>容器 ›</button>}
          title={<span className="row" style={{ gap: 8 }}><span className="mono">{c.name}</span><Pill state={c.status === 'crash' ? 'bad' : 'ok'}>{c.status}</Pill></span>}
          actions={<TimeRange value={win} onChange={setWin} />} />
        <div className="queryrow">
          <TabRow tabs={[['overview', '概览'], ['cpu', 'CPU'], ['mem', '内存'], ['proc', '进程'], ['logs', '日志']]} value={tab} onChange={setTab} />
          <span className="spacer" />
          <AskAI label="问这个容器" entity={{ kind: '容器', label: c.name, to: '/containers/' + encodeURIComponent(c.name) }} prompt={`容器 ${c.name}（镜像 ${c.image}，节点 ${c.node}）CPU ${c.cpu}% 内存 ${c.mem}% 重启 ${c.restarts} 次，状态 ${c.status}。有异常吗？该看什么？`}
            facts={{ chips: [c.status, `${c.cpu}% CPU`] }} />
          <a className="mono" onClick={() => nav('/hosts/' + encodeURIComponent(c.node))}>所在主机 {c.node} →</a>
          <span className="dim" style={{ fontSize: 11.5 }}>示例数据（待接 cAdvisor / Prometheus）</span>
        </div>
        <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
          {tab === 'overview' && (
            <>
              <div className="kpis" style={{ marginBottom: 10 }}>
                <Kpi label="CPU" value={pct(c.cpu, 0)} />
                <Kpi label="内存" value={pct(c.mem, 0)} />
                <Kpi label="重启" value={String(c.restarts)} tone={c.restarts ? 'warn' : 'neutral'} />
                <Kpi label="节点" value={c.node} />
              </div>
              <Card title="镜像与标签" sub={c.image}>
                <dl className="kv" style={{ padding: 0 }}>
                  <div style={{ display: 'contents' }}><dt>镜像</dt><dd className="mono">{c.image}</dd></div>
                  <div style={{ display: 'contents' }}><dt>节点</dt><dd className="mono">{c.node}</dd></div>
                  <div style={{ display: 'contents' }}><dt>状态</dt><dd>{c.status}</dd></div>
                  <div style={{ display: 'contents' }}><dt>重启</dt><dd>{c.restarts}</dd></div>
                </dl>
              </Card>
            </>
          )}
          {tab === 'cpu' && <Card title="CPU 使用率"><Chart height={240} series={[{ name: 'CPU %', color: '#632ca6', points: cpu.map(p => ({ ts: p.ts, value: p.value })) }]} /></Card>}
          {tab === 'mem' && <Card title="内存使用率"><Chart height={240} series={[{ name: '内存 %', color: '#006cc2', points: mem.map(p => ({ ts: p.ts, value: p.value })) }]} /></Card>}
          {tab === 'proc' && <Card title="进程"><Table dense cols={[{ key: 'pid', label: 'PID' }, { key: 'cmd', label: '命令' }, { key: 'cpu', label: 'CPU', right: true }, { key: 'mem', label: '内存', right: true }]}
            rows={[{ pid: 1, cmd: 'node server.js', cpu: '62%', mem: '71%' }, { pid: 27, cmd: 'otel-collector', cpu: '4%', mem: '6%' }]} /></Card>}
          {tab === 'logs' && (
            <Card title="容器日志" sub="示例数据：接入 Doris/ES 后按容器名过滤真实日志">
              <div className="dim" style={{ marginBottom: 8 }}>当前数据源未接入，下面是该容器在日志探索里的入口。</div>
              <button className="btn" onClick={() => nav('/logs?q=' + encodeURIComponent(c.name))}>在日志探索里搜 {c.name}</button>
            </Card>
          )}
        </div>
      </PageWrap>
    );
  }
  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>容器<Pill state="plain">示例数据</Pill></span>} />
      <div className="queryrow"><TimeRange value={win} onChange={setWin} />
        <span className="spacer" /><span className="dim" style={{ fontSize: 11.5 }}>待接入 cAdvisor / Prometheus kubelet 指标</span>
      </div>
      <div className="split" style={{ flex: 1, minHeight: 0, display: 'flex', gap: 10, padding: '0 12px 12px' }}>
        <Facets unit="个容器" groups={[
          { title: '节点', items: [...new Set(CTRS.map(c => c.node))].map(n => ({ label: n, count: CTRS.filter(c => c.node === n).length, on: (facets['节点'] ?? []).includes(n) })) },
          { title: '状态', items: [...new Set(CTRS.map(c => c.status))].map(v => ({ label: v, count: CTRS.filter(c => c.status === v).length, on: (facets['状态'] ?? []).includes(v) })) },
          { title: '镜像', items: [...new Set(CTRS.map(c => c.image))].map(v => ({ label: v, count: CTRS.filter(c => c.image === v).length, on: (facets['镜像'] ?? []).includes(v) })) },
        ]} onToggle={(g, v) => setFacets(f => { const cur = f[g] ?? []; return { ...f, [g]: cur.includes(v) ? cur.filter(x => x !== v) : [...cur, v] }; })} />
        <div style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="运行中" value={String(CTRS.filter(c => c.status === 'running').length)} foot={`共 ${CTRS.length} 个`} />
          <Kpi label="重启次数" value={String(CTRS.reduce((a, c) => a + c.restarts, 0))} tone="warn" foot="近 6 小时" />
          <Kpi label="平均 CPU" value={pct(CTRS.reduce((a, c) => a + c.cpu, 0) / CTRS.length, 1)} />
          <Kpi label="平均内存" value={pct(CTRS.reduce((a, c) => a + c.mem, 0) / CTRS.length, 1)} />
        </div>
        <Card title="容器 CPU" sub={`${win} · 示例序列`}>
          <Chart height={180} series={[{ name: 'CPU %', points: pts.map(p => ({ ts: p.ts, value: p.value })) }]} />
        </Card>
        <div style={{ height: 10 }} />
        <Card title="容器列表" right={pivot && (
          <button className="btn btn-ghost" onClick={() => setPivot(null)} title="清除透视矩阵筛选">
            透视筛选：{pivot.service} @ {pivot.node} ✕
          </button>
        )}>
          <Table<Ctr> dense
            rowTone={r => (r.status === 'crash' ? 'bad' : r.status === 'pending' ? 'warn' : 'ok')}
            cols={[
              { key: 'name', label: '容器', render: r => <span className="mono">{r.name}</span> },
              { key: 'image', label: '镜像', render: r => <span className="mono dim">{r.image}</span> },
              { key: 'node', label: '节点', render: r => (
                // 节点名与主机页统一（node-prod-0x），可直接跳主机详情
                <a className="mono" onClick={e => { e.stopPropagation(); nav('/hosts/' + encodeURIComponent(r.node)); }}>{r.node}</a>
              ) },
              { key: 'cpu', label: 'CPU', right: true, sortable: true, render: r => pct(r.cpu, 0) },
              { key: 'mem', label: '内存', right: true, sortable: true, render: r => pct(r.mem, 0) },
              { key: 'restarts', label: '重启', right: true, render: r => (r.restarts ? <span style={{ color: 'var(--warn)' }}>{r.restarts}</span> : '0') },
              { key: 'status', label: '状态', render: r => <Pill state={r.status === 'crash' ? 'bad' : r.status === 'pending' ? 'warn' : 'ok'}>{r.status}</Pill> },
            ]}
            rows={rows} onRow={r => nav('/containers/' + r.name)} />
        </Card>
        <div style={{ height: 10 }} />
        <Card title="透视矩阵"
          sub="示例数据 · 行 = kube_service，列 = 宿主节点；格子 = 该组合的容器数与最高 CPU%（绿 → 红），点格子筛选容器列表">
          <Table<PivotRow> dense rows={PIVOT_ROWS}
            cols={[
              { key: 'service', label: 'kube_service', render: r => <span className="mono">{r.service}</span> },
              ...NODES.map(node => ({
                key: node, label: node, right: true,
                render: (r: PivotRow) => {
                  const cell = r.cells.find(c => c.node === node);
                  if (!cell || !cell.count) return <span className="dim">—</span>;
                  const on = pivot?.service === r.service && pivot?.node === node;
                  return (
                    <button
                      onClick={() => setPivot(p => (p && p.service === r.service && p.node === node ? null : { service: r.service, node }))}
                      title={`${r.service} @ ${node} · ${cell.count} 个容器 · 最高 CPU ${cell.maxCpu}%${on ? '（再点一次取消）' : ''}`}
                      style={{ display: 'block', width: '100%', padding: '3px 8px', borderRadius: 6, cursor: 'pointer', textAlign: 'right',
                        border: on ? '2px solid var(--brand)' : '1px solid var(--line-2)',
                        background: `color-mix(in srgb, ${loadColor(cell.maxCpu)} 18%, var(--surface))` }}>
                      <b className="tnum" style={{ color: loadColor(cell.maxCpu), fontSize: 12 }}>{cell.maxCpu}%</b>
                      <span className="dim" style={{ fontSize: 11, marginLeft: 6 }}>{cell.count} 个</span>
                    </button>
                  );
                },
              })),
            ]} />
          <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>
            颜色 = 该格子内最高 CPU%（0% 绿 → 100% 红，与主机页 Host Map 同一套取色）；点有容器的格子筛选上方「容器列表」，再点一次取消。
            接入 Prometheus 后格子改为按 kube_service × node 聚合的真实容器数。
          </div>
        </Card>
        <div style={{ height: 10 }} />
        <Card title="散点图" sub="示例数据 · X = CPU%、Y = 内存%，一点一个容器；按状态着色，异常点红描边">
          <CtrScatter />
        </Card>
        <div style={{ height: 10 }} />
        <Card title="节点分布" sub="按宿主节点汇总">
          <div className="toplist">
            {Object.entries(CTRS.reduce<Record<string, number>>((acc, c) => ({ ...acc, [c.node]: (acc[c.node] ?? 0) + 1 }), {})).map(([node, n]) => (
              <div key={node} className="tl-item">
                <span className="tl-key mono">{node}</span>
                <span className="tl-bar"><i style={{ width: `${(n / CTRS.length) * 100}%` }} /></span>
                <span className="tl-val">{nf(n)} 个</span>
              </div>
            ))}
          </div>
          <div className="dim" style={{ fontSize: 11, marginTop: 6 }}>示例数据；接入 Prometheus 后显示真实节点与容器 CPU/内存/网络</div>
        </Card>
        </div>
      </div>
    </PageWrap>
  );
}
