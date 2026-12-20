# 应用与智能体 IA 改造 + 5 轮浏览器 Review（2026-12-20）

## 目标与口径

- AI 可观测侧栏保持单入口「应用与智能体」（`/llm/apps`），页内用双 Tab 区分「应用 / 智能体」，保留 `/llm/agents` 深链；APM 菜单仍为「服务 / 链路 / 漏斗 / 服务地图 / 异常」。
- **应用** = 业务应用维度；**智能体** = 真实执行单元。只认显式 agent 标识，不用应用名、Dify `metadata.app_name`、Langfuse project 或 Dify `app_mode` 冒充智能体/智能体类型。
- 同时兼容 OTel GenAI、Dify Phoenix（OpenInference）、Langfuse v3 三种数据方言，不使用单一格式的假设覆盖其它格式。

## Langfuse 源码级参照

- 对照源码：`/tmp/langfuse`（commit `8c2cdc7`，2026-12-18）。
- Langfuse 把 Tracing、Sessions、Users、Agents 归在同一 Observability 导航组内；Agent 页面按真实 agent scope（`agent` / `isAgentRun`）查询，而不是把 Dify 应用模式或业务应用名当成 agent。
- Langfuse v3 没有与 OTel `ml_app` / Dify `metadata.app_name` 对应的业务应用字段；未上报应用字段时，本平台按 service 归并，并在应用页明确提示。
- 本平台参考其“实体维度收口在观测入口内”的做法，把应用与智能体合并为同一入口下的双 Tab，避免两个一级菜单看起来重复、说不清区别；同时保留两个深链，外部链接不破坏。

### 三方言归属

| 方言 | 应用 `app` | 真实智能体 `agent` | 应用模式 / 类型边界 |
|---|---|---|---|
| OTel GenAI | `ml_app` → `gen_ai.app.name` → `app.name` → `ai.app.name` | `gen_ai.agent.name` / `agent.name` / `ai.agent.name` 等显式 agent 字段 | `agent_type` 只读显式 agent 类型 |
| Dify Phoenix | 根/非节点 span 的 `metadata.app_name`、`metadata.app_id` | 真实 `metadata.agent_name` / `agent_name` / `agent.name`；节点内 `metadata.app_name` 是节点标题 | `metadata.app_mode` 只进 `app_mode`，不写 `agent_type` |
| Langfuse v3 | 无业务应用字段时按 `service` 归并 | `agent.name`、`gen_ai.agent.name`、`attributes.agent.name`、`attributes.gen_ai.agent.name`、`lc_agent_name` | `kind=agent` 且未上报类型时补 `agent`；project 不当命名空间 |

## 5 轮浏览器 Review

| 轮次 | 覆盖范围 | 发现与修复 | 证据 |
|---|---|---|---|
| Round 1 | 1440 浅色应用/智能体页、单入口、双 Tab、侧栏唯一高亮、ARIA、KPI、3 应用 / 3 智能体 | 应用列初始 16% 过窄 → 重新分配列宽，应用名与子信息可读 | `/tmp/ai-review-r1.mjs`、`/tmp/pw-mcp/ai-review-r1-*.png` |
| Round 2 | 应用搜索/清除、p95 排序、`service` 深链、行下钻、应用行「智能体」、越界页码 | 旧 `/llm/apps?app=...` 未迁移成 `q`；成本/评估入口未携带 app；应用列仍偏窄 → 修复迁移、入口参数和列宽 | `/tmp/ai-review-r2.mjs`、`/tmp/pw-mcp/ai-review-r2-apps-fixed.png` |
| Round 3 | 智能体页 3 行 / 6 KPI / 活跃点 / 相对时间；「工作流」筛选空态；搜索、空态、清除、行下钻、所属应用回跳、越界页码 | 确认 Dify `app_mode=workflow` 没有进入智能体类型筛选；空态与回跳正常，仅既有 favicon 404 | `/tmp/ai-review-r3.mjs`、`/tmp/pw-mcp/ai-review-r3-agents.png` |
| Round 4 | 成本页 app 过滤五维；评分记录 app 过滤与智能体候选收窄；1100 / 1920 / 深色；APM 菜单 | 成本后端 `total/by_model/by_service/by_namespace/series/SLO` 忽略 `app`；span app 过滤漏掉子 span → 改为 trace 级应用归属并在带 app 时回退明细；1100px 应用表子信息与操作列裁切 → 加 `.apps-table-wrap` 与窄屏列宽 | `/tmp/ai-review-r4.mjs`、`/tmp/pw-mcp/ai-review-r4-*.png` |
| Round 5 | 全链路：双 Tab 查询保留、搜索/空态/排序/分页/深链、行与三按钮下钻、双向下钻、智能体全流程、11 个 AI 菜单逐项点击、APM 5 项逐项点击、1100/1920/深色、console | 发现评分记录先选智能体再切换应用时旧 agent 过滤残留导致空表 → 在 `appSel`/`win` 变化时重置 agent 过滤；另修正 `ui-ai-sweep` 对幂等跳过文案的断言 | `/tmp/ai-review-r5.mjs`、`/tmp/ai-review-r5-result.txt`、`/tmp/pw-mcp/ai-review-r5-*.png` |

