# AI 可观测：与 Langfuse 全功能对比（概览版，2026-12）

> 本文是**概览**。源码级逐文件对比（带 `文件:行`）见 [`docs/reference/compare/`](compare/README.md)：
> `00-object-model.md`（prisma 字段级）/ `01-traces-sessions.md` / `02-evals-scores.md` / `03-datasets-prompts-platform.md`。

> 方法：以 **Langfuse 源码**（`web/src/features/` 共 61 个特性目录，已拉取到 /tmp/refs/langfuse）为清单逐项核对，而不是看官网首页。
> 我方基线：HEAD `dcac4c8`（AI 可观测 38 项计划全部完成）。
> 状态：✅ 对齐（能力等价）/ ◐ 部分（有但缺关键环节）/ ✗ 缺 / — 明确不做或定位不同。

---

## 一、对象模型（决定能做什么）

| Langfuse 对象 | 我们 | 说明 |
|---|---|---|
| `project`（项目，多租户隔离） | ✗ | 我们单租户 + `tenant` 列（未暴露 UI） |
| `trace` / `observation`（span 树） | ✅ | 链路 + span，含 kind（llm/tool/agent/chain/retriever/embedding） |
| `session`（多轮会话） | ✅ | 列表/详情/对话视图/过滤 |
| `score`（评分，含 dataType） | ✅ | 规则/模型/人工三来源；dataType 见 A1 |
| `score-config`（量表定义） | ✅ | numeric / categorical / boolean（A1） |
| `dataset` + `dataset-item`（input/expected） | ◐ | 有 CRUD + CSV 导入；**缺 item 编辑 UI、缺从 trace 一键加入数据集** |
| `prompt` + `prompt-version` + labels | ◐ | 有版本与并排 diff；**缺 labels（production/latest）、缺文件夹、缺从 Playground 存为新版本** |
| `model`（模型定义 + 单价 + tokenizer） | ◐ | 有价目表（$/1M 输入输出）可编辑；**缺模型定义（匹配规则/regex、单价单位、tokenizer）、缺组织级模型** |
| `eval-template` / `eval-config` | ✗ | **我们只有 6 个内置规则评估器 + 2 个硬编码 judge 提示词**，没有"自定义评估模板（LLM-as-judge 可编辑 prompt）+ 目标过滤 + 采样率" |
| `annotation-queue` + `item` | ✅ | 队列/进度/指派/批量入队 |
| `monitor` + `automation` | ◐ | 有 monitor（定时跑评估）；**automation（命中后触发 webhook/Slack 等动作）没有独立对象**，我们靠告警规则 + 单一 webhook 出口 |
| `dashboard` + `widget` | — | 我们删除了自由看板（产品决策） |

---

## 二、逐特性目录对比（Langfuse 61 项）

### 2.1 链路与观测（核心，最大投入）

| Langfuse 特性 | 我们 | 差异细节 |
|---|---|---|
| `traces`（145 个组件） | ◐→✅ | 瀑布（虚拟滚动/刷选缩放/关键路径/根因高亮）、Span 树、**统计视图**、**火焰图**、Log View（Span 列表+服务过滤+相对条+导出）、键盘快捷键、同会话导航、截断提示 —— 已对齐主要能力 |
| `traces` 的 **Detail Tabs** | ✅ | preview / metadata / **scores** / log view 四类都在（我们：概览/属性/评分/输入输出/事件） |
| `trace-graph-view`（DAG） | ✗ | 决策不做（A10） |
| `sessions` | ✅ | 列表 + 详情 + 对话视图（问/答气泡）+ 轮次/成本/错误 + 过滤（min_turns/min_cost/has_error） |
| `events`（事件流） | ◐ | 我们有 `/events` 页面（mock），未接真实事件源 |
| `search-bar`（结构化筛选） | ✅ | DSL + **A6 三段式结构化筛选器** |
| `filters`（筛选器保存/共享） | ◐ | 有保存视图（localStorage，本地不共享） |
| `column-visibility` | ✅ | 列选择器（localStorage） |
| `table`（表格通用能力） | ✅ | 排序/分页/行操作/批量选择 |
| `tag`（标签管理 + 按标签筛选） | ◐ | 标签只进 span 属性（`langfuse.trace.tags`），**无标签管理页、无按标签筛选的面板** |
| `groups`（用户/组维度） | ◐ | 有 `user_id` 与会话过滤，**无 group 对象与成员管理** |
| `orderBy` / `folders` | ✗ / ✗ | 排序有（表格内），文件夹没有 |

