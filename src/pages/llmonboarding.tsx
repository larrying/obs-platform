// 平台 › AI 接入指南：回答「发什么、发到哪、发完在哪看」。
// 判据是硬的：三个 resource 属性决定数据落到哪个应用/命名空间/环境，
// gen_ai.* 决定模型、token 与成本能不能算出来 —— 少一个就在对应页面看不到东西。
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Card, NextSteps, PageWrap, Table, TitleRow, toast } from '../ui';
import { copyText } from '../lib/clipboard';
import { decodeDisplayText } from '../lib/displayText';

/** 一键复制：失败时也给出可执行的手动复制提示。 */
async function copyCode(text: string, okMsg: string) {
  const ok = await copyText(text);
  toast(ok ? okMsg : '复制失败：浏览器禁止访问剪贴板，请手动选中代码');
}

// 三方言对照表（D3）：内容以 server/internal/ingest/otlp.go 的实际映射为准，
// 每一列写的是「这门方言下平台真的会读的键」；代码里没读的写法一律不列（不臆造）。
interface DialectRow {
  /** 语义维度（中文） */
  attr: string;
  otel: string;
  phoenix: string;
  langfuse: string;
  /** 落到平台哪一列/哪个属性 */
  target: string;
}

// 只在属性名的分隔符后插入零宽断点，避免长键名在中间被拆成难读的碎片。
const brk = (s: string) => s.replace(/([._·/,;()])/g, '$1\u200b');