## 关键实现

- IA：`src/pages/ai-entities.tsx` 提供 `/llm/apps` 与 `/llm/agents` 双 Tab 容器；侧栏 `PATH_ALIAS` 把 `/llm/agents` 归到唯一入口「应用与智能体」。
- 应用清单：`src/pages/applications.tsx` + `src/styles.css`，列宽、子信息换行、操作区、排序、分页和空态完整保留；行快捷入口携带上下文：
  - 链路：`/traces?panel=table&filter=kind:llm app:<app>`
  - 成本：`/cost?app=<app>`
  - 评估：`/quality?tab=scores&app=<app>`
  - 智能体：`/llm/agents?q=<app>`
- 成本 app 过滤：`server/internal/store/sqlite/rollup.go`、`analytics.go`、`sqlite.go` 与 `server/internal/store/doris/where.go`。带 `app` 时禁止聚合 rollup 并回退明细；span 的 app 过滤按所属 trace 归属，避免 LLM / 工具子 span 漏算。
- 评分记录：`src/pages/quality.tsx` 增加 `appSel`/`win` 变化时清理旧 `agentFilter`，防止下拉值已消失但仍过滤成空表；`agentApi.scores` 按 app 取数，候选收窄为当前应用下的智能体。
- 测试：新增 `server/internal/api/cost_app_filter_test.go`、`server/internal/store/doris/where_test.go`；`scripts/test/ui-ai-sweep.mjs` 同时识别「已加入标注队列」与幂等跳过的「已在标注队列中」。

## Round 5 实测证据

环境：`http://127.0.0.1:5273`（Vite）与 `http://127.0.0.1:18700`（最终静态产物 + API 代理），namespace `ns_9ca088ccba`，6h 窗口。

- Round 5 浏览器脚本：**30/30 通过**，包括：
  - 应用页：3 行、5 KPI、Dify 搜索、`no-such-app` 空态、p95 降/升序、size=1 翻页、改页大小、page=99 回退、`service=review-orders`、旧 `app=` → `q=`。
  - 应用行：整行、链路、成本、评估、智能体五个入口；成本 `Dify Refund App` 为 `$0.0004 / 1 调用 / 120 Token`，清除后恢复全局 `$0.0020 / 3 调用`；评分记录只显示目标应用 4 条。
  - 组合筛选：评分记录选 `DifyRefundAgent` 后切 `Shop Assistant`，旧智能体条件清空，显示 4 条 `ShopAgent`；清除应用后恢复 12 条。
  - 智能体：3 行、6 KPI、3 个活跃点、`工作流`/`对话流` 空态、搜索/空态/清除、行下钻 `agent:DifyRefundAgent`、所属应用回跳、翻页与 page=99 回退、刷新按钮。
  - 菜单：11 个 AI 可观测菜单逐项点击路由/高亮/无错误；APM 5 项保持「服务 / 链路 / 漏斗 / 服务地图 / 异常」并逐项命中高亮。
  - 响应式：1100px 应用/智能体无页面横向溢出、无控件越界；应用表内 `scrollWidth=clientWidth=792`，链路/成本/评估按钮完整可点；1920px 无溢出；深色主题对比度约 `18.01:1`。
- 最终构建：`e90b9a6-12-20 18:22`，静态 `/tmp/obs-ai-audit.8zbZLs/ui/build.txt` 与 `GET /api/v1/meta` 的 `ui_build` 一致；内嵌二进制为同一版本。

## 最终自动化回归（最新产物）

- 后端：`go test ./server/internal/ingest ./server/internal/store/sqlite ./server/internal/api ./server/internal/store/doris -count=1` 全部通过；`go build ./...` 通过。
- 前端/脚本：`npx tsc --noEmit` 通过；`python3 -m py_compile scripts/test/ai-3format-accuracy.py` 与相关 `node --check` 通过。
- 浏览器套件：
  - `ui-nav` **53/53**
  - `ui-ai-extras` **34/34**
  - `ui-ai-review` **33/33**
  - `ui-ai-pagination` **18/18**
  - `ui-ai-sweep` **38/38**
  - `ui-apm` **10/10**
  - `ui-llm` **17/17**
  - `ui-entity` **12/12**
- 仅有既有 `/favicon.ico` 404；无业务 console error。

## 边界与说明

- 本轮没有改动 APM 菜单名称或顺序；APM 与 AI 可观测的职责边界保持不变。
- 1100px 下应用表头如「错误率」等窄列会自然换行，但文字和操作无裁切，属于可读布局；完整模型名继续通过 `title` 提供。
- 深色成本页既有 `card-sub` 单行省略保留 `title`，非功能阻断；未在本轮扩大改动面。
- 本轮开始前仓库已有约 100 个未提交改动，已全部保留；未执行 reset / clean / commit / 新建分支。临时脚本与截图只放在 `/tmp` 和 `/tmp/pw-mcp`。
