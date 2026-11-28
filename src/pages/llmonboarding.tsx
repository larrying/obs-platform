// 平台 › AI 接入指南：回答「发什么、发到哪、发完在哪看」。
// 判据是硬的：三个 resource 属性决定数据落到哪个应用/系统/环境，
// gen_ai.* 决定模型、token 与成本能不能算出来 —— 少一个就在对应页面看不到东西。
import { useNavigate } from 'react-router-dom';
import { Card, NextSteps, PageWrap, Table, TitleRow, toast } from '../ui';

/** 一键复制：非 https 或没有剪贴板权限时退回 textarea + execCommand。 */
async function copyText(text: string, okMsg: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(okMsg);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    ta.remove();
    toast(ok ? okMsg : '复制失败：浏览器禁止访问剪贴板，请手动选中代码');
  }
}

interface AttrRow { attr: string; where: string; effect: string }

const ATTRS: AttrRow[] = [
  { attr: 'service.name', where: 'resource', effect: 'APM › 服务 的主键（进程/部署单元）' },
  { attr: 'ml_app', where: 'resource', effect: 'AI 可观测 › LLM 应用 的主键；缺省时退回 service.name' },
  { attr: 'service.namespace', where: 'resource', effect: '顶栏「系统」作用域：链路/应用/成本都按它过滤' },
  { attr: 'deployment.environment.name', where: 'resource', effect: '顶栏「环境」（dev/test/prod）：数据落到哪个实例' },
  { attr: 'gen_ai.system', where: 'span', effect: '模型供应商（openai/anthropic/…），LLM 链路的分面' },
  { attr: 'gen_ai.request.model', where: 'span', effect: '模型维度：按模型的 p95 与成本都由它聚合' },
  { attr: 'gen_ai.usage.input_tokens / output_tokens', where: 'span', effect: 'Token 用量；没有它就只剩请求数与耗时' },
  { attr: 'gen_ai.operation.name', where: 'span', effect: 'span 类型：chat→llm、execute_tool→tool、invoke_agent→agent' },
];

const PY_CODE = `# pip install opentelemetry-sdk opentelemetry-exporter-otlp-proto-http
import os
from opentelemetry import trace
from opentelemetry.sdk.resources import Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter

# 这 4 个 resource 属性决定数据落到哪个应用/系统/环境（缺一个就会进「未归属」）
resource = Resource.create({
    "service.name": "my-llm-service",
    "ml_app": "order-assistant",              # → AI 可观测 › LLM 应用
    "service.namespace": "S支付平台",          # → 顶栏「系统」
    "deployment.environment.name": "prod",    # → 顶栏「环境」
})
provider = TracerProvider(resource=resource)
provider.add_span_processor(BatchSpanProcessor(
    OTLPSpanExporter(endpoint="http://<平台地址>:14320/v1/traces")))
trace.set_tracer_provider(provider)

tracer = trace.get_tracer("my-llm-service")
with tracer.start_as_current_span("chat gpt-4o-mini") as span:
    span.set_attribute("gen_ai.system", "openai")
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
span.setAttribute("gen_ai.system", "openai");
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
    attribute.String("ml_app", "order-assistant"),            // → LLM 应用
    semconv.ServiceNamespace("S支付平台"),                     // → 顶栏「系统」
    semconv.DeploymentEnvironmentName("prod"),                // → 顶栏「环境」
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
    attribute.String("gen_ai.system", "openai"),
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
            {"key": "gen_ai.system", "value": {"stringValue": "openai"}},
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
        <button className="btn btn-ghost" style={{ height: 24 }} onClick={() => copyText(code, `已复制 ${name}`)}>复制</button>
      </div>
      <pre>{code}</pre>
    </div>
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
                {' '}<button className="linkbtn" onClick={() => nav('/llm/apps')}>LLM 应用</button> 就能看到它。</li>
            </ol>
          </Card>

          <Card title="属性对照表" sub="前 4 个是 resource 属性（一次配置全局生效），后 4 个是 span 属性（每次模型调用）">
            <Table<AttrRow> dense
              cols={[
                { key: 'attr', label: '属性', render: r => <span className="mono">{r.attr}</span> },
                { key: 'where', label: '位置', render: r => <span className="dim">{r.where}</span> },
                { key: 'effect', label: '决定什么', render: r => r.effect },
              ]}
              rows={ATTRS} />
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
              <li>查不到但返回 200：检查 <code className="mono">deployment.environment.name</code> 是否指向了另一个环境实例。</li>
            </ul>
          </Card>

          <NextSteps items={[
            ['LLM 应用清单', () => nav('/llm/apps')],
            ['接入与数据源', () => nav('/datasources')],
            ['LLM 链路', () => nav('/llm/traces')],
          ]} title="发完去这里看" />
        </div>
      </div>
    </PageWrap>
  );
}
