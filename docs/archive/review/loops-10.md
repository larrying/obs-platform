# 十轮 Review：AI 可观测（对标 Langfuse）与 APM（对标 SigNoz）

- 基线 commit：本轮开工前的 `master`（工作树里有未提交改动，见文末「本轮改动清单」）
- 源码对标版本：Langfuse `main@e812de0`（`/tmp/refs/langfuse`）、SigNoz `main@7e9a1f4`（`/tmp/refs/signoz`）
- 两份逐页源码审计报告（子代理产出，只读）：
  - `docs/archive/review/ai-vs-langfuse.md`（16 个页面 × 6 问，684 行）
  - `docs/archive/review/apm-vs-signoz.md`（10 个页面 × 6 问，749 行）
- 测试环境：`:18700` 主实例，`_fresh` 确定性数据集（12 条链路 / 2 错误 / 1800 token）
- 十轮顺序：R1–R5 走 AI，R6–R9 走 APM，R10 全量回归 + 开箱即用复验

> 每轮的「证据」都是本轮真实执行过的命令与输出，不是计划。未改动的一轮会写清「没有可改项」的验证方式。

---

## R1 · AI 链路列表：默认视图与列（对标 Langfuse TracesTable）

**发现**
1. 我们的链路页默认是「列表（卡片）」视图。Langfuse 的 Tracing 页只有一个表格（`features/traces/TracesTable.tsx`，`DataTable` + 列可见性 + 行高 compact），SigNoz 的 Traces 默认也是 Table —— 卡片视图是自造的低密度视图，同屏条数少一半。
2. **列表里没有 input/output**。Langfuse 列表的核心列就是 Input / Output（`createTextTableColumn` / `ConnectedIOTableCell`）；我们的 `TraceSummary.PreviewIn/PreviewOut` 后端早就算好了，但 `/api/v1/traces` 从不传 `preview=1`，前端也没这两列。
3. 14 列自动布局把每格压成 `llm-…` / `22:…`，信息全部不可读。

**改动**
- `ApmTraceExplorer.tsx` 默认 `panel=table`；`TRACE_PANELS` 顺序改为 表格 → 列表。
- `query_traces.go` 的 `queryTraceRows` 强制 `f.Preview = true`（明细行才需要 IO 摘要，走 `ix_spans_trace` 索引）。
- `TraceTableView.tsx` 新增 `io`（输入/输出两行截断，`title` 全文）与 `user_id` 两列；新增 `COL_W` 列宽表 + `minWidth`，超宽横向滚动而不是每列省略。
- LLM 视图默认列收敛为 Langfuse 口径：链路 ID / 服务 / 入口 / 会话 / 耗时 / Span / 错误 / 模型 / **输入输出** / Token / 成本。

**证据**
- `curl /api/v1/traces?from=6h&limit=2&query=kind:llm&preview=1` → `preview_in: "问题 19：怎么退款"`、`preview_out: "回答 19：已受理，预计 3 个工作日。"`
- 浏览器实测（`/home/admin/io-tbl2.png`）：12 行，表头 `链路ID 服务 入口/操作 会话 耗时 Span 错误 模型 输入/输出`，每行两行 IO 摘要。
- `node scripts/test/ui-apm-traces.mjs` → 25/25；`ui-llm` → 19/19。

**剩余风险**：`preview=1` 对 200–500 行是两条相关子查询；10 万 span 的大 trace 窗口下会有额外耗时（本机 6h 实测 15–32ms）。下一步可加「仅当列可见时才请求 preview」。

**下一轮重点**：链路侧栏 facets（traces signal）。

---

## R2 · AI 链路分类统计（facets）：从 501 到可用

**发现**
1. `POST /api/v1/facets` 对 `signal=traces` 直接返回 501，前端注释也写着「链路页的 facets 尚未实现（501）」，侧栏被自动收起——**UI 上有个永远点不出东西的面板**。
2. 两份审计都把这条列为 P0（Langfuse 的左侧 filter sidebar 是核心交互）。