const DIALECTS: DialectRow[] = [
  { attr: '服务（resource）', otel: 'service.name', phoenix: 'service.name', langfuse: 'service.name', target: 'service' },
  { attr: '应用', otel: 'ml_app · gen_ai.app.name · app.name · ai.app.name', phoenix: '非节点 metadata.app_name / app.id（节点 app_name 是节点标题）', langfuse: '—（无应用字段，回退 service）', target: 'app / app_id' },
  { attr: '应用模式', otel: '—', phoenix: '非节点 metadata.app_mode / app_type / mode（workflow / chatflow / agent / text-generation）', langfuse: '—', target: 'app_mode（不写入 agent_type）' },
  { attr: '命名空间（resource）', otel: 'service.namespace · obs.namespace · sys', phoenix: 'service.namespace', langfuse: 'service.namespace', target: 'namespace' },
  { attr: '环境（resource）', otel: 'deployment.environment.name · deployment.environment', phoenix: 'deployment.environment.name', langfuse: 'langfuse.environment', target: 'env' },
  { attr: 'span 类型', otel: 'gen_ai.operation.name（obs.span_kind 可显式覆盖）', phoenix: 'openinference.span.kind（LLM/TOOL/AGENT/CHAIN/RETRIEVER/EMBEDDING；RERANKER→retriever）', langfuse: 'langfuse.observation.type（generation→llm、tool、agent、chain；span/event→chain，evaluator/guardrail→chain）', target: 'kind' },
  { attr: '模型', otel: 'gen_ai.request.model · gen_ai.response.model', phoenix: 'llm.model_name（embedding.model_name）', langfuse: 'langfuse.observation.model.name', target: 'model' },
  { attr: '供应商', otel: 'gen_ai.provider.name（旧 gen_ai.system）', phoenix: 'llm.provider', langfuse: '—', target: 'gen_ai_system' },
  { attr: '输入 token', otel: 'gen_ai.usage.input_tokens（旧 gen_ai.usage.prompt_tokens）', phoenix: 'llm.token_count.prompt', langfuse: 'langfuse.observation.usage_details → input', target: 'input_tokens' },
  { attr: '输出 token', otel: 'gen_ai.usage.output_tokens（旧 gen_ai.usage.completion_tokens）', phoenix: 'llm.token_count.completion', langfuse: 'langfuse.observation.usage_details → output', target: 'output_tokens' },
  { attr: '总 token', otel: '—', phoenix: 'llm.token_count.total（仅出入都为 0 时整体计入输入）', langfuse: 'usage_details → total（同上口径）', target: 'input_tokens' },
  { attr: '缓存读', otel: 'gen_ai.usage.cache_read.input_tokens（旧 gen_ai.usage.cached_tokens · cache_read.input_tokens）', phoenix: '—', langfuse: '—', target: 'cache_hit' },
  { attr: '缓存写', otel: 'gen_ai.usage.cache_creation.input_tokens（旧 gen_ai.usage.cache_creation_input_tokens · cache_creation.input_tokens；并入输入 token）', phoenix: '—', langfuse: '—', target: 'input_tokens + cache_hit' },
  { attr: '结束原因', otel: 'gen_ai.response.finish_reasons（也认单数 finish_reason）', phoenix: '—', langfuse: '—', target: 'finish_reason' },
  { attr: '工具名', otel: 'gen_ai.tool.name', phoenix: 'tool.name', langfuse: '—', target: 'tool_name' },
  { attr: '输入预览', otel: 'gen_ai.input.messages · gen_ai.prompt.0.content · 旧 gen_ai.prompt', phoenix: 'input.value · llm.input · retrieval.documents 首篇', langfuse: 'langfuse.observation.input', target: 'input_preview' },
  { attr: '输出预览', otel: 'gen_ai.output.messages · gen_ai.completion.0.content · 旧 gen_ai.completion', phoenix: 'output.value · llm.output', langfuse: 'langfuse.observation.output', target: 'output_preview' },
  { attr: '会话', otel: 'gen_ai.conversation.id（旧 session.id · conversation.id · ml_app.session_id）', phoenix: 'session.id', langfuse: 'langfuse.session.id', target: 'session_id' },
  { attr: '用户', otel: 'gen_ai.user.id（旧 user.id · enduser.id · ml_app.user_id）', phoenix: 'user.id', langfuse: 'langfuse.user.id', target: 'user_id' },
  { attr: '智能体', otel: 'gen_ai.agent.name · agent.name · ai.agent.name · openinference.span.agent', phoenix: 'agent_name · gen_ai.agent.name（不认 app_name / app_mode）', langfuse: 'agent.name · gen_ai.agent.name · lc_agent_name', target: 'agent / agent_id' },
  { attr: '智能体类型', otel: 'gen_ai.agent.type · agent.type · agent_type', phoenix: 'agent_type · agent.type · gen_ai.agent.type（非 app_mode）', langfuse: '—（真实 agent 且 kind=agent 时补 agent）', target: 'agent_type（独立于 app_mode）' },
  { attr: '失败标记', otel: 'OTLP status.code=2 · error.type · exception 事件', phoenix: 'OTLP status · exception · Dify metadata level=ERROR/status_message', langfuse: 'langfuse.observation.level=ERROR', target: 'status=error' },
  { attr: 'Prompt 归因', otel: 'gen_ai.prompt.name · gen_ai.prompt.version', phoenix: 'llm.prompt_template.version', langfuse: 'langfuse.prompt.name · langfuse.prompt.version', target: 'prompt_name / prompt_version' },
  { attr: '成本', otel: 'obs.cost_usd · llm.cost', phoenix: '—', langfuse: 'langfuse.observation.cost_details（不采纳，见下）', target: 'cost_usd（按价目表算）' },
  { attr: '标签', otel: '—', phoenix: '—', langfuse: 'langfuse.trace.tags（逗号连接）', target: 'attributes: tags' },
  { attr: '首字延迟', otel: '—', phoenix: '—', langfuse: 'langfuse.observation.completion_start_time − span 开始', target: 'attributes: ttft_ms' },
  { attr: '检索文档', otel: '—', phoenix: 'retrieval.documents（数量 + 首篇摘要）', langfuse: '—', target: 'attributes: retrieval.documents.count' },
];

// 明确不采纳 / 不支持：写出来是为了避免有人按厂商文档配了半天却看不到效果
interface NotAdopted { item: string; why: string }

