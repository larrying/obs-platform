// 监控器页：一个端点（/api/v1/monitors）两种语义，列表分两段展示。
//   - 评估计划（kind=eval_schedule）：按查询 DSL 定时对新链路跑一组评估器。
//   - 指标监控（kind=metric）：按查询 DSL 算一个聚合指标（链数/错误率/P95/成本），
//     与阈值比较，越界写入 alerts —— 这才是真正的“指标监控”。
// 接口没上线（404/501）时走空态 + 禁用新建，不假装有数据、也不白屏。
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  agentApi, apiMissing,
  type AEvalConfig, type AMetricMonitorInput, type AMetricRun, type AMonitorMetric,
  type AMonitorResult, type AMonitorRunAny, type AMonitorView, type AMonitor,
} from '../data/agentApi';
import { errText, useHashTab } from '../hooks';
import { Card, Chart, Empty, ErrorState, Field, Modal, NextSteps, PageWrap, Pill, SkeletonRows, Table, TabRow, TitleRow, nf, toast, ts } from '../ui';

/** last_result 可能是对象（{n,scored,errors}）也可能是纯文本：统一成一句可读的话 */
function resultText(r: AMonitorResult | string | undefined): { text: string; tone: 'ok' | 'warn' | 'bad' | 'plain' } {
  if (typeof r === 'string') return { text: r, tone: /error|fail|失败/i.test(r) ? 'bad' : 'plain' };
  if (!r) return { text: '—', tone: 'plain' };
  if (r.error) return { text: r.error, tone: 'bad' };
  return {
    text: `${r.matched != null ? `匹配 ${nf(Number(r.matched))} · ` : ''}评估 ${nf(Number(r.n ?? 0))} 条 · 评分 ${nf(Number(r.scored ?? 0))}${Number(r.errors ?? 0) ? ` · 错误 ${nf(Number(r.errors ?? 0))}` : ''}${r.took_ms != null ? ` · ${nf(Number(r.took_ms))}ms` : ''}`,
    tone: Number(r.errors ?? 0) > 0 ? 'warn' : 'ok',
  };
}

const METRIC_LABEL: Record<AMonitorMetric, string> = { count: '链数', error_rate: '错误率', p95_ms: 'P95 延迟', cost_usd: '成本', score_avg: '平均分', score_pass_rate: '评分通过率' };
const METRIC_UNIT: Record<AMonitorMetric, string> = { count: '条', error_rate: '%', p95_ms: 'ms', cost_usd: ' USD', score_avg: ' 分', score_pass_rate: '%' };
const SEVERITY_TONE = { ok: 'ok', warning: 'warn', alert: 'bad' } as const;
const SEVERITY_TEXT = { ok: '正常', warning: '预警', alert: '告警' } as const;

/** 指标数值的显示口径：错误率/P95 保留一位，成本两位，链数整数 */
function metricText(v: number | undefined, metric: AMonitorMetric | undefined): string {
  if (v == null || !isFinite(v)) return '—';
  const unit = METRIC_UNIT[metric ?? 'count'] ?? '';
  const n = metric === 'cost_usd' ? v.toFixed(2) : metric === 'count' ? nf(Math.round(v)) : v.toFixed(1);
  return n + unit;
}

const emptyForm = {
  name: '', query: '', every_minutes: '15', evaluators: [] as string[], enabled: true,
  view: 'traces' as AMonitorView, filter: '', metric: 'error_rate' as AMonitorMetric,
  window_minutes: '15', alert_threshold: '5', warning_threshold: '', comparator: '>' as '>' | '<',
  // 评分类指标（平均分/通过率）只看这个评估器；空=所有评估器
  evaluator: '',
};
type Form = typeof emptyForm;
type Kind = 'eval_schedule' | 'metric';

