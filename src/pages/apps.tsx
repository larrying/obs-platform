import { errText, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { agentApi, type Row } from '../data/agentApi';
import { Card, ErrorState, Kpi, NextSteps, Pill, SkeletonRows, Table, TabRow, TimeRange, TitleRow, nf, pct, usd, p95Text, p95Approx } from '../ui';


export default function Apps() {
  const nav = useNavigate();
  const [winObj, setWinObj] = useUrlState({ win: '6h' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [rows, setRows] = useState<Row[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  // 应用分两类：LLM 应用（有模型调用）与普通应用（传统服务）。
  // 分类先按“窗口内是否存在 LLM span”判定：/facets?query=kind:llm 会返回带 LLM span 的服务。
  const [sp, setSp] = useSearchParams();
  const type = (sp.get('type') as 'llm' | 'standard' | 'all') || (sp.get('type') === null ? 'all' : 'all');
  const [llmSvcs, setLlmSvcs] = useState<Set<string>>(new Set());
  // 自检/压测产生的一次性服务会把列表冲垮：默认隐藏，可手动打开
  const [showTest, setShowTest] = useState(false);
  const setType = (v: string) => {
    const next = new URLSearchParams(sp);
    if (v === 'all') next.delete('type'); else next.set('type', v);
    setSp(next, { replace: true });
  };

  const [tick, setTick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => setTick(v => v + 1), 10_000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => {
    let alive = true;
    setLoading(true);
    agentApi.breakdown(win, 'service', { scope: 'trace' })
      .then(r => { if (alive) { setRows(r.rows ?? []); setErr(''); } })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => alive && setLoading(false));
    // 判定依据：该服务在本窗口内是否真的调用过模型（model 维度非 unknown）。
    // 不能只看 kind:llm —— 自检/测试流量也会产出 kind=llm 的 span。
    agentApi.analytics(win, 'service,model')
      .then(r => {
        if (!alive) return;
        const set = new Set<string>();
        for (const row of r.rows ?? []) {
          const [svc, model] = String(row.key).split(' · ');
          if (!svc || !model) continue;
          if (model === '(unknown)' || model === '(none)' || model === '') continue;
          set.add(svc);
        }
        setLlmSvcs(set);
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [win, tick]);

  const base = showTest ? rows : rows.filter(r => !/^selftest-/.test(r.key));
  const llmRows = base.filter(r => llmSvcs.has(r.key));
  const stdRows = base.filter(r => !llmSvcs.has(r.key));
  const shown = type === 'llm' ? llmRows : type === 'standard' ? stdRows : base;

  return (
    <div className="page">
      <TitleRow
        title={type === 'llm' ? 'LLM 应用' : type === 'standard' ? '普通应用' : '服务'}
        actions={<span className="dim" style={{ fontSize: 12 }}>
          {type === 'llm' ? `${llmRows.length} 个 LLM 应用` : type === 'standard' ? `${stdRows.length} 个普通应用` : `${rows.length} 个服务`}
          {rows.length >= 200 ? '（已截断）' : ''}
        </span>} />
      <div className="queryrow">
        <TabRow tabs={[['all', '全部'], ['llm', 'LLM 应用'], ['standard', '普通应用']]} value={type} onChange={setType} />
        <TimeRange value={win} onChange={setWin} />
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
              <Kpi label={type === 'llm' ? 'LLM 应用' : '服务'} value={String(shown.length)} foot={`${win} 窗口`} actions={false} />
              <Kpi label="请求" value={nf(reqs)} foot="trace 口径" actions={false} />
              <Kpi label="错误率" value={pct((errs / Math.max(1, reqs)) * 100)} foot={`${nf(errs)} 条失败`}
                tone={errs / Math.max(1, reqs) > 0.1 ? 'bad' : 'neutral'} actions={false} />
              <Kpi label="成本" value={usd(cost)} foot="按模型价目估算" actions={false} />
              <Kpi label="最差应用" value={worst?.key ?? '—'} foot={worst ? pct((worst.errors / Math.max(1, worst.count)) * 100) + ' 错误率' : ''} actions={false} />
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
                    {llmSvcs.has(r.key) ? <Pill state="plain">LLM</Pill> : <Pill state="nodata">标准</Pill>}
                  </span>
                ) },
                { key: 'count', label: '请求', right: true, sortable: true, render: r => nf(r.count) },
                { key: 'errors', label: '错误率', right: true, sortable: true, render: r => pct((r.errors / Math.max(1, r.count)) * 100, 2) },
                { key: 'p95', label: 'p95', right: true, sortable: true, render: r => (
                  <span title={p95Approx(win) ? '>24h 窗口用 1 分钟直方图估算，非精确分位' : '按明细精确计算'}>{p95Text(r.p95, win)}</span>
                ) },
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
