// 链路页只有一个实现：src/components/traces/ApmTraceExplorer（对齐 SigNoz 的四视图 + 统一查询）。
//
// 历史上这里还有一份独立的 LLM 实现（900 行），导致同一份 traces 数据被两套 UI 渲染。
// 合并方式：LLM 视图 = 同一个页面的 `filter=kind:llm` 预设（默认多出 模型/Token/成本 列 +
// 「LLM 视图」芯片），入口仍保留在 AI 可观测里，但不再有第二套实现。
import ApmTraceExplorer from './traces/ApmTraceExplorer';
import type { SurfaceProfile } from '../lib/surfaceRoutes';

export default function TraceExplorer({ profile = 'apm' }: { profile?: SurfaceProfile }) {
  return <ApmTraceExplorer profile={profile} />;
}
