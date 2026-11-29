import { useGlobalWin } from '../hooks';
// 资源页：主机 / 容器 / 数据库 / 中间件共用一套「资源清单 + 资源详情」模板。
//
// 设计约束（上一轮 review 的结论）：
// - KPI 必须由实例行聚合而来，图表也由同一批序列生成 —— 一屏只有一套数；
// - 每个资源都能下钻到详情，详情里给出「关联资源」而不是死胡同；
// - 资源之间用统一命名（主机 = NODES），容器/DB 实例都挂在 node 上。
import { useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { CTRS, DOMAINS, series, type DomainSpec, type Row } from '../data/mock';
import { AskAI } from '../components/AskAI';
import { Card, Chart, Empty, Kpi, NextSteps, PageWrap, Pill, Table, TimeRange, TitleRow, winToRange } from '../ui';

type Kind = 'host' | 'db' | 'middleware';

/** 单位决定小数位：百分比/秒/无量纲保留 1 位，计数类取整（1.1s 不要显示成 1s）。 */
function fmt(v: number, unit: string) {
  if (!Number.isFinite(v)) return '—';
  const dec = unit === '%' || unit === 's' || unit === '' ? 1 : 0;
  return v.toFixed(dec);
}

const LABEL: Record<Kind, string> = { host: '主机', db: '数据库', middleware: '中间件' };
// 每个资源类型的详情页路径（主机走路由，其余用抽屉）
const DETAIL_PATH: Record<Kind, string | null> = { host: '/hosts/', db: null, middleware: null };

const HINT: Record<Kind, { scrape: string; env: string }> = {
  host: { scrape: 'node_exporter', env: 'OBS_PROM_URL=' },
  db: { scrape: 'mysqld_exporter / redis_exporter', env: 'OBS_PROM_URL=' },
  middleware: { scrape: 'kafka_exporter / nginx_exporter', env: 'OBS_PROM_URL=' },
};

/** 实例行 → 每行一套序列：KPI/图表/表格都从这里取，保证数字对得上。 */
function instanceSeries(spec: DomainSpec, win: string) {
  const rows = spec.rows as Row[];
  const nameKey = spec.id === 'host' ? 'host' : 'name';
  return rows.map(r => {
    const name = String(r[nameKey]);
    const metrics: Record<string, number> = {};
    for (const k of spec.kpis) {
      // 锚点 = 该实例在这一列上的当前值；没有这一列说明该指标不适用这个实例
      const raw = k.col ? Number(r[k.col]) : NaN;
      if (!Number.isFinite(raw)) continue;
      metrics[k.key] = raw;
    }
    return { name, row: r, metrics };
  });
}

/** 每个 KPI 在哪些实例上适用（实例行里有对应列）。 */
/** 该实例行是否适用某个 KPI/图（列存在 + where 条件匹配）。 */
function appliesTo(r: Row, m: { col?: string; where?: [string, string] }) {
  if (!m.col) return false;
  const v = Number(r[m.col]);
  if (!Number.isFinite(v)) return false;
  if (m.where && String(r[m.where[0]] ?? '') !== m.where[1]) return false;
  return true;
}

function applicable(spec: DomainSpec) {
  const rows = spec.rows as Row[];
  return spec.kpis.map(k => ({
    ...k,
    vals: rows.filter(r => appliesTo(r, k)).map(r => Number(r[k.col ?? ''])),
  }));
}


/** Host Map（Datadog Infrastructure Host Map 的等价）：
 *  每个主机一个格子，Fill by 选中指标（绿→红），Group by 可用区；点格子下钻详情。
 *  自绘 grid 而不用 ECharts：格子数少（≤几百），自绘交互更直接（hover/点击/字号可控）。 */
function HostMap({ spec, win, nav }: { spec: DomainSpec; win: string; nav: ReturnType<typeof useNavigate> }) {
  const [fill, setFill] = useState('cpu');
  const [group, setGroup] = useState('zone');
  const rows = spec.rows as Row[];
  const units: Record<string, string> = { cpu: '%', mem: '%', disk: '%', load: '' };
  const fillKey = units[fill] !== undefined ? fill : 'cpu';
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const k = String(group === 'zone' ? r.zone : group === 'state' ? r.state : '全部');
    (groups.get(k) || groups.set(k, []).get(k)!).push(r);
  }
  const color = (v: number) => {
    // 绿(120)→黄(55)→红(5)：按 0-100 归一
    const t = Math.min(100, Math.max(0, v)) / 100;
    const hue = 120 - 115 * t;
    return `hsl(${hue}, 62%, ${48 - 8 * t}%)`;
  };
  return (
    <Card title="Host Map" sub={`${rows.length} 台主机 · 格子颜色 = ${fill.toUpperCase()} 填充 · 点格子下钻`}
      right={<div className="row" style={{ gap: 6 }}>
        <span className="dim" style={{ fontSize: 11.5 }}>Fill by</span>
        <div className="seg">
          {(['cpu', 'mem', 'disk', 'load'] as const).map(k => (
            <button key={k} className={fill === k ? 'on' : ''} onClick={() => setFill(k)}>{k.toUpperCase()}</button>
          ))}
        </div>
        <span className="dim" style={{ fontSize: 11.5, marginLeft: 6 }}>Group by</span>
        <div className="seg">
          {(['zone', 'state'] as const).map(k => (
            <button key={k} className={group === k ? 'on' : ''} onClick={() => setGroup(k)}>{k === 'zone' ? '可用区' : '状态'}</button>
          ))}
        </div>
      </div>}>
      <div className="row" style={{ gap: 14, flexWrap: 'wrap', alignItems: 'flex-start', padding: '6px 2px' }}>
        {[...groups.entries()].map(([g, list]) => (
          <div key={g}>
            <div className="dim" style={{ fontSize: 11, margin: '2px 0 6px' }}>{g} · {list.length} 台</div>
            <div style={{ display: 'grid', gridTemplateColumns: `repeat(${Math.min(4, Math.ceil(list.length / 2))}, 104px)`, gap: 8 }}>
              {list.map(r => {
                const v = Number(r[fillKey] ?? 0);
                const st = String(r.state ?? 'ok');
                return (
                  <button key={String(r.host)} onClick={() => nav('/hosts/' + encodeURIComponent(String(r.host)))}
                    style={{ position: 'relative', height: 64, borderRadius: 8, border: st === 'bad' ? '2px solid var(--bad)' : '1px solid var(--line-2)',
                      background: `color-mix(in srgb, ${color(v)} 18%, var(--surface))`,
                      cursor: 'pointer', textAlign: 'left', padding: '8px 10px', overflow: 'hidden' }}
                    title={`${r.host} · ${fillKey}=${v}${units[fillKey]}`}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--t1)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{String(r.host)}</div>
                    <div className="tnum" style={{ fontSize: 17, fontWeight: 700, color: color(v) }}>{v}<span style={{ fontSize: 11, fontWeight: 500 }}>{units[fillKey]}</span></div>
                    <div style={{ position: 'absolute', bottom: 6, left: 10, right: 10, height: 4, borderRadius: 2, background: 'var(--line)' }}>
                      <div style={{ width: `${v}%`, height: '100%', borderRadius: 2, background: color(v) }} />
                    </div>
                  </button>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <div className="row" style={{ gap: 10, fontSize: 11, color: 'var(--t3)', padding: '2px 4px' }}>
        <span className="row" style={{ gap: 4 }}><i style={{ width: 10, height: 10, borderRadius: 2, background: color(0) }} />0%</span>
        <span className="row" style={{ gap: 4 }}><i style={{ width: 10, height: 10, borderRadius: 2, background: color(50) }} />50%</span>
        <span className="row" style={{ gap: 4 }}><i style={{ width: 10, height: 10, borderRadius: 2, background: color(100) }} />100%+</span>
        <span>边框红 = 状态 bad</span>
      </div>
    </Card>
  );
}

export default function MetricPage({ kind }: { kind: Kind }) {
  const { name } = useParams();
  const nav = useNavigate();
  const [win, setWin] = useGlobalWin('6h');
  const [sel, setSel] = useState<string>('');
  const spec = DOMAINS[kind];
  const inst = useMemo(() => instanceSeries(spec, win), [spec, win]);

  const goDetail = (n: string) => {
    const base = DETAIL_PATH[kind];
    if (base) nav(base + encodeURIComponent(n));
    else setSel(n);
  };

  if (name && kind === 'host') {
    const one = inst.find(x => x.name === name);
    if (!one) {
      return (
        <PageWrap>
          <TitleRow title="主机" crumb={<button className="btn btn-ghost" onClick={() => nav('/hosts')}>基础设施 ›</button>} />
          <div className="pad"><Empty main={`找不到主机 ${name}`} why="可能已被移除，或不在当前数据源里"
            action={<button className="btn btn-primary" onClick={() => nav('/hosts')}>返回主机列表</button>} /></div>
        </PageWrap>
      );
    }
    return <HostDetail host={one.name} metrics={one.metrics} row={one.row} spec={spec} win={win} setWin={setWin} nav={nav} />;
  }

  // ---- KPI：只对“有这一列”的实例求均值（KPI 与下表必定对得上）
  const kpi = applicable(spec).map(k => {
    const vals = k.vals;
    const v = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : 0;
    const worst = vals.length ? Math.max(...vals) : 0;
    return { ...k, value: v, worst, bad: k.bad != null && worst >= k.bad, n: vals.length };
  });

  const charts = spec.charts.map(c => {
    // 图 = 适用实例的序列求和：每条序列以该实例的当前值为锚点，再叠加波动
    const rows = (spec.rows as Row[]).filter(r => appliesTo(r, c));
    const total = rows.reduce((a, r) => a + Number(r[c.col ?? '']), 0);
    const base = total || c.base;
    const raw = series(`${spec.id}_agg_${c.key}`, win, base, Math.max(1, base * 0.06), c.cap, c.unit);
    // series 带昼夜系数，末点未必等于当前合计；按末点缩放一次，
    // 保证"图的最右端 = KPI 的合计值"，用户不会看到两个数打架。
    const last = raw.length ? raw[raw.length - 1].value : 0;
    const k = last > 0 ? base / last : 1;
    const pts = raw.map(p => ({ ...p, value: p.value * k }));
    return { ...c, pts, n: rows.length };
  });

  const selected = sel ? inst.find(x => x.name === sel) : null;

  return (
    <PageWrap>
      <TitleRow title={<span className="row" style={{ gap: 8 }}>{LABEL[kind]}<Pill state="plain">示例数据</Pill></span>}
        actions={<>
          <button className="btn" disabled title={`接入 ${HINT[kind].scrape} 后开放`}>新建告警</button>
          <TimeRange value={win} onChange={setWin} />
        </>} />
      <div className="queryrow">
        <span className="dim" style={{ fontSize: 11.5 }}>数据源 Prometheus · {HINT[kind].scrape} · 共 {inst.length} 个实例</span>
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>KPI = 各实例均值，与下表同源</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          {kpi.map(k => (
            <Kpi key={k.key} label={k.label}
              value={`${fmt(k.value, k.unit)}${k.unit}`}
              tone={k.bad ? 'bad' : 'neutral'}
              foot={`${k.n} 个实例均值${k.bad ? ` · 最高 ${k.worst.toFixed(0)}${k.unit}` : ''}`} />
          ))}
        </div>
        {kind === 'host' && <div style={{ marginBottom: 10 }}><HostMap spec={spec} win={win} nav={nav} /></div>}
        <div className="grid2" style={{ marginBottom: 10 }}>
          {charts.map(c => (
            <Card key={c.key} title={c.label} sub={`${win} · ${c.n} 个实例合计`}>
              <Chart height={190} range={winToRange(win)} series={[{ name: c.label, points: c.pts }]} />
            </Card>
          ))}
        </div>
        <Card title="实例" sub={`${inst.length} 个 · 点一行看详情`}>
          <Table<Row>
            rowTone={r => (String(r.state) === 'bad' ? 'bad' : String(r.state) === 'warn' ? 'warn' : 'ok')}
            onRow={r => goDetail(String(r[spec.id === 'host' ? 'host' : 'name']))}
            cols={spec.cols.map(c => c.key === 'state'
              ? {
                key: c.key, label: c.label, render: (r: Row) => {
                  const v = String(r.state);
                  return <Pill state={v === 'ok' ? 'ok' : v === 'warn' ? 'warn' : 'bad'}>{v === 'ok' ? 'OK' : v === 'warn' ? 'WARN' : 'ALERT'}</Pill>;
                },
              }
              : { key: c.key, label: c.label, right: c.right })} rows={spec.rows} />
        </Card>
        <NextSteps items={[
          ['用 PromQL 查这些指标', () => nav('/metrics' + (kind === 'host' ? '' : ''))],
          ['看依赖这些资源的服务', () => nav('/apps?type=standard')],
          ['相关日志', () => nav('/logs')],
        ]} />
      </div>

      {selected && (
        <ResourceDrawer
          title={`${LABEL[kind]} · ${selected.name}`}
          row={selected.row}
          metrics={selected.metrics}
          spec={spec}
          onClose={() => setSel('')}
          onOpenTraces={() => nav('/traces?query=' + encodeURIComponent(`service:${String(selected.row.name)}`))}
          onOpenLogs={() => nav('/logs?q=' + encodeURIComponent(selected.name))}
        />
      )}
    </PageWrap>
  );
}

/** 实例详情抽屉（数据库/中间件用）：指标 + 角色 + 关联入口。 */
function ResourceDrawer({ title, row, metrics, spec, onClose, onOpenTraces, onOpenLogs }: {
  title: string; row: Row; metrics: Record<string, number>; spec: DomainSpec;
  onClose: () => void; onOpenTraces: () => void; onOpenLogs: () => void;
}) {
  return (
    <div className="drawer-mask" onClick={onClose}>
      <aside className="drawer" onClick={e => e.stopPropagation()}>
        <div className="drawer-head">
          <div style={{ fontWeight: 600, fontSize: 14, flex: 1 }}>{title}</div>
          <button className="btn btn-ghost" onClick={onClose}>✕</button>
        </div>
        <div className="pad" style={{ paddingTop: 12 }}>
          <div className="kpis" style={{ marginBottom: 10 }}>
            {spec.kpis.filter(k => Number.isFinite(Number(row[k.col ?? '']))).map(k => {
              const v = Number(row[k.col ?? '']);
              return (
                <Kpi key={k.key} label={k.label} value={`${fmt(v, k.unit)}${k.unit}`}
                  tone={k.bad != null && v >= k.bad ? 'bad' : 'neutral'}
                  foot={k.bad != null ? `阈值 ${k.bad}${k.unit}` : '示例数据'} />
              );
            })}
          </div>
          <Card title="实例属性">
            <dl className="kv" style={{ padding: 0 }}>
              {Object.entries(row).map(([k, v]) => (
                <div key={k} style={{ display: 'contents' }}><dt>{k}</dt><dd className="mono">{String(v)}</dd></div>
              ))}
            </dl>
          </Card>
          <div className="row" style={{ gap: 8, marginTop: 10 }}>
            <AskAI label="问这个实例" send={false}
              entity={{ kind: '实例', label: title, to: spec.id === 'db' ? '/databases' : '/middleware' }}
              prompt={`${title}：${Object.entries(row).map(([k, v]) => `${k}=${v}`).join('，')}。当前指标是否异常？该先做什么？`}
              facts={{ chips: [title] }} />
            <button className="btn" onClick={onOpenTraces}>查这个实例的链路</button>
            <button className="btn btn-ghost" onClick={onOpenLogs}>查相关日志</button>
          </div>
          <div className="dim" style={{ fontSize: 11.5, marginTop: 8 }}>
            示例数据：接入 Prometheus 后这里显示真实 exporter 指标与实例标签。
          </div>
        </div>
      </aside>
    </div>
  );
}

/** 主机详情：指标 + 该机上的容器 + 该机上的服务，避免"主机是终点"。 */
function HostDetail({ host, metrics, row, spec, win, setWin, nav }: {
  host: string; metrics: Record<string, number>; row: Row; spec: DomainSpec;
  win: string; setWin: (v: string) => void;
  nav: (p: string) => void;
}) {
  // 容器按 node 归属（node 名与主机名统一后才有这个关系）
  const onHost = CTRS.filter(c => c.node === host);
  return (
    <PageWrap>
      <TitleRow crumb={<button className="btn btn-ghost" onClick={() => nav('/hosts')}>基础设施 ›</button>}
        title={<span className="row" style={{ gap: 8 }}><span className="mono">{host}</span><Pill state="ok">运行中</Pill><Pill state="plain">示例数据</Pill></span>}
        actions={<TimeRange value={win} onChange={setWin} />} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          {spec.kpis.map(k => {
            const v = Number(row[k.col ?? '']);
            return (
              <Kpi key={k.key} label={k.label}
                value={Number.isFinite(v) ? `${fmt(v, k.unit)}${k.unit}` : '—'}
                tone={k.bad != null && v >= k.bad ? 'bad' : 'neutral'}
                foot={k.bad != null ? `阈值 ${k.bad}${k.unit}` : `可用区 ${String(row.zone ?? '—')}`} />
            );
          })}
        </div>
        <div className="grid2" style={{ marginBottom: 10 }}>
          {spec.charts.map(c => (
            <Card key={c.key} title={c.label} sub={`${host} · ${win}`}>
              <Chart height={190} range={winToRange(win)} series={[{ name: c.label, points: series(`host_${host}_${c.key}`, win, c.base, c.amp, c.cap, c.unit) }]} />
            </Card>
          ))}
        </div>
        <Card title="该主机上的容器" sub={`${onHost.length} 个`}>
          {onHost.length === 0 ? (
            <Empty main="这台机器上没有采到容器" why="cAdvisor / kubelet 未接入时只能看到主机指标" />
          ) : (
            <Table dense
              onRow={r => nav('/containers/' + encodeURIComponent(String((r as { name: string }).name)))}
              rowTone={r => (String((r as { status: string }).status) === 'crash' ? 'bad' : 'ok')}
              cols={[
                { key: 'name', label: '容器', render: r => <span className="mono">{String((r as { name: string }).name)}</span> },
                { key: 'image', label: '镜像', render: r => <span className="dim mono">{String((r as { image: string }).image)}</span> },
                { key: 'cpu', label: 'CPU %', right: true },
                { key: 'mem', label: '内存 %', right: true },
                { key: 'restarts', label: '重启', right: true },
                { key: 'status', label: '状态', render: r => <Pill state={String((r as { status: string }).status) === 'crash' ? 'bad' : 'ok'}>{String((r as { status: string }).status)}</Pill> },
              ]}
              rows={onHost as unknown as Row[]} />
          )}
        </Card>
        <NextSteps items={[
          ['看这台机器的日志', () => nav('/logs?q=' + encodeURIComponent(host))],
          ['用 PromQL 查它的指标', () => nav('/metrics')],
          ['回到主机列表', () => nav('/hosts')],
        ]} />
      </div>
    </PageWrap>
  );
}

