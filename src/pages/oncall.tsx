// 值班：Datadog On-Call 的最小等价物（周历 + 升级策略）
import { useState } from 'react';
import { Card, Kpi, PageWrap, Pill, Table, TimeRange, TitleRow, toast } from '../ui';

const DAYS = ['周一', '周二', '周三', '周四', '周五', '周六', '周日'];
const TEAMS = [
  { team: 'Agent 平台', primary: 'alice', secondary: 'bob', escalation: '15 分钟未响应 → 值班经理' },
  { team: '客服 Agent', primary: 'carol', secondary: 'dave', escalation: '30 分钟未响应 → Agent 平台' },
  { team: '模型与评估', primary: 'erin', secondary: 'frank', escalation: '1 小时未响应 → 算法负责人' },
];

export default function OnCall() {
  const [win, setWin] = useState('7d');
  const [tab, setTab] = useState<'schedule' | 'escalation'>('schedule');
  return (
    <PageWrap>
      <TitleRow title="值班" actions={<>
        <button className="btn" onClick={() => toast('示例：编辑排班')}>编辑排班</button>
        <Pill state="plain">示例数据</Pill>
      </>} />
      <div className="queryrow">
        <div className="seg">
          <button className={tab === 'schedule' ? 'on' : ''} onClick={() => setTab('schedule')}>排班</button>
          <button className={tab === 'escalation' ? 'on' : ''} onClick={() => setTab('escalation')}>升级策略</button>
        </div>
        <TimeRange value={win} onChange={setWin} />
        <span className="spacer" />
        <span className="dim" style={{ fontSize: 11.5 }}>当前值班：alice（Agent 平台）、carol（客服 Agent）</span>
      </div>
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="kpis" style={{ marginBottom: 10 }}>
          <Kpi label="团队" value={String(TEAMS.length)} actions={false} />
          <Kpi label="本周覆盖" value="100%" foot="所有时段都有人" actions={false} />
          <Kpi label="平均响应" value="6m20s" foot="近 30 天" actions={false} />
          <Kpi label="升级次数" value="3" tone="warn" foot="近 7 天" actions={false} />
        </div>

        {tab === 'schedule' ? (
          <Card title="本周排班" sub="主值班 / 备值班">
            <table className="tbl dense">
              <thead><tr><th>团队</th>{DAYS.map(d => <th key={d}>{d}</th>)}</tr></thead>
              <tbody>
                {TEAMS.map(t => (
                  <tr key={t.team}>
                    <td>{t.team}</td>
                    {DAYS.map((d, i) => (
                      <td key={d} className="mono" style={{ fontSize: 11.5 }}>
                        {i % 2 === 0 ? t.primary : t.secondary}
                        <div className="dim" style={{ fontSize: 10 }}>{i % 2 === 0 ? '主' : '备'}</div>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        ) : (
          <Card title="升级策略" sub="未响应时按顺序通知">
            <Table<typeof TEAMS[number]> dense
              cols={[
                { key: 'team', label: '团队' },
                { key: 'primary', label: '主值班', render: r => <span className="mono">@{r.primary}</span> },
                { key: 'secondary', label: '备值班', render: r => <span className="mono">@{r.secondary}</span> },
                { key: 'escalation', label: '升级' },
              ]}
              rows={TEAMS} />
          </Card>
        )}
      </div>
    </PageWrap>
  );
}
