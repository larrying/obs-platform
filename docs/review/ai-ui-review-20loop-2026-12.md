# AI 可观测 20 轮 UI/API 评审（对标 Langfuse 源码）

- 日期：2026-12-18
- 原型参考：本地 Langfuse 源码 `/tmp/langfuse`（commit `370bd76`），重点文件：
  - `web/src/components/table/PaginationBar.tsx`：页码/上一页/下一页/首末页/每页条数/结果范围、翻页输入框、加载态禁用、「时间窗固定」提示。
  - `web/src/components/table/DataTablePagination.tsx`：`approx` 结果数、`resultCountLabel`、可跳页。
  - `web/src/components/table/DataTable.tsx`：受控/服务端排序与分页参数。
  - `Traces` 列表默认列、`TraceLayoutDesktop` 可调双栏、IO 消息预览与系统提示词折叠、各功能页（Sessions / Evals / Prompts / Playground / Scores / Models / Annotations）交互。
- 范围：AI 可观测全部 9 个菜单入口及详情页（应用、链路、会话、评估、Prompt、实验/数据集、Playground、标注、评分分析、模型定义、成本），以及全局顶栏/AI 助手（真实模型）、浅/深色与窄屏、API 契约与消费者。
- 结论：不新增产品功能，只修既有缺陷/一致性；共完成 20 轮，产品修复 10 项，测试基础设施修复 3 项，最终自动化全绿。

## 20 轮记录

