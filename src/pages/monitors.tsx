// 监控器（A11）：按查询 DSL 定时对新链路跑一组评估器（Langfuse monitors 等价）。
// 配置存在控制面，不是某个时间窗的数据视图；「立即运行」会真跑一次并回报 n / scored / errors。
// 接口没上线（404/501）时走空态 + 禁用新建，不假装有数据、也不白屏。
import { useCallback, useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { agentApi, apiMissing, type AEvalConfig, type AMonitor, type AMonitorResult, type AMonitorRun } from '../data/agentApi';
import { errText } from '../hooks';
import { Card, Empty, ErrorState, Field, Modal, NextSteps, PageWrap, Pill, SkeletonRows, Table, TitleRow, nf, toast, ts } from '../ui';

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

const emptyForm = { name: '', query: '', every_minutes: '15', evaluators: [] as string[], enabled: true };
type Form = typeof emptyForm;

export default function Monitors() {
  const nav = useNavigate();
  const [items, setItems] = useState<AMonitor[]>([]);
  const [evs, setEvs] = useState<AEvalConfig[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [missing, setMissing] = useState(false);
  const [busy, setBusy] = useState('');
  // 「立即运行」的结果就地显示在这一行（列表刷新后仍能看到刚才那一次的数字）
  const [runs, setRuns] = useState<Record<string, AMonitorRun>>({});
  const [dlg, setDlg] = useState(false);
  const [form, setForm] = useState<Form>(emptyForm);
  const [formErr, setFormErr] = useState('');
  const [saving, setSaving] = useState(false);
  const [tick, setTick] = useState(0);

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

  // 评估器候选：拿不到就只影响「新建」里的多选（列表照常显示）
  useEffect(() => {
    let alive = true;
    agentApi.evaluatorConfigs()
      .then(r => { if (alive) setEvs(r.evaluators ?? []); })
      .catch(() => { if (alive) setEvs([]); });
    return () => { alive = false; };
  }, []);

  const setEnabled = async (m: AMonitor, next: boolean) => {
    setBusy(m.id);
    setItems(prev => prev.map(x => (x.id === m.id ? { ...x, enabled: next } : x))); // 乐观切换
    try {
      await agentApi.saveMonitor({
        id: m.id, name: m.name, query: m.query ?? '', every_minutes: m.every_minutes ?? 15,
        evaluators: m.evaluators ?? [], enabled: next,
      });
      toast(next ? '已启用 ' + m.name : '已停用 ' + m.name);
    } catch (e) {
      setItems(prev => prev.map(x => (x.id === m.id ? { ...x, enabled: !next } : x))); // 回滚
      toast(apiMissing(e) ? '监控器接口暂未就绪' : '切换失败：' + errText(e));
    } finally { setBusy(''); }
  };

  const runNow = async (m: AMonitor) => {
    setBusy(m.id);
    try {
      const r = await agentApi.runMonitor(m.id);
      setRuns(prev => ({ ...prev, [m.id]: r }));
      toast(`已运行：${nf(Number(r.n ?? 0))} 条，评分 ${nf(Number(r.scored ?? 0))}，错误 ${nf(Number(r.errors ?? 0))}`);
    } catch (e) {
      toast(apiMissing(e) ? '监控器接口暂未就绪' : '运行失败：' + errText(e));
    } finally { setBusy(''); }
  };

  const remove = async (m: AMonitor) => {
    if (!window.confirm(`删除监控器「${m.name}」？删除后不再定时跑评估。`)) return;
    setBusy(m.id);
    try {
      await agentApi.deleteMonitor(m.id);
      setItems(prev => prev.filter(x => x.id !== m.id));
      toast('已删除 ' + m.name);
    } catch (e) {
      toast(apiMissing(e) ? '监控器接口暂未就绪' : '删除失败：' + errText(e));
    } finally { setBusy(''); }
  };

  const save = async () => {
    const name = form.name.trim();
    const every = Math.round(Number(form.every_minutes));
    if (!name) { setFormErr('名称必填'); return; }
    // 后端硬规则：1~4 分钟是非法配置，提前拦住比等 400 好
    if (!isFinite(every) || every < 5 || every > 1440) { setFormErr('间隔必须是 5~1440 分钟的整数'); return; }
    if (!form.evaluators.length) { setFormErr('至少选一个评估器（否则跑了也不会有评分）'); return; }
    setSaving(true); setFormErr('');
    try {
      await agentApi.saveMonitor({ name, query: form.query.trim(), every_minutes: every, evaluators: form.evaluators, enabled: form.enabled });
      toast('已创建监控器');
      setDlg(false);
      setTick(t => t + 1);
    } catch (e) {
      setFormErr(apiMissing(e) ? '监控器接口暂未就绪（404/501）' : errText(e));
    } finally { setSaving(false); }
  };

  return (
    <PageWrap>
      <TitleRow title="评估监控器" actions={<>
        <span className="dim" style={{ fontSize: 12 }}>按查询定时对新链路跑评估器 · 不是告警规则</span>
        <button className="btn btn-primary" disabled={missing} title={missing ? '监控器接口还没就绪（/api/v1/monitors）' : '新建一个定时评估'}
          onClick={() => { setForm(emptyForm); setFormErr(''); setDlg(true); }}>+ 新建监控器</button>
      </>} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="监控器" sub={`${items.length} 个 · 间隔只描述节奏，真实触发由外部 cron 调 /run（或用「立即运行」手动跑一轮）`}>
          {err ? <ErrorState msg={err} onRetry={() => setTick(t => t + 1)} />
            : missing ? (
              <Empty main="监控器接口还没就绪"
                why="后端 /api/v1/monitors 返回 404/501（正在实现）。接口上线后这里会列出定时评估规则，现在不会显示假数据。"
                action={<button className="btn" onClick={() => setTick(t => t + 1)}>重试</button>} />
            ) : loading ? <SkeletonRows n={4} />
              : items.length === 0 ? (
                <Empty main="还没有监控器"
                  why="监控器 = 查询条件 + 一组评估器 + 间隔：例如每 15 分钟对 status:error 的链路跑 pii_leak 与 latency"
                  action={<button className="btn btn-primary" disabled={missing}
                    title={missing ? '监控器接口还没就绪' : '新建一个定时评估'}
                    onClick={() => { setForm(emptyForm); setFormErr(''); setDlg(true); }}>+ 新建监控器</button>} />
              ) : (
                <Table<AMonitor>
                  dense
                  cols={[
                    { key: 'name', label: '名称', render: m => <span className="mono">{m.name}</span> },
                    { key: 'every_minutes', label: '间隔', render: m => `每 ${nf(Number(m.every_minutes ?? 0))} 分钟` },
                    { key: 'query', label: '查询', render: m => <span className="mono dim">{m.query || '全部链路'}</span> },
                    { key: 'evaluators', label: '评估器', render: m => (
                      <span title={(m.evaluators ?? []).join(', ') || '未配置'}>
                        {(m.evaluators ?? []).length} 个
                      </span>
                    ) },
                    { key: 'enabled', label: '状态', render: m => (m.enabled ? <Pill state="ok">启用</Pill> : <Pill state="plain">停用</Pill>) },
                    { key: 'last_run_ms', label: '上次运行', render: m => (m.last_run_ms ? <span className="mono">{ts(m.last_run_ms)}</span> : <span className="dim">从未</span>) },
                    { key: 'last_result', label: '上次结果', render: m => {
                      const r = resultText(runs[m.id] ?? m.last_result);
                      const msgs = (runs[m.id]?.messages ?? []).join(' · ');
                      return r.text === '—' ? <span className="dim">—</span> : <span title={msgs || undefined}><Pill state={r.tone}>{r.text}</Pill></span>;
                    } },
                  ]}
                  rows={items}
                  rowActions={m => (<>
                    <button className="btn btn-ghost" style={{ height: 22 }} disabled={busy === m.id}
                      title={m.enabled ? '停用后不再定时评估' : '启用后按间隔定时评估'}
                      onClick={() => setEnabled(m, !m.enabled)}>{m.enabled ? '停用' : '启用'}</button>
                    <button className="btn btn-ghost" style={{ height: 22 }} disabled={busy === m.id}
                      title="立刻对当前窗口跑一次（不影响定时计划）" onClick={() => runNow(m)}>{busy === m.id ? '…' : '立即运行'}</button>
                    <button className="btn btn-ghost" style={{ height: 22 }} disabled={busy === m.id}
                      title="删除这个监控器" onClick={() => remove(m)}>删除</button>
                  </>)}
                />
              )}
        </Card>
      </div>

      {dlg && (
        <Modal title="新建监控器" onClose={() => setDlg(false)} footer={<>
          <button className="btn" onClick={() => setDlg(false)}>取消</button>
          <button className="btn btn-primary" disabled={saving} title={saving ? '正在保存' : '保存并开始定时评估'} onClick={save}>
            {saving ? '保存中…' : '保存'}
          </button>
        </>}>
          <Field label="名称" hint="同一个查询下区分用途">
            <input className="input" value={form.name} placeholder="错误链路 · PII 与延迟" onChange={e => setForm({ ...form, name: e.target.value })} />
          </Field>
          <Field label="查询 DSL" hint="留空 = 全部链路；语法与链路页搜索一致">
            <input className="input mono" value={form.query} placeholder="status:error service:cs-agent" onChange={e => setForm({ ...form, query: e.target.value })} />
          </Field>
          <div className="grid2">
            <Field label="间隔（分钟）" hint="5~1440；定时触发由外部 cron 调 /run">
              <input className="input" value={form.every_minutes} onChange={e => setForm({ ...form, every_minutes: e.target.value })} />
            </Field>
            <Field label="启用">
              <label className="row" style={{ gap: 8, fontSize: 13, height: 34 }}>
                <input type="checkbox" checked={form.enabled} onChange={e => setForm({ ...form, enabled: e.target.checked })} />
                <span>{form.enabled ? '保存后立即生效' : '先存为停用'}</span>
              </label>
            </Field>
          </div>
          <Field label="评估器" hint={evs.length ? `已选 ${form.evaluators.length} / ${evs.length}` : '评估器列表不可用（/api/v1/evaluator-configs）'}>
            {evs.length === 0 ? (
              <div className="dim" style={{ fontSize: 12 }}>拿不到评估器列表，无法配置；可先在「评估」页确认评估器已就绪。</div>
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
                    <span className="dim">{e.kind === 'llm' ? '模型 judge' : '规则'}{e.enabled ? '' : ' · 停用中'}</span>
                  </label>
                ))}
              </div>
            )}
          </Field>
          {formErr && <div className="field-error">{formErr}</div>}
        </Modal>
      )}

      <div style={{ padding: '0 16px 12px' }}>
        <NextSteps items={[
          ['看链路评分结果', () => nav('/quality?tab=scores')],
          ['配置告警规则（指标型）', () => nav('/alerts')],
        ]} />
      </div>
    </PageWrap>
  );
}
