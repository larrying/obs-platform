import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createHashRouter, RouterProvider } from 'react-router-dom';
import './styles.css';
import Shell from './shell';
import Overview from './pages/overview';
import Apps from './pages/apps';
import ServicePage from './pages/service';
import TracePage from './pages/trace';
import MetricPage from './pages/metric';
import Logs from './pages/logs';
import Sources from './pages/sources';
import AgentPlaceholder from './pages/agent/PLACEHOLDER';

// 先建但还没做的页面统一走占位，避免死链（也避免假装有数据）
function Todo({ name }: { name: string }) {
  return (
    <div className="page">
      <div className="page-header">
        <div className="ph-title"><h1>{name}</h1><span className="soon">待建</span></div>
        <div className="queryrow"><span className="dim" style={{ fontSize: 13 }}>这个模块还没开工，按 M0 → M1 顺序排期。</span></div>
      </div>
    </div>
  );
}

const router = createHashRouter([
  {
    path: '/', element: <Shell />, children: [
      { index: true, element: <Overview /> },
      { path: 'apps', element: <Apps /> },
      { path: 'apps/:name', element: <ServicePage /> },
      { path: 'trace/:id', element: <TracePage /> },
      { path: 'middleware', element: <MetricPage kind="middleware" /> },
      { path: 'db', element: <MetricPage kind="db" /> },
      { path: 'hosts', element: <MetricPage kind="host" /> },
      { path: 'logs', element: <Logs /> },
      { path: 'sources', element: <Sources /> },
      { path: 'agent', element: <AgentPlaceholder /> },
      { path: 'dashboards', element: <Todo name="看板" /> },
      { path: 'storage', element: <Todo name="存储治理" /> },
      { path: 'audit', element: <Todo name="审计" /> },
      { path: '*', element: <Todo name="未找到" /> },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode><RouterProvider router={router} /></StrictMode>,
);
