# AI 可观测 × Langfuse：逐能力深度对照

> 上一份评分卡给的是结论（广度 7 成 / 深度 4.7 成）。这一份是**支撑结论的细节**：
> 每个能力域「对方怎么实现（文件级）」「我们怎么实现（文件级）」「差在哪、影响是什么」。
> 证据来源：Langfuse `main@e812de0`（`web/`、`worker/`、`packages/shared/`）、当前仓库代码。
> 打分只作为收尾，不在这里逐条重复。

---

## 0. 阅读说明

- 「对方」= Langfuse，「我们」= 本仓库。
- 差距分三类：**缺功能**（完全没有）、**缺深度**（有但行为不同）、**取舍**（我们主动不做）。
- 每个域最后给一句「影响」：不补会影响谁、影响多大。

---

## 1. 链路列表（Tracing 列表）

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 视图 | 只有表格（`features/traces/TracesTable.tsx`，DataTable） | 表格 / 列表 / 时序 / 火焰四视图（`ApmTraceExplorer.tsx`） |
| 筛选 | 左侧 filter sidebar，字段注册表驱动（`features/filters/config/traces-config.ts`），每字段带操作符 | 表达式 + chips + facets 三套入口，chips 只支持等值 |
| 全文搜索 | `search` + `searchType: id/content/input/output` 多选（`useFullTextSearch.ts:27-58`） | 范围四档（全部/ID/名称/服务），`*` 通配；无「输入/输出」独立档 |
| 列 | 可见性 + 顺序 + 行高 compact（`useColumnVisibility`、`useColumnOrder`、`data-table-row-height-switch`） | 可见性（URL `?cols=`）+ 固定列宽；无顺序、无行高 |
| 保存视图 | Table view presets（团队共享） | **主动不做**（产品决策） |
| 行预览 | 点击开 peek（`TablePeekViewTraceDetail`） | 已对齐：`TracePeek.tsx`（420px，IO/KPI/评分/最慢 span） |
| 批量 | 行选 + 批量动作（见 §14） | 行选 + **只支持加入标注队列** |
| 排序/分页 | 服务端排序 + 分页窗口 + live tail（锚定窗口） | 服务端排序 + limit 500 无 offset；无 live tail |
| 列内容 | Name/IO/Latency/Cost/Scores/Observation count/User/Tags/Release/Version | 链路ID/服务/入口/会话/耗时/Span/错误/模型/IO/Token/成本/用户 |

**差距**：缺 live tail、批量动作、标签列、评分列；搜索缺 input/output 独立范围。
**影响**：日常看链路够用；"持续盯"与"批量处理"两类工作流缺失。

---

## 2. 链路详情

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 结构 | 观察树（observations）+ 每层可展开 | 瀑布 + span 侧栏（概览/属性/事件/关联 span/评分/评论） |
| IO 展示 | 多类型渲染：JSON / Markdown / 媒体 / 转录（`IOPreview`、`AdvancedJsonViewer`、`MarkdownJsonView`） | 纯文本两行摘要 + 全文 hover；属性 MSON 树 |
| 时间线 | 有（timeline 视图） | 瀑布即时间线 |
| 图视图 | Trace Graph（`features/trace-graph-view`） | **无** |
| 评分 | Scores 面板，可加任意 score config | 评分 tab，评估器 + 人工评分（scale 感知） |
| 评论 | 评论线程（可回复） | 评论（单层，无回复） |
| 加入数据集 | 详情页可直接入 dataset | 数据集页支持"从链路加入"（反向操作） |
| 元数据 | 任意 metadata JSON path 过滤与展示 | 属性按 `gen_ai.*/http.*/db.*` 分组展示 |

**差距**：无 graph view、无富媒体渲染、无评论回复、无详情页直达"加入数据集"。
**影响**：排障主路径不差；做数据集回归时操作绕。

---

## 3. 会话与用户

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 会话列表 | 有，可按用户/标签筛 | 有（`sessions.tsx`），按轮次/成本/错误筛 |
| 会话详情 | transcript + 会话级成本/评分 + 相关链路 | transcript（问/答）+ 轮次/成本/错误 |
| 用户页 | 独立 Users 页：每用户链路数、成本、评分 | **无**（只有 `user_id` 字段，无可点入口） |
| 会话评分 | 支持（scores 可挂在 session） | 评分为 trace/span 级 |

