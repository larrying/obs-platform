import { useCallback, useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { apmApi, type ApmFunnel, type ApmFunnelAnalytics, type ApmFunnelStep } from '../data/apmApi';
import { agentApi } from '../data/agentApi';
import { errText, useGlobalWin } from '../hooks';
import { Card, Empty, ErrorState, Kpi, SkeletonRows, TitleRow, toast } from '../ui';
import { ApmTracesShell } from './apm-traces';

function makeStep(index: number): ApmFunnelStep {
  return {
    step_order: index + 1, name: `第 ${index + 1} 步`,
    service_name: '', span_name: '',
    filters: { op: 'and', items: [] },
    latency_pointer: index === 0 ? 'start' : 'end',
    latency_type: index === 0 ? '' : 'p95',
    has_errors: false,
  };
}

export default function ApmFunnelDetailPage() {
  const { funnelId = '' } = useParams();
  const nav = useNavigate();
  const [win] = useGlobalWin('6h');
  const [funnel, setFunnel] = useState<ApmFunnel | null>(null);
  const [steps, setSteps] = useState<ApmFunnelStep[]>([]);
  const [services, setServices] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [nameDraft, setNameDraft] = useState('');
  const [descDraft, setDescDraft] = useState('');
  const [savingMeta, setSavingMeta] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveErr, setSaveErr] = useState('');
  const [dirty, setDirty] = useState(false);
  const [analytics, setAnalytics] = useState<ApmFunnelAnalytics | null>(null);
  const [aErr, setAErr] = useState('');
  const [aLoading, setALoading] = useState(false);
  const [tick, setTick] = useState(0);
  const skipAuto = useRef(0);

  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    apmApi.getFunnel(funnelId)
      .then(f => {
        if (!alive) return;
        setFunnel(f);
        setNameDraft(f.funnel_name || '');
        setDescDraft(f.description || '');
        setSteps((f.steps?.length ? f.steps : [makeStep(0), makeStep(1)]).map((s, i) => ({ ...s, step_order: i + 1 })));
        skipAuto.current = 3;
        setDirty(false);
      })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    agentApi.services(win, undefined, { limit: 200 }).then(r => {
      if (alive) setServices((r.items ?? r.services ?? []).map(x => x.service).filter(Boolean));
    }).catch(() => {});
    return () => { alive = false; };
  }, [funnelId, win, tick]);

  const runAnalytics = useCallback(async (targetSteps?: ApmFunnelStep[]) => {
    setALoading(true); setAErr('');
    try {
      const res = await apmApi.funnelAnalytics(funnelId, win, undefined, targetSteps);
      setAnalytics(res);
    } catch (e) {
      setAErr(errText(e));
    } finally {
      setALoading(false);
    }
  }, [funnelId, win, tick]);

  const save = useCallback(async (silent = false) => {
    if (!funnel) return;
    setSaving(true); setSaveErr('');
    try {
      const updated = await apmApi.updateFunnelSteps(funnel.funnel_id, steps, funnel.version);
      setFunnel(updated);
      setSteps((updated.steps ?? steps).map((s, i) => ({ ...s, step_order: i + 1 })));
      setDirty(false);
      if (!silent) toast('漏斗步骤已保存');
      await runAnalytics(updated.steps);
    } catch (e) {
      setSaveErr(errText(e));
    } finally {
      setSaving(false);
    }
  }, [funnel, steps, runAnalytics]);

  // Debounced auto-save (only after initial load and when dirty & every step has service/span).
  useEffect(() => {
    if (!dirty || !funnel) return;
    if (skipAuto.current > 0) { skipAuto.current -= 1; return; }
    const complete = steps.length >= 2 && steps.length <= 8 && steps.every(s => s.service_name.trim() && s.span_name.trim());
    if (!complete) return;
    const timer = window.setTimeout(() => { void save(true); }, 800);
    return () => window.clearTimeout(timer);
  }, [dirty, steps, funnel, save]);

  useEffect(() => {
    if (!funnel || dirty) return;
    void runAnalytics();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [funnel?.funnel_id, win, dirty]);

  const patch = (index: number, patchObj: Partial<ApmFunnelStep>) => {
    setSteps(prev => prev.map((s, i) => i === index ? { ...s, ...patchObj } : s));
    setDirty(true);
  };
  const addStep = () => {
    if (steps.length >= 8) return;
    setSteps(prev => [...prev, makeStep(prev.length)]);
    setDirty(true);
  };
  const removeStep = (index: number) => {
    if (steps.length <= 2) return;
    setSteps(prev => prev.filter((_, i) => i !== index).map((s, i) => ({ ...s, step_order: i + 1 })));
    setDirty(true);
  };
  const saveMeta = async () => {
    if (!funnel) return;
    setSavingMeta(true); setSaveErr('');
    try {
      const updated = await apmApi.updateFunnel(funnel.funnel_id, {
        funnel_name: nameDraft.trim(), description: descDraft.trim(), version: funnel.version,
      });
      setFunnel(updated); setNameDraft(updated.funnel_name); setDescDraft(updated.description || '');
      toast('漏斗信息已保存');
    } catch (e) { setSaveErr(errText(e)); }
    finally { setSavingMeta(false); }
  };
  const filterItems = (step: ApmFunnelStep): Array<{ key: string; op: string; value: string }> =>
    (step.filters?.items ?? []).map(it => ({ key: String(it.key ?? ''), op: String(it.op ?? '='), value: String(it.value ?? '') }));
  const patchFilters = (index: number, items: Array<{ key: string; op: string; value: string }>) =>
    patch(index, { filters: { op: 'and', items } });

  const removeFunnel = async () => {
    if (!funnel || !window.confirm(`删除漏斗「${funnel.funnel_name}」？`)) return;
    try {
      await apmApi.deleteFunnel(funnel.funnel_id);
      toast('已删除漏斗');
      nav('/apm/traces/funnels');
    } catch (e) { toast('删除失败：' + errText(e)); }
  };

  if (loading) return <ApmTracesShell><div className="pad"><SkeletonRows n={8} /></div></ApmTracesShell>;
  if (err || !funnel) return <ApmTracesShell><div className="pad"><ErrorState msg={err || '漏斗不存在'} onRetry={() => setTick(t => t + 1)} /></div></ApmTracesShell>;

  return (
    <ApmTracesShell>
      <div className="page sg-page" data-testid="apm-funnel-detail-page">
        <TitleRow
          title={<span className="sg-title">{funnel.funnel_name}</span>}
          actions={<span className="row" style={{ gap: 8 }}>
            <button type="button" className="btn btn-ghost" onClick={() => nav('/apm/traces/funnels')}>返回列表</button>
            <button type="button" className="btn btn-ghost" onClick={() => void removeFunnel()} data-testid="funnel-delete">删除</button>
            <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void save()} data-testid="funnel-save">
              {saving ? '保存中…' : '保存步骤'}
            </button>
          </span>}
        />
        {saveErr ? <div className="pad" style={{ color: 'var(--bad)' }} data-testid="funnel-save-error">{saveErr}</div> : null}
        <div className="pad row" style={{ gap: 8, flexWrap: 'wrap' }} data-testid="funnel-meta-editor">
          <label className="sg-sub">名称
            <input className="input" style={{ width: 220 }} value={nameDraft} onChange={e => setNameDraft(e.target.value)} data-testid="funnel-meta-name" aria-label="漏斗名称" />
          </label>
          <label className="sg-sub" style={{ flex: 1, minWidth: 200 }}>描述
            <input className="input" style={{ width: '100%' }} value={descDraft} onChange={e => setDescDraft(e.target.value)} data-testid="funnel-meta-description" aria-label="漏斗描述" />
          </label>
          <button type="button" className="btn" disabled={savingMeta || !nameDraft.trim()} onClick={() => void saveMeta()} data-testid="funnel-meta-save">
            {savingMeta ? '保存中…' : '保存信息'}
          </button>
        </div>
        <div className="pad" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(280px, 1fr))', gap: 12 }}>
          <Card title="步骤配置" sub={`${steps.length} 步 · 至少 2 步，最多 8 步 · 保存版本 v${funnel.version}`}>
            <div data-testid="funnel-steps">
              {steps.map((s, i) => (
                <div key={i} className="quick-group" data-testid={`apm-funnel-step-${i}`} style={{ padding: 10, border: '1px solid var(--line)', borderRadius: 8, marginBottom: 10 }}>
                  <div className="row" style={{ gap: 8, marginBottom: 6 }}>
                    <strong>第 {i + 1} 步</strong>
                    <input className="input" style={{ width: 140 }} value={s.name || ''} placeholder="步骤名"
                      onChange={e => patch(i, { name: e.target.value })} data-testid={`funnel-step-${i}-name`} aria-label={`第 ${i + 1} 步名称`} />
                    <button type="button" className="btn btn-ghost" disabled={steps.length <= 2} onClick={() => removeStep(i)} data-testid={`funnel-step-${i}-remove`}>删除步骤</button>
                  </div>
                  <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
                    <label className="sg-sub">服务
                      <input className="input" list="apm-funnel-services" value={s.service_name} placeholder="service:api-gateway"
                        onChange={e => patch(i, { service_name: e.target.value })} data-testid={`funnel-step-${i}-service`} aria-label={`第 ${i + 1} 步服务`} />
                    </label>
                    <label className="sg-sub">Span
                      <input className="input" value={s.span_name} placeholder="GET /api/orders"
                        onChange={e => patch(i, { span_name: e.target.value })} data-testid={`funnel-step-${i}-span`} aria-label={`第 ${i + 1} 步 Span`} />
                    </label>
                    <div className="sg-sub" style={{ width: '100%' }} data-testid={`funnel-step-${i}-filters`}>
                      过滤条件（AND）
                      {filterItems(s).map((it, j) => (
                        <div key={j} className="row" style={{ gap: 4, marginTop: 4 }} data-testid={`funnel-step-${i}-filter-${j}`}>
                          <input className="input" style={{ width: 130 }} value={it.key} placeholder="字段，如 status" aria-label={`第 ${i + 1} 步过滤 ${j + 1} 字段`}
                            onChange={e => { const items = filterItems(s); items[j] = { ...items[j], key: e.target.value }; patchFilters(i, items); }}
                            data-testid={`funnel-step-${i}-filter-key-${j}`} />
                          <select className="input" value={it.op} aria-label={`第 ${i + 1} 步过滤 ${j + 1} 操作`}
                            onChange={e => { const items = filterItems(s); items[j] = { ...items[j], op: e.target.value }; patchFilters(i, items); }}
                            data-testid={`funnel-step-${i}-filter-op-${j}`}>
                            <option value="=">=</option><option value="!=">≠</option><option value="contains">包含</option><option value="in">IN</option>
                          </select>
                          <input className="input" style={{ width: 130 }} value={it.value} placeholder="值" aria-label={`第 ${i + 1} 步过滤 ${j + 1} 值`}
                            onChange={e => { const items = filterItems(s); items[j] = { ...items[j], value: e.target.value }; patchFilters(i, items); }}
                            data-testid={`funnel-step-${i}-filter-value-${j}`} />
                          <button type="button" className="btn btn-ghost" onClick={() => { const items = filterItems(s); items.splice(j, 1); patchFilters(i, items); }}
                            data-testid={`funnel-step-${i}-filter-remove-${j}`}>移除</button>
                        </div>
                      ))}
                      <button type="button" className="btn btn-ghost" style={{ marginTop: 4 }} onClick={() => patchFilters(i, [...filterItems(s), { key: 'status', op: '=', value: 'error' }])}
                        data-testid={`funnel-step-${i}-filter-add`}>+ 添加条件</button>
                    </div>
                    <label className="sg-sub">延迟指针
                      <select className="input" value={s.latency_pointer} onChange={e => patch(i, { latency_pointer: e.target.value as 'start' | 'end' })}
                        data-testid={`funnel-step-${i}-pointer`} aria-label={`第 ${i + 1} 步延迟指针`}>
                        <option value="start">Start of span</option>
                        <option value="end">End of span</option>
                      </select>
                    </label>
                    {i > 0 ? (
                      <label className="sg-sub">耗时分位
                        <select className="input" value={s.latency_type || 'p95'} onChange={e => patch(i, { latency_type: e.target.value as 'p90' | 'p95' | 'p99' })}
                          data-testid={`funnel-step-${i}-latency-type`} aria-label={`第 ${i + 1} 步耗时分位`}>
                          <option value="p90">P90</option>
                          <option value="p95">P95</option>
                          <option value="p99">P99</option>
                        </select>
                      </label>
                    ) : null}
                    <label className="sg-sub row" style={{ gap: 4, alignItems: 'center' }}>
                      <input type="checkbox" checked={s.has_errors} onChange={e => patch(i, { has_errors: e.target.checked })}
                        data-testid={`funnel-step-${i}-errors`} /> 仅错误 span
                    </label>
                  </div>
                </div>
              ))}
              <datalist id="apm-funnel-services">{services.map(s => <option key={s} value={s} />)}</datalist>
              <button type="button" className="btn" disabled={steps.length >= 8} onClick={addStep} data-testid="funnel-add-step">+ 添加步骤</button>
              <span className="dim" style={{ marginLeft: 8 }}>{dirty ? '有未保存改动（有效步骤自动保存）' : '已保存'}</span>
            </div>
          </Card>
          <div data-testid="funnel-results">
            <Card title="结果" sub={aLoading ? '分析中…' : `窗口 ${win}`} right={<button type="button" className="btn" onClick={() => void runAnalytics()} data-testid="funnel-run-analytics">重新分析</button>}>
              {aErr ? <ErrorState msg={aErr} onRetry={() => void runAnalytics()} /> : !analytics ? (
                <Empty main="尚未分析" why="补全每步 service/span 后自动分析，或点击重新分析" />
              ) : (
                <>
                  <div className="kpis" style={{ marginBottom: 10 }}>
                    <Kpi label="进入漏斗" value={String(analytics.total)} foot="第 1 步链路数" />
                    <Kpi label="完成转化率" value={`${analytics.conversion_rate}%`} />
                    <Kpi label="平均耗时" value={`${analytics.avg_duration_ms.toFixed(1)} ms`} foot={`P99 ${analytics.latency_p99_ms.toFixed(0)} ms`} />
                    <Kpi label="错误数" value={String(analytics.error_count)} />
                  </div>
                  {analytics.total === 0 ? <Empty main="没有 trace 满足全部步骤" why="检查 service/span/过滤条件或扩大时间窗" /> : (
                    <table className="tbl dense" data-testid="funnel-step-results">
                      <thead><tr><th>步骤</th><th>服务 / Span</th><th className="num">链路数</th><th className="num">转化率</th><th className="num">错误</th></tr></thead>
                      <tbody>
                        {analytics.steps.map(s => (
                          <tr key={s.step_order} data-testid={`funnel-result-step-${s.step_order}`}>
                            <td>{s.step_order}. {s.name}</td>
                            <td className="mono">{s.service_name} / {s.span_name}</td>
                            <td className="num">{s.count}</td>
                            <td className="num">{s.conversion_rate}%</td>
                            <td className="num">{s.error_count}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                  {analytics.transitions.length > 0 ? (
                    <div style={{ marginTop: 10 }} data-testid="funnel-transitions">
                      <div className="sg-sub">步间转化</div>
                      {analytics.transitions.map((t, i) => (
                        <div key={i} className="sg-sub">{t.from_order}→{t.to_order}: {t.conversion_rate}% · 错误率 {t.error_rate}%</div>
                      ))}
                    </div>
                  ) : null}
                  {analytics.slowest_traces.length > 0 ? (
                    <div style={{ marginTop: 10 }} data-testid="funnel-slowest">
                      <div className="sg-sub">Slowest traces</div>
                      {analytics.slowest_traces.map(t => (
                        <button key={String(t.trace_id)} type="button" className="lnk mono" style={{ display: 'block', textAlign: 'left' }}
                          onClick={() => nav(`/apm/traces/${encodeURIComponent(String(t.trace_id))}`)}>
                          {String(t.trace_id).slice(-12)} · {String(t.duration_ms ?? '')}ms
                        </button>
                      ))}
                    </div>
                  ) : null}
                  {analytics.error_traces.length > 0 ? (
                    <div style={{ marginTop: 10 }} data-testid="funnel-error-traces">
                      <div className="sg-sub">Traces with errors</div>
                      {analytics.error_traces.map(t => (
                        <button key={String(t.trace_id)} type="button" className="lnk mono" style={{ display: 'block', textAlign: 'left' }}
                          onClick={() => nav(`/apm/traces/${encodeURIComponent(String(t.trace_id))}`)}>
                          {String(t.trace_id).slice(-12)} · errors {String(t.error_count ?? 0)}
                        </button>
                      ))}
                    </div>
                  ) : null}
                </>
              )}
            </Card>
          </div>
        </div>
      </div>
    </ApmTracesShell>
  );
}