### 2.2 评分与评估

| Langfuse 特性 | 我们 | 差异细节 |
|---|---|---|
| `scores`（评分录入/列表/过滤） | ✅ | 规则+模型+人工；按评估器/应用/系统过滤 |
| `score-configs` | ✅ | 三种量表 + 阈值 + 启停（A1） |
| `score-analytics` | ◐ | 有趋势（按 evaluator/model/prompt_version/app/namespace 分组，A2）；**缺"分数分布/按评估器对比/采样说明"等分析面板** |
| `scores-chart-view` | ✗ | 没有"把评分图保存成图表卡片" |
| `evals`（评估模板 + 配置 + 日志） | ✗ | **最大结构性差距**：见下节 |
| `annotation-queues` | ✅ | 队列/进度条/指派/批量入队 |
| `comments` | ✅ | trace/score 维度评论（A8） |

### 2.3 数据集 / 实验 / Prompt / Playground

| Langfuse 特性 | 我们 | 差异细节 |
|---|---|---|
| `datasets`（54 组件） | ◐ | 有创建/CSV 导入/样本数；**缺样本编辑、缺从链路/span 一键加入、缺 CSV 导出、缺 dataset run 历史** |
| `experiments` | ✅ | 创建/运行/详情/**对比（baseline vs candidate，Δ 列）**（A4） |
| `prompts` | ◐ | 版本 + diff + 使用统计；**缺 labels、文件夹、从 Playground 保存、prompt 变更与效果的关联视图** |
| `playground` | ◐ | A5：选版本 + `{{var}}` + 模型/温度 → 真跑，返回耗时/token/成本；**缺多模型并排对比、缺"保存为数据集/评分"闭环** |

### 2.4 成本与模型

| Langfuse 特性 | 我们 | 差异细节 |
|---|---|---|
| `models`（12 组件） | ◐ | 价目表可编辑（A9）；**缺模型定义规则（match pattern）、单价单位（per token/per 1k）、克隆、组织级共享** |
| 成本归因 | ✅ | 按 model/agent/service/app/namespace 分摊 + 自消耗成本（judge/助手 token 记账） |
| `organization-usage` | ✗ | 无（单租户） |

### 2.5 告警与自动化

| Langfuse 特性 | 我们 | 差异细节 |
|---|---|---|
| `monitors`（21 组件） | ◐ | 有 monitor（定时跑评估、按评估器去重、`matched/n/scored`）；**缺 monitor 图表预览、缺历史趋势** |
| `automations`（12 组件） | ✗ | **缺"命中后执行动作"的对象**（Langfuse：webhook/Slack/PagerDuty 等） |
| `slack` / `pagerduty` / `notifications` | ✗ / ✗ / ◐ | 我们有告警规则 + 单一 HMAC webhook 出口（设计决策：不自建告警平台，推给公司内部平台） |

### 2.6 平台与治理

| Langfuse 特性 | 我们 | 差异细节 |
|---|---|---|
| `public-api`（API Key 管理） | ◐ | 有 `/api-reference`（Swagger UI，129 个操作）+ `OBS_TOKEN`；**密钥管理页是 disabled 占位** |
| `rbac`（角色/成员） | ✗ | 单 token 鉴权，无角色 |
| `auth` / `auth-credentials` | ◐ | `OBS_TOKEN` 服务级鉴权；无 SSO/用户体系 |
| `sharing`（公开分享链接） | ✗ | 无 |
| `media`（多模态附件） | ✗ | 无（属性里能存，无预览） |
| `batch-actions` | ◐ | 批量入队/导出；**缺批量打标签/批量删除/批量加入数据集** |
| `batch-exports`（定时导出到 S3/Blob） | ✗ | 只有手动 CSV |
| `blobstorage-integration` | ✗ | 无 |
| `dashboard` / `widgets` / `chart-view` | — | 决策不做自由看板 |
| `projects` / `organizations` / `feature-flags` / `onboarding` / `setup` | ◐ | 无多项目/组织；有 onboarding 页（接入指南） |
| `skills` / `ai-gateway` / `in-app-agent` | ✗ / ✗ / ◐ | skills（Agent 技能）与 AI Gateway（模型代理/预算）没有；in-app-agent 对应我们的 AI 助手（有工具调用，但无活动流 UI） |
| `sdk-version` / `v4-migration` / `background-migrations` / `developer-tools` | — | 与产品能力无关 |

---

## 三、我们**比 Langfuse 多**的能力（值得保留的差异化）

| 能力 | 说明 |
|---|---|
| **业务系统维度（namespace）** | 从 `service.namespace` / 映射表派生，顶栏强制单选；Langfuse 只有 project + tag |
| **多环境路由（env）** | 门户把请求代理到 dev/test/prod 实例，切环境=换数据源 |
| **三方言别名层** | OTel `gen_ai.*` / Phoenix `openinference.*` / Langfuse v3 都能接，且等价性有 44+13 条断言 |
| **摄入干跑** | `POST /ingest/parse` 用真实解码器预览落库字段（Langfuse 只有 SDK 接入向导） |
| **Jaeger 式分析视图** | 统计（service×operation 的 Count/Total/Avg/Min/Max/自身耗时）+ 火焰图 |
| **告警 → 内部平台 webhook** | 不做告警生命周期，单出口推给公司平台（Langfuse 是 automations 多目标） |
| **APM/日志/指标/基础设施页** | 同一个产品里覆盖 5 类数据源（当前日志/指标/基础设施为 mock），Langfuse 只有 LLM 域 |
| **成本价目表内置 + 自消耗成本** | judge/助手 token 也计入自消耗 |
| **规则评估器（无需模型）** | 6 个内置规则评估器，零成本；Langfuse 的 evals 默认要模型 |

---

## 四、最大差距：evals（自定义评估模板）

Langfuse 的 `evals` 是"可编程评估平台"：

| Langfuse | 我们 |
|---|---|
| **Eval template**：新建模板，类型可选 **LLM-as-judge（可编辑 system prompt + 变量映射）** 或 **代码评估（Python/JS 沙箱）** | 只有 2 个硬编码 judge（quality / hallucination），prompt 写死在 `evaluators.go:210/216` |
| **Eval config**：把模板绑定到"目标过滤（如 `app=refund-bot AND status=error`）+ 采样率 + 时间窗" | 评估器全局生效，**无法按目标过滤或采样** |
| **Eval logs**：每次运行的输入/输出/耗时/错误可查 | 只有评分结果，**无运行日志** |
| **Test run**：保存前先试跑一条样本 | 无 |

这一项如果要追平，约 **4–5 人日**（模板 CRUD + 变量映射 + 目标过滤/采样 + 运行日志 + 试跑）。这是我认为**唯一值得继续投入**的结构性差距。

---

## 五、次大差距（按价值排序）

| # | 差距 | 影响 | 人日 |
|---|---|---|---|
| 1 | **evals 模板/配置/日志**（上节） | 评估能力从"固定 6 个"变成"可编程" | 4–5 |
| 2 | **automations（命中后动作）** | 现在只有 webhook 一条路，无法按规则分流到不同系统 | 2 |
| 3 | **dataset item 编辑 + 从链路加入数据集** | 数据集只能 CSV 灌，样本修正要重导 | 1.5 |
| 4 | **prompt labels（production/latest）+ Playground 存版本** | Prompt 迭代闭环缺最后一环 | 1.5 |
| 5 | **model 定义（匹配规则/单价单位/tokenizer）** | 现在只有价目表，模型匹配靠名字精确匹配 | 2 |
| 6 | **tag 管理与按标签筛选** | 标签只能进属性，不能作为筛选面 | 1 |
| 7 | **批量操作补齐**（打标签/加数据集/删除） | 现在只有入队+导出 | 1 |
| 8 | **API Key 管理页** | 密钥页是 disabled 占位 | 1 |
| 9 | **media（多模态附件预览）** | 图片/音频输入输出看不到 | 2 |
| 10 | **公开分享链接 / RBAC** | 内网场景优先级低 | 2–3 |

---

## 六、结论

1. **链路观测层已对齐**：Langfuse 的 traces/sessions/scores/comments/annotation-queues 主要能力我们都有，且多了 Jaeger 式统计/火焰图与三方言别名。
2. **评估层是唯一结构性落后**：Langfuse 是"可编程评估平台"（模板 + 目标过滤 + 采样 + 运行日志），我们是"固定 6 个规则 + 2 个硬编码 judge"。
3. **平台治理层有意不追**：多项目/RBAC/公开分享/自由看板/多模态，与"内网单租户、5 类数据源、不自建告警平台"的定位不符。
4. **建议下一步只做第 1 项（evals 模板化）**，其余按需；第 2 项（automations）在接入内部告警平台时再做更自然。