**差距**：Users 页缺失、会话级评分缺失。
**影响**：To C 场景里"这个用户为什么一直失败"要走 SQL；B 端影响小。

---

## 4. 评分体系

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 评分配置 | ScoreConfig 一等对象：numeric（min/max）/categorical（选项）/boolean，全局可复用 | `AEvalConfig` 带 `scale`（数字/分类/布尔），评估器自带 |
| 评分来源 | API / 人工 / 评估器 / 标注队列，UI 区分 | `source=human` 与评估器结果同表，列表区分 |
| 人工打分 | 任意对象（trace/observation/session） | trace/span 级，scale 感知表单（`trace.tsx:59`） |
| 按分数筛链路 | 支持（scores 是筛选字段） | **不支持** |
| 评分分析 | 分布、相关性、按模型/版本 | 分布 + 散点（pearson/spearman）+ 混淆矩阵 + 明细表（`score-analytics`） |
| 删除/批量删 | 有（batch: score-delete） | 单条删除 |
| evaluator 配置 | `scoreName/targetObject/filter/variableMapping/sampling/delay/timeScope/status`（`features/evals/types.ts`） | `name/kind/target/threshold/enabled/scale`；无 sampling、delay、历史回填 |

**差距**：score config 不是独立对象、不能按分数筛链路、评估器缺采样/延迟/回填。
**影响**：业务想加新评分维度要改代码；评估成本不可控（没有采样）。

---

## 5. 标注队列

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 队列模型 | 多队列，每队列绑定评分项（score configs） | 单默认队列 |
| 处理流程 | run 状态机：start/next/back/complete，带锁防重复领取（`annotation-queues/README.md`） | pending → 判定，无锁、无游标推进 |
| 对象 | trace / session / observation 都可入队 | trace |
| 批量入队 | 有 | 有（新） |
| 指派/进度 | 有（assignee、progress） | 无指派，只有总数/完成数 |

**差距**：队列不可配置、无锁、无对象扩展。
**影响**：多人同时标注会重复；业务方无法按"哪个维度"标注。

---

## 6. Prompt 管理

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 版本 | 有 | 有（`name + versions[]`，`APromptVersion`） |
| 标签 | `production`/`latest`/自定义 label，按 label 取版本（Redis 缓存 key 含 label） | **无 label** |
| 文件夹 | 有（`folders`） | 无 |
| 版本对比 | 有 | 有（diff 两版） |
| 版本指标 | 有 | 有（调用/错误/平均耗时/成本，来自 spans） |
| 依赖/引用 | 有（prompt dependency） | 无 |
| 保护 | 保护 label 防误删 | 无 |

**差距**：缺 label 与文件夹；"线上跑的是哪一版"只能靠 notes。
**影响**：多环境/灰度用不了；prompt 数量一多就找不到。

---

## 7. Playground

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 模型 | 多模型并列对比 | 单模型（`/ai/chat`） |
| 变量 | 从 prompt 解析 `{{var}}` | 同（`playground.tsx`） |
| 保存配置 | 保存/复用 playground 配置 | 无 |
| 工具/函数调用 | 支持 | 无 |
| 成本预估 | 有 | 无 |
| 从 trace/prompt 进入 | 有 | 可以从 prompt 版本进 |

**差距**：无对比、无保存、无工具。
**影响**：调 prompt 的核心动作（A/B 两个模型）做不了，只能来回改。

---

## 8. 数据集与实验

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 数据集 | items（input/expected/metadata） | 有（可新建、从链路取样、条目编辑） |
| 实验（dataset run） | 绑定 prompt 版本、批量跑、逐条结果 | 有实验 + 对比（基础） |
| 对比视图 | 逐条 diff + 图表 + 标注面板（`DatasetComparePage`） | 有对比接口，展示较基础 |
| 与 prompt 联动 | 强（run 记录 prompt 版本） | 弱（记录模型/参数） |
| 从观察加入 | batch action | 数据集页反向加入 |

