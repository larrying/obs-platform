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
            ]} rows={rules} />
          </Card>
        )}
        {tab === 'silences' && (
          <Card title="静默" sub="抑制窗口内的重复通知">
            {silences.length === 0 ? <Empty main="没有静默规则" why="在告警详情里可创建静默" /> : (
              <Table<ASilence> dense cols={[
                { key: 'id', label: 'ID', render: r => <span className="mono">{String(r.id).slice(0, 16)}</span> },
                { key: 'matcher', label: '匹配' },
                { key: 'reason', label: '原因' },
                { key: 'until_ms', label: '截止' },
              ]} rows={silences} />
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