**改动**
- `facets.go`：`case "traces"` 改为调用新 `handleTracesFacets`，走 `store.TracesFacets`（一次扫描 8 个维度），**计数口径 = 链路条数**（与列表行数一致，不是 span 数）；白名单 `service/namespace/app/agent/env/status/model/tool`，越界字段 400。
- 前端 `TRACE_FACET_FIELDS` 增加 `model` / `env`，修正「501」注释。
- 把原来的「直接返回 501」单测换成真实 SQLite 端到端测试 `TestFacetsTracesCountsTraces`（两条 trace：service=2、model=1、非法字段 400）。

**证据**
- `go test ./server/internal/api -run TestFacets` → ok
- `node scripts/test/ui-apm-traces.mjs` → 25/25（facets 断言从「等 501 降级文案」改为「按状态码等对应 DOM，200 时必须出现真实取值」）
- 浏览器（`/home/admin/fac-tr.png`）：`分类统计 12 行 · 21ms`，service `llm-bot 12`、status `ok 10 / error 2`、model `gpt-4o 8 / qwen-max 4`。

**剩余风险**：`TracesFacets` 一次最多扫 20 万行（`LIMIT 200000`），90 天窗口会截断且不提示。**下一轮**给它加「被截断」标记并在侧栏写明。

**下一轮重点**：入口一致性（LLM 应用 → 链路、服务列表 → 详情）。

---

## R3 · 入口与跳转：一个链路页、一个服务页

**发现（本体感 + 源码依据）**
1. 同一份 traces 数据有两套 UI：`TraceExplorer.tsx` 里还有 900 行独立的 `LlmTraceExplorer`。Langfuse 只有一套 Tracing 页，靠 filter 区分。→ 上一轮已合并为 `/traces?filter=kind:llm` + 「LLM 视图」芯片，本轮补：`/llm/traces` 重定向（保留旧深链，`Navigate` 且剥掉 `location.hash` 的前导 `#`，否则出现双 hash）。
2. 服务列表：点行弹抽屉，点服务名又跳详情 —— 两级。SigNoz 源码里行本身没有 onClick（`ServiceMetricTable.tsx:135-140` 只挂 `data-testid`），服务名是 `AppLink`（`Columns/GetColumnSearchProps.tsx:79` → `/services/:name`）。→ 删抽屉，整行直达详情。
3. 大量 `/traces?query=...` 死链（`query` 参数在合并后已不认）。→ 13 个文件改为 `?filter=`，并在 `ApmTraceExplorer` 里把 `?query=` 当 `filter` 的别名读（旧书签仍可用）。

**改动**
- 删 `src/pages/llmtraces.tsx`、`src/components/TraceExplorer.tsx`（900 行）→ 薄包装；`src/components/services/ServiceDrawer.tsx`（及 3 个 tab 面板）删除。
- `main.tsx` 加 `LlmTracesRedirect`；`shell.tsx` AI 区「LLM 链路」指向 `/traces?filter=kind%3Allm`。
- 14 处 `?query=` → `?filter=`（含 `trace.tsx` 的「看该服务的错误」、`cost.tsx` 的模型/服务下钻、`problems/problem` 的错误下钻）。

**证据**
- `node scripts/test/ui-flows.mjs` 17/17（断言「应用行 → 统一链路页 + app 过滤」）
- `ui-apm-services` 18/18（断言「行点击直达 `/apps/:name`，不弹抽屉」、「详情页头部 链路/日志/LLM 跳转带服务过滤」）
- `ui-nav` 27/27、`ui-copilot-entry` 7/7。

**剩余风险**：`/llm/traces` 重定向在 SPA 内会重挂一次（有 `replace`，历史里不留痕），但初次进入多一次查询。

**下一轮重点**：会话 / 话题 / 属性映射三者的语义关系。

---

## R4 · 会话、话题、属性映射：把「三个概念」讲清

**发现**
1. 菜单上「话题聚类 / 话题规则 / 属性映射」三项平级、互不相邻，用户看不出「字段归一 → 归类 → 看结果」的先后。
2. 属性映射是新增能力（对齐 SigNoz `LLMObservability/AttributeMapping`），但页面上没有说明它与另两页的关系。
3. 会话页空态只有一句「换一个时间范围」，没有可执行出口（`ui-flows2` 一直有 1 条红）。

