import { useEffect, useState } from 'react';
import { NavLink, Outlet, useNavigate } from 'react-router-dom';
import { CommandPalette, Modal, type Cmd } from './ui';
import Copilot from './components/Copilot';
import { IcCommand } from './icons';

const GROUPS: { title: string; items: [string, string, string?][] }[] = [
  { title: '观测', items: [['/', '概览'], ['/traces', '链路'], ['/apps', '应用'], ['/sessions', '会话'], ['/patterns', '话题']] },
  { title: '领域', items: [['/logs', '日志'], ['/middleware', '中间件'], ['/db', '数据库'], ['/hosts', '主机']] },
  { title: 'AI', items: [['/agent', 'Agent'], ['/quality', '质量']] },
  { title: '排查', items: [['/problems', '问题'], ['/alerts', '告警'], ['/slo', 'SLO'], ['/topology', '服务地图'], ['/dashboards', '看板']] },
  { title: '平台', items: [['/platform', '平台']] },
];

export default function Shell() {
  const nav = useNavigate();
  const [cmdk, setCmdk] = useState(false);
  const [help, setHelp] = useState(false);

  const cmds: Cmd[] = [
    { group: '页面', label: '概览', hint: '/', run: () => nav('/') },
    { group: '页面', label: '应用', hint: '/apps', run: () => nav('/apps') },
    { group: '页面', label: '链路浏览', hint: '/traces', run: () => nav('/traces') },
    { group: '页面', label: '会话', hint: '/sessions', run: () => nav('/sessions') },
    { group: '页面', label: '话题', hint: '/patterns', run: () => nav('/patterns') },
    { group: '页面', label: '日志', hint: '/logs', run: () => nav('/logs') },
    { group: '页面', label: '中间件', hint: '/middleware', run: () => nav('/middleware') },
    { group: '页面', label: '数据库', hint: '/db', run: () => nav('/db') },
    { group: '页面', label: '主机', hint: '/hosts', run: () => nav('/hosts') },
    { group: '页面', label: 'Agent 可观测', hint: '/agent', run: () => nav('/agent') },
    { group: '页面', label: '问题', hint: '/problems', run: () => nav('/problems') },
    { group: '页面', label: '告警', hint: '/alerts', run: () => nav('/alerts') },
    { group: '页面', label: '质量', hint: '/quality', run: () => nav('/quality') },
    { group: '页面', label: 'SLO', hint: '/slo', run: () => nav('/slo') },
    { group: '页面', label: '服务地图', hint: '/topology', run: () => nav('/topology') },
    { group: '页面', label: '看板', hint: '/dashboards', run: () => nav('/dashboards') },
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
          <a className="btn btn-ghost" href="https://docs.datadoghq.com/" target="_blank" rel="noreferrer">帮助</a>
          <span className="dim" style={{ fontSize: 12, padding: "0 6px" }}>admin</span>
        </div>
      </header>
      <div className="body">
        <aside className="rail">
          {GROUPS.map(g => (
            <div className="rail-group" key={g.title}>
              <h4>{g.title}</h4>
              {g.items.map(([to, label, soon]) => (
                <NavLink key={to} to={to} end={to === '/'} className={({ isActive }) => 'rail-item' + (isActive ? ' on' : '')}>
                  <span>{label}</span>{soon && <span className="soon">{soon}</span>}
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
