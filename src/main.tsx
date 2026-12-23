import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createHashRouter, Navigate, RouterProvider, useSearchParams } from 'react-router-dom';
import './styles.css';
import './tw.css';
import './sig.css';
import './styles-dashboards.css';
import './styles-dashboard-studio.css';
import './styles-explore.css';
import './styles-metrics.css';
import './styles-infra-components.css';
import Shell from './shell';
import Overview from './pages/overview';
import ApmServicesPage from './pages/apm-services';
import AiEntities from './pages/ai-entities';
import ServicePage from './pages/service';
import TracePage from './pages/trace';
import Sessions from './pages/sessions';
import SessionPage from './pages/session';
import Traces from './pages/traces';
import ApmTracesPage from './pages/apm-traces';
import ApmFunnelDetailPage from './pages/apm-funnel-detail';
import ApmExceptionsPage from './pages/apm-exceptions';
import ApmExceptionDetailPage from './pages/apm-exception-detail';
import Logs from './pages/logs';
import InfraDetail from './pages/infra-detail';
import MetricsExplorer from './pages/metrics-explorer';
import ScoreAnalytics from './pages/score-analytics';
import ModelsPage from './pages/models';
import Alerts from './pages/alerts';
import ScoreConfigs from './pages/score-configs';
import Quality from './pages/quality';
import Cost from './pages/cost';
import StoragePage from './pages/storage';
import Access from './pages/access';
import AISettings from './pages/aisettings';
import ApmServiceMapPage from './pages/apm-service-map';
import Slo from './pages/slo';
import ExperimentPage from './pages/experiment';
import AlertPage from './pages/alert';
import LLMOnboarding from './pages/llmonboarding';
import Annotations from './pages/annotations';
import DataSources from './pages/datasources';
import Events from './pages/events';
import Containers from './pages/containers';
import Playground from './pages/playground';
import Automations from './pages/automations';
import Monitors from './pages/monitors';
import Dashboards from './pages/dashboards';
import DashboardPage from './pages/dashboard';
import ExplorePage from './pages/explore';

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
      { path: 'overview', element: <Overview /> },
      { index: true, element: <Overview /> },
      { path: 'apm/services', element: <ApmServicesPage /> },
      { path: 'apm/services/:name', element: <ServicePage profile="apm" /> },
      { path: 'apm/traces', element: <ApmTracesPage /> },
      { path: 'apm/traces/funnels', element: <ApmTracesPage /> },
      { path: 'apm/traces/funnels/:funnelId', element: <ApmFunnelDetailPage /> },
      { path: 'apm/traces/:traceId', element: <TracePage profile="apm" /> },
      { path: 'apm/service-map', element: <ApmServiceMapPage /> },
      { path: 'apm/exceptions', element: <ApmExceptionsPage /> },
      { path: 'apm/exceptions/:groupId', element: <ApmExceptionDetailPage /> },
      { path: 'llm/apps', element: <AiEntities /> },
      { path: 'llm/agents', element: <AiEntities /> },
      { path: 'automations', element: <Automations /> },
      { path: 'llm/apps/:name', element: <ServicePage profile="llm" /> },
      { path: 'llm/traces/:id', element: <TracePage profile="llm" /> },
      { path: 'sessions', element: <Sessions /> },
      { path: 'sessions/:id', element: <SessionPage /> },
      { path: 'llm/traces', element: <Traces profile="llm" /> },
      { path: 'llm/onboarding', element: <LLMOnboarding /> },
      { path: 'logs', element: <Logs /> },
      { path: 'annotations', element: <Annotations /> },
      { path: 'datasources', element: <DataSources /> },
      { path: 'events', element: <Events /> },
      { path: 'containers', element: <Containers /> },
      { path: 'containers/:name', element: <Containers /> },
      { path: 'metrics', element: <MetricsExplorer /> },
      { path: 'metrics/:name', element: <MetricsExplorer /> },
      { path: 'metrics/:name/inspect', element: <MetricsExplorer /> },
      { path: 'explore', element: <ExplorePage /> },
      // 评分分析（对齐 Langfuse Score Analytics）：分布 / 相关 / 混淆矩阵
      { path: 'score-analytics', element: <ScoreAnalytics /> },
      // 模型定义（对齐 Langfuse Models）：matchPattern / 阶梯价 / unit
      { path: 'models', element: <ModelsPage /> },
      { path: 'score-configs', element: <ScoreConfigs /> },
      { path: 'hosts', element: <InfraDetail kind="host" /> },
      { path: 'hosts/:name', element: <InfraDetail kind="host" /> },
      { path: 'databases', element: <InfraDetail kind="db" /> },
      { path: 'middleware', element: <InfraDetail kind="middleware" /> },
      { path: 'alerts', element: <Alerts /> },
      { path: 'monitors', element: <MonitorsRoute /> },
      { path: 'llm/monitors', element: <Monitors profile="llm" /> },
      { path: 'alerts/:id', element: <AlertPage /> },
      { path: 'quality', element: <Quality /> },
      { path: 'llm/playground', element: <Playground /> },
      { path: 'experiments/:id', element: <ExperimentPage /> },
      { path: 'cost', element: <Cost /> },
      { path: 'platform/storage', element: <StoragePage /> },
      { path: 'platform/access', element: <Access /> },
      { path: 'platform/dashboards', element: <Dashboards /> },
      { path: 'platform/dashboards/:uid', element: <DashboardPage /> },
      { path: 'settings/ai', element: <AISettings /> },
      { path: 'slo', element: <Slo /> },
      { path: '*', element: <Todo name="页面不存在" /> },
    ],
  },
]);

function MonitorsRoute() {
  const [sp] = useSearchParams();
  if (sp.get('kind') === 'eval_schedule') {
    const next = new URLSearchParams(sp);
    next.delete('kind');
    return <Navigate to={`/llm/monitors${next.toString() ? `?${next.toString()}` : ''}`} replace />;
  }
  // /monitors 是「告警 › 指标监控」的 canonical 路径；旧 ?kind=metric 继续兼容。
  return <Monitors profile="metric" />;
}

createRoot(document.getElementById('root')!).render(
  <StrictMode><RouterProvider router={router} /></StrictMode>,
);