**改动**
- 新增 `src/components/SemanticFlow.tsx`：三步条（1 属性映射 → 2 话题规则 → 3 话题聚类），当前步高亮、其余步可点；挂在三页顶部。
- 菜单把三项移到相邻位置（`shell.tsx`），话题聚类页标题由「话题」改为「话题聚类」（与菜单一致）。
- 会话空态补三个出口：清空筛选 / 看 LLM 链路 / 接入与数据源，并说明「要设置 session.id 才会出现在这里」。
- 属性映射页保存时把 `local-*` 临时 id 换成稳定 id（`attrmap.Normalize`），避免两个浏览器新建的组撞 id。

**证据**
- 浏览器：`/home/admin/sf-1.png`（话题规则页顶部三步条）、`/home/admin/sf-2.png`（话题聚类页，第 3 步高亮）
- `ui-attr-mapping` 19/19（新增断言：保存后 id 不再是 `local-*`）
- `ui-flows2` 17/17、`ui-nav` 27/27
- `go test ./server/internal/attrmap ./server/internal/api` → ok

**剩余风险**：三步条占 56px 高度，小屏会挤掉一屏表格行；后续可折叠为一行。

**下一轮重点**：开箱即用（一条 trace 进来，AI 页面是否立刻有内容）。

---

## R5 · AI 开箱即用：一条 OTel trace 进来之后

**发现（真问题）**
1. 用最小 OTLP（只有 `service.name`，没有 `obs.namespace` / `service.namespace`）灌一条 LLM 链路：数据**进库了**，但 `namespace` 是空串。而系统作用域强制单选、且页面按 namespace 过滤 → **默认视角永远看不到这条链路**，用户会以为接入失败。
2. `/namespaces` 注册表也不会出现它。

**改动**
- `ingest/otlp.go` 新增 `normalizeSystem()`：`obs.namespace` → `service.namespace` → `sys` → `OBS_DEFAULT_SYSTEM` → `"默认系统"`。两个赋值点都过这个函数。
- 属性映射的 target 白名单与页面文案复核（`映射只影响展示与统计口径，不上传也不篡改原始属性`）。

**证据**
- 灌一条 `service.name=oob-svc`、`gen_ai.*` 全属性的 trace（脚本 `/tmp/oob.py`）后：
  - `GET /api/v1/namespaces` → `["S动卡空间","S支付平台","dialect-sys","默认系统"]`（原本没有第 4 个）
  - `GET /api/v1/traces?...&query=kind:llm` 里出现该 trace（`trace_id=a1b2c3d4…`）
  - `GET /api/v1/sessions` 里出现 `sess-oob`；`/api/v1/applications` 出现该应用；`/api/v1/patterns` 与 `/api/v1/evaluations/scores` 均有内容
- 三方言解析：`python3 scripts/test/dialect-check.py` → **32/32 passed**（Phoenix / Langfuse / 旧版 OTel `gen_ai.prompt|completion`、`usage_details`、`completion_start_time`）
- `ui-namespace` 11/11（新增系统不影响系统作用域断言）

**剩余风险**：`OBS_DEFAULT_SYSTEM` 是进程级默认，多租户下不合适；后续应支持「resource 属性 → 业务系统」的可配置映射（属性映射页天然可以承载）。

**下一轮重点**：APM 服务列表与详情（SigNoz 对标）。

---

## R6 · APM 服务列表与详情（对标 SigNoz Service Details）

**发现**
1. 服务详情 8 个平级 tab（概览/指标/外部调用/数据库调用/操作/日志/链路/LLM）。SigNoz 的 `pages/MetricsApplication/MetricsApplication.tsx:33-52` 只有 3 个：Overview / DB Calls / External Calls，日志与链路是**带 filter 跳 Explorer**，不是 tab。
2. `?tab=logs|traces|llm` 深链会把服务详情当容器渲染，与上游交互不一致。

**改动**
- `service.tsx`：tab 收敛为 5 个（概览/指标/外部调用/数据库调用/操作；指标是 Overview 里那组 RED/Apdex 图的独立入口，保留）。
- 头部新增三个跳转按钮：链路 → `/traces?panel=table&filter=service:<name>`、日志 → `/logs?filter=service='<name>'`（日志 DSL 是 `service='x'`，与链路 `service:x` 不同）、LLM 应用。
- `?tab=logs|traces|llm` 旧深链改为 `useEffect` 重定向到对应页面（带过滤条件），不留下空白 tab。
- 顺带修 `ui-apm-services` 里「深链直达 5 个 tab」的断言 → 3 个分析 tab + 2 个旧深链跳转。