const NOT_ADOPTED: NotAdopted[] = [
  { item: 'langfuse.observation.cost_details', why: '成本一律按平台价目表（model × tokens）算；SDK 自算值带自己的价目版本，采纳会让同一模型在不同接入方算出不同单价。属性仍原样留在 attributes 里可查。' },
  { item: 'Langfuse project / Phoenix project_name', why: '不作为 namespace：namespace 只来自 resource 的 service.namespace / obs.namespace / sys，或 service→namespace 映射表。' },
  { item: 'gen_ai.request.max_tokens / temperature / top_p · gen_ai.response.id', why: '不加列（加列等于把方言固化成 schema），原样留在 attributes，属性 tab 可查。' },
  { item: 'Phoenix llm.invocation_parameters · llm.prompt_template.template · tool.parameters · input/output.mime_type', why: '同上：留在 attributes，不参与任何指标计算。' },
  { item: 'OTLP logs / metrics 信号', why: '本部署只收 traces：HTTP 返回 501，gRPC 返回 Unimplemented。日志与指标 exporter 请关掉。' },
];

const PY_CODE = `# pip install opentelemetry-sdk opentelemetry-exporter-otlp-proto-http
import os
from opentelemetry import trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

# 这 4 个 resource 属性决定数据落到哪个应用/命名空间/环境（缺一个就会进「未归属」）
resource = Resource.create({
    "service.name": "my-llm-service",
    "ml_app": "order-assistant",              # → AI 可观测 › 应用与智能体
    "service.namespace": "S支付平台",          # → 顶栏「命名空间」
    "deployment.environment.name": "prod",    # → 环境字段 env
})
provider = TracerProvider(resource=resource)
provider.add_span_processor(BatchSpanProcessor(
    OTLPSpanExporter(endpoint="http://<平台地址>:14320/v1/traces")))
trace.set_tracer_provider(provider)

tracer = trace.get_tracer("my-llm-service")
with tracer.start_as_current_span("chat gpt-4o-mini") as span:
    span.set_attribute("gen_ai.provider.name", "openai")
    span.set_attribute("gen_ai.request.model", "gpt-4o-mini")
    resp = client.chat.completions.create(model="gpt-4o-mini", messages=[...])
    # token 必须自己塞：SDK 不会替你写 gen_ai.usage.*，没有它成本算不出来
    span.set_attribute("gen_ai.usage.input_tokens", resp.usage.prompt_tokens)
    span.set_attribute("gen_ai.usage.output_tokens", resp.usage.completion_tokens)
`;

const JAVA_CODE = `# 1) 启动参数（-javaagent 方式，不改代码）
java \\
  -javaagent:/opt/otel/opentelemetry-javaagent.jar \\
  -Dotel.service.name=my-llm-service \\
  -Dotel.resource.attributes=ml_app=order-assistant,service.namespace=S支付平台,deployment.environment.name=prod \\
  -Dotel.exporter.otlp.protocol=http/protobuf \\
  -Dotel.exporter.otlp.endpoint=http://<平台地址>:14320 \\
  -Dotel.traces.exporter=otlp \\
  -jar app.jar

// 2) 模型、token 这些业务属性 agent 猜不出来，取到当前 span 手动补
Span span = Span.current();
span.setAttribute("gen_ai.provider.name", "openai");
span.setAttribute("gen_ai.request.model", model);
span.setAttribute("gen_ai.usage.input_tokens", usage.promptTokens());
span.setAttribute("gen_ai.usage.output_tokens", usage.completionTokens());
`;

const GO_CODE = `import (
    "context"
    "go.opentelemetry.io/otel"
    "go.opentelemetry.io/otel/attribute"
    "go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp"
    "go.opentelemetry.io/otel/sdk/resource"
    sdktrace "go.opentelemetry.io/otel/sdk/trace"
    semconv "go.opentelemetry.io/otel/semconv/v1.26.0"
)

ctx := context.Background()
res, _ := resource.New(ctx, resource.WithAttributes(
    semconv.ServiceName("my-llm-service"),
    attribute.String("ml_app", "order-assistant"),            // → 应用与智能体
    semconv.ServiceNamespace("S支付平台"),                     // → 顶栏「命名空间」
    semconv.DeploymentEnvironmentName("prod"),                // → 环境字段 env
))
exp, _ := otlptracehttp.New(ctx,
    otlptracehttp.WithEndpoint("<平台地址>:14320"),
    otlptracehttp.WithInsecure(), // 内网明文；走 TLS 时去掉这行
)
tp := sdktrace.NewTracerProvider(sdktrace.WithBatcher(exp), sdktrace.WithResource(res))
otel.SetTracerProvider(tp)
defer tp.Shutdown(ctx)

// 包住一次模型调用：模型与 token 由这些标准属性带出来
ctx, span := tp.Tracer("my-llm-service").Start(ctx, "chat gpt-4o-mini")
defer span.End()
span.SetAttributes(
    attribute.String("gen_ai.provider.name", "openai"),
    attribute.String("gen_ai.request.model", "gpt-4o-mini"),
    attribute.Int("gen_ai.usage.input_tokens", resp.Usage.PromptTokens),
    attribute.Int("gen_ai.usage.output_tokens", resp.Usage.CompletionTokens),
)
`;

