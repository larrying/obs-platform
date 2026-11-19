// LLM 链路：统一 TraceExplorer 的 llm profile（默认 ml_app:*，列含模型/Token/评估）
import TraceExplorer from '../components/TraceExplorer';

export default function LLMTraces() {
  return <TraceExplorer profile="llm" />;
}
