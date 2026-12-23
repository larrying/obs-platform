// 链路：统一入口（APM + AI 共用同一实现）。
// LLM 视图 = `?filter=kind:llm` 预设：默认多出 模型/Token/成本 列，并在标题旁显示「LLM 视图」。
import TraceExplorer from '../components/TraceExplorer';
import type { SurfaceProfile } from '../lib/surfaceRoutes';

export default function Traces({ profile = 'apm' }: { profile?: SurfaceProfile }) {
  return <TraceExplorer profile={profile} />;
}
