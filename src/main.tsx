import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createHashRouter, RouterProvider } from 'react-router-dom';
import './styles.css';
import Shell from './shell';
import Overview from './pages/overview';
import Apps from './pages/apps';
import ServicePage from './pages/service';
import TracePage from './pages/trace';
import AgentPage from './pages/agent';

// 先建但还没做的页面统一走占位，避免死链（也避免假装有数据）
function Todo({ name }: { name: string }) {
  return (
    <div className="page">
      <div className="page-header"><div className="ph-title"><h1>{name}</h1></div></div>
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
      { path: 'agent', element: <AgentPage /> },
      { path: '*', element: <Todo name="页面不存在" /> },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode><RouterProvider router={router} /></StrictMode>,
);
