// 告警页：本平台只负责「规则 → 事件 → 一条 HMAC webhook」这一段。
// 不自建告警平台 —— 分组、升级、值班、通知、静默、历史回放都在公司内部告警平台，
// 所以页面里不提供本地静默入口、也不做历史回放预览，只留只读说明 + 出口链接（DelegatedNotice）。
//
// 结构：出口说明 → 被接管能力说明条 → 规则 / 告警记录 / 历史 / 告警投递四个 tab。
// 历史 tab（?tab=history）只读回看本地告警：时间范围、severity/status 筛选、点行看时间线。
// 四态齐全：alerts-skeleton / alerts-error / alerts-empty / 正常表格。
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { AlertHistory } from '../components/alerts/AlertHistory';
import { AlertsChannels, type WebhookInfo } from '../components/alerts/AlertsChannels';
import { DelegatedNotice } from '../components/alerts/DelegatedNotice';
import { RuleEditor } from '../components/alerts/RuleEditor';
import { RuleTable, ruleStats } from '../components/alerts/RuleTable';
import { agentApi, type AAlert, type AAlertRule, type AChannel, type ADelivery } from '../data/agentApi';
import { errText, useHashTab, useUrlState } from '../hooks';
import { Card, Empty, ErrorState, Pill, SkeletonRows, StatusPill, Table, TabRow, TitleRow, toast, ts, winLabel } from '../ui';

type StatusFilter = 'all' | 'open' | 'ack' | 'closed' | 'nodata';
const STATUS_TABS: [StatusFilter, string][] = [['all', '全部'], ['open', '活跃'], ['ack', '已确认'], ['closed', '已关闭'], ['nodata', '无数据']];

