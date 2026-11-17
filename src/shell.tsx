import { useEffect, useState } from 'react';
import { agentApi } from './data/agentApi';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { CommandPalette, Modal, type Cmd } from './ui';
import Copilot from './components/Copilot';
import { IcCommand } from './icons';

const GROUPS: { title: string; items: [string, string, string?][] }[] = [
  { title: '概览', items: [['/', '概览']] },
  { title: 'AI 可观测', items: [
    ['/llm/traces', 'LLM 链路'],
    ['/sessions', '会话'],
    ['/patterns', '话题聚类'],
    ['/quality?tab=evals', '评估'],
    ['/quality?tab=prompts', 'Prompt 管理'],
    ['/quality?tab=experiments', '实验'],
    ['/annotations', '标注队列'],
    ['/agent', 'Agent 概览'],
    ['/platform?tab=cost', '成本'],
  ] },
  { title: 'APM', items: [
    ['/traces', '链路'],
    ['/apps', '服务'],
    ['/topology', '服务地图'],
    ['/problems', '错误追踪'],
  ] },
  { title: '日志', items: [['/logs', '日志探索'], ['/logs/patterns', '模式'], ['/logs/pipelines', '管道']] },
  { title: '指标', items: [['/metrics', '指标探索']] },
  { title: '基础设施', items: [['/hosts', '主机'], ['/containers', '容器']] },
  { title: '告警', items: [
    ['/alerts', '监控器'],
    ['/events', '事件'],
    ['/alerts?tab=silences', '静默'],
    ['/alerts?tab=channels', '通知渠道'],
  ] },
  { title: '事件管理', items: [['/slo', 'SLO'], ['/oncall', '值班']] },
  { title: '看板', items: [['/dashboards', '看板']] },
  { title: '管理', items: [
    ['/datasources', '数据源'],
    ['/platform?tab=storage', '存储'],
    ['/platform?tab=keys', '访问与密钥'],
    ['/platform?tab=audit', '审计'],
    ['/usage', '用量'],
  ] },
];

