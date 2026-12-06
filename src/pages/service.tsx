// 服务详情（/apps/:name）：六个 tab = 概览 / 指标 / 操作 / 日志 / 链路 / LLM。
//
// 版式取自 SigNoz 的 Service Details（tab 切视图、概览放 RED、操作=Operations）；
// 每个 tab 自己取数、自己给空态，一个接口挂了不会把整页拖成空白。
// ?tab= 是 tab 的唯一真源（useHashTab）：刷新、后退、分享链接都能还原。
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useGlobalWin, useHashTab } from '../hooks';
import { PageWrap, Pill, TabRow, TitleRow } from '../ui';
import { ServiceLlmPanel } from '../components/services/ServiceLlmPanel';
import { ServiceLogsPanel } from '../components/services/ServiceLogsPanel';
import { ServiceMetricsPanel } from '../components/services/ServiceMetricsPanel';
import { ServiceOperationsPanel } from '../components/services/ServiceOperationsPanel';
import { ServiceOverviewPanel } from '../components/services/ServiceOverviewPanel';
import { ServiceTracesPanel } from '../components/services/ServiceTracesPanel';

const TABS: [string, string][] = [
  ['overview', '概览'],
  ['metrics', '指标'],
  ['operations', '操作'],
  ['logs', '日志'],
  ['traces', '链路'],
  ['llm', 'LLM'],
];

export default function ServicePage() {
  const { name = '' } = useParams();
  const nav = useNavigate();
  const [sp] = useSearchParams();
  // 只用于两件事：详情页归到 AI 可观测还是 APM（shell 读同一个参数），以及 LLM 链路深链
  const type = sp.get('type') === 'llm' ? 'llm' : sp.get('type') === 'standard' ? 'standard' : '';
  const [win] = useGlobalWin('6h');
  const [tab, setTab] = useHashTab('overview');
  const goTab = (t: string) => setTab(t);

  return (
    <PageWrap>
      <TitleRow
        title={<span className="row" style={{ gap: 8 }}>{name}
          {type && <Pill state="plain">{type === 'llm' ? 'LLM 应用' : '标准服务'}</Pill>}
        </span>}
        crumb={<button className="btn btn-ghost" onClick={() => nav('/apps')}>服务 ›</button>}
        actions={<>
          <button className="btn" title="这个服务上报的 LLM 应用（ml_app）"
            onClick={() => nav('/llm/apps?service=' + encodeURIComponent(name))}>LLM 应用<span className="nx-ar">→</span></button>
          <button className="btn" onClick={() => nav('/apps')}>返回列表</button>
        </>}
      />
      <TabRow tabs={TABS} value={tab} onChange={setTab} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {tab === 'metrics' && <ServiceMetricsPanel name={name} win={win} goTab={goTab} />}
        {tab === 'operations' && <ServiceOperationsPanel name={name} win={win} />}
        {tab === 'logs' && <ServiceLogsPanel name={name} win={win} goTab={goTab} />}
        {tab === 'traces' && <ServiceTracesPanel name={name} win={win} type={type} />}
        {tab === 'llm' && <ServiceLlmPanel name={name} win={win} />}
        {(tab === 'overview' || !TABS.some(([k]) => k === tab)) && <ServiceOverviewPanel name={name} win={win} goTab={goTab} />}
      </div>
    </PageWrap>
  );
}
