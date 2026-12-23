import { useLocation, useNavigate } from 'react-router-dom';
import TraceExplorer from '../components/TraceExplorer';
import ApmFunnelsPage from './apm-funnels';

function ApmTracesTabs() {
  const loc = useLocation();
  const nav = useNavigate();
  const funnel = loc.pathname.startsWith('/apm/traces/funnels');
  return (
    <div className="tabs" role="tablist" aria-label="链路视图" style={{ padding: '8px 16px 0' }} data-testid="apm-traces-tabs">
      <button type="button" role="tab" aria-selected={!funnel} className={'tab' + (!funnel ? ' on' : '')}
        onClick={() => nav('/apm/traces')} data-testid="apm-traces-tab-explorer">探索</button>
      <button type="button" role="tab" aria-selected={funnel} className={'tab' + (funnel ? ' on' : '')}
        onClick={() => nav('/apm/traces/funnels')} data-testid="apm-traces-tab-funnels">漏斗</button>
    </div>
  );
}

export function ApmTracesShell({ children }: { children: React.ReactNode }) {
  return (
    <div data-testid="apm-traces-page">
      <ApmTracesTabs />
      {children}
    </div>
  );
}

export default function ApmTracesPage() {
  const loc = useLocation();
  const funnel = loc.pathname.startsWith('/apm/traces/funnels');
  return <ApmTracesShell>{funnel ? <ApmFunnelsPage /> : <TraceExplorer profile="apm" />}</ApmTracesShell>;
}
