// 「语义流水线」三步条：属性映射 → 话题规则 → 话题聚类。
//
// 这三页各自的职责不一样，但菜单上是平级三项，第一次看到的人很难知道它们的先后关系，
// 常常出现「改了属性映射，话题聚类没变」或「在话题聚类页找不到在哪儿改归类规则」。
// 所以在三页顶部固定放同一条三步说明：当前步高亮，其它步可点过去。
import { Link, useLocation } from 'react-router-dom';

const STEPS: { key: string; to: string; title: string; desc: string }[] = [
  {
    key: 'mapping',
    to: '/attr-mapping',
    title: '1 属性映射',
    desc: '把各家埋点字段（llm.model / gen_ai.request.model…）归一到平台的 model / tokens / cost',
  },
  {
    key: 'rules',
    to: '/llm/topic-rules',
    title: '2 话题规则',
    desc: '用关键词把每轮对话归到「话题 / 子话题」，同时配 PII 正则先脱敏',
  },
  {
    key: 'topics',
    to: '/patterns',
    title: '3 话题聚类',
    desc: '只读的结果视图：按话题看数量、成本、错误，点进去看具体链路',
  },
];

export function SemanticFlow({ current }: { current: 'mapping' | 'rules' | 'topics' }) {
  const { pathname } = useLocation();
  return (
    <div className="sem-flow" data-testid="sem-flow">
      {STEPS.map((s, i) => {
        const on = s.key === current;
        return (
          <div key={s.key} className={'sem-step' + (on ? ' on' : '')} data-testid={`sem-step-${s.key}`}>
            <span className="sem-step-h">
              {on ? (
                <span className="sem-step-t">{s.title}</span>
              ) : (
                <Link to={s.to} className="sem-step-t sem-link" title={`去${s.title}`}>{s.title}</Link>
              )}
              {i < STEPS.length - 1 ? <span className="sem-arrow" aria-hidden>→</span> : null}
            </span>
            <span className="sem-step-d">{s.desc}</span>
          </div>
        );
      })}
      <span className="sem-cur" data-testid="sem-current">{pathname}</span>
    </div>
  );
}
