// ============================================================================
// Agent 领域包 —— 预留插槽（M4 迁入 agentobs）
//
// 现在只是占位：路由存在、导航存在、页面明确写「未迁入」，不假装有数据。
// 迁入时把 agentobs 的 6 个视图按下面的清单逐个替换掉，其余页面不受影响。
//
// 迁入清单（agentobs → 本项目）
//   agentobs 现有              本项目位置                    处理方式
//   ─────────────────────────────────────────────────────────────────────
//   /overview (Agent 概览)     pages/agent/overview.tsx      重写（用本项目组件）
//   /sessions, /session/:id    pages/agent/sessions.tsx      重写
//   /traces, /trace/:id        pages/trace.tsx（复用！）      复用 + gen_ai 着色
//   /evals                     pages/agent/evals.tsx         重写，后端直连
//   /prompts                   pages/agent/prompts.tsx       重写
//   /patterns, /problems       pages/problems.tsx（共用）     提升为平台通用问题页
//   /cost, /platform, /audit   平台组（M5）                   并入平台组
//   internal/ingest (OTLP)     server/ingest/                直接搬（最值钱的资产）
//   internal/store/sqlite      server/store/                 搬，schema 加 source='agentobs'
//   internal/alert, analyzer   server/alert, server/analyzer  直接搬（平台通用）
//   internal/ai (Copilot)      server/ai/                    搬（tool 框架是通用资产）
//   command: cmd/sim           tools/sim/                    搬（演示数据生成器）
// ============================================================================
import { Card, PageWrap, TitleRow } from '../../ui';

const ITEMS: [string, string, string][] = [
  ['Agent 概览', '调用量 / 成本 / 错误率 / P95 / Top agent', 'agentobs /overview'],
  ['Agent 列表与版本', '按 agent + version 拆分，manifest diff（指令/工具/模型）', 'agentobs 无，需新做'],
  ['会话列表 / 会话详情', '多轮时间轴、每轮 IO、工具调用', 'agentobs /sessions'],
  ['Agent 瀑布', 'llm / tool / retrieval 着色 + token 标注', 'agentobs /trace/:id（复用）'],
  ['评测 / Prompt / 实验', '评估器、LLM-judge、数据集、Prompt 版本 diff', 'agentobs /evals /prompts'],
  ['成本与 insight', '模型/团队/租户分摊 + 成本类洞察', 'agentobs /cost + 6 条规则'],
];

export default function AgentPlaceholder() {
  return (
    <PageWrap>
      <TitleRow title="Agent 可观测" crumb="AI / Agent" actions={<span className="soon">待迁入 · M4</span>} />
      <div className="pad" style={{ paddingBottom: 0 }}>
        <p className="lead">
          这块功能已经在 <code>agentobs</code> 里跑通了，按计划在 M4 迁进来。现在先把路由、导航、数据身份（<code>source=agentobs</code>）留好，迁入时不动其他页面。
        </p>
      </div>
      <Card title="迁入范围" sub="每一项都指回 agentobs 的现有实现，迁一个划掉一个">
        <ul className="mig-list">
          {ITEMS.map(([t, d, from]) => (
            <li key={t}>
              <div><strong>{t}</strong><span className="dim"> · {d}</span></div>
              <code>{from}</code>
            </li>
          ))}
        </ul>
      </Card>
    </PageWrap>
  );
}
