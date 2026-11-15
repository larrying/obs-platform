import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { CommandPalette, type Cmd } from './ui';
import { IcCommand } from './icons';
import { ds } from './data';

const GROUPS: { title: string; items: [string, string, string?][] }[] = [
  { title: '观测', items: [['/', '概览'], ['/apps', '应用'], ['/logs', '日志']] },
  { title: '领域', items: [['/middleware', '中间件'], ['/db', '数据库'], ['/hosts', '主机']] },
  { title: 'AI', items: [['/agent', 'Agent', '待迁入']] },
  { title: '分析', items: [['/dashboards', '看板', '待建']] },
  { title: '平台', items: [['/sources', '数据源'], ['/storage', '存储', '待建'], ['/audit', '审计', '待建']] },
];

export default function Shell() {
  const loc = useLocation();
  const nav = useNavigate();
  const [cmdk, setCmdk] = useState(false);

  const cmds: Cmd[] = [
    { group: '页面', label: '概览', hint: '/', run: () => nav('/') },
    { group: '页面', label: '应用（APM 服务列表）', hint: '/apps', run: () => nav('/apps') },
    { group: '页面', label: '日志', hint: '/logs', run: () => nav('/logs') },
    { group: '页面', label: '中间件', hint: '/middleware', run: () => nav('/middleware') },
    { group: '页面', label: '数据库', hint: '/db', run: () => nav('/db') },
    { group: '页面', label: '主机', hint: '/hosts', run: () => nav('/hosts') },
    { group: '页面', label: '数据源', hint: '/sources', run: () => nav('/sources') },
    ...ds.services().map(s => ({ group: '服务', label: s.name, hint: s.source === 'skywalking' ? 'SkyWalking' : 'OTel', run: () => nav('/apps/' + s.name) })),
    ...ds.traces('order-api', 4).map(t => ({ group: '最近链路', label: t.traceId, hint: t.status === 'ok' ? 'ok' : 'error', run: () => nav('/trace/' + t.traceId) })),
  ];

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setCmdk(v => !v); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  return (
    <div className="app">
      <header className="topbar">
        <div className="brand"><i />Obs Platform</div>
        <nav className="topbar-nav">
          <a className={loc.pathname === '/' ? 'on' : ''} href="#/">观测</a>
          <a className={loc.pathname.startsWith('/apps') ? 'on' : ''} href="#/apps">APM</a>
          <a className={loc.pathname.startsWith('/logs') ? 'on' : ''} href="#/logs">日志</a>
          <a className={['/middleware', '/db', '/hosts'].some(p => loc.pathname.startsWith(p)) ? 'on' : ''} href="#/middleware">基础设施</a>
          <a className={loc.pathname.startsWith('/agent') ? 'on' : ''} href="#/agent">AI</a>
        </nav>
        <div className="topbar-right">
          <button className="btn btn-ghost" onClick={() => setCmdk(true)} title="命令面板"><IcCommand size={12} /><span className="kbd" style={{ border: 0 }}>K</span></button>
          <button className="btn btn-ghost">帮助</button>
          <button className="btn btn-ghost">admin</button>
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
    </div>
  );
}
