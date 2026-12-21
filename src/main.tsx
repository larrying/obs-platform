import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createHashRouter, Navigate, RouterProvider } from 'react-router-dom';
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
import Apps from './pages/apps';
import AiEntities from './pages/ai-entities';
import ServicePage from './pages/service';
import TracePage from './pages/trace';
import Sessions from './pages/sessions';
import SessionPage from './pages/session';
import Traces from './pages/traces';
import TraceFunnel from './pages/traces-funnel';
import Logs from './pages/logs';
import InfraDetail from './pages/infra-detail';
import MetricsExplorer from './pages/metrics-explorer';
import ScoreAnalytics from './pages/score-analytics';
import ModelsPage from './pages/models';
import Problems from './pages/problems';
import Alerts from './pages/alerts';
import ScoreConfigs from './pages/score-configs';
import Quality from './pages/quality';
import Cost from './pages/cost';
import StoragePage from './pages/storage';
import Access from './pages/access';
import AISettings from './pages/aisettings';
import Topology from './pages/topology';
import Slo from './pages/slo';
import ExperimentPage from './pages/experiment';
import ProblemPage from './pages/problem';
import Compare from './pages/compare';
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
      { path: 'apps', element: <Apps /> },
      { path: 'llm/apps', element: <AiEntities /> },
      { path: 'llm/agents', element: <AiEntities /> },
      { path: 'automations', element: <Automations /> },
      { path: 'apps/:name', element: <ServicePage /> },
      { path: 'trace/:id', element: <TracePage /> },
      { path: 'sessions', element: <Sessions /> },
      { path: 'sessions/:id', element: <SessionPage /> },
      { path: 'traces', element: <Traces /> },
      // Trace Funnel（对齐 SigNoz）：多步漏斗，跳失率与转化率
      { path: 'traces/funnel', element: <TraceFunnel /> },
      // LLM 链路已合并进「链路」：同一页面 + filter=kind:llm 预设（保留旧深链可用）
      { path: 'llm/traces', element: <LlmTracesRedirect /> },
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
      { path: 'problems', element: <Problems /> },
      { path: 'problems/compare', element: <Compare /> },
      { path: 'problems/:id', element: <ProblemPage /> },
      { path: 'alerts', element: <Alerts /> },
      { path: 'monitors', element: <Monitors /> },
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
      { path: 'topology', element: <Topology /> },
      { path: 'slo', element: <Slo /> },
      { path: '*', element: <Todo name="页面不存在" /> },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode><RouterProvider router={router} /></StrictMode>,
);


/**
 * 旧入口 /llm/traces → 统一链路页 + LLM 预设过滤。
 * 保留 from/to/win 等其它参数，只补上 filter=kind:llm（已有 filter 则以已有为准）。
 */
function LlmTracesRedirect() {
  const hash = location.hash || '#/';
  // location.hash 自带前导 '#'，直接拿来当 to 会变成 "#/traces…" → 出现双 hash
  const [rawPath, qs] = hash.split('?');
  const path = rawPath.replace(/^#/, '');
  const q = new URLSearchParams(qs || '');
  const filter = q.get('filter') || 'kind:llm';
  q.set('filter', filter);
  return <Navigate to={`${path.replace('/llm/traces', '/traces')}?${q.toString()}`} replace />;
}
