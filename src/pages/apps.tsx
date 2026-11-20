import { errText, useAutoRefresh, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { agentApi, type Row } from '../data/agentApi';
import { sysName, useSystems } from '../data/systems';
import { Card, ErrorState, Kpi, NextSteps, Pill, SkeletonRows, Table, TimeRange, TitleRow, nf, pct, usd, p95Text, p95Approx, winMs } from '../ui';


const winMinutes = (w: string) => Math.max(1, winMs(w) / 60_000);

export default function Apps() {
  useSystems(); // 订阅系统注册表：加载完成后把 id 渲染成中文名
  const nav = useNavigate();
  const [winObj, setWinObj] = useUrlState({ win: '6h' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  // 应用分两类：LLM 应用（有模型调用）与普通应用（传统服务）。
  // 分类先按“窗口内是否存在 LLM span”判定：/facets?query=kind:llm 会返回带 LLM span 的服务。
  const [sp] = useSearchParams();
  const type = (sp.get('type') as 'llm' | 'standard' | 'all') || (sp.get('type') === null ? 'all' : 'all');
  const [llmSvcs, setLlmSvcs] = useState<Set<string>>(new Set());
  const [modelCount, setModelCount] = useState<Record<string, number>>({});
  // 自检/压测产生的一次性服务会把列表冲垮：默认隐藏，可手动打开
  const [showTest, setShowTest] = useState(false);
  const [errorsOnly, setErrorsOnly] = useState(false);
  // 上下游数来自服务地图（一次请求，按节点汇总）
  const [edges, setEdges] = useState<Record<string, string>>({});
  const [svcSys, setSvcSys] = useState<Record<string, string>>({});
  // 旧的 /apps?type=llm 入口已迁到 /llm/apps（应用清单），这里只做重定向
  useEffect(() => {
    if (type === 'llm') nav('/llm/apps', { replace: true });
  }, [type, nav]);


  const tick = useAutoRefresh(10_000);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    agentApi.breakdown(win, 'service', { scope: 'trace' })
      .then(r => { if (alive) { setRows(r.rows ?? []); setErr(''); } })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => alive && setLoading(false));
    // 服务 → 系统归属（链路口径的实际观测值）
    agentApi.observedServiceSystems(win).then(r => {
      if (!alive) return;
      const m: Record<string, string> = {};
      for (const x of r.observed ?? []) if (x.service && x.system) m[x.service] = m[x.service] || x.system;
      setSvcSys(m);
    }).catch(() => {});
    // 上下游数：服务地图按节点汇总（一次请求）
    agentApi.serviceMap(win)
      .then(m => {
        if (!alive) return;
        const mm: Record<string, string> = {};
        for (const n of m.nodes ?? []) mm[n.name] = `${n.upstream ?? 0}/${n.downstream ?? 0}`;
        setEdges(mm);
      })
      .catch(() => {});
    // 分类优先用落库的 service.type（与窗口无关，切窗口不再跳）；
    // 落库缺失时用"本窗口是否调用过模型"兜底（不能只看 kind:llm：自检流量也有）。
    Promise.all([agentApi.serviceTypes().catch(() => ({ services: [] as { name: string; type: string }[] })), agentApi.analytics(win, 'service,model').catch(() => ({ rows: [] as Row[] }))])
      .then(([types, an]) => {
        if (!alive) return;
        const set = new Set<string>();
        for (const t of types.services ?? []) if (t.type === 'llm') set.add(t.name);
        const mc: Record<string, number> = {};
        for (const row of an.rows ?? []) {
          const [svc, model] = String(row.key).split(' · ');
          if (!svc || !model) continue;
          if (model === '(unknown)' || model === '(none)' || model === '') continue;
          set.add(svc);            // 兜底：观测到的也算（会由后端回填落库）
          mc[svc] = (mc[svc] ?? 0) + 1;
        }
        setLlmSvcs(set);
        setModelCount(mc);
      });
    return () => { alive = false; };
  }, [win, tick]);

  const base = showTest ? rows : rows.filter(r => !/^selftest-/.test(r.key));
  const llmRows = base.filter(r => llmSvcs.has(r.key));
  const stdRows = base.filter(r => !llmSvcs.has(r.key));
  const shownAll = type === 'llm' ? llmRows : type === 'standard' ? stdRows : base;
  const shown = errorsOnly ? shownAll.filter(r => r.errors > 0) : shownAll;
  // 视图 profile：LLM 视角看质量/成本，APM 视角看 RED
  const profile = type === 'llm' ? 'llm' : 'apm';
  const tokens = shown.reduce((a, r) => a + Number(r.tokens ?? 0), 0);

  return (
    <div className="page">
      <TitleRow
        title={type === 'llm' ? 'LLM 应用' : type === 'standard' ? '普通应用' : '服务'}
        actions={<span className="dim" style={{ fontSize: 12 }}>
          {type === 'llm' ? `${llmRows.length} 个 LLM 应用` : type === 'standard' ? `${stdRows.length} 个普通应用` : `${rows.length} 个服务`}
          {rows.length >= 200 ? '（已截断）' : ''}
        </span>} />
      <div className="queryrow">
        <TimeRange value={win} onChange={setWin} />
        <label className="chk" style={{ fontSize: 11.5 }}>
          <input type="checkbox" checked={errorsOnly} onChange={e => setErrorsOnly(e.target.checked)} />仅看有错误
        </label>
        <span className="spacer" />
        <label className="chk" style={{ fontSize: 11.5 }}>
          <input type="checkbox" checked={showTest} onChange={e => setShowTest(e.target.checked)} />含自检流量
        </label>
        <span className="dim" style={{ fontSize: 11.5 }}>按窗口内是否有模型调用区分</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {/* 应用页也要有 KPI：和链路/会话页一致，一眼看到规模与健康度 */}
        {!loading && shown.length > 0 && (() => {
          const reqs = shown.reduce((a, r) => a + r.count, 0);
          const errs = shown.reduce((a, r) => a + r.errors, 0);
          const cost = shown.reduce((a, r) => a + r.cost_usd, 0);
          const worst = shown.slice().sort((a, b) => (b.errors / Math.max(1, b.count)) - (a.errors / Math.max(1, a.count)))[0];
          return (
            <div className="kpis" style={{ marginBottom: 10 }}>
              <Kpi label={type === 'llm' ? 'LLM 应用' : '服务'} value={String(shown.length)} foot={`${win} 窗口`} />
              {profile === 'llm'
                ? <Kpi label="调用" value={nf(reqs)} foot="trace 口径" />
                : <Kpi label="请求" value={nf(reqs)} foot="trace 口径" />}
              <Kpi label="错误率" value={pct((errs / Math.max(1, reqs)) * 100)} foot={`${nf(errs)} 条失败`}
                tone={errs / Math.max(1, reqs) > 0.1 ? 'bad' : 'neutral'} />
              {profile === 'llm' && <Kpi label="Token" value={nf(tokens)} foot="输入 + 输出" />}
              <Kpi label="成本" value={usd(cost)} foot="按模型价目估算" />
              <Kpi label="最差应用" value={worst?.key ?? '—'} foot={worst ? pct((worst.errors / Math.max(1, worst.count)) * 100) + ' 错误率' : ''} />
            </div>
          );
        })()}
        <Card title={type === 'llm' ? 'LLM 应用' : type === 'standard' ? '普通应用' : '服务'}
          sub={`${win} · 按请求统计（trace 级，不被子 span 稀释）· 最多显示前 200 个`}>
          {err ? <ErrorState msg={err} onRetry={() => { setErr(''); setWin(win); }} /> : loading ? <SkeletonRows n={6} /> : shown.length === 0 ? (
            <div className="empty">
              <div className="e-main">{type === 'standard' ? '当前窗口没有普通应用' : '没有匹配的服务'}</div>
              <div className="e-why">
                {type === 'standard'
                  ? '本环境目前只接入了 LLM 应用（OTel gen_ai）。传统服务接入 SkyWalking 或普通 OTel 后会自动出现在这里。'
                  : '换个时间窗，或勾选「含自检流量」看看测试服务。'}
              </div>
            </div>
          ) : (
            <Table<Row>
              rowTone={r => (r.errors / Math.max(1, r.count) > 0.12 ? 'bad' : r.errors > 0 ? 'warn' : 'ok')}
              cols={[
                { key: 'key', label: type === 'llm' ? 'LLM 应用' : '服务', render: r => (
                  <span className="row" style={{ gap: 6 }}>
                    {/* 带上 ?type=，详情页才知道自己属于 LLM 应用还是普通应用 */}
                    <a onClick={e => { e.stopPropagation(); nav('/apps/' + r.key + (llmSvcs.has(r.key) ? '?type=llm' : '?type=standard')); }}>{r.key}</a>
                    {llmSvcs.has(r.key)
                      ? <a className="badge-llm" title="看这个服务的 LLM 应用" onClick={e => { e.stopPropagation(); nav('/llm/apps?service=' + encodeURIComponent(r.key)); }}>LLM</a>
                      : <Pill state="nodata">标准</Pill>}
                  </span>
                ) },
                { key: 'count', label: profile === 'llm' ? '调用' : '请求', right: true, sortable: true, render: r => nf(r.count) },
                { key: 'errors', label: '错误率', right: true, sortable: true, render: r => pct((r.errors / Math.max(1, r.count)) * 100, 2) },
                { key: 'edges', label: '上下游', right: true, render: r => <span className="dim mono">{edges[r.key] ?? '—'}</span> },
                { key: 'rps', label: '吞吐/分', right: true, render: r => {
                  const v = r.count / Math.max(1, winMinutes(win));
                  return v >= 10 ? nf(v) : v.toFixed(2);
                } },
                { key: 'system', label: '系统', render: r => <span className="dim">{sysName(svcSys[r.key])}</span> },
                { key: 'p95', label: 'p95', right: true, sortable: true, render: r => (
                  <span title={p95Approx(win) ? '>24h 窗口用 1 分钟直方图估算，非精确分位' : '按明细精确计算'}>{p95Text(r.p95, win)}</span>
                ) },
                ...(profile === 'llm' ? [
                  { key: 'tokens', label: 'Token', right: true, sortable: true, render: (r: Row) => nf(r.tokens ?? 0) },
                  { key: 'models', label: '模型数', right: true, render: (r: Row) => String(modelCount[r.key] ?? 0) },
                ] : []),
                { key: 'cost_usd', label: '成本', right: true, sortable: true, render: r => `${usd(r.cost_usd)}` },
                { key: 'share', label: '占比', right: true, render: r => (
                  <span className="row" style={{ gap: 6, justifyContent: 'flex-end' }}>
                    <span style={{ width: 60, height: 4, background: 'var(--surface-2)', borderRadius: 2 }}><i style={{ display: 'block', height: 4, width: `${Math.min(100, r.share)}%`, background: 'var(--brand)', borderRadius: 2 }} /></span>
                    {pct(r.share)}
                  </span>
                ) },
              ]}
              rows={shown}
              onRow={r => nav('/apps/' + r.key + (llmSvcs.has(r.key) ? '?type=llm' : '?type=standard'))}
            />
          )}
        </Card>
      </div>
        {/* 下一步必须跟当前视角一致：普通/全部服务不该被引到 LLM 链路 */}
        <NextSteps items={type === 'llm' ? [
          ['打开 LLM 链路', () => nav('/llm/traces')],
          ['看低分评估', () => nav('/quality?tab=scores')],
        ] : [
          ['看服务地图', () => nav('/topology')],
          ['看依赖（数据库/中间件）', () => nav('/apps/' + (shown[0]?.key ?? '') + '?type=standard')],
          ['看错误追踪', () => nav('/problems')],
        ]} />
    </div>
  );
}