export default function Shell() {
  const nav = useNavigate();
  const [cmdk, setCmdk] = useState(false);
  const [help, setHelp] = useState(false);
  // 角标：每 30s 拉一次“未恢复的问题 / 活跃告警”，让人不用挨页点也知道有事。
  const [badge, setBadge] = useState<{ problems: number; alerts: number }>({ problems: 0, alerts: 0 });
  useEffect(() => {
    let alive = true;
    const tick = () => {
      Promise.all([agentApi.problems('24h'), agentApi.alerts('24h')])
        .then(([p, a]) => {
          if (!alive) return;
          setBadge({
            problems: (p.problems ?? []).filter(x => x.status !== 'closed' && x.status !== 'resolved').length,
            alerts: (a.alerts ?? []).filter(x => x.status === 'open').length,
          });
        })
        .catch(() => {});
    };
    tick();
    const t = setInterval(tick, 30_000);
    return () => { alive = false; clearInterval(t); };
  }, []);

  const cmds: Cmd[] = [
    { group: '页面', label: '概览', hint: '/', run: () => nav('/') },
    { group: '页面', label: 'LLM 链路', hint: '/llm/traces', run: () => nav('/llm/traces') },
    { group: '页面', label: '会话', hint: '/sessions', run: () => nav('/sessions') },
    { group: '页面', label: '话题聚类', hint: '/patterns', run: () => nav('/patterns') },
    { group: '页面', label: '评估', hint: '/quality?tab=evals', run: () => nav('/quality?tab=evals') },
    { group: '页面', label: 'Prompt 管理', hint: '/quality?tab=prompts', run: () => nav('/quality?tab=prompts') },
    { group: '页面', label: '实验', hint: '/quality?tab=experiments', run: () => nav('/quality?tab=experiments') },
    { group: '页面', label: '标注队列', hint: '/annotations', run: () => nav('/annotations') },
    { group: '页面', label: '成本', hint: '/usage', run: () => nav('/usage') },
    { group: '页面', label: '链路', hint: '/traces', run: () => nav('/traces') },
    { group: '页面', label: '服务', hint: '/apps', run: () => nav('/apps') },
    { group: '页面', label: '服务地图', hint: '/topology', run: () => nav('/topology') },
    { group: '页面', label: '错误追踪', hint: '/problems', run: () => nav('/problems') },
    { group: '页面', label: '日志探索', hint: '/logs', run: () => nav('/logs') },
    { group: '页面', label: '日志模式', hint: '/logs/patterns', run: () => nav('/logs/patterns') },
    { group: '页面', label: '日志管道', hint: '/logs/pipelines', run: () => nav('/logs/pipelines') },
    { group: '页面', label: '指标探索', hint: '/metric', run: () => nav('/metric') },
    { group: '页面', label: '主机', hint: '/hosts', run: () => nav('/hosts') },
    { group: '页面', label: '容器', hint: '/containers', run: () => nav('/containers') },
    { group: '页面', label: '监控器', hint: '/alerts', run: () => nav('/alerts') },
    { group: '页面', label: '事件', hint: '/events', run: () => nav('/events') },
    { group: '页面', label: 'SLO', hint: '/slo', run: () => nav('/slo') },
    { group: '页面', label: '值班', hint: '/oncall', run: () => nav('/oncall') },
    { group: '页面', label: '看板', hint: '/dashboards', run: () => nav('/dashboards') },
    { group: '页面', label: '数据源', hint: '/datasources', run: () => nav('/datasources') },
    { group: '页面', label: '平台', hint: '/platform', run: () => nav('/platform') },
  ];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setCmdk(v => !v); }
      if (e.key === '?' && !(e.target as HTMLElement)?.closest('input,textarea,select')) { e.preventDefault(); setHelp(v => !v); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><i />Obs Platform</div>
        <div className="topbar-right">
          <Copilot />
          <button className="btn btn-ghost" onClick={() => setCmdk(true)} title="命令面板"><IcCommand size={12} /><span className="kbd" style={{ border: 0 }}>K</span></button>
          <button className="btn btn-ghost" onClick={() => setHelp(true)}>帮助</button>
          <span className="dim" style={{ fontSize: 12, padding: "0 6px" }}>admin</span>
        </div>
      </header>
      <div className="body">
        <aside className="rail">
          {GROUPS.map(g => (
            <div className="rail-group" key={g.title}>
              <h4>{g.title}</h4>
              {g.items.map(([to, label, soon]) => (
                <NavLink key={to} to={to} end={to === '/'}
                  className={({ isActive }) => {
                    if (!isActive) return 'rail-item';
                    // 同一 path 的多个 tab（评估/Prompt/实验、静默/通知渠道）不能同时高亮
                    const want = to.split('?')[1] ?? '';
                    const have = location.hash.split('?')[1] ?? '';
                    const wantTab = new URLSearchParams(want).get('tab') ?? '';
                    const haveTab = new URLSearchParams(have).get('tab') ?? '';
                    return 'rail-item' + (wantTab === haveTab ? ' on' : '');
                  }}>
                  <span>{label}</span>
                  {to === '/problems' && badge.problems > 0 && <span className="rail-badge">{badge.problems}</span>}
                  {to === '/alerts' && badge.alerts > 0 && <span className="rail-badge bad">{badge.alerts}</span>}
                  {soon && <span className="soon">{soon}</span>}
                </NavLink>
              ))}
            </div>
          ))}
        </aside>
        <main className="content"><Outlet /></main>
      </div>
      {cmdk && <CommandPalette cmds={cmds} onClose={() => setCmdk(false)} />}
      {help && (
        <Modal title="键盘快捷键" onClose={() => setHelp(false)}>
          <dl className="kv" style={{ padding: 0 }}>
            <dt>⌘K / Ctrl+K</dt><dd>命令面板（页面跳转与搜索）</dd>
            <dt>/</dt><dd>聚焦查询框</dd>
            <dt>j / k · ↑ / ↓</dt><dd>在链路列表中上下移动</dd>
            <dt>x</dt><dd>选中/取消当前行</dd>
            <dt>a</dt><dd>全选当前页</dd>
            <dt>Enter</dt><dd>打开当前行链路详情</dd>
            <dt>Esc</dt><dd>取消选择 / 关闭面板</dd>
            <dt>?</dt><dd>打开/关闭本帮助</dd>
          </dl>
        </Modal>
      )}
    </div>
  );
}