export default function Alerts() {
  const nav = useNavigate();
  const [winObj] = useUrlState({ win: '24h' });
  const win = winObj.win;
  const winText = winLabel(win);
  const [tab, setTab] = useHashTab('alerts');

  const [rows, setRows] = useState<AAlert[]>([]);
  const [rules, setRules] = useState<AAlertRule[]>([]);
  const [channels, setChannels] = useState<AChannel[]>([]);
  const [wh, setWh] = useState<WebhookInfo | null>(null);
  const [deliveries, setDeliveries] = useState<ADelivery[]>([]);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState('');
  const [tick, setTick] = useState(0);

  // 编辑中 = 'new' 或某条规则（同一个表单，提交时带 id 覆盖）
  const [editing, setEditing] = useState<AAlertRule | 'new' | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  // 状态筛选走 URL（?status=open 可分享）；与 tab 的 ?tab= 互不干扰
  const [statusFilter, setStatusFilter] = useState<StatusFilter>(
    (new URLSearchParams(location.hash.split('?')[1] ?? '').get('status') as StatusFilter) || 'all');
  useEffect(() => {
    const next = new URLSearchParams(location.hash.split('?')[1] ?? '');
    if (statusFilter === 'all') next.delete('status'); else next.set('status', statusFilter);
    const qs = next.toString();
    if (location.hash.split('?')[1] !== qs) {
      history.replaceState(null, '', location.pathname + location.search + location.hash.split('?')[0] + (qs ? '?' + qs : ''));
    }
  }, [statusFilter]);

  // 规则/事件/通道是页面主数据：任一失败都算加载失败（错误块 + 重试），不伪装成空列表
  useEffect(() => {
    let alive = true;
    setLoading(true); setErr('');
    Promise.all([agentApi.alerts(win), agentApi.alertRules(), agentApi.channels()])
      .then(([a, r, c]) => {
        if (!alive) return;
        setRows(a.alerts ?? []); setRules(r.rules ?? []); setChannels(c.channels ?? []);
      })
      .catch(e => { if (alive) setErr(errText(e)); })
      .finally(() => { if (alive) setLoading(false); });
    return () => { alive = false; };
  }, [win, tick]);

  // 出口配置与投递记录只影响「告警投递」tab，失败不拦整页
  const reloadEgress = useCallback(() => {
    agentApi.webhook().then(x => setWh(x.webhook)).catch(() => setWh(null));
    agentApi.deliveries().then(x => setDeliveries(x.deliveries ?? [])).catch(() => setDeliveries([]));
  }, []);
  useEffect(reloadEgress, [reloadEgress, tick]);

  const stats = useMemo(() => ruleStats(rows), [rows]);
  const shown = useMemo(() => rows.filter(r => statusFilter === 'all' || r.status === statusFilter), [rows, statusFilter]);
  const openCount = rows.filter(a => a.status === 'open').length;

  const refreshRows = async () => setRows((await agentApi.alerts(win)).alerts ?? []);

  // 立即评估：按最新数据跑一遍规则引擎，命中就产出事件（并触发 webhook）
  const evalNow = async () => {
    try {
      const res = await fetch('/api/v1/alerts/eval?anchor=latest', { method: 'POST' });
      if (!res.ok) throw new Error(await res.text());
      const j = await res.json();
      toast('已按最新数据评估（' + ts(j.at) + '）');
      await refreshRows();
    } catch (e) { toast('评估失败：' + String((e as Error).message)); }
  };

  const bulkAct = async (action: 'ack' | 'close') => {
    setBusy(true);
    try {
      for (const id of picked) await agentApi.alertAction(id, action);
      toast(`已${action === 'ack' ? '确认' : '关闭'} ${picked.size} 条`);
      await refreshRows();
      setPicked(new Set());
    } catch (e) {
      toast('批量操作失败：' + String((e as Error).message));
    } finally { setBusy(false); }
  };

  const removeRule = async (r: AAlertRule) => {
    const res = await fetch('/api/v1/alert-rules/' + encodeURIComponent(r.id), { method: 'DELETE' });
    if (!res.ok) { toast('删除失败：' + (await res.text())); return; }
    toast('已删除规则「' + r.name + '」');
    setRules((await agentApi.alertRules()).rules ?? []);
  };

  const statusPill = (s: string) => (s === 'nodata' ? <Pill state="nodata">无数据</Pill> : <StatusPill status={s} />);

  return (
    <div className="page" data-testid="alerts-page">
      <TitleRow title="告警规则" actions={<span className="dim" style={{ fontSize: 12 }}>{openCount} 个活跃 · 出口 = 内部告警平台</span>} />

      {/* ① 一句话说清出口：不是我们自建告警平台，只是一条 HMAC webhook */}
      <div className="viewsbar" style={{ height: 'auto', padding: '6px 12px', gap: 8, flexWrap: 'wrap', background: 'var(--bg2)' }}>
        <span style={{ fontSize: 12 }}>
          告警出口：规则命中后向公司内部告警平台推一条 <b>HMAC webhook</b> 事件
          （<span className="mono">X-Obs-Signature</span> / HMAC-SHA256，带 <span className="mono">event_id</span> 幂等键）
        </span>
        <span className="dim" style={{ fontSize: 11.5 }}>本平台不自建告警平台：不做分组、升级、值班、电话通知</span>
      </div>

      {/* ② 被内部平台接管的能力：只读说明 + 出口（替代原来的静默入口与历史回放预览） */}
      <DelegatedNotice />

      <div className="viewsbar">
        <button className="btn" data-testid="alerts-rule-new" onClick={() => setEditing('new')}>+ 新建规则</button>
        <button className="btn" onClick={evalNow} title="按最新数据跑一遍规则引擎，命中就产出事件并推送">立即评估</button>
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11 }}>规则与事件留在本平台；分组/升级/值班/通知由内部告警平台负责</span>
      </div>

      <TabRow tabs={[['alerts', '告警记录', rows.length], ['rules', '规则', rules.length], ['history', '历史'], ['channels', '告警投递']]} value={tab} onChange={setTab} />

      {tab === 'alerts' && (
        <div className="viewsbar">
          <div className="seg">
            {STATUS_TABS.map(([k, label]) => {
              const n = k === 'all' ? rows.length : rows.filter(r => r.status === k).length;
              return <button key={k} className={statusFilter === k ? 'on' : ''} onClick={() => setStatusFilter(k)}>{label} {n}</button>;
            })}
          </div>
          <span className="spacer" />
          {picked.size > 0 && <>
            <span className="dim" style={{ fontSize: 12 }}>已选 {picked.size}</span>
            <button className="btn" disabled={busy} title={busy ? '正在处理，稍后自动刷新' : `把已选的 ${picked.size} 条置为已确认`} onClick={() => bulkAct('ack')}>批量确认</button>
            <button className="btn" disabled={busy} title={busy ? '正在处理，稍后自动刷新' : `把已选的 ${picked.size} 条置为已关闭`} onClick={() => bulkAct('close')}>批量关闭</button>
            <button className="lnk" onClick={() => setPicked(new Set())}>清除选择</button>
          </>}
        </div>
      )}

      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {tab === 'history' ? (
          // 历史是独立接口（/alert-history）：它的四态归自己管，不被规则/通道加载失败连带
          <AlertHistory win={win} />
        ) : err ? (
          <div data-testid="alerts-error">
            <Card title="告警加载失败">
              <ErrorState msg={err} hint="规则、通道与事件接口任一失败都会落到这里；修好后点重试，不会用空列表冒充没有数据" onRetry={() => setTick(t => t + 1)} />
            </Card>
          </div>
        ) : loading ? (
          <div data-testid="alerts-skeleton">
            <Card title={tab === 'rules' ? '告警规则' : tab === 'channels' ? '告警投递' : '告警记录'} sub="加载中">
              <SkeletonRows n={6} />
            </Card>
          </div>
        ) : tab === 'rules' ? (
          <Card title="告警规则" sub={`阈值与窗口由本平台规则引擎计算 · 触发次数/最后触发统计${winText}内的告警事件`}>
            {rules.length === 0 ? (
              <div data-testid="alerts-empty">
                <Empty main="还没有告警规则"
                  why="规则是唯一会产出告警的东西：先建一条阈值规则，命中后事件会同时出现在「告警记录」并推给内部告警平台"
                  action={<div className="row" style={{ gap: 8, justifyContent: 'center' }}>
                    <button className="btn" onClick={() => setEditing('new')}>新建规则</button>
                    <button className="btn btn-ghost" onClick={() => setTab('channels')}>看接入配置</button>
                  </div>} />
              </div>
            ) : (
              <RuleTable rules={rules} stats={stats} channels={channels} winText={winText}
                onEdit={r => setEditing(r)} onDelete={removeRule} />
            )}
          </Card>
        ) : tab === 'channels' ? (
          <AlertsChannels wh={wh} channels={channels} deliveries={deliveries} onReload={reloadEgress} />
        ) : (
          <Card title="告警记录" sub="本平台产出的告警事件 · 按开始时间倒序">
            {rows.length === 0 ? (
              <div data-testid="alerts-empty">
                <Empty main="当前时间窗内没有告警"
                  why="窗口里没触发任何规则；先确认规则已启用、窗口内有数据，再回来看"
                  action={<div className="row" style={{ gap: 8, justifyContent: 'center' }}>
                    <button className="btn" onClick={() => setEditing('new')}>新建规则</button>
                    <button className="btn btn-ghost" onClick={() => setTab('channels')}>看接入配置</button>
                  </div>} />
              </div>
            ) : shown.length === 0 ? (
              <div data-testid="alerts-empty">
                <Empty main={`没有「${STATUS_TABS.find(([k]) => k === statusFilter)?.[1] ?? statusFilter}」状态的告警`}
                  why={`当前窗口共 ${rows.length} 条事件，只是没有命中这个状态筛选`}
                  action={<button className="btn" onClick={() => setStatusFilter('all')}>看全部 {rows.length} 条</button>} />
              </div>
            ) : (
              <Table<AAlert>
                rowTone={r => (r.status === 'open' ? 'bad' : undefined)}
                selectable
                selected={new Set(shown.map((r, i) => (picked.has(r.id) ? i : -1)).filter(i => i >= 0))}
                onSelect={(i, on) => setPicked(prev => {
                  const next = new Set(prev);
                  const id = shown[i]?.id;
                  if (!id) return prev;
                  if (on) next.add(id); else next.delete(id);
                  return next;
                })}
                cols={[
                  { key: 'severity', label: '级别', render: r => <Pill state={r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : 'nodata'}>{(r.severity ?? '').toUpperCase()}</Pill> },
                  { key: 'rule_name', label: '规则' },
                  { key: 'group', label: '分组', render: r => (r.group ? <span className="mono">{r.group}</span> : <span className="dim">—</span>) },
                  { key: 'message', label: '详情' },
                  { key: 'started_ms', label: '开始', render: r => <span className="mono">{r.started_ms ? ts(r.started_ms) : '—'}</span> },
                  { key: 'status', label: '状态', render: r => statusPill(r.status) },
                ]}
                rows={shown}
                onRow={r => nav('/alerts/' + r.id)}
                rowActions={r => (<>
                  {r.status !== 'ack' && r.status !== 'closed' && <button onClick={async () => { await agentApi.alertAction(r.id, 'ack'); toast('已确认'); await refreshRows(); }}>确认</button>}
                  {r.status !== 'closed' && <button onClick={async () => { await agentApi.alertAction(r.id, 'close'); toast('已关闭'); await refreshRows(); }}>关闭</button>}
                </>)}
              />
            )}
          </Card>
        )}
      </div>

      {editing && (
        <RuleEditor rule={editing === 'new' ? null : editing} channels={channels}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            setRules((await agentApi.alertRules()).rules ?? []);
          }} />
      )}
    </div>
  );
}
