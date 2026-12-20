import { useLocation, useNavigate } from 'react-router-dom';
import { PageWrap, TitleRow } from '../ui';
import Applications from './applications';
import Agents from './agents';

const TABS: [key: 'apps' | 'agents', label: string, to: string][] = [
  ['apps', '应用', '/llm/apps'],
  ['agents', '智能体', '/llm/agents'],
];

// AI 可观测的两个实体维度收在一个入口下：应用 = 业务应用，智能体 = 真实执行单元。
// /llm/apps 与 /llm/agents 两个深链都保留，只在这里切换页内 Tab，查询参数原样带上。
export default function AiEntities() {
  const loc = useLocation();
  const nav = useNavigate();
  const tab = loc.pathname === '/llm/agents' ? 'agents' : 'apps';
  const switchTo = (to: string) => {
    if (to === loc.pathname) return;
    const qs = loc.search.replace(/^\?/, '');
    nav(qs ? `${to}?${qs}` : to);
  };

  return (
    <PageWrap>
      <TitleRow title="应用与智能体"
        actions={<span className="dim" style={{ fontSize: 12 }}>应用看业务维度 · 智能体看真实执行单元</span>} />
      <div className="tabs" role="tablist" aria-label="应用与智能体视图">
        {TABS.map(([key, label, to]) => (
          <button key={key} id={`ai-entity-tab-${key}`} type="button" role="tab"
            aria-selected={tab === key} aria-controls="ai-entity-panel"
            className={'tab' + (tab === key ? ' on' : '')} onClick={() => switchTo(to)}>
            {label}
          </button>
        ))}
      </div>
      <div id="ai-entity-panel" role="tabpanel" aria-labelledby={`ai-entity-tab-${tab}`} style={{ display: 'contents' }}>
        {tab === 'apps' ? <Applications embedded /> : <Agents embedded />}
      </div>
    </PageWrap>
  );
}
