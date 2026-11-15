import { useEffect, useState } from 'react';
import { agentApi, type AAlert } from '../data/agentApi';
import { Card, Empty, PageWrap, Pill, SkeletonRows, Table, TitleRow } from '../ui';

const STATUS: Record<string, { label: string; state: 'bad' | 'warn' | 'ok' | 'plain' }> = {
  open: { label: '触发中', state: 'bad' },
  ack: { label: '已确认', state: 'warn' },
  closed: { label: '已恢复', state: 'ok' },
};

const W: [string, string][] = [['1h', '过去 1 小时'], ['6h', '过去 6 小时'], ['24h', '过去 24 小时'], ['168h', '过去 7 天']];

export default function Alerts() {
  const [win, setWin] = useState('6h');
  const [rows, setRows] = useState<AAlert[]>([]);
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let alive = true; setLoading(true);
    agentApi.alerts(win).then(r => alive && setRows(r.alerts ?? [])).finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [win]);
  return (
    <PageWrap>
      <TitleRow title="告警" actions={<span className="dim" style={{ fontSize: 12 }}>{rows.filter(a => a.status === 'open').length} 个触发中</span>} />
      <div className="queryrow"><div className="seg">{W.map(([k, l]) => <button key={k} className={k === win ? 'on' : ''} onClick={() => setWin(k)}>{l}</button>)}</div></div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <Card title="告警记录" sub="规则引擎计算 · 按严重度排序">
          {loading ? <SkeletonRows n={6} /> : rows.length === 0 ? <Empty main="没有告警" why="当前窗口内未触发规则" /> : (
            <Table<AAlert>
              rowTone={r => (r.status === 'open' ? 'bad' : undefined)}
              cols={[
                { key: 'severity', label: '级别', render: r => <Pill state={r.severity === 'critical' ? 'bad' : r.severity === 'warning' ? 'warn' : 'nodata'}>{(r.severity ?? '').toUpperCase()}</Pill> },
                { key: 'rule_name', label: '规则' },
                { key: 'message', label: '详情' },
                { key: 'started_ms', label: '开始', render: r => (r.started_ms ? new Date(r.started_ms).toLocaleTimeString('zh-CN', { hour12: false }) : '—') },
                { key: 'status', label: '状态', render: r => { const m = STATUS[r.status] ?? { label: r.status, state: 'plain' as const }; return <Pill state={m.state}>{m.label}</Pill>; } },
              ]}
              rows={rows}
            />
          )}
        </Card>
      </div>
    </PageWrap>
  );
}
