// 服务详情（/apps/:name）：tab 只放「这个服务的分析视图」，
// 概览 / 指标 / 外部调用 / 数据库调用 / 操作 —— 与 SigNoz Service Details 同构
// （Overview / DB Calls / External Calls + Top Operations；指标是 Overview 里那组 RED/Apdex 图的独立入口）。
//
// 日志 / 链路 / LLM 不做 tab：上游也是跳到 Explorer（日志、链路是独立页面，带过滤条件过去），
// 在这页再嵌一份列表等于把同一份数据做两套 UI。头部右侧给「链路 / 日志 / LLM 应用」三个跳转。
//
// 每个 tab 自己取数、自己给空态，一个接口挂了不会把整页拖成空白。
// ?tab= 是 tab 的唯一真源（useHashTab）：刷新、后退、分享链接都能还原。
import { useEffect } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useGlobalWin, useHashTab } from '../hooks';
import { PageWrap, Pill, TitleRow } from '../ui';
import { ServiceCallsPanel } from '../components/services/ServiceCallsPanel';
import { ServiceMetricsPanel } from '../components/services/ServiceMetricsPanel';
import { ServiceOperationsPanel } from '../components/services/ServiceOperationsPanel';
import { ServiceOverviewPanel } from '../components/services/ServiceOverviewPanel';
import { ServiceTabs } from '../components/services/ServiceTabs';

const TABS: [string, string][] = [
  ['overview', '概览'],
  ['metrics', '指标'],
  ['external', '外部调用'],
  ['db', '数据库调用'],
  ['operations', '操作'],
];

// 旧深链 ?tab=logs|traces|llm 仍然可用：直接带去服务过滤条件跳到对应页面
const LEGACY_TAB_HREF: Record<string, (name: string) => string> = {
  logs: name => '/logs?filter=' + encodeURIComponent(`service='${name}'`),
  traces: name => '/traces?panel=table&filter=' + encodeURIComponent(`service:${name}`),
  llm: name => '/llm/apps?service=' + encodeURIComponent(name),
};

export default function ServicePage() {
  const { name = '' } = useParams();
  const nav = useNavigate();
  const [sp] = useSearchParams();
  // 只用于两件事：详情页归到 AI 可观测还是 APM（shell 读同一个参数），以及 LLM 链路深链
  const type = sp.get('type') === 'llm' ? 'llm' : sp.get('type') === 'standard' ? 'standard' : '';
  const [win] = useGlobalWin('6h');
  const [rawTab, setTab] = useHashTab('overview');
  // 未知的 ?tab=（改过名的旧链接）落到概览，而不是渲染出一片空白
  const legacy = LEGACY_TAB_HREF[rawTab];
  const tab = TABS.some(([k]) => k === rawTab) ? rawTab : 'overview';
  // goTab 兼容旧调用（子面板里「看最近链路」/「改看链路」）：目标是 explorer 就跳过去
  const goTab = (t: string) => {
    const to = LEGACY_TAB_HREF[t];
    if (to) nav(to(name), { replace: true });
    else setTab(t);
  };
  useEffect(() => {
    if (legacy) nav(legacy(name), { replace: true });
  }, [legacy, name, nav]);

  return (
    <PageWrap>
      <TitleRow
        title={<span className="row" style={{ gap: 8 }}>{name}
          {type && <Pill state="plain">{type === 'llm' ? 'LLM 应用' : '标准服务'}</Pill>}
        </span>}
        crumb={<button className="btn btn-ghost" onClick={() => nav('/apps')}>服务 ›</button>}
        actions={<>
          {/* 原始数据不在这页再嵌一遍：带服务过滤条件跳到对应 Explorer（SigNoz 同做法） */}
          <button className="btn" data-testid="svc-goto-traces"
            onClick={() => nav('/traces?panel=table&filter=' + encodeURIComponent(`service:${name}`))}>链路<span className="nx-ar">→</span></button>
          <button className="btn" data-testid="svc-goto-logs"
            onClick={() => nav('/logs?filter=' + encodeURIComponent(`service='${name}'`))}>日志<span className="nx-ar">→</span></button>
          <button className="btn" title="这个服务上报的 LLM 应用（ml_app）" data-testid="svc-goto-llm"
            onClick={() => nav('/llm/apps?service=' + encodeURIComponent(name))}>LLM 应用<span className="nx-ar">→</span></button>
          <button className="btn" onClick={() => nav('/apps')}>返回列表</button>
        </>}
      />
      <ServiceTabs tabs={TABS} value={tab} onChange={setTab} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {tab === 'overview' && <ServiceOverviewPanel name={name} win={win} goTab={goTab} />}
        {tab === 'metrics' && <ServiceMetricsPanel name={name} win={win} goTab={goTab} />}
        {tab === 'external' && <ServiceCallsPanel name={name} win={win} kind="external" />}
        {tab === 'db' && <ServiceCallsPanel name={name} win={win} kind="db" />}
        {tab === 'operations' && <ServiceOperationsPanel name={name} win={win} />}
      </div>
    </PageWrap>
  );
}