// traceId 32 位、spanId 16 位十六进制，长度不对会被 OTLP 解码器直接拒掉
const CURL_CODE = `curl -sS -X POST http://<平台地址>:14320/v1/traces \\
  -H 'Content-Type: application/json' \\
  -d '{
    "resourceSpans": [{
      "resource": {"attributes": [
        {"key": "service.name", "value": {"stringValue": "my-llm-service"}},
        {"key": "ml_app", "value": {"stringValue": "order-assistant"}},
        {"key": "service.namespace", "value": {"stringValue": "S支付平台"}},
        {"key": "deployment.environment.name", "value": {"stringValue": "prod"}}
      ]},
      "scopeSpans": [{
        "scope": {"name": "manual-test"},
        "spans": [{
          "traceId": "5b8efff798038103d269b633813fc60c",
          "spanId": "eee19b7ec3c1b174",
          "name": "chat gpt-4o-mini",
          "kind": 3,
          "startTimeUnixNano": "1727000000000000000",
          "endTimeUnixNano": "1727000001200000000",
          "attributes": [
            {"key": "gen_ai.provider.name", "value": {"stringValue": "openai"}},
            {"key": "gen_ai.request.model", "value": {"stringValue": "gpt-4o-mini"}},
            {"key": "gen_ai.usage.input_tokens", "value": {"intValue": "128"}},
            {"key": "gen_ai.usage.output_tokens", "value": {"intValue": "64"}}
          ],
          "status": {"code": 1}
        }]
      }]
    }]
  }'

# 发完自查（链路写入是异步的，等 1 秒再查）
curl -s "http://<平台地址>:18700/api/v1/traces?from=15m" | head -c 400
`;

function CodeBlock({ name, note, code }: { name: string; note?: string; code: string }) {
  return (
    <div className="codeblock">
      <div className="codeblock-head">
        <span className="cb-name">{name}</span>
        {note && <span className="dim">{note}</span>}
        <span className="spacer" />
        <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => { void copyCode(code, `已复制 ${name}`); }}>复制</button>
      </div>
      <pre>{code}</pre>
    </div>
  );
}

// 干跑样本：一条 LLM span + 一条 tool span，覆盖「模型/token/会话/预览/类型推导」与敏感字段截断
const DRYRUN_SAMPLE = `{
  "resourceSpans": [{
    "resource": {"attributes": [
      {"key": "service.name", "value": {"stringValue": "order-agent"}},
      {"key": "ml_app", "value": {"stringValue": "order-assistant"}},
      {"key": "service.namespace", "value": {"stringValue": "S支付平台"}},
      {"key": "deployment.environment.name", "value": {"stringValue": "prod"}}
    ]},
    "scopeSpans": [{"spans": [
      {
        "traceId": "0af7651916cd43dd8448eb211c80319c",
        "spanId": "b7ad6b7169203331",
        "name": "chat gpt-4o-mini",
        "kind": 3,
        "startTimeUnixNano": "1793800000000000000",
        "endTimeUnixNano": "1793800001500000000",
        "status": {"code": 1},
        "attributes": [
          {"key": "gen_ai.operation.name", "value": {"stringValue": "chat"}},
          {"key": "gen_ai.request.model", "value": {"stringValue": "gpt-4o-mini"}},
          {"key": "gen_ai.usage.input_tokens", "value": {"intValue": "128"}},
          {"key": "gen_ai.usage.output_tokens", "value": {"intValue": "64"}},
          {"key": "gen_ai.conversation.id", "value": {"stringValue": "sess-1024"}},
          {"key": "gen_ai.prompt.0.content", "value": {"stringValue": "用户：帮我把订单 A1024 退款，回访手机号 13800138000，邮箱 buyer@example.com，地址：上海市浦东新区世纪大道 100 号 8 楼。"}}
        ]
      },
      {
        "traceId": "0af7651916cd43dd8448eb211c80319c",
        "spanId": "c1a2b3d4e5f60718",
        "parentSpanId": "b7ad6b7169203331",
        "name": "execute_tool refund_order",
        "kind": 1,
        "startTimeUnixNano": "1793800000200000000",
        "endTimeUnixNano": "1793800000500000000",
        "attributes": [
          {"key": "gen_ai.operation.name", "value": {"stringValue": "execute_tool"}},
          {"key": "gen_ai.tool.name", "value": {"stringValue": "refund_order"}}
        ]
      }
    ]}]
  }]
}`;