**差距**：实验与 prompt 版本未打通；对比视图没有图表与逐条标注。
**影响**：回归测试能跑，但"看差异"效率低。

---

## 9. 模型与计价

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 模型定义 | 名称/匹配模式/单价/单位/分级价 | 名称/前缀匹配/单价/分级（`models` 页 + `/prices`） |
| 匹配方式 | 最长前缀 + 正则能力 | 最长前缀 |
| 缓存价 | 支持 cache read/write 价 | 支持 `cache_read` 单价 |
| 组织级价目 | 有 | 无（全局一份） |
| 成本口径 | 每 observation 计费 | 每 span 计费 + trace 汇总 |

**差距**：无组织/团队级价目、无正则匹配。
**影响**：多团队不同折扣价时要手工改全局表。

---

## 10. 看板与指标

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 自定义看板 | 有（widget + chart builder + 保存） | **无** |
| 固定概览 | 首页 KPI | 首页 KPI + 成本页 + 评估概览 |
| 指标查询 | 内置（基于自身数据） | 指标浏览器（Prometheus 只读） |
| 公开看板 | 有 | 无 |

**差距**：没有自助看板。
**影响**：管理层要"某应用近 7 天趋势"只能看固定页或自己拉 API。

---

## 11. 告警与监控

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 监控对象 | observations / scores(numeric/boolean/categorical) / billable units（`monitors/dataTable.ts`） | 服务指标（错误率/P95/成本）+ 评估计划 |
| 窗口与阈值 | 多窗口比较 + 阈值顺序校验 | 单窗口阈值 |
| 通知 | 通过 automations（Slack/PagerDuty/webhook/GitHub） | webhook 渠道 + 投递记录，静默委托内部平台 |
| 历史 | 告警历史页 | 投递记录 |
| 评估监控 | 支持（按分数阈值） | 支持（monitors 可绑评估器） |

**差距**：不能对"评分下降"直接告警（我们只能靠评估计划结果），通知渠道少。
**影响**：质量回归发现晚。

---

## 12. 自动化

Langfuse：`features/automations`，动作类型固定四类（`actionTypeLabels.ts`）：

```
WEBHOOK / SLACK / GITHUB_DISPATCH / PAGERDUTY
```

由 monitor 触发，可配置目标 URL、启用/停用、清理（prune）。

我们：**无**。所有"发现 → 处理"靠人。

**影响**：告警只能到内部平台，无法联动 GitHub/工单。

---

## 13. 话题（Topics）

Langfuse：LLM 摘要 + embedding + 聚类 + 命名 + 地图/快照 + 夜跑（详见 `topics-backend-design.md`）。

我们：三个菜单已删除；后端 `/patterns` 仍在（关键词打标 + 聚合），无 topic 落列、无 `topic:` 过滤。

**影响**：没有任何"用户意图"视图；等自动发现做完再回来。

---

## 14. 批量 / 标签 / 文件夹 / 评论

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 批量动作 | 8 种（`batchAction/types.ts`）：删 trace/score/dataset、trace/session/observation 入队、observation 入数据集、批量评估、实验对比 | 仅"入队" |
| 批量状态 | QUEUED / PROCESSING / COMPLETED / FAILED / PARTIAL | 同步执行，无任务态 |
| 标签 | trace/prompt/dataset 标签 + facet | **无** |
| 文件夹 | prompt/dataset 文件夹树 | 无 |
| 评论 | 线程（可回复）+ 草稿保护 | 单层评论 |

**影响**：数据治理（清理、打标、归档）没有工具，只能写脚本。

---

## 15. 访问与治理

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 组织/项目 | 多组织多项目 | 单实例多环境（prod/test） |
| 角色 | RBAC（owner/admin/member/viewer 等） | 无（API key + 只读/写两种模式） |
| SSO | 支持 | 无 |
| API key | 有 | 有（明文只回一次，存 hash 前缀） |
| 审计 | 有 | 有（`platform/audit`） |

**影响**：跨团队授权只能发 key；等保/审计场景需要 SSO 与角色。

---