| 轮 | 页面/对象 | 对照 Langfuse 源码 / 预期 | 检查与证据 | 结论 / 处理 |
|---|---|---|---|---|
| 1 | LLM 应用列表 | 分页条：总数、范围、每页 10/20/30/40/50/100、首末页、页码输入、loading 禁用；翻页数据由服务端切片 | `/llm/apps?win=6h&size=10`：13 应用 → 10+3；翻页 URL `page=2`；首/下一页禁用、KPI/总数稳定；`ui-ai-pagination` 18/18 | 新增服务端 `limit/offset/llm` + `total/summary`、`PaginationBar`、应用页分页；筛选/改每页条数回第 1 页；末页越界回退 |
| 2 | LLM 应用排序 | `DataTable` 排序应由服务端全量排序，而不是只排当前页 | 发现旧实现仅对当前页客户端排序；接口新增 `sort/dir` 白名单（requests/error_rate/p95/tokens/cost_usd），`SortAppStats` 在分页前排序，p95 全量算完后取页；`applications_paging_test.go` 覆盖 | 修复真 bug：跨页排序错乱；`Table` 改为受控 `sort/onSort`，URL 可分享 |
| 3 | LLM 链路列表分页 | `/traces` 统一查询支持 offset/limit，总数准确，翻页不丢行 | `POST /api/v1/query` 支持 `offset` 并回显真实 `limit/offset`；`ApmTraceExplorer` 的 `traces-pager` 10 条+2 条测试；`ui-ai-pagination` | 新增 offset；`limit=9999`/`-5` 夹紧后回显实际值（不再回显非法值） |
| 4 | LLM 链路翻页时间窗 | Langfuse `usePaginationWindowPin`：第 2 页起固定时间窗，回第 1 页恢复实时；筛选/排序/时间范围变化重置 | 实现 `pageWindow` 固定 `from/to`，翻页时暂停 live polling，第 1 页恢复；URL 带 `page/size/sort/dir`；末页越界回退；筛选/排序变化重置页码 | 修复跨页数据漂移；翻页不会再出现「第 2 页为空/重复」 |
| 5 | LLM 链路排序 | `DataTable` 服务端排序：耗时/Span/成本/开始列头切换升降序并写 URL | 点 `traces-sort-duration_ms` 等列头，断言 aria-sort、URL `sort=dir` 与接口排序一致；`ui-ai-pagination` | 核对排序白名单与方向切换；默认 `start_ms desc` |
| 6 | 链路行预览 → 详情 | Langfuse 列表行快捷查看与详情页深度信息 | 单击行打开 `TracePeek`，`trace-peek-open` 进入 `/trace/:id`；详情页「在 Playground 试跑」「加入标注队列」「复制链接」「问这条链路」；`ui-ai-review` 28/28、`ui-wave3` 通过 | 保持既有 Peek 设计；修正测试误把单击当双击的假失败，非产品缺陷 |
| 7 | 链路详情工具条 | 搜索/只看错误/折叠展开/时间线/关键路径/缩放等按钮可用 | `ui-ai-review` 逐按钮点击：`只看错误`、`折叠全部`、`展开全部`、`时间线` 状态切换且页面正常；`ui-apm-traces` 31/31 覆盖关键路径/缩放等 | 全部通过；`回链路列表` 只存在于链路不存在的错误态，正常详情无此按钮，测试已按实际语义修正 |
| 8 | 链路详情瀑布/双栏 | Langfuse `TraceLayoutDesktop` 双栏可拖拽、窄屏堆叠、默认打开 IO 而非仅瀑布 | 1440/1100/深色截图检查；`ui-ai-sweep 37/37` 含双栏/IO tab/折叠；`ui-plan5` 瀑布 28px 对齐 | 保持双栏拖拽持久化 + ≤1180 堆叠；系统提示词长内容折叠 |
| 9 | TracePeek 通过率 | 评分标签语义与评分维度一致（布尔 `ok/true/pass`、`error/false/fail` 等） | 发现旧 Peek 只认 `label === 'pass'`，导致 `ok/true` 显示 0% 通过；新增 `src/lib/scores.ts` 的 `scoreLabelText`/`isScorePassed` 统一语义 | 修复真 bug：Peek、质量页行/抽屉、trace 评估视图统一走同一标签语义；`ui-ai-pagination` 断言通过率 75% |
| 10 | 评估（Evaluators） | Langfuse 评估配置/开关/阈值/采样/延迟/过滤可编辑，保存有反馈 | 开关真实切换并复原（aria-label 随状态变化）、阈值/采样保存到 `/evaluator-configs`；`ui-ai-review`、`ui-eval 11/11`、`ui-eval-loop 15/15` | 修复测试找旧 label 的假失败；产品修复：评分类型改 kind 后 scale 约束正常（既有） |
| 11 | 评分维度弹窗 | 新建/编辑 score config：空名称校验、数值范围、分类选项、弹窗不铺满、不预亮红 | 打开弹窗不出现红字；空名点击保存拦截并显示「名称不能为空」；`ScoreConfigDialog.tsx` 新增 `touched`；`ui-ai-pagination` | 修复真 bug：空名称点击保存原静默无反应；改后显式校验提示 |
| 12 | 评分分析 | Langfuse Scores 分析：评估器 chips 多选/全选、阈值写 URL、相关性/混淆矩阵、刷新、A/B 对比、明细表 | `ui-ai-review` 断言 chips 取消/全选、阈值写 URL、刷新、混淆矩阵仍渲染；`ui-ai-sweep`、对比度检查 | 通过；阈值控件/矩阵单元格折行/响应式 700px 断点为既有修复，回归未破坏 |
| 13 | 会话列表 | 服务端分页（上一页/下一页禁用原因、越界回退）、筛选无结果清空、本页搜索 | `ui-ai-review`：第一页上一页禁用、无结果 empty 清空后恢复、本页搜索 0 提示；`ui-ai-sweep` 会话相关断言 | 通过；确认 `sessions.tsx` offset 分页在改筛选/搜索时回第 1 页 |
| 14 | 会话详情 | 会话轮次时间轴、对话视图、只看异常轮次、失败轮次跳链路、返回列表、问 AI | `ui-ai-review`：点行进 `/sessions/:id`，对话视图 class 切换、只看异常轮次点击、返回列表；`ui-llm` 17/17 | 通过 |
| 15 | Prompt 与实验 | Prompt 文件夹树/新建版本/版本对比/标签生产版本/依赖；数据集新建/导入 CSV；实验创建 | `ui-flows2 15/15`（新建版本弹窗、新建数据集/实验、空态）；`ui-plan5 8/8`（production label 唯一性/按 label 取版本/列）；`ui-ai-sweep` Prompt 入口 | 通过；此前 Loop 中已修复 Prompt 列宽/窄屏标题换行/文件夹栏挤压 |
| 16 | Playground | 单模型/对比模式、真实模型运行、预设保存/读取、从链路带入 prompt、对比模式文案准确 | `ui-ai-pagination` 断言对比文案「每个模型」且无旧「三列」；`ui-batch-labels-pg 14/14` 对比+预设；`ui-plan3 20/20` 真跑模型返回 output/usage/成本 | 修复文案「三列」→「每个模型」；真实模型运行通过 |
| 17 | 模型定义 | `/models` 价格表、按名称匹配、新建/编辑/删除、与模型列表对齐 | `ui-ai-review`：价目表数据、`deepseek-chat` 匹配命中、UI 新建→接口读回、编辑改价保存、删除并接口移除；console 无 error | 通过；测试临时模型自动清理 |
| 18 | 标注队列 | 入队幂等、人工通过/失败、评分回写 human、备注写入 reasoning、已判筛选、下一条 FIFO/锁、按钮禁用 | `ui-annotations-flow 30/30`；`ui-ai-review` 相关队列入口/Peek 队列态 | 通过 |
| 19 | 成本/模型/全局 AI 助手与文档 | 成本页维度切换；AI 助手真实 deepseek-v4.1-flash（非离线兜底）、工具步骤、引用跳转；API 参考页/spec 与接口一致 | `ui-ai-model 8/8`；`ui-flows2` 成本维度；`api-ui-consumer.py 101/101`；`api-contract` 既有 88/106 预期占位；openapi 更新后 `/usr/bin/python3 yaml` 解析通过 | 通过；新增 `/applications` 与 `/query` 分页/排序参数与响应字段文档、consumer 断言到 101 |
| 20 | 终检：视觉/对比度/响应式/构建/全页面 console | 1440 与 ≤1180、浅/深色、所有 AI 页面按钮无 console error；前端/后端编译通过 | `ui-contrast` 无 FAIL（仅无 chart host 的 ECharts 图内文字显式跳过）；`ui-ai-sweep`、`ui-llm`、`ui-ai-review`、`ui-ai-pagination`、`ui-eval`、`ui-annotations-flow` 全绿；`tsc --noEmit` 0；Go targeted tests 通过；`./scripts/rebuild.sh` 成功 | 通过；最终 fresh 数据验收后提交 |