export default function Monitors({ profile }: { profile?: 'llm' | 'metric' } = {}) {
  const nav = useNavigate();
  const [items, setItems] = useState<AMonitor[]>([]);
  const [evs, setEvs] = useState<AEvalConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState('');
  // 「立即运行」的结果就地显示在这一行（列表刷新后仍能看到刚才那一次的数字）
  const [runs, setRuns] = useState<Record<string, AMonitorRunAny>>({});
  const [dlg, setDlg] = useState(false);
  const [rawKind] = useHashTab('eval_schedule', 'kind');
  const pageKind: Kind = profile === 'metric' ? 'metric' : profile === 'llm' ? 'eval_schedule' : (rawKind === 'metric' ? 'metric' : 'eval_schedule');
  const [dialogKind, setDialogKind] = useState<Kind>('eval_schedule');
  const [form, setForm] = useState<Form>(emptyForm);
  const [formErr, setFormErr] = useState('');
  const [saving, setSaving] = useState(false);
  const [tick, setTick] = useState(0);
  const [histOf, setHistOf] = useState<AMonitor | null>(null);

  const load = useCallback(() => {
    setLoading(true); setErr(''); setMissing(false);
    agentApi.monitors()
      .then(r => setItems(r.monitors ?? []))
      .catch(e => {
        if (apiMissing(e)) { setMissing(true); setItems([]); }
        else setErr(errText(e));
      })
      .finally(() => setLoading(false));
  }, []);
  useEffect(load, [load, tick]);

  // 评估器候选：拿不到就只影响「新建评估计划」里的多选（列表照常显示）
  useEffect(() => {
    let alive = true;
    agentApi.evaluatorConfigs()
      .then(r => { if (alive) setEvs(r.evaluators ?? []); })
      .catch(() => { if (alive) setEvs([]); });
    return () => { alive = false; };
  }, []);

  const isMetric = (m: AMonitor) => m.kind === 'metric';
  const schedules = items.filter(m => !isMetric(m));
  const metrics = items.filter(isMetric);

  const setEnabled = async (m: AMonitor, next: boolean) => {
    setBusy(m.id);
    setItems(prev => prev.map(x => (x.id === m.id ? { ...x, enabled: next } : x))); // 乐观切换
    try {
      if (isMetric(m)) {
        // 指标监控是整体替换：关开关也要把阈值/窗口原样带回去，否则会被默认值覆盖
        await agentApi.saveMonitor({
          id: m.id, kind: 'metric', name: m.name, view: m.view ?? 'traces', filter: m.query ?? '',
          metric: m.metric ?? 'error_rate', window_minutes: m.window_minutes ?? 15,
          alert_threshold: m.alert_threshold ?? 0, comparator: m.comparator ?? '>',
          ...(m.warning_threshold != null ? { warning_threshold: m.warning_threshold } : {}),
          enabled: next,
        });
      } else {
        await agentApi.saveMonitor({
          id: m.id, name: m.name, query: m.query ?? '', every_minutes: m.every_minutes ?? 15,
          evaluators: m.evaluators ?? [], enabled: next,
        });
      }
      toast(next ? '已启用 ' + m.name : '已停用 ' + m.name);
    } catch (e) {
      setItems(prev => prev.map(x => (x.id === m.id ? { ...x, enabled: !next } : x))); // 回滚
      toast(apiMissing(e) ? '监控功能暂时不可用，请稍后重试' : '切换失败：' + errText(e));
    } finally { setBusy(''); }
  };

  const runNow = async (m: AMonitor) => {
    setBusy(m.id);
    try {
      const r = await agentApi.runMonitor(m.id);
      setRuns(prev => ({ ...prev, [m.id]: r }));
      if (isMetric(m)) {
        toast(r.no_data ? '窗口内没有数据，本轮未判定'
          : `${SEVERITY_TEXT[r.severity ?? 'ok']}：${metricText(r.value, m.metric)}（阈值 ${m.comparator ?? '>'} ${r.threshold ?? m.alert_threshold}）`);
      } else {
        toast(`已运行：${nf(Number(r.n ?? 0))} 条，评分 ${nf(Number(r.scored ?? 0))}，错误 ${nf(Number(r.errors ?? 0))}`);
      }
      setTick(t => t + 1);
    } catch (e) {
      toast(apiMissing(e) ? '监控功能暂时不可用，请稍后重试' : '运行失败：' + errText(e));
    } finally { setBusy(''); }
  };

  const remove = async (m: AMonitor) => {
    if (!window.confirm(`删除「${m.name}」？删除后不再定时运行。`)) return;
    setBusy(m.id);
    try {
      await agentApi.deleteMonitor(m.id);
      setItems(prev => prev.filter(x => x.id !== m.id));
      toast('已删除 ' + m.name);
    } catch (e) {
      toast(apiMissing(e) ? '监控功能暂时不可用，请稍后重试' : '删除失败：' + errText(e));
    } finally { setBusy(''); }
  };

  const openNew = (k: Kind) => { setDialogKind(k); setForm(emptyForm); setFormErr(''); setDlg(true); };

  const save = async () => {
    const name = form.name.trim();
    if (!name) { setFormErr('名称必填'); return; }
    setSaving(true); setFormErr('');
    try {
      if (dialogKind === 'metric') {
        const window = Math.round(Number(form.window_minutes));
        const alert = Number(form.alert_threshold);
        const warn = form.warning_threshold.trim() === '' ? undefined : Number(form.warning_threshold);
        if (!isFinite(window) || window < 1 || window > 1440) { setFormErr('窗口必须是 1~1440 分钟的整数'); return; }
        if (!isFinite(alert)) { setFormErr('告警阈值必须是数字（0 也是合法值）'); return; }
        if ((form.metric === 'score_avg' || form.metric === 'score_pass_rate') && form.view !== 'traces') {
          setFormErr('评分类指标按链路归属，视图请用「链路」'); return;
        }
        if (warn !== undefined && !isFinite(warn)) { setFormErr('预警阈值必须是数字，或留空'); return; }
        // 预警必须比告警先跨过，后端也会再验一次（这里挡住能省一次 400）
        if (warn !== undefined && ((form.comparator === '>' && warn >= alert) || (form.comparator === '<' && warn <= alert))) {
          setFormErr(form.comparator === '>' ? '预警阈值必须小于告警阈值' : '预警阈值必须大于告警阈值');
          return;
        }
        const isScoreMetric = form.metric === 'score_avg' || form.metric === 'score_pass_rate';
        const body: AMetricMonitorInput = {
          kind: 'metric', name, view: form.view, filter: form.filter.trim(), metric: form.metric,
          window_minutes: window, alert_threshold: alert, comparator: form.comparator, enabled: form.enabled,
          ...(isScoreMetric && form.evaluator.trim() ? { evaluator: form.evaluator.trim() } : {}),
          ...(warn !== undefined ? { warning_threshold: warn } : {}),
        };
        await agentApi.saveMonitor(body);
      } else {
        const every = Math.round(Number(form.every_minutes));
        // 后端硬规则：1~4 分钟是非法配置，提前拦住比等 400 好
        if (!isFinite(every) || every < 5 || every > 1440) { setFormErr('间隔必须是 5~1440 分钟的整数'); return; }
        if (!form.evaluators.length) { setFormErr('至少选一个评估器（否则跑了也不会有评分）'); return; }
        await agentApi.saveMonitor({
          kind: 'eval_schedule', name, query: form.query.trim(), every_minutes: every,
          evaluators: form.evaluators, enabled: form.enabled,
        });
      }
      toast(dialogKind === 'metric' ? '已创建指标监控' : '已创建评估计划');
      setDlg(false);
      setTick(t => t + 1);
    } catch (e) {
      setFormErr(apiMissing(e) ? '监控功能暂时不可用，请稍后重试' : errText(e));
    } finally { setSaving(false); }
  };

  const runActions = (m: AMonitor) => (<>
    <button className="btn btn-ghost" style={{ height: 22 }} disabled={busy === m.id}
      title={m.enabled ? '停用后不再定时运行' : '启用后按间隔定时运行'}
      onClick={() => void setEnabled(m, !m.enabled)}>{m.enabled ? '停用' : '启用'}</button>
    <button className="btn btn-ghost" style={{ height: 22 }} disabled={busy === m.id}
      title={isMetric(m) ? '立刻算一次当前窗口的指标并按阈值判定' : '立刻对当前窗口跑一次（不影响定时计划）'}
      onClick={() => void runNow(m)}>{busy === m.id ? '…' : '立即运行'}</button>
    <button className="btn btn-ghost" style={{ height: 22 }} data-testid="monitor-history-btn"
      title="最近 50 次运行历史与趋势" onClick={() => setHistOf(m)}>历史{(m.history?.length ?? 0) ? ` ${m.history!.length}` : ''}</button>
    <button className="btn btn-ghost" style={{ height: 22 }} disabled={busy === m.id}
      title="删除这个监控器" onClick={() => void remove(m)}>删除</button>
  </>);

  return (
    <PageWrap>
      <TitleRow title={pageKind === 'metric' ? '指标监控' : '评估计划'} actions={<>
        <span className="dim" style={{ fontSize: 12 }}>
          {pageKind === 'metric' ? `${metrics.length} 个指标阈值监控` : `${schedules.length} 个定时评估计划`}
        </span>
        <button className="btn btn-primary" disabled={missing}
          title={missing ? '监控功能暂时不可用' : pageKind === 'metric' ? '新建一个指标阈值监控' : '新建一个定时评估'}
          onClick={() => openNew(pageKind)}>{pageKind === 'metric' ? '+ 新建指标监控' : '+ 新建评估计划'}</button>
      </>} />
      <TabRow
        tabs={[['eval_schedule', '评估计划', schedules.length], ['metric', '指标监控', metrics.length]]}
        value={pageKind}
        onChange={next => {
          const nextKind = next as Kind;
          if (profile === 'llm' && nextKind === 'metric') { nav('/monitors'); return; }
          if (profile === 'metric' && nextKind === 'eval_schedule') { nav('/llm/monitors'); return; }
          if (profile) return;
          nav(nextKind === 'metric' ? '/monitors' : '/llm/monitors');
        }}
      />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {err ? <Card title="加载失败"><ErrorState msg={err} onRetry={() => setTick(t => t + 1)} /></Card>
          : missing ? (
            <Card title={pageKind === 'metric' ? '指标监控' : '评估计划'}>
              <Empty main="监控功能暂时不可用"
                why="当前版本尚未提供监控功能，请稍后重试。"
                action={<button className="btn" onClick={() => setTick(t => t + 1)}>重试</button>} />
            </Card>
          ) : loading ? <Card title={pageKind === 'metric' ? '指标监控' : '评估计划'}><SkeletonRows n={4} /></Card>
            : pageKind === 'eval_schedule' ? (
            <Card title="评估计划" sub={`${schedules.length} 个 · 按设定间隔检查匹配链路并运行所选评估器`}>
              {schedules.length === 0 ? (
                <Empty main="还没有评估计划"
                  why="按设定间隔自动检查符合条件的链路，并运行选中的评估器；例如每 15 分钟筛选错误链路，运行敏感信息泄露与延迟检查"
                  action={<button className="btn btn-primary" onClick={() => openNew('eval_schedule')}>+ 新建评估计划</button>} />
              ) : (
                <Table<AMonitor>
                  dense
                  cols={[
                    { key: 'name', label: '名称', render: m => <span className="mono">{m.name}</span> },
                    { key: 'every_minutes', label: '间隔', render: m => `每 ${nf(Number(m.every_minutes ?? 0))} 分钟` },
                    { key: 'query', label: '查询', render: m => <span className="mono dim">{m.query || '全部链路'}</span> },
                    { key: 'evaluators', label: '评估器', render: m => (
                      <span title={(m.evaluators ?? []).join(', ') || '未配置'}>{(m.evaluators ?? []).length} 个</span>
                    ) },
                    { key: 'enabled', label: '状态', render: m => (m.enabled ? <Pill state="ok">启用</Pill> : <Pill state="plain">停用</Pill>) },
                    { key: 'last_run_ms', label: '上次运行', render: m => (m.last_run_ms ? <span className="mono">{ts(m.last_run_ms)}</span> : <span className="dim">从未</span>) },
                    { key: 'last_result', label: '上次结果', render: m => {
                      const r = resultText(runs[m.id] ?? m.last_result);
                      const msgs = (runs[m.id]?.messages ?? []).join(' · ');
                      return r.text === '—' ? <span className="dim">—</span> : <span title={msgs || undefined}><Pill state={r.tone}>{r.text}</Pill></span>;
                    } },
                  ]}
                  rows={schedules}
                  rowActions={runActions}
                />
              )}
            </Card>
          ) : (
            <Card title="指标监控" sub={`${metrics.length} 个 · 指标超过阈值后会生成告警，可在告警规则中查看`}>
              {metrics.length === 0 ? (
                <Empty main="还没有指标监控"
                  why="按查询条件计算一个指标，并和阈值比较；例如对错误链路每 15 分钟计算一次错误率，超过 5% 预警、超过 15% 告警"
                  action={<button className="btn btn-primary" onClick={() => openNew('metric')}>+ 新建指标监控</button>} />
              ) : (
                <Table<AMonitor>
                  dense
                  rowTone={m => (lastSeverity(m, runs[m.id]) === 'alert' ? 'bad' : lastSeverity(m, runs[m.id]) === 'warning' ? 'warn' : 'ok')}
                  cols={[
                    { key: 'name', label: '名称', render: m => <span className="mono">{m.name}</span> },
                    { key: 'metric', label: '指标', render: m => (
                      <span title={`${m.view ?? 'traces'} · 每 ${m.window_minutes ?? 15} 分钟窗口`}>
                        {METRIC_LABEL[(m.metric ?? 'count') as AMonitorMetric]} · {m.view === 'spans' ? 'span' : '链路'}
                      </span>
                    ) },
                    { key: 'query', label: '筛选', render: m => <span className="mono dim">{m.query || '全部'}</span> },
                    { key: 'threshold', label: '阈值', render: m => (
                      <span className="mono">
                        {m.comparator ?? '>'} {m.alert_threshold ?? '—'}
                        {m.warning_threshold != null ? <span className="dim">（预警 {m.warning_threshold}）</span> : null}
                      </span>
                    ) },
                    { key: 'last_value', label: '最近值', right: true, render: m => {
                      const run = runs[m.id];
                      const v = run?.value ?? m.last_value;
                      const sev = lastSeverity(m, run);
                      if (v == null) return <span className="dim">未检查</span>;
                      return <Pill state={SEVERITY_TONE[sev]}>{metricText(v, m.metric)} · {SEVERITY_TEXT[sev]}</Pill>;
                    } },
                    { key: 'enabled', label: '状态', render: m => (m.enabled ? <Pill state="ok">启用</Pill> : <Pill state="plain">停用</Pill>) },
                    { key: 'last_run_ms', label: '上次检查', render: m => (m.last_run_ms ? <span className="mono">{ts(m.last_run_ms)}</span> : <span className="dim">从未</span>) },
                  ]}
                  rows={metrics}
                  rowActions={runActions}
                />
              )}
            </Card>
          )}
      </div>

      {dlg && (
        <Modal title={dialogKind === 'metric' ? '新建指标监控' : '新建评估计划'} onClose={() => setDlg(false)} footer={<>
          <button className="btn" onClick={() => setDlg(false)}>取消</button>
          <button className="btn btn-primary" disabled={saving} title={saving ? '正在保存' : '保存并开始定时运行'} onClick={() => void save()}>
            {saving ? '保存中…' : '保存'}
          </button>
        </>}>
          <div className="seg" style={{ marginBottom: 10 }} role="group" aria-label="监控器类型">
            <button className={dialogKind === 'eval_schedule' ? 'on' : ''} aria-pressed={dialogKind === 'eval_schedule'} onClick={() => { setDialogKind('eval_schedule'); setFormErr(''); }}>评估计划</button>
            <button className={dialogKind === 'metric' ? 'on' : ''} aria-pressed={dialogKind === 'metric'} onClick={() => { setDialogKind('metric'); setFormErr(''); }}>指标监控</button>
          </div>
          <Field label="名称" hint="同一个查询下区分用途">
            <input className="input" value={form.name}
              placeholder={dialogKind === 'metric' ? '错误率 · cs-agent' : '错误链路 · PII 与延迟'}
              onChange={e => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label={dialogKind === 'metric' ? '筛选条件' : '查询条件'} hint="留空表示全部链路；支持与「LLM 链路」页相同的筛选语法">
            <input className="input mono" value={dialogKind === 'metric' ? form.filter : form.query}
              placeholder="status:error service:cs-agent"
              onChange={e => setForm(dialogKind === 'metric' ? { ...form, filter: e.target.value } : { ...form, query: e.target.value })} />
          </Field>

          {dialogKind === 'metric' ? (<>
            <div className="grid2">
              <Field label="视图" hint="链路级指标更贴近用户体感">
                <select className="input" value={form.view} onChange={e => setForm({ ...form, view: e.target.value as AMonitorView })}>
                  <option value="traces">链路级</option>
                  <option value="spans">Span 级</option>
                </select>
              </Field>
              <Field label="指标" hint={form.view === 'spans' ? 'Span 级暂不支持 P95 延迟（没有现成聚合）' : undefined}>
                <select className="input" value={form.metric} onChange={e => setForm({ ...form, metric: e.target.value as AMonitorMetric })}>
                  <option value="count">链数 / 条数</option>
                  <option value="error_rate">错误率 %</option>
                  <option value="p95_ms" disabled={form.view === 'spans'}>P95 延迟（毫秒）</option>
                  <option value="cost_usd">成本（美元）</option>
                  <option value="score_avg">评分 · 平均分</option>
                  <option value="score_pass_rate">评分 · 通过率 %</option>
                </select>
              </Field>
            </div>
            {(form.metric === 'score_avg' || form.metric === 'score_pass_rate') ? (
              <Field label="评估器（可选）" hint="留空 = 汇总所有评估器的分；填了就只看这一个">
                <input className="input mono" data-testid="mon-evaluator" value={form.evaluator}
                  placeholder="accuracy / pii_leak / 留空"
                  onChange={e => setForm({ ...form, evaluator: e.target.value })} />
              </Field>
            ) : null}
            <div className="grid2">
              <Field label="窗口（分钟）" hint="每次检查统计最近这段时间的数据">
                <input className="input" value={form.window_minutes} onChange={e => setForm({ ...form, window_minutes: e.target.value })} />
              </Field>
              <Field label="比较方式">
                <select className="input" value={form.comparator} onChange={e => setForm({ ...form, comparator: e.target.value as '>' | '<' })}>
                  <option value=">">大于阈值（{'>'}）</option>
                  <option value="<">小于阈值（{'<'}）</option>
                </select>
              </Field>
            </div>
            <div className="grid2">
              <Field label="告警阈值" hint="超过这条线时生成告警">
                <input className="input" value={form.alert_threshold} onChange={e => setForm({ ...form, alert_threshold: e.target.value })} />
              </Field>
              <Field label="预警阈值（可选）" hint="比告警更早跨过的那条线">
                <input className="input" value={form.warning_threshold} placeholder="留空 = 不设预警"
                  onChange={e => setForm({ ...form, warning_threshold: e.target.value })} />
              </Field>
            </div>
          </>) : (<>
            <div className="grid2">
              <Field label="间隔（分钟）" hint="5–1440 分钟；保存后由调度器定时执行">
                <input className="input" value={form.every_minutes} onChange={e => setForm({ ...form, every_minutes: e.target.value })} />
              </Field>
              <Field label="启用">
                <label className="row" style={{ gap: 8, fontSize: 13, height: 34 }}>
                  <input type="checkbox" checked={form.enabled} onChange={e => setForm({ ...form, enabled: e.target.checked })} />
                  <span>{form.enabled ? '保存后立即生效' : '先存为停用'}</span>
                </label>
              </Field>
            </div>
            <Field label="评估器" hint={evs.length ? `已选 ${form.evaluators.length} / ${evs.length}` : '评估器列表暂时不可用'}>
              {evs.length === 0 ? (
                <div className="dim" style={{ fontSize: 12 }}>评估器列表暂时不可用；可先在「评估器」页确认评估器已就绪。</div>
              ) : (
                <div style={{ maxHeight: 180, overflow: 'auto', border: '1px solid var(--line)', borderRadius: 4, padding: 8 }}>
                  {evs.map(e => (
                    <label key={e.name} className="row" style={{ gap: 8, fontSize: 12.5, padding: '3px 0' }}>
                      <input type="checkbox" checked={form.evaluators.includes(e.name)}
                        onChange={ev => setForm(f => ({
                          ...f,
                          evaluators: ev.target.checked ? [...f.evaluators, e.name] : f.evaluators.filter(x => x !== e.name),
                        }))} />
                      <span className="mono">{e.name}</span>
                      <span className="dim">{e.kind === 'llm' ? '模型评审' : '规则'}{e.enabled ? '' : ' · 停用中'}</span>
                    </label>
                  ))}
                </div>
              )}
            </Field>
          </>)}
          {dialogKind === 'metric' && (
            <label className="row" style={{ gap: 8, fontSize: 12.5, marginTop: 6 }}>
              <input type="checkbox" checked={form.enabled} onChange={e => setForm({ ...form, enabled: e.target.checked })} />
              <span>{form.enabled ? '保存后立即生效' : '先存为停用'}</span>
            </label>
          )}
          {formErr && <div className="field-error" role="alert">{formErr}</div>}
        </Modal>
      )}

      {histOf && (() => {
        const hist = (histOf.history ?? []).slice().sort((a, b) => a.ts_ms - b.ts_ms);
        const metricMode = isMetric(histOf);
        const points = hist
          .map(h => ({ ts: h.ts_ms, value: metricMode ? h.value : (h.n ?? 0) }))
          .filter((pt): pt is { ts: number; value: number } => pt.value != null && isFinite(pt.value));
        const seriesName = metricMode ? METRIC_LABEL[(histOf.metric ?? 'count') as AMonitorMetric] : '评估条数';
        const latest = hist.slice().reverse();
        return (
          <Modal title={`运行历史 · ${histOf.name}`} onClose={() => setHistOf(null)} footer={
            <button className="btn" onClick={() => setHistOf(null)}>关闭</button>
          }>
            {hist.length === 0 ? (
              <Empty main="还没有运行记录"
                why="点击「立即运行」或等待定时调度后，这里会记录最近 50 次的结果与趋势。" />
            ) : (
              <>
                <div className="dim" style={{ fontSize: 12, marginBottom: 6 }}>
                  最近 {hist.length} 次 · {metricMode ? '指标监控（数值随运行变化）' : '评估计划（每轮实际评估的链路条数）'}
                </div>
                {points.length > 0 && (
                  <Chart height={170} series={[{ name: seriesName, points }]}
                    valueFmt={v => metricMode ? metricText(v, histOf.metric) : nf(Math.round(v))} />
                )}
                <Table<{ ts_ms: number; value?: number; severity?: string; matched?: number; n?: number; scored?: number; errors?: number; no_data?: boolean }>
                  dense
                  cols={metricMode ? [
                    { key: 'ts_ms', label: '时间', render: h => <span className="mono">{ts(h.ts_ms)}</span> },
                    { key: 'value', label: seriesName, render: h => h.no_data ? <span className="dim">无数据</span> : (h.value != null ? metricText(h.value, histOf.metric) : '—') },
                    { key: 'severity', label: '结论', render: h => h.severity
                      ? <Pill state={SEVERITY_TONE[h.severity as keyof typeof SEVERITY_TONE] ?? 'plain'}>{SEVERITY_TEXT[h.severity as keyof typeof SEVERITY_TEXT] ?? h.severity}</Pill>
                      : <span className="dim">—</span> },
                  ] : [
                    { key: 'ts_ms', label: '时间', render: h => <span className="mono">{ts(h.ts_ms)}</span> },
                    { key: 'matched', label: '匹配', right: true, render: h => nf(Number(h.matched ?? 0)) },
                    { key: 'n', label: '评估', right: true, render: h => nf(Number(h.n ?? 0)) },
                    { key: 'scored', label: '评分', right: true, render: h => nf(Number(h.scored ?? 0)) },
                    { key: 'errors', label: '错误', right: true, render: h => Number(h.errors ?? 0) ? <Pill state="warn">{nf(Number(h.errors ?? 0))}</Pill> : '0' },
                  ]}
                  rows={latest} />
              </>
            )}
          </Modal>
        );
      })()}

      <div style={{ padding: '0 16px 12px' }}>
        <NextSteps items={[
          ['看链路评分结果', () => nav('/quality?tab=scores')],
          ['配置告警规则（指标型）', () => nav('/alerts')],
        ]} />
      </div>
    </PageWrap>
  );
}

/** 最近一次严重度：优先用刚跑出来的结果，其次用后端存的 last_severity */
function lastSeverity(m: AMonitor, run?: AMonitorRunAny): 'ok' | 'warning' | 'alert' {
  const fromRun = (run as AMetricRun | undefined)?.severity;
  return (fromRun ?? m.last_severity ?? 'ok') as 'ok' | 'warning' | 'alert';
}
