// 服务详情（/apm/services/:name）：tab 只放「这个服务的分析视图」，
// 概览 / 操作 / 数据库调用 / 外部调用 —— 与 SigNoz Service Details 同构
// （Overview / Operations / DB Calls / External Calls）。
//
// 日志 / 链路 / LLM 不做 tab：上游也是跳到 Explorer（日志、链路是独立页面，带过滤条件过去），
// 在这页再嵌一份列表等于把同一份数据做两套 UI。头部右侧给「链路 / 日志 / LLM 服务」三个跳转。
//
// 每个 tab 自己取数、自己给空态，一个接口挂了不会把整页拖成空白。
// ?tab= 是 tab 的唯一真源（useHashTab）：刷新、后退、分享链接都能还原。
import { useEffect } from 'react';
import { useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { useGlobalWin, useHashTab } from '../hooks';
import { PageWrap, Pill, TitleRow } from '../ui';
import { ServiceCallsPanel } from '../components/services/ServiceCallsPanel';
import { ServiceOperationsPanel } from '../components/services/ServiceOperationsPanel';
import { ServiceOverviewPanel } from '../components/services/ServiceOverviewPanel';
import { ServiceTabs } from '../components/services/ServiceTabs';
import { serviceDetailPath, serviceListPath, traceListPath, ensureLlmTraceFilter, type SurfaceProfile } from '../lib/surfaceRoutes';

const TABS: [string, string][] = [
  ['overview', '概览'],
  ['operations', '操作'],
  ['db', '数据库调用'],
  ['external', '外部调用'],
];

// 旧深链 ?tab=logs|traces|llm 仍然可用：直接带去服务过滤条件跳到对应页面
const LEGACY_TAB_HREF: Record<string, (name: string) => string> = {
  logs: name => '/logs?filter=' + encodeURIComponent(`service='${name}'`),
  traces: name => '/apm/traces?panel=table&filter=' + encodeURIComponent(`service:${name}`),
  llm: name => '/llm/apps?service=' + encodeURIComponent(name),
};

export default function ServicePage({ profile = 'apm' }: { profile?: SurfaceProfile } = {}) {
  const { name = '' } = useParams();
  const nav = useNavigate();
  const [sp] = useSearchParams();
  // 只用于两件事：详情页归到 AI 可观测还是 APM（shell 读同一个参数），以及 LLM 链路深链
  const type = profile === 'llm' ? 'llm' : sp.get('type') === 'standard' ? 'standard' : '';
  const [win] = useGlobalWin('6h');
  const [rawTab, setTab] = useHashTab('overview');
  // 未知的 ?tab=（改过名的旧链接）落到概览，而不是渲染出一片空白
  const legacyTab = LEGACY_TAB_HREF[rawTab] ? rawTab : '';
  const tab = TABS.some(([k]) => k === rawTab) ? rawTab : 'overview';
  // goTab 兼容旧调用（子面板里「看最近链路」/「改看链路」）：目标是 explorer 就跳过去
  const traceLink = profile === 'llm'
    ? `${traceListPath('llm')}?panel=table&filter=${encodeURIComponent(ensureLlmTraceFilter(`service:${name}`))}`
    : `${traceListPath('apm')}?panel=table&filter=${encodeURIComponent(`service:${name}`)}`;
  const legacyHref = (t: string): string => {
    if (t === 'traces') return traceLink;
    if (t === 'llm') return '/llm/apps?service=' + encodeURIComponent(name);
    return LEGACY_TAB_HREF[t]?.(name) ?? '';
  };
  const goTab = (t: string) => {
    const to = legacyHref(t);
    if (to) nav(to, { replace: true });
    else setTab(t);
  };
  useEffect(() => {
    if (legacyTab) nav(legacyHref(legacyTab), { replace: true });
  }, [legacyTab, name, nav, profile]);

  return (
    <PageWrap>
      <TitleRow
        title={<span className="row" style={{ gap: 8 }}>{name}
          {type && <Pill state="plain">{type === 'llm' ? 'LLM 服务' : '标准服务'}</Pill>}
        </span>}
        crumb={<button className="btn btn-ghost" onClick={() => nav(serviceListPath(profile))}>{profile === 'llm' ? '应用与智能体 ›' : '服务 ›'}</button>}
        actions={<>
          {/* 原始数据不在这页再嵌一遍：带服务过滤条件跳到对应 Explorer（SigNoz 同做法） */}
          <button className="btn" data-testid="svc-goto-traces"
            onClick={() => nav(traceLink)}>链路<span className="nx-ar">→</span></button>
          <button className="btn" data-testid="svc-goto-logs"
            onClick={() => nav('/logs?filter=' + encodeURIComponent(`service='${name}'`))}>日志<span className="nx-ar">→</span></button>
          {profile === 'llm' ? (
            <button className="btn" title="切到 APM 服务视角" data-testid="svc-goto-apm"
              onClick={() => nav(serviceDetailPath('apm', name))}>APM 服务<span className="nx-ar">→</span></button>
          ) : (
            <button className="btn" title="这个服务上报的 LLM 调用与智能体" data-testid="svc-goto-llm"
              onClick={() => nav('/llm/apps?service=' + encodeURIComponent(name))}>LLM 服务<span className="nx-ar">→</span></button>
          )}
          <button className="btn" onClick={() => nav(serviceListPath(profile))}>返回列表</button>
        </>}
      />
      <ServiceTabs tabs={TABS} value={tab} onChange={setTab} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        {tab === 'overview' && <ServiceOverviewPanel name={name} win={win} goTab={goTab} profile={profile} />}
        {tab === 'external' && <ServiceCallsPanel name={name} win={win} kind="external" profile={profile} />}
        {tab === 'db' && <ServiceCallsPanel name={name} win={win} kind="db" profile={profile} />}
        {tab === 'operations' && <ServiceOperationsPanel name={name} win={win} profile={profile} />}
      </div>
    </PageWrap>
  );
}