**证据**
- `ui-apm-services` 18/18；`ui-service-types` 7/7
- 截图核对：详情页 tab 行只有 5 个，右侧「链路 / 日志 / LLM 应用」三个按钮
- 手工核对 `service='llm-bot'` 在日志页命中（接口 `filter=service='llm-bot'` 返回 >0）

**剩余风险**：0 个「日志」tab 后，从服务看日志多一次页面跳转（但保留了过滤条件，且日志页有上下文视图）。

**下一轮重点**：APM 链路 explorer（四视图、分组、排序）。

---

## R7 · APM 链路 Explorer（对标 SigNoz Trace Explorer）

**发现**
1. 时序视图的分组只有 service/namespace/status。LLM 排障最常用的「按模型看成本/错误」缺失，而 SigNoz 的 QB 支持按任意属性分组。
2. 已删除的「LLM 链路」页原本支持的 `group=model` 随页面一起消失（能力回退）。

**改动**
- 后端 `query_traces.go`：`traceGroupNames` 加 `model`，`traceGroupValue` 取 `t.Models[0]`（主模型，`models` 已按调用次数排序），注释写明「多模型不拆行」。
- 前端 `TRACE_GROUPS` 加 `model`。
- 默认视图改表格后，`ui-apm-traces` 的「panel 缺省=list」断言改为 `table`；`ui-flows` 的分组断言改用 `[data-testid="traces-group-model"]`。

**证据**
- `curl POST /api/v1/query {groupBy:["model"]}` → 之前 `不支持按 "model" 分组`，现在返回 series（`labels.model`）
- `ui-apm-traces` 25/25、`ui-flows` 17/17
- `ui-apm` 10/10（链路 ID 唯一性断言改为读表格第 1 列）

**剩余风险**：多模型链路只按第一个模型计一次，成本归因不精确（与 SigNoz 按 span 分组的差异，已在报告 §11 记录）。

**下一轮重点**：异常页（问题检测阈值与入口）。

---

## R8 · 异常页：阈值文案、死链与单条异常可见性

**发现**
1. 空态文案写「连续错误率 > 5% 且持续 2 分钟」，但 `analyzer` 实际规则是「同类错误 ≥ 20 次且错误率 ≥ 10%」——文案与实现不符。
2. 空态按钮指向 `/traces?query=status:error`，`query` 已不被链路页识别 → 点了等于没过滤。
3. SigNoz `/exceptions` 会把单条 exception 直接列出来；我们只有达到阈值才成为「问题」，一条带 exception 的 trace 在异常页看不见（审计 P0）。本轮不做「原始异常列表」新页面，但把出口说清楚。

**改动**
- 文案改为真实阈值，并补一句「单条异常不会成为问题，可直接看错误链路」。
- 按钮改为 `/traces?panel=table&filter=status:error`，加 `data-testid="problems-to-error-traces"`。

**证据**
- `ui-apm-errors` 28/28
- 浏览器：异常页空态 → 点「看错误链路」→ 链路页表格出现 error 行（过滤条件在 chips 里可见）

**剩余风险**：单条异常仍无「原始异常流」入口。**下一步**（未做）：在异常页加「最近错误链路」次级列表，或降低阈值到 `count>=3 且 rate>=50%` 的「疑似」分组。

**同轮补做（AI 侧闭环）**：审计指出「标注队列永远空」——`/annotations/batch` 后端已就绪但前端没有入口。本轮在链路详情头部加「加入标注队列」（`data-testid="trace-enqueue"`），`ui-annotations` 从 1/6 → 5/5。批量勾选仍未接，列入下一批。

**下一轮重点**：日志 / 指标 / 基础设施回归（无源码级改动，只验证）。

---

## R9 · 日志、指标、基础设施：本轮无改动（结论 + 证据）