## 16. SDK 与生态

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 第一方 SDK | Python / JS/TS | 无（只吃 OTLP） |
| OTel | 支持 | 支持（OTLP HTTP/gRPC） |
| 方言 | 自家 SDK + OTel gen_ai | OTel gen_ai + Phoenix + Langfuse 三种 |
| 框架集成 | LangChain/LlamaIndex/OpenAI 等 | 无 |
| AI Gateway | 有（代理多家模型） | 无 |

**影响**：业务接入要自己接 OTel；好在三种方言已覆盖主流。

---

## 17. AI 助手与公共 API

| 能力点 | Langfuse | 我们 |
|---|---|---|
| 页面内助手 | 有（in-app agent） | 有（AskAI，带页面事实与真实模型） |
| 工具调用/多轮 | 有 | 有（copilot 面板） |
| MCP | 有 | 无 |
| 公共 API | REST + SDK + Fern 定义 | OpenAPI 3.1（spec-first）+ Swagger `/docs` |
| 稳定性标注 | 有（unstable API） | 无（未区分） |

---

## 18. 收尾：把细节折回分数

| 域 | 权重 | 深度 | 主要依据 |
|---|---|---|---|
| 链路列表 | 13 | 65% | 四视图/peek/搜索范围已对齐；缺 live tail、批量、标签列 |
| 链路详情 | — | （并入上） | 六 tab 齐；缺 graph view、富媒体、评论回复 |
| 会话 | 6 | 70% | transcript 与指标齐；缺会话级评分 |
| 用户 | 3 | 0% | 无页面 |
| 评分 | 12 | 65% | 三类 scale + 人工分 + 分析齐；缺 score config 对象、按分筛链路 |
| 标注队列 | 5 | 50% | 有入队/判定；缺多队列、锁、指派 |
| Prompt | 9 | 55% | 版本/diff/用量齐；缺 label、文件夹 |
| Playground | 8 | 35% | 能真跑；缺对比/保存/工具 |
| 数据集实验 | 6 | 50% | CRUD + 对比；缺 prompt 联动、图表对比 |
| 模型计价 | 6 | 75% | 分级价 + 缓存价；缺组织级、正则 |
| 看板 | 5 | 30% | 无自助看板 |
| 告警 | 5 | 60% | 规则/投递/SLO；缺分数告警、Slack/PagerDuty |
| 自动化 | 3 | 0% | 无 |
| 话题 | 3 | 0% | 已删，待自动发现 |
| 批量/标签/文件夹 | 4 | 25% | 仅入队 |
| 访问治理 | 4 | 40% | key + 审计；无 RBAC/SSO |
| SDK/生态 | 4 | 45% | OTLP + 三方言；无 SDK/集成 |
| AI 助手 | 2 | 50% | 有面板与真实模型；无 MCP |
| 公共 API | 2 | 50% | spec-first；无 SDK |

加权 = **47.1 / 100**，与评分卡一致。

**如果要按"投入产出"排**（同样 1 人天谁能换更多分数）：
1. 评分：score config 对象 + 按分数筛链路（4 天，+5）
2. 批量动作 + 标签（4 天，+4）
3. Prompt label/文件夹（3 天，+4）
4. Playground 对比（4 天，+4）
5. 自动化 + 通知渠道（5 天，+3）

---

## 附：本次比对用到的 Langfuse 源文件

```
web/src/features/traces/TracesTable.tsx
web/src/features/search-bar/hooks/useFullTextSearch.ts
web/src/features/filters/config/traces-config.ts
web/src/features/topics/README.md, TopicRuleDialog.tsx, topicsRouter.ts
worker/src/features/topics/README.md, processTopicsExecution.ts, classifier.ts
web/src/features/scores/types.ts, schema.ts
web/src/features/evals/types.ts
web/src/features/prompts/README.md
web/src/features/datasets/README.md
web/src/features/annotation-queues/README.md
web/src/features/automations/actionTypeLabels.ts
web/src/features/monitors/components/MonitorForm.tsx
packages/shared/src/features/batchAction/types.ts
packages/shared/src/features/monitors/dataTable.ts
packages/shared/src/server/topics/cost-estimate.ts
```