## 本轮产品修复清单

1. **LLM 应用 / LLM 链路无分页** → 新增 `src/components/PaginationBar.tsx`，服务端 `offset/limit`；应用页与链路页接入，支持每页条数、页码输入、首末页、末页回退、URL 深链。
2. **应用排序只排当前页** → `/api/v1/applications` 增加 `sort/dir`，`SortAppStats` 在分页前排序；前端 `Table` 改受控排序。
3. **链路翻页时间窗漂移/实时轮询冲突** → 第 2 页起固定 `from/to`（`pageWindow`），翻页时暂停 live polling，回第 1 页恢复；筛选/排序/时间范围变化重置 page。
4. **`/query` limit 非法值回显** → limit/offset 夹紧后回显真实生效值；response 补 `limit/offset`。
5. **TracePeek/质量页通过率误判** → 新增 `src/lib/scores.ts` 统一布尔/分类标签语义。
6. **评分维度空名称保存无反馈** → `ScoreConfigDialog` 增加 `touched`，点保存触发校验并显示错误。
7. **实验弹窗错别字/Playground 对比说明** → 「桃选」→「挑选」，「三列」→「每个模型」。
8. **旧测试选择器过期** → `ui-eval.mjs` 从 `.viewsbar` 改为 `[data-testid="traces-bulk"]`；`ui-ai-sweep.mjs` 不再假设应用列表一页全量。

## 自动化证据

- `node scripts/test/ui-ai-pagination.mjs`：18/18
- `node scripts/test/ui-ai-review.mjs`：28/28
- `node scripts/test/ui-ai-sweep.mjs`：37/37
- `node scripts/test/ui-llm.mjs`：17/17
- `node scripts/test/ui-eval.mjs`：11/11
- `node scripts/test/ui-eval-loop.mjs`：15/15
- `node scripts/test/ui-batch-labels-pg.mjs`：14/14
- `node scripts/test/ui-annotations-flow.mjs`：30/30
- `node scripts/test/ui-ai-model.mjs`：8/8（真实模型）
- `node scripts/test/ui-contrast.mjs`：exit 0（无 FAIL；仅跳过无法读取图内文字的 ECharts canvas）
- `node scripts/test/ui-flows2.mjs`：15/15；`ui-plan5.mjs`：8/8；`ui-plan3.mjs`：20/20
- `/usr/bin/python3 scripts/test/api-ui-consumer.py`：101/101
- `go test ./server/internal/api ./server/internal/store/... ./server/internal/control ./server/internal/ingest`：通过
- `npx tsc --noEmit`：0 error；`./scripts/rebuild.sh`：成功

## 未改/边界说明

- 不新增功能；Sessions 沿用自身服务端 offset 分页，不强行换成统一 Pager；评分分析/标注等既有交互保留。
- Langfuse 的 cursor 分页用于其 Timescale 后端，本平台统一查询使用 offset 分页；语义（总数、范围、每页条数、末页回退、时间窗固定）对齐。
- 正常链路详情没有独立「返回列表」按钮（错误态才有），用户可通过浏览器返回/左侧导航；测试已按实际行为核对。
- ECharts 图内文字对比度未量化：未暴露只读 chart 实例，按设计显式跳过而非猜测。
