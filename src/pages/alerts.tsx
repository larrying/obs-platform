import { useEffect, useState } from 'react';
import { agentApi, type AAlert, type AAlertRule, type ASilence } from '../data/agentApi';
import { Card, Empty, PageWrap, Pill, SkeletonRows, StatusPill, Table, TabRow, TitleRow, nf, toast } from '../ui';


const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

export default function Alerts() {
  const [win, setWin] = useState('24h');
  const [rows, setRows] = useState<AAlert[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState('alerts');
  const [rules, setRules] = useState<AAlertRule[]>([]);
  const [silences, setSilences] = useState<ASilence[]>([]);
  useEffect(() => {
    let alive = true; setLoading(true);
    Promise.all([agentApi.alerts(win), agentApi.alertRules(), agentApi.silences()])
      .then(([a, r, si]) => { if (!alive) return; setRows(a.alerts ?? []); setRules(r.rules ?? []); setSilences(si.silences ?? []); })
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win]);
  return (
    <PageWrap>
      <TitleRow title="告警" actions={<span className="dim" style={{ fontSize: 12 }}>{rows.filter(a => a.status === 'open').length} 个活跃</span>} />
      <div className="queryrow"><div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div></div>
      <div className="viewsbar">
        <button className="btn" onClick={async () => {
          const name = prompt('规则名称', '错误率过高')?.trim();
          if (!name) return;
          const metric = prompt('指标（error_rate / p95_latency / cost / requests / tool_error_rate）', 'error_rate')?.trim() || 'error_rate';
          const th = Number(prompt('阈值（%）', '10') || '10');
          try {
            const res = await fetch('/api/v1/alert-rules', { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ name, metric, comparator: '>', threshold: th, window_s: 300, severity: 'warning', enabled: true }) });
            if (!res.ok) throw new Error(await res.text());
            toast('规则已创建'); setRules((await agentApi.alertRules()).rules ?? []);
          } catch (e) { toast('失败：' + String(e)); }
        }}>+ 新建规则</button>
        <button className="btn" onClick={async () => {
          const m = prompt('静默匹配（如 service:cs-agent）', 'service:cs-agent')?.trim();
          if (!m) return;
          try {
            const [k, v] = m.includes(':') ? m.split(':') : ['service', m];
            const res = await fetch('/api/v1/silences', { method: 'POST', headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ matchers: { [k.trim()]: v.trim() }, comment: '手工静默', end_ms: Date.now() + 3600_000 }) });
            if (!res.ok) throw new Error(await res.text());
            toast('已静默 1 小时（仅匹配 ' + m + '）'); setSilences((await agentApi.silences()).silences ?? []);
          } catch (e) { toast('失败：' + String(e)); }
        }}>+ 新建静默</button>
        <button className="btn" onClick={async () => {
          try { await fetch('/api/v1/alerts/eval', { method: 'POST' }); toast('已按规则评估一次'); setRows((await agentApi.alerts(win)).alerts ?? []); } catch (e) { toast('失败：' + String(e)); }
        }}>立即评估</button>
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11 }}>规则与静默保存在平台内，动作会写审计</span>
      </div>
      <TabRow tabs={[['alerts', '告警记录', rows.length], ['rules', '规则', rules.length], ['silences', '静默', silences.length]]} value={tab} onChange={setTab} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {tab === 'rules' && (
          <Card title="告警规则" sub="阈值与窗口由规则引擎计算">
            <Table<AAlertRule> dense cols={[
              { key: 'name', label: '规则' },
              { key: 'metric', label: '指标', render: r => <span className="mono">{r.metric}</span> },
              { key: 'comparator', label: '条件', render: r => `${r.comparator} ${nf(r.threshold)}` },
              { key: 'window_s', label: '窗口', right: true, render: r => `${Math.round(r.window_s / 60)} 分钟` },
              { key: 'severity', label: '级别', render: r => <Pill state={r.severity === 'critical' ? 'bad' : 'warn'}>{r.severity}</Pill> },
              { key: 'enabled', label: '状态', render: r => <Pill state={r.enabled ? 'ok' : 'nodata'}>{r.enabled ? '启用' : '停用'}</Pill> },
            ]} rows={rules}
              rowActions={r => <button onClick={async () => {
                const res = await fetch('/api/v1/alert-rules/' + r.id, { method: 'DELETE' });
                if (!res.ok) { toast('删除失败'); return; }
                toast('已删除'); setRules((await agentApi.alertRules()).rules ?? []);
              }}>删除</button>} />
          </Card>
        )}
        {tab === 'silences' && (
          <Card title="静默" sub="抑制窗口内的重复通知">
            {silences.length === 0 ? <Empty main="没有静默规则" why="点上方「+ 新建静默」按匹配条件静默一小时" /> : (
              <Table<ASilence> dense cols={[
                { key: 'id', label: 'ID', render: r => <span className="mono">{String(r.id).slice(0, 16)}</span> },
                { key: 'matcher', label: '匹配' },
                { key: 'reason', label: '原因' },
                { key: 'until_ms', label: '截止' },
              ]} rows={silences}
                rowActions={r => <button onClick={async () => {
                  const res = await fetch('/api/v1/silences/' + r.id, { method: 'DELETE' });
                  if (!res.ok) { toast('取消失败'); return; }
                  toast('已取消静默'); setSilences((await agentApi.silences()).silences ?? []);
                }}>取消</button>} />
            )}
          </Card>
        )}
        {tab === 'alerts' && (
        <Card title="告警记录" sub="规则引擎计算 · 按开始时间倒序">
          {loading ? <SkeletonRows n={6} /> : rows.length === 0 ? <Empty main="没有告警" why="当前窗口内未触发规则" /> : (
            <Table<AAlert>
              rowTone={r => (r.status === 'open' ? 'bad' : undefined)}
              cols={[
                { key: 'severity', label: '级别', render: r => <Pill state={r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : 'nodata'}>{(r.severity ?? '').toUpperCase()}</Pill> },
                { key: 'rule_name', label: '规则' },
                { key: 'message', label: '详情' },
                { key: 'started_ms', label: '开始', render: r => (r.started_ms ? new Date(r.started_ms).toLocaleTimeString('zh-CN', { hour12: false }) : '—') },
                { key: 'status', label: '状态', render: r => <StatusPill status={r.status} /> },
              ]}
              rows={rows}
              rowActions={r => (<>
                {r.status !== 'ack' && r.status !== 'closed' && <button onClick={async () => { await agentApi.alertAction(r.id, 'ack'); toast('已确认'); setRows(await agentApi.alerts(win).then(x => x.alerts ?? [])); }}>确认</button>}
                {r.status !== 'closed' && <button onClick={async () => { await agentApi.alertAction(r.id, 'close'); toast('已关闭'); setRows(await agentApi.alerts(win).then(x => x.alerts ?? [])); }}>关闭</button>}
              </>)}
            />
          )}
        </Card>
        )}
      </div>
    </PageWrap>
  );
}
