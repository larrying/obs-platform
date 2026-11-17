import { errText, useUrlState } from '../hooks';
import { useEffect, useState } from 'react';
import { agentApi, type AAlert, type AAlertRule, type AChannel, type ADelivery, type ASilence } from '../data/agentApi';
import { useNavigate } from 'react-router-dom';
import { Card, Chart, Empty, ErrorState, Field, Input, Modal, nf, PageWrap, Pill, Select, SeverityPill, SkeletonRows, StatusPill, Table, TabRow, TimeRange, TitleRow, toast, ts } from '../ui';



export default function Alerts() {
  const nav = useNavigate();
  const [winObj, setWinObj] = useUrlState({ win: '24h' });
  const win = winObj.win;
  const setWin = (v: string) => setWinObj({ win: v });
  const [rows, setRows] = useState<AAlert[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<string>(() => new URLSearchParams(location.hash.split('?')[1] ?? '').get('tab') || 'alerts');
  // 导航里的「告警投递」直接落到对应 tab
  useEffect(() => {
    const t = new URLSearchParams(location.hash.split('?')[1] ?? '').get('tab');
    if (t) setTab(t);
  }, []);
  const [rules, setRules] = useState<AAlertRule[]>([]);
  const [silences, setSilences] = useState<ASilence[]>([]);
  const [channels, setChannels] = useState<AChannel[]>([]);
  const [wh, setWh] = useState<{ enabled: boolean; url: string; secret_set: boolean } | null>(null);
  const [whEdit, setWhEdit] = useState(false);
  const [whForm, setWhForm] = useState({ enabled: true, url: '', secret: '' });
  const [deliveries, setDeliveries] = useState<ADelivery[]>([]);
  const [dlg, setDlg] = useState<'' | 'rule' | 'silence' | 'channel'>('');
  const [form, setForm] = useState({ name: '', metric: 'error_rate', op: '>', threshold: '10', windowMin: '5', severity: 'warning', matchKey: 'service', matchValue: '', comment: '', chName: '', chType: 'webhook', chUrl: '' });
  // 规则表单的“范围 / 持续时长 / 通知渠道”：生产规则缺了这三个就没法用
  const [ruleForm, setRuleForm] = useState({ scopeKey: '', scopeValue: '', forS: '60', channels: [] as string[], groupBy: '', noData: 'nodata' });
  const [sim, setSim] = useState<{ points: { ts_ms: number; value: number; breach: boolean; alerting: boolean }[]; threshold: number; transitions: number; would_notify: number; no_data_minutes: number } | null>(null);
  const [editId, setEditId] = useState('');
  const [editEnabled, setEditEnabled] = useState(true);
  const [editScope, setEditScope] = useState<Record<string, string>>({});
  const [err, setErr] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<'all' | 'open' | 'ack' | 'closed'>(
    (new URLSearchParams(location.hash.split('?')[1] ?? '').get('status') as 'all' | 'open' | 'ack' | 'closed') || 'all');
  useEffect(() => {
    const next = new URLSearchParams(location.hash.split('?')[1] ?? '');
    if (statusFilter === 'all') next.delete('status'); else next.set('status', statusFilter);
    const qs = next.toString();
    if (location.hash.split('?')[1] !== qs) {
      history.replaceState(null, '', location.pathname + location.search + location.hash.split('?')[0] + (qs ? '?' + qs : ''));
    }
  }, [statusFilter]);
  const [sel, setSel] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true; setLoading(true);
    Promise.all([agentApi.alerts(win), agentApi.alertRules(), agentApi.silences(), agentApi.channels()])
      .then(([a, r, si, ch]) => {
        if (!alive) return;
        setRows(a.alerts ?? []); setRules(r.rules ?? []); setSilences(si.silences ?? []); setChannels(ch.channels ?? []);
        setErr('');
      })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => alive && setLoading(false));
    agentApi.webhook().then(x => { if (alive) setWh(x.webhook); }).catch(() => {});
    agentApi.deliveries().then(x => { if (alive) setDeliveries(x.deliveries ?? []); }).catch(() => {});
    return () => { alive = false; };
  }, [win]);
  return (
    <PageWrap>
      <TitleRow title="监控器" actions={<span className="dim" style={{ fontSize: 12 }}>{rows.filter(a => a.status === 'open').length} 个活跃</span>} />
      <div className="queryrow"><TimeRange value={win} onChange={setWin} /></div>
      <div className="viewsbar">
        <button className="btn" onClick={() => { setErr(''); setEditId(''); setDlg('rule'); }}>+ 新建规则</button>
        <button className="btn" onClick={async () => {
          try {
            const res = await fetch('/api/v1/alerts/eval?anchor=latest', { method: 'POST' });
            if (!res.ok) throw new Error(await res.text());
            const j = await res.json();
            toast('已按最新数据评估（' + new Date(j.at).toLocaleTimeString('zh-CN', { hour12: false }) + '）');
            setRows((await agentApi.alerts(win)).alerts ?? []);
          } catch (e) { toast('失败：' + String(e)); }
        }}>立即评估</button>
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11 }}>规则保存在本平台；抑制/升级/值班由内部告警平台负责</span>
      </div>
      <TabRow tabs={[['alerts', '告警记录', rows.length], ['rules', '规则', rules.length], ['channels', '告警投递']]} value={tab} onChange={setTab} />
      <div className="viewsbar">
        {([['all', '全部'], ['open', '活跃'], ['ack', '已确认'], ['closed', '已关闭']] as const).map(([k, l]) => {
          const n = k === 'all' ? rows.length : rows.filter(r => r.status === k).length;
          return (
            <button key={k} className={'btn' + (statusFilter === k ? ' btn-primary' : ' btn-ghost')} style={{ height: 26 }}
              onClick={() => setStatusFilter(k)}>{l} {n}</button>
          );
        })}
        <span className="spacer" />
        {sel.size > 0 && <>
          <span className="dim" style={{ fontSize: 12 }}>已选 {sel.size}</span>
          <button className="btn" disabled={busy} onClick={async () => {
            setBusy(true);
            try {
              for (const id of sel) await agentApi.alertAction(id, 'ack');
              toast(`已确认 ${sel.size} 条`); setRows((await agentApi.alerts(win)).alerts ?? []); setSel(new Set());
            } finally { setBusy(false); }
          }}>批量确认</button>
          <button className="btn" disabled={busy} onClick={async () => {
            setBusy(true);
            try {
              for (const id of sel) await agentApi.alertAction(id, 'close');
              toast(`已关闭 ${sel.size} 条`); setRows((await agentApi.alerts(win)).alerts ?? []); setSel(new Set());
            } finally { setBusy(false); }
          }}>批量关闭</button>
        </>}
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {tab === 'rules' && (
          <Card title="告警规则" sub="阈值与窗口由规则引擎计算">
            <Table<AAlertRule> dense cols={[
              { key: 'name', label: '规则' },
              { key: 'metric', label: '指标', render: r => <span className="mono">{r.metric}</span> },
              { key: 'comparator', label: '条件', render: r => `${r.comparator} ${nf(r.threshold)}` },
              { key: 'window_s', label: '窗口', right: true, render: r => `${Math.round(r.window_s / 60)} 分钟` },
              { key: 'for_s', label: '持续', right: true, render: r => (r.for_s ? `${r.for_s}s` : '立即') },
              { key: 'scope', label: '范围', render: r => {
                const kv = Object.entries(r.scope ?? {});
                return kv.length ? <span className="mono">{kv.map(([k, v]) => `${k}=${v}`).join(',')}</span> : <span className="dim">全部</span>;
              } },
              { key: 'group_by', label: '分组', render: r => (r.group_by ? <span className="mono">{r.group_by}</span> : <span className="dim">—</span>) },
              { key: 'no_data', label: '无数据', render: r => <span className="dim">{({'': '显示无数据', nodata: '显示无数据', nodata_notify: '无数据并通知', ok: '视为正常', zero: '按 0 计算'} as Record<string, string>)[r.no_data ?? ''] ?? '显示无数据'}</span> },
              { key: 'channels', label: '通知', render: r => {
                const ids = r.channels ?? [];
                if (!ids.length) return <span className="dim">仅记录</span>;
                return <span className="row" style={{ gap: 4 }}>{ids.map(id => <Pill key={id} state="plain">{channels.find(c => c.id === id)?.name ?? id}</Pill>)}</span>;
              } },
              { key: 'severity', label: '级别', render: r => <SeverityPill severity={r.severity} /> },
              { key: 'enabled', label: '状态', render: r => <Pill state={r.enabled ? 'ok' : 'nodata'}>{r.enabled ? '启用' : '停用'}</Pill> },
            ]} rows={rules}
              rowActions={r => <>
                <button onClick={() => {
                  // 编辑 = 把规则回填进表单，提交时带 id 覆盖
                  setForm({
                    ...form, name: r.name, metric: r.metric, op: r.comparator, threshold: String(r.threshold),
                    windowMin: String(Math.round(r.window_s / 60)), severity: r.severity,
                  });
                  const kv = Object.entries(r.scope ?? {})[0];
                  setRuleForm({ scopeKey: kv?.[0] ?? '', scopeValue: kv?.[1] ?? '', forS: String(r.for_s ?? 0),
                    channels: r.channels ?? [], groupBy: r.group_by ?? '', noData: r.no_data || 'nodata' });
                  setEditScope(r.scope ?? {});
                  setEditEnabled(r.enabled);
                  setEditId(r.id);
                  setSim(null);
                  agentApi.simulateRule(r.id, 6).then(setSim).catch(() => setSim(null));
                  setDlg('rule');
                }}>编辑</button>
                <button onClick={async () => {
                  const res = await fetch('/api/v1/alert-rules/' + r.id, { method: 'DELETE' });
                  if (!res.ok) { toast('删除失败'); return; }
                  toast('已删除'); setRules((await agentApi.alertRules()).rules ?? []);
                }}>删除</button>
              </>} />
          </Card>
        )}
        {tab === 'silences' && (
          <Card title="静默" sub="抑制窗口内的重复通知">
            {silences.length === 0 ? <Empty main="没有静默规则" why="点上方「+ 新建静默」按匹配条件静默一小时" /> : (
              <Table<ASilence> dense cols={[
                { key: 'id', label: 'ID', render: r => <span className="mono">{String(r.id).slice(0, 16)}</span> },
                { key: 'matchers', label: '匹配范围', render: r => <span className="mono">{Object.entries(r.matchers ?? {}).map(([k, v]) => `${k}=${v}`).join(', ') || '（全部）'}</span> },
                { key: 'comment', label: '原因' },
                { key: 'end_ms', label: '截止', render: r => (r.end_ms ? ts(r.end_ms) : '—') },
              ]} rows={silences}
                rowActions={r => <button onClick={async () => {
                  const res = await fetch('/api/v1/silences/' + r.id, { method: 'DELETE' });
                  if (!res.ok) { toast('取消失败'); return; }
                  toast('已取消静默'); setSilences((await agentApi.silences()).silences ?? []);
                }}>取消</button>} />
            )}
          </Card>
        )}
        {tab === 'channels' && (
          <>
            <Card title="内部告警平台" sub="Obs 只产出事件；分组、升级、值班、通知由公司告警平台负责"
              right={<div className="row" style={{ gap: 6 }}>
                <button className="btn btn-ghost" disabled={!wh?.enabled} onClick={async () => {
                  try { await agentApi.testWebhook(); toast('已发送测试事件'); setDeliveries((await agentApi.deliveries()).deliveries ?? []); }
                  catch (e) { toast('测试失败：' + String((e as Error).message)); }
                }}>发送测试</button>
                <button className="btn" onClick={() => setWhEdit(true)}>编辑</button>
              </div>}>
              <div className="row" style={{ gap: 18, fontSize: 12.5, flexWrap: 'wrap' }}>
                <span>状态 <Pill state={wh?.enabled ? 'ok' : 'plain'}>{wh?.enabled ? '已启用' : '未配置'}</Pill></span>
                <span>端点 <span className="mono">{wh?.url || '—'}</span></span>
                <span>签名 <Pill state={wh?.secret_set ? 'ok' : 'plain'}>{wh?.secret_set ? 'HMAC-SHA256' : '无'}</Pill></span>
              </div>
              <div className="dim" style={{ fontSize: 11.5, marginTop: 6, lineHeight: 1.7 }}>
                事件类型：firing / updated / resolved / nodata / test；每条带 <span className="mono">fingerprint</span>（规则+分组）与 <span className="mono">event_id</span> 幂等键；
                失败按 1s→4s→16s 重试，全部失败会记在下方投递记录里，可手工重发。
              </div>
            </Card>
            <div style={{ height: 10 }} />
            <Card title="投递记录" sub="最近 100 次投递（含重试与失败原因）"
              right={<button className="btn btn-ghost" onClick={async () => setDeliveries((await agentApi.deliveries()).deliveries ?? [])}>刷新</button>}>
              {deliveries.length === 0 ? <Empty main="还没有投递记录" why="触发一次规则或点「发送测试」后会出现" /> : (
                <Table<ADelivery> dense
                  rowTone={r => (r.code >= 200 && r.code < 300 ? 'ok' : 'bad')}
                  cols={[
                    { key: 'ts_ms', label: '时间', render: r => <span className="mono">{new Date(r.ts_ms).toLocaleTimeString('zh-CN', { hour12: false })}</span> },
                    { key: 'event', label: '事件', render: r => <Pill state="plain">{r.event}</Pill> },
                    { key: 'fingerprint', label: 'fingerprint', render: r => <span className="mono clamp1" style={{ maxWidth: 260 }}>{r.fingerprint || '—'}</span> },
                    { key: 'attempt', label: '次数', right: true },
                    { key: 'code', label: 'HTTP', right: true, render: r => (r.code ? String(r.code) : '—') },
                    { key: 'error', label: '错误', render: r => (r.error ? <span style={{ color: 'var(--bad)' }}>{r.error}</span> : '—') },
                  ]}
                  rows={deliveries}
                  rowActions={r => <button onClick={async () => {
                    try { await agentApi.resendDelivery(r.id); toast('已重发'); setDeliveries((await agentApi.deliveries()).deliveries ?? []); }
                    catch (e) { toast('重发失败：' + String((e as Error).message)); }
                  }}>重发</button>} />
              )}
            </Card>
          </>
        )}
        {tab === 'alerts' && (
        <Card title="告警记录" sub="规则引擎计算 · 按开始时间倒序">
          {err ? <ErrorState msg={err} onRetry={() => { setErr(''); setWin(win); }} /> : loading ? <SkeletonRows n={6} /> : rows.length === 0 ? <Empty main="没有告警" why="当前窗口内未触发规则" /> : (
            <Table<AAlert>
              rowTone={r => (r.status === 'open' ? 'bad' : undefined)}
              cols={[
                { key: 'severity', label: '级别', render: r => <Pill state={r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : 'nodata'}>{(r.severity ?? '').toUpperCase()}</Pill> },
                { key: 'rule_name', label: '规则' },
                { key: 'group', label: '分组', render: r => (r.group ? <span className="mono">{r.group}</span> : <span className="dim">—</span>) },
                { key: 'message', label: '详情' },
                { key: 'started_ms', label: '开始', render: r => (r.started_ms ? new Date(r.started_ms).toLocaleTimeString('zh-CN', { hour12: false }) : '—') },
                { key: 'status', label: '状态', render: r => <StatusPill status={r.status} /> },
              ]}
              rows={rows.filter(r => statusFilter === 'all' || r.status === statusFilter)}
              onRow={r => nav('/alerts/' + r.id)}
              rowActions={r => (<>
                {r.status !== 'ack' && r.status !== 'closed' && <button onClick={async () => { await agentApi.alertAction(r.id, 'ack'); toast('已确认'); setRows(await agentApi.alerts(win).then(x => x.alerts ?? [])); }}>确认</button>}
                {r.status !== 'closed' && <button onClick={async () => { await agentApi.alertAction(r.id, 'close'); toast('已关闭'); setRows(await agentApi.alerts(win).then(x => x.alerts ?? [])); }}>关闭</button>}
              </>)}
            />
          )}
        </Card>
        )}
      </div>

      {dlg === 'rule' && (
        <Modal title={editId ? '编辑告警规则' : '新建告警规则'} onClose={() => { setDlg(''); setEditId(''); }} footer={<>
          <button className="btn" onClick={() => { setDlg(''); setEditId(''); }}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            if (!form.name.trim()) { setErr('请填写规则名称'); return; }
            const th = Number(form.threshold);
            if (!isFinite(th) || th <= 0) { setErr('阈值必须是正数'); return; }
            try {
              const res = await fetch('/api/v1/alert-rules', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  ...(editId ? { id: editId } : {}),
                  name: form.name.trim(), metric: form.metric, comparator: form.op, threshold: th,
                  window_s: Number(form.windowMin) * 60, for_s: Number(ruleForm.forS) || 0,
                  severity: form.severity, enabled: editId ? editEnabled : true,
                  // 编辑时合并原有 scope（表单只暴露一个键，其余键不能丢）
                  scope: {
                    ...(editId ? editScope : {}),
                    ...(ruleForm.scopeKey ? (ruleForm.scopeValue.trim() ? { [ruleForm.scopeKey]: ruleForm.scopeValue.trim() } : {}) : {}),
                  },
                  channels: ruleForm.channels,
                  group_by: ruleForm.groupBy,
                  no_data: ruleForm.noData,
                }) });
              if (!res.ok) throw new Error(await res.text());
              toast(editId ? '规则已更新' : '规则已创建'); setRules((await agentApi.alertRules()).rules ?? []); setDlg(''); setEditId(''); setSim(null);
              setRuleForm({ scopeKey: '', scopeValue: '', forS: '60', channels: [], groupBy: '', noData: 'nodata' });
            } catch (e) { setErr(String(e)); }
          }}>创建</button>
        </>}>
          <Field label="规则名称"><Input value={form.name} onChange={v => setForm({ ...form, name: v })} placeholder="如：错误率过高" /></Field>
          <div className="grid2">
            <Field label="指标"><Select value={form.metric} onChange={v => setForm({ ...form, metric: v })} options={[['error_rate', '错误率 %'], ['p95_latency', 'P95 延迟 ms'], ['cost', '成本 USD'], ['requests', '请求数'], ['tool_error_rate', '工具失败率 %']]} /></Field>
            <Field label="条件"><Select value={form.op} onChange={v => setForm({ ...form, op: v })} options={[['>', '大于'], ['<', '小于']]} /></Field>
          </div>
          <div className="grid2">
            <Field label="阈值"><Input value={form.threshold} onChange={v => setForm({ ...form, threshold: v })} placeholder="10" /></Field>
            <Field label="窗口" hint="分钟"><Input value={form.windowMin} onChange={v => setForm({ ...form, windowMin: v })} placeholder="5" /></Field>
          </div>
          <div className="grid2">
            <Field label="级别"><Select value={form.severity} onChange={v => setForm({ ...form, severity: v })} options={[['warning', '警告'], ['critical', '严重'], ['info', '提示']]} /></Field>
            <Field label="持续时长" hint="秒，0 = 立即触发"><Input value={ruleForm.forS} onChange={v => setRuleForm({ ...ruleForm, forS: v })} placeholder="60" /></Field>
          </div>
          <div className="grid2">
            <Field label="范围维度" hint="留空 = 全部">
              <Select value={ruleForm.scopeKey} onChange={v => setRuleForm({ ...ruleForm, scopeKey: v })}
                options={[['', '全部范围'], ['service', '服务'], ['model', '模型'], ['tool', '工具'], ['agent', 'Agent']]} />
            </Field>
            <Field label="范围取值"><Input value={ruleForm.scopeValue} onChange={v => setRuleForm({ ...ruleForm, scopeValue: v })} placeholder={ruleForm.scopeKey ? `如：${ruleForm.scopeKey === 'service' ? 'cs-agent' : ruleForm.scopeKey === 'model' ? 'gpt-4o' : 'create_invoice'}` : '先选维度'} /></Field>
          </div>
          <div className="grid2">
            <Field label="多告警分组" hint="按该维度每个取值单独告警">
              <Select value={ruleForm.groupBy} onChange={v => setRuleForm({ ...ruleForm, groupBy: v })}
                options={[['', '不分组'], ['service', 'service'], ['model', 'model'], ['tool', 'tool'], ['agent', 'agent']]} />
            </Field>
            <Field label="无数据时" hint="窗口内没有数据怎么处理">
              <Select value={ruleForm.noData} onChange={v => setRuleForm({ ...ruleForm, noData: v })}
                options={[['nodata', '显示无数据'], ['nodata_notify', '显示无数据并通知'], ['ok', '视为正常'], ['zero', '按 0 计算']]} />
            </Field>
          </div>
          <Field label="通知渠道" hint={channels.length ? '不选则只记录不通知' : '先去「通知渠道」新建'}>
            <div className="chk-list">
              {channels.length === 0 && <span className="dim" style={{ fontSize: 12 }}>暂无渠道</span>}
              {channels.map(ch => (
                <label key={ch.id} className="chk">
                  <input type="checkbox" checked={ruleForm.channels.includes(ch.id)}
                    onChange={e => setRuleForm(f => ({ ...f, channels: e.target.checked ? [...f.channels, ch.id] : f.channels.filter(x => x !== ch.id) }))} />
                  {ch.name} <span className="dim">({ch.type})</span>
                </label>
              ))}
            </div>
          </Field>
          {editId && (
            <div className="sim-box">
              <div className="row" style={{ gap: 8, marginBottom: 6 }}>
                <b style={{ fontSize: 12.5 }}>评估预览</b>
                <span className="dim" style={{ fontSize: 11 }}>近 6 小时回放，不会真的发通知</span>
                <span className="spacer" />
                {sim && <span className="dim" style={{ fontSize: 11 }}>
                  会告警 {sim.transitions} 次 · 无数据 {sim.no_data_minutes} 分钟
                </span>}
              </div>
              {sim && sim.points.length > 1 ? (
                <Chart height={140} series={[
                  { name: '指标值', points: sim.points.map(p => ({ ts: p.ts_ms, value: p.value })) },
                  { name: '阈值', points: sim.points.map(p => ({ ts: p.ts_ms, value: sim.threshold })), dashed: true },
                ] as never} />
              ) : <div className="dim" style={{ fontSize: 11.5 }}>保存后可用历史回放预览</div>}
            </div>
          )}
          {editId && Object.keys(editScope).length > 1 && (
            <div className="dim" style={{ fontSize: 11.5, marginTop: 4 }}>
              该规则原有 {Object.keys(editScope).length} 个范围条件（{Object.entries(editScope).map(([k, v]) => `${k}=${v}`).join('、')}），保存时会保留未改动的键。
            </div>
          )}
          <div className="rule-preview">
            <div className="rule-preview-label">触发文案预览</div>
            <div className="rule-preview-body">
              <b>{form.name || '规则名'}</b> · {`${ruleForm.scopeKey && ruleForm.scopeValue ? `${ruleForm.scopeKey}=${ruleForm.scopeValue} ` : ''}${form.metric} ${form.op}${form.threshold || '—'}（${form.windowMin || '5'} 分钟窗口${Number(ruleForm.forS) > 0 ? `，持续 ${ruleForm.forS}s` : ''}）`}
              <span className="dim"> → 通知 {ruleForm.channels.length ? ruleForm.channels.map(id => channels.find(c => c.id === id)?.name ?? id).join('、') : '（未绑定，仅记录）'}</span>
            </div>
          </div>
          {err && <div className="field-error">{err}</div>}
        </Modal>
      )}

      {whEdit && (
        <Modal title="内部告警平台 webhook" onClose={() => setWhEdit(false)} footer={<>
          <button className="btn" onClick={() => setWhEdit(false)}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            try {
              await agentApi.setWebhook({ enabled: whForm.enabled, url: whForm.url, secret: whForm.secret });
              setWh((await agentApi.webhook()).webhook);
              setWhEdit(false); toast('已保存');
            } catch (e) { toast('保存失败：' + String((e as Error).message)); }
          }}>保存</button>
        </>}>
          <Field label="启用"><Select value={whForm.enabled ? '1' : '0'} onChange={v => setWhForm(f => ({ ...f, enabled: v === '1' }))} options={[['1', '启用'], ['0', '停用']]} /></Field>
          <Field label="Endpoint" hint="内部平台的告警接收地址"><Input value={whForm.url} onChange={v => setWhForm(f => ({ ...f, url: v }))} placeholder="https://alert.internal/api/obs/events" /></Field>
          <Field label="HMAC 密钥" hint="留空表示不签名；接收方用 X-Obs-Signature 校验"><Input value={whForm.secret} onChange={v => setWhForm(f => ({ ...f, secret: v }))} placeholder="shared-secret" /></Field>
        </Modal>
      )}

      {dlg === 'channel' && (
        <Modal title="新建通知渠道" onClose={() => setDlg('')} footer={<>
          <button className="btn" onClick={() => { setDlg(''); setEditId(''); }}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            if (!form.chName.trim() || !form.chUrl.trim()) { setErr('名称与地址必填'); return; }
            try {
              await agentApi.createChannel(form.chName.trim(), form.chType, { url: form.chUrl.trim() });
              toast('渠道已创建'); setChannels((await agentApi.channels()).channels ?? []); setDlg('');
            } catch (e) { setErr(String(e)); }
          }}>创建</button>
        </>}>
          <Field label="名称"><Input value={form.chName} onChange={v => setForm({ ...form, chName: v })} placeholder="值班群机器人" /></Field>
          <Field label="类型"><Select value={form.chType} onChange={v => setForm({ ...form, chType: v })} options={[['webhook', 'Webhook（通用）'], ['wecom', '企业微信机器人']]} /></Field>
          <Field label="地址" hint="webhook URL 或邮箱"><Input value={form.chUrl} onChange={v => setForm({ ...form, chUrl: v })} placeholder="https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=..." /></Field>
          {err && <div className="field-error">{err}</div>}
        </Modal>
      )}

      {dlg === 'silence' && (
        <Modal title="新建静默" onClose={() => setDlg('')} footer={<>
          <button className="btn" onClick={() => { setDlg(''); setEditId(''); }}>取消</button>
          <button className="btn btn-primary" onClick={async () => {
            if (!form.matchValue.trim()) { setErr('请填写匹配值'); return; }
            try {
              const res = await fetch('/api/v1/silences', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ matchers: { [form.matchKey]: form.matchValue.trim() }, comment: form.comment || '手工静默', end_ms: Date.now() + 3600_000 }) });
              if (!res.ok) throw new Error(await res.text());
              toast('已静默 1 小时'); setSilences((await agentApi.silences()).silences ?? []); setDlg('');
            } catch (e) { setErr(String(e)); }
          }}>静默 1 小时</button>
        </>}>
          <div className="grid2">
            <Field label="匹配字段"><Select value={form.matchKey} onChange={v => setForm({ ...form, matchKey: v })} options={[['service', '服务'], ['agent', 'Agent'], ['env', '环境']]} /></Field>
            <Field label="匹配值"><Input value={form.matchValue} onChange={v => setForm({ ...form, matchValue: v })} placeholder="cs-agent" /></Field>
          </div>
          <Field label="备注" hint="可留空"><Input value={form.comment} onChange={v => setForm({ ...form, comment: v })} placeholder="如：发布窗口" /></Field>
          {err && <div className="field-error">{err}</div>}
        </Modal>
      )}
    </PageWrap>
  );
}