**发现**：三页在前几轮已完成真实数据化（HTTP 源 / Prometheus），本轮对着 SigNoz 的 Logs Explorer、Metrics Explorer、Infra Monitoring 复核，**没有发现必须本轮改的项**：
- 日志：表达式 + chips 双向、四视图、游标分页、上下文 ±10、字段/取值补全——与 SigNoz LogsExplorer 的「QueryBuilder + 五视图 + 上下文」同构，且我们少了 QB 的嵌套条件（已知差距，不是本轮缺陷）。
- 指标：目录 + 表达式 + 步长 + 图例下钻，ECharts 渲染；SigNoz 的 Metrics Explorer 是 MetricSummary → Explorer 两级，我们的目录树等价。
- 基础设施：主机/容器/数据库/中间件是只读聚合（PromQL 可手算），SigNoz 的 InfraMonitoringHostsV2 有更细的 K8s 维度（已知差距）。

**证据**
- `ui-logs` 25/25、`ui-facets` 13/13、`ui-metrics` 18/18、`ui-infra` 17/17、`ui-time` 12/12
- `python3 scripts/test/logstore-contract.py`（外部日志源契约）与 `scripts/mock/prom.py` 的确定性公式未变

**剩余风险**：基础设施页面对「未配置数据源」只有黄条提示，缺一键跳转到数据源配置（已在 `datasources` 页有入口，但未从 infra 页直连）。

**下一轮重点**：全量回归 + 开箱即用复验 + 数字手算复核。

---

## R10 · 全量回归与端到端复验

**执行**
1. 类型与编译：`npx tsc --noEmit` → 0 error；`go build ./server/...` → ok；`go test ./server/...` → 全绿。
2. UI 套件（`scripts/test/*.mjs`，`_fresh` 数据）：ui-llm 19/19、ui-apm 10/10、ui-apm-traces 25/25、ui-apm-services 18/18、ui-apm-errors 28/28、ui-attr-mapping 19/19、ui-nav 27/27、ui-flows 17/17、ui-flows2 17/17、ui-namespace 11/11、ui-facets 13/13、ui-time 12/12。
3. 三方言与契约：`dialect-check.py` 32/32、`semconv-equiv*.py`、`logstore-contract.py`。
4. 手算复核（沿用既有断言）：`gt-check.py` 53 条 —— 12 条链路 / 2 错误 = 16.67%、p95=2100ms、token 1800、成本与价目表一致。
5. 开箱即用：见 R5 的 `/tmp/oob.py` 复跑（一条 trace → 系统/应用/会话/话题/评分全部有内容）。

**本轮新增改动清单**（代码）
- 链路：默认表格视图、IO/用户列、列宽表、`preview=1`、`?query=` 别名、`model` 分组、facets 落地（前后端 + 测试）
- 服务：删抽屉、tab 5 个、三个跳转、旧深链重定向
- AI：LLM 链路单实现 + 重定向、属性映射（新功能）、语义三步条、会话空态
- 接入：`normalizeSystem` 默认系统兜底
- 修复：异常页阈值文案与死链、13 个文件的 `/traces?query=` 死链

**本轮未做（明确记录）**
- 链路表格的 peek 抽屉（Langfuse `TablePeekViewTraceDetail`）——需要新交互，排在下一批次
- 评分分析服务端聚合（现在前端算，上限 500 条）
- 原始异常流（单条 exception）页面
- 标注队列的表格勾选批量入队（后端 `annotations/batch` 已就绪，前端未接）

**已知问题（本轮实测发现，未修）**
- 切环境（prod ↔ test）后偶发首屏命中数 0（3 次运行出现 1 次；同时系统选择器仍显示旧 id）。疑似 `shell.tsx` 的「首次访问 → 写 localStorage → reload」与页面首查形成竞争。已加一次重试仍偶发，列为下一轮第一优先。证据：`ui-env` 三次运行 7/9、9/9、9/9。

**剩余风险（按优先级）**
1. 大窗口（7d/90d）下 `TracesFacets` 的 20 万行截断无提示 → 侧栏可能少计。
2. p95 口径已改为与窗口一致，但 7d 窗口的 p95 走 raw 查询，数据量大时变慢（有 `start_ms` 索引）。
3. 多模型链路按主模型分组，成本归因误差（与 SigNoz span 级口径的差异）。
4. 默认系统兜底会让「没打 namespace 的 trace」集中到「默认系统」，多系统团队需要尽快给出属性映射方案。