interface ParseSpan {
  name: string;
  kind: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  input_preview: string;
  output_preview: string;
  app: string;
  namespace: string;
  session_id: string;
  status: string;
}

/** 预览可能带着提示词里的手机号/地址：截断到 80 字再上屏，完整值放 title。 */
function cut(s: string, n = 80): string {
  const r = [...(s ?? '')];
  return r.length <= n ? (s ?? '') : r.slice(0, n).join('') + '…';
}

function DryRun() {
  const [body, setBody] = useState(DRYRUN_SAMPLE);
  const [busy, setBusy] = useState(false);
  const [spans, setSpans] = useState<ParseSpan[]>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [done, setDone] = useState(false);

  const run = async () => {
    setBusy(true);
    try {
      const res = await fetch('/api/v1/ingest/parse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ body, content_type: 'application/json' }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      const j = await res.json() as { spans?: ParseSpan[]; errors?: string[] };
      setSpans(j.spans ?? []);
      setErrors(j.errors ?? []);
      setDone(true);
    } catch (e) {
      setSpans([]);
      setErrors([String((e as Error).message ?? e)]);
      setDone(true);
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="dim" style={{ fontSize: 12, marginBottom: 6 }}>
        不走网络、不写库：平台用和真实摄入完全一样的解码器解一遍，把每个 span 会被认成什么直接列出来。
        预览列截断到 80 字；失败会告诉你原因，而不是返回 500。
      </div>
      <textarea className="input mono" spellCheck={false} value={body} onChange={e => setBody(e.target.value)}
        style={{ width: '100%', minHeight: 160, fontSize: 11.5, lineHeight: 1.5 }} />
      <div className="row" style={{ gap: 6, marginTop: 8 }}>
        <button className="btn btn-primary" disabled={busy} onClick={run}>{busy ? '解析中…' : '解析这段样本'}</button>
        <button className="btn btn-ghost" onClick={() => { setBody(DRYRUN_SAMPLE); setSpans([]); setErrors([]); setDone(false); }}>重置样本</button>
        <span className="spacer" />
        {done && !errors.length && <span className="dim" style={{ fontSize: 12 }}>解析出 {spans.length} 个 span</span>}
      </div>
      {errors.length > 0 && (
        <div className="banner-warn" style={{ marginTop: 10, color: 'var(--bad)', fontSize: 12 }}>
          <b>解析失败：</b>{errors.map((e, i) => <div key={i} className="mono" style={{ fontSize: 11.5 }}>{e}</div>)}
        </div>
      )}
      {spans.length > 0 && (
        <div style={{ marginTop: 10 }}>
          <Table<ParseSpan> dense
            cols={[
              { key: 'name', label: 'name', render: r => <span className="mono" style={{ fontSize: 11 }}>{r.name}</span> },
              { key: 'kind', label: 'kind', render: r => <span className="mono" style={{ fontSize: 11 }}>{r.kind}</span> },
              { key: 'model', label: 'model', render: r => <span className="mono" style={{ fontSize: 11 }}>{r.model || <span className="dim">—</span>}</span> },
              { key: 'tokens', label: 'token 入/出', render: r => <span className="mono" style={{ fontSize: 11 }}>{r.input_tokens} / {r.output_tokens}</span> },
              { key: 'in', label: '输入预览', render: r => r.input_preview ? (() => { const t = decodeDisplayText(r.input_preview); return <span title={t} style={{ fontSize: 11 }}>{cut(t)}</span>; })() : <span className="dim">—</span> },
              { key: 'out', label: '输出预览', render: r => r.output_preview ? (() => { const t = decodeDisplayText(r.output_preview); return <span title={t} style={{ fontSize: 11 }}>{cut(t)}</span>; })() : <span className="dim">—</span> },
              { key: 'app', label: 'app', render: r => <span className="mono" style={{ fontSize: 11 }}>{r.app || <span className="dim">—</span>}</span> },
              { key: 'namespace', label: 'namespace', render: r => <span className="mono" style={{ fontSize: 11 }}>{r.namespace || <span className="dim">—</span>}</span> },
              { key: 'session', label: 'session', render: r => <span className="mono" style={{ fontSize: 11 }}>{r.session_id || <span className="dim">—</span>}</span> },
              { key: 'status', label: 'status', render: r => <span className="mono" style={{ fontSize: 11 }}>{r.status}</span> },
            ]}
            rows={spans} />
          <ul className="notelist">
            <li>kind 对不上：先看 span 上有没有 <code className="mono">gen_ai.operation.name</code>（或 <code className="mono">openinference.span.kind</code> / <code className="mono">langfuse.observation.type</code>），或直接用 <code className="mono">obs.span_kind</code> 指定。</li>
            <li>token 是 0：<code className="mono">gen_ai.usage.*</code> 的键名写错了（旧版用 <code className="mono">prompt_tokens/completion_tokens</code>）；SDK 不会替你写 token。</li>
            <li>app/namespace 为空：resource 里没有 <code className="mono">ml_app</code> / <code className="mono">service.namespace</code>，也没配 service→app/namespace 映射。</li>
          </ul>
        </div>
      )}
    </>
  );
}

export default function LLMOnboarding() {
  const nav = useNavigate();
  return (
    <PageWrap>
      <TitleRow title="AI 接入指南"
        actions={<span className="dim" style={{ fontSize: 12 }}>OTLP/HTTP :14320 · OTLP/gRPC :14321（可用 --otlp-addr 改）</span>} />
      <div className="pad fill" style={{ overflow: 'auto', paddingTop: 10 }}>
        <div className="stack">
          <Card title="三件事：发什么、发到哪、发完在哪看" sub="任何 OTel SDK 都能接，不需要专有 exporter">
            <ol className="step-list">
              <li><b>发到 OTLP</b>：把 trace 发到平台的 OTLP/HTTP <code className="mono">:14320/v1/traces</code>（或 gRPC <code className="mono">:14321</code>）。</li>
              <li><b>带上 resource 属性</b>：<code className="mono">service.name</code> + <code className="mono">ml_app</code> + <code className="mono">service.namespace</code> + <code className="mono">deployment.environment.name</code>。</li>
              <li><b>把 LLM 调用包成 span</b>，塞 <code className="mono">gen_ai.*</code>（模型 / token / 工具），然后回到
                {' '}<button className="linkbtn" onClick={() => nav('/llm/apps')}>应用与智能体</button> 就能看到它。</li>
            </ol>
          </Card>

          <Card title="方言矩阵：同一个字段，三家怎么写" sub="平台实际读取的属性；「—」表示该方言不发送此属性，灰色说明见下方备注">
            <Table<DialectRow> dense
              widths={{ attr: '13%', otel: '25%', phoenix: '21%', langfuse: '23%', target: '18%' }}
              cols={[
                { key: 'attr', label: '属性', render: r => <b style={{ fontSize: 12 }}>{r.attr}</b> },
                { key: 'otel', label: 'OTel gen_ai', render: r => <span className="mono" style={{ fontSize: 11, display: 'inline-block', whiteSpace: 'normal', wordBreak: 'normal' }}>{brk(r.otel)}</span> },
                { key: 'phoenix', label: 'Phoenix（OpenInference）', render: r => <span className="mono" style={{ fontSize: 11, display: 'inline-block', whiteSpace: 'normal', wordBreak: 'normal' }}>{brk(r.phoenix)}</span> },
                { key: 'langfuse', label: 'Langfuse v3', render: r => <span className="mono" style={{ fontSize: 11, display: 'inline-block', whiteSpace: 'normal', wordBreak: 'normal' }}>{brk(r.langfuse)}</span> },
                { key: 'target', label: '→ 平台字段', render: r => <span className="mono" style={{ fontSize: 11, color: 'var(--primary)', display: 'inline-block', whiteSpace: 'normal', wordBreak: 'normal' }}>{brk(r.target)}</span> },
              ]}
              rows={DIALECTS} />
            <ul className="notelist">
              <li>三家都发 resource：<code className="mono">service.name</code> 必需；应用/命名空间/环境三家都不一致，按上表补。Phoenix 的 Dify 应用来自非节点 <code className="mono">metadata</code>，缺失时回退 service；Langfuse 未上报应用字段，按 service 归并。</li>
              <li>除上表外还认这些别名：<code className="mono">llm.model_name · llm.token_count.* · llm.provider · llm.finish_reason</code>、<code className="mono">usage.prompt_tokens/completion_tokens</code>、<code className="mono">ai.model.id · ai.usage.inputTokens · ai.operationId</code>（Vercel AI SDK）、<code className="mono">tool_name · prompt_name</code>。</li>
              <li>Dify → Phoenix：业务上下文多在节点/实体 span 的 <code className="mono">metadata</code> JSON 里（<code className="mono">app_id · app_name · app_mode · workspace_name · conversation_id · from_end_user_id · level · status_message</code>），平台会解析成应用 / 应用模式 / 会话 / 用户 / 失败标记；节点 span 的 <code className="mono">node_id</code> 表示节点标题，不算应用或智能体；<code className="mono">app_mode</code> 不会写成智能体类型。</li>
            </ul>
            <div style={{ marginTop: 10 }}>
              <div className="field-label">明确不支持 / 不采纳</div>
              <Table<NotAdopted> dense
                widths={{ item: '30%', why: '70%' }}
                cols={[{ key: 'item', label: '项', render: r => <span className="mono" style={{ fontSize: 11, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{r.item}</span> },
                  { key: 'why', label: '原因', render: r => <span style={{ whiteSpace: 'normal', lineHeight: 1.5 }}>{r.why}</span> }]}
                rows={NOT_ADOPTED} />
            </div>
          </Card>

          <Card title="Python（OpenTelemetry SDK）" sub="显式建 span，最可控；token 由你写进 span 属性">
            <CodeBlock name="Python" note="pip install opentelemetry-sdk opentelemetry-exporter-otlp-proto-http" code={PY_CODE} />
          </Card>

          <Card title="Java（-javaagent 自动埋点）" sub="不改代码即可联网关/HTTP/SDK 调用；业务属性手动补">
            <CodeBlock name="Java" note="OpenTelemetry Java Agent v2.x" code={JAVA_CODE} />
          </Card>

          <Card title="Go（otlptracehttp）" sub="标准 SDK + 手动 span，适合自己封装的模型客户端">
            <CodeBlock name="Go" note="go get go.opentelemetry.io/otel/sdk go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracehttp" code={GO_CODE} />
          </Card>

          <Card title="curl 打一条 OTLP 自测" sub="没有 SDK 时用它确认「端口通、解码过、能查到」">
            <CodeBlock name="curl（OTLP/HTTP JSON）" code={CURL_CODE} />
            <ul className="notelist">
              <li>返回 <code className="mono">200</code> 只代表入队成功；异步入库，通常 1 秒内可在链路列表查到。</li>
              <li>返回 <code className="mono">400</code>：多半是 id 长度不对（traceId 32 位、spanId 16 位十六进制）或字段名写错。</li>
              <li>查不到但返回 200：检查 <code className="mono">deployment.environment.name</code>、命名空间与时间窗是否正确。</li>
            </ul>
          </Card>

          <Card title="粘贴样本，看看会被解析成什么" sub="发之前先自检：属性名、token、应用/命名空间名一眼就能看出来">
            <DryRun />
          </Card>

          <NextSteps items={[
            ['应用与智能体', () => nav('/llm/apps')],
            ['接入与数据源', () => nav('/datasources')],
            ['LLM 链路', () => nav('/llm/traces')],
          ]} title="发完去这里看" />
        </div>
      </div>
    </PageWrap>
  );
}
