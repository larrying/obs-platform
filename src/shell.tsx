import { useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { CommandPalette, type Cmd } from './ui';
import { IcCommand } from './icons';

const GROUPS: { title: string; items: [string, string, string?][] }[] = [
  { title: '观测', items: [['/', '概览'], ['/apps', '应用']] },
  { title: 'AI', items: [['/agent', 'Agent']] },
];

export default function Shell() {
  const loc = useLocation();
  const nav = useNavigate();
  const [cmdk, setCmdk] = useState(false);

  const cmds: Cmd[] = [
    { group: '页面', label: '概览', hint: '/', run: () => nav('/') },
    { group: '页面', label: '应用', hint: '/apps', run: () => nav('/apps') },
    { group: '页面', label: 'Agent 可观测', hint: '/agent', run: () => nav('/agent') },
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
