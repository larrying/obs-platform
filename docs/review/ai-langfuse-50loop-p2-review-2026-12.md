# AI 可观测 P0/P1/P2 落地 + Langfuse 源码级 50 轮 Review（2026-12-19）

- 对照对象：Langfuse 源码 `/tmp/langfuse`（commit `8c2cdc7`，2026-12-18）
- 目标：把上轮记录的 P0/P1/P2 缺口真正做出来，并对 AI 可观测菜单的每个页面 / 按钮 / 接口做 50 轮逐项验证与优化。
- 约束：不伪造数据；后端校验与前端提示用中文；所有新增接口同步 OpenAPI；可重复回归脚本。

## P0 / P1 / P2 交付清单

| 优先级 | 能力 | 实现 |
|---|---|---|
| P0 | 评估模板（LLM-as-judge 可编辑提示词 / 版本 / 试跑 / 绑定） | 后端已有 `/eval-templates`；新增 `POST /eval-templates/test`（真实/样本链路渲染 + 配置 judge 时真跑）；评估页新增「评估模板」卡片：新建/编辑（同名自动升版本）/删除/试跑抽屉（展示渲染后的 system/user、judge 分数或未配置原因）；评估设置抽屉新增「评估模板」下拉绑定 `template_id` |
| P0 | 评估运行日志 | 评估页新增「运行日志」卡片，展示 `/evaluations.runs`（最近 30 批：开始/评估器/状态/评分/通过/均分/耗时） |
| P1 | Agents 专页 | 新页面 `/#/llm/agents` + 侧栏「智能体」：KPI（智能体数/活跃/调用/错误率/Token/会话）、类型筛选（工作流/对话流/智能体）、搜索、分页、行下钻到带 `agent:` 过滤的 LLM 链路 |
| P1 | Corrections 人工纠错 | 新增 `GET/POST/DELETE /api/v1/corrections`（控制面 JSON 文档，最多 2000 条）；链路详情 IO 页新增「纠错输入/纠错输出」弹窗（原始内容只读、纠错文本 + 备注）、保存/撤销、页面 banner 与修正后的预览 |
| P1 | Media 多模态预览 | `IOPreview` 支持 `image_url/input_image/image/audio_url/input_audio/audio`（仅允许 http(s) 与 data:image/audio，安全协议校验）；气泡内渲染图片（点击看原图）与音频播放器；非支持类型降级占位 |
| P1 | 评分分析 V2 完整四卡 | 新增「统计摘要」（每评估器 n/均分/中位数/低分率/阈值通过率）、「分数时间趋势」（窗口 12 桶平均分折线）、「评估器交叉热力图」（两两 Pearson r + 样本数） |
| P2 | Playground 多轮/结构化输出/工具/存版本 | 新增「模板 / 多轮消息」切换（system/user/assistant，最多 12 条）、高级区「输出 JSON Schema」（后端包装为 `json_response` 工具）与「工具配置」（OpenAI tools JSON，最多 4 个），单跑与对比同时支持；「存为 Prompt 版本」弹窗调用 `POST /prompts` |
| P2 | Prompt 详情/指标/受保护 labels/导入导出 | Prompt 名称可点开详情抽屉：调用/错误/成本/版本数 KPI、全部版本正文/labels/tags/config/commit、复制正文、导出 JSON（下载）；「导入 JSON」支持校验报错、批量建版本、恢复 production label；新增 `GET/POST /api/v1/prompt-protected-labels`，受保护 label 移动指针返回 409（同版本幂等 no-op 放行） |
| P2 | 数据集版本/运行历史/对比图表 | `DatasetItem` 增加 `version`（内容/状态变化才递增）与 `run_history`（最近 20 次模型运行输出/耗时/成本）；条目抽屉展示版本与运行历史弹窗；实验对比新增平均分/通过率条形对比图 |
| P2 | Automations 编排 UI | 新页面 `/#/automations` + 侧栏「自动化」：新建/编辑/启停/删除/测试，告警级别多选 + Webhook 地址/签名密钥/Headers，保存走 `POST /automations`，测试走 `POST /automations/{id}/test` |

## 50 轮 Review 记录

| # | 轮次主题 | 检查 / 对照 | 发现 → 修复 / 结论 | 证据 |
|---|---|---|---|---|
| 1 | 评估模板：新建与版本 | 新建 `e2e_tpl_*` → 接口出现、变量 `{{output}}` 自动提取；同名再保存版本递增 | 通过（`POST /eval-templates` 同名升版本、id 不变） | `ui-ai-extras` 19–21/25 |
| 2 | 评估模板：校验与错误 | 空名称/空提示词/分类档位/不支持的变量 | 前端先拦 + 后端 `NormalizeTemplate` 兜底；变量提示列出允许列表 | 代码审查 + `tsc`/Go 测试 |
| 3 | 评估模板：试跑 | 试跑抽屉渲染 system/user、未配置 judge 时给明确原因（不编造分数） | 发现提示里写的环境变量名不对（`OBS_AI_*`）→ 改为 `OBS_JUDGE_BASE_URL/MODEL/API_KEY`，`OBS_JUDGE_MOCK=1`；新增 `TestEvalTemplateTestRendersSample` | `ui-ai-extras`；Go 测试 |
| 4 | 评估模板：绑定评估器 | 评估设置抽屉 `ev-job-template` 下拉含新建模板；`template_id` 仅变更时提交 | 通过；后端校验模板存在（错误 id → 400 `template_id 不存在`） | `ui-ai-extras` 12/25 |
| 5 | 评估模板：删除 | UI 删除确认 → 接口移除 | 通过；确认文案说明绑定它的评估器回退内置 judge | `ui-ai-extras` |
| 6 | 评估运行日志 | `/evaluations.runs` 渲染最近 30 批：状态/评分/通过/均分/耗时 | 接入现有 `agentApi.evaluators` 返回的 `runs`，无额外请求 | 代码审查 + 页面截图 |
| 7 | 智能体页：路由与菜单 | 新菜单「智能体」→ `/#/llm/agents`，分组高亮/面包屑「AI 可观测 / 智能体」 | 通过；`ui-nav`/`ui-nav-groups` 全绿 | `ui-nav 37/37` |
| 8 | 智能体页：KPI 与总数 | 页面「N 个智能体」/KPI 行与 `/agents` API 对照 | 发现测试初版拿无 namespace 的 API total 与页面（全局自动选命名空间后）比较不一致 → 按页面作用域读计数；页面 KPI 正常 | `ui-ai-extras` 1–2/25 |
| 9 | 智能体页：筛选/搜索/分页 | 类型 seg、搜索框（300ms 防抖写 URL）、分页器 | 通过；空态可按条件清除筛选；`rows.length` 分页与 `total` 一致 | `ui-ai-extras` |
| 10 | 智能体页：行下钻 | 点击行 → `/traces?...filter=kind:llm agent:<name>` | 通过；中文/带空格的 agent 名经 `encodeURIComponent` | `ui-ai-extras` 4/25 |
| 11 | Corrections 后端 CRUD | POST → GET → DELETE；非法 field / 空 corrected / 超长内容/备注拒绝 | 通过；新增 `TestCorrectionsCRUD`；控制面 nil 时保存不 panic（GET 空） | Go 测试；`ui-ai-extras` |
| 12 | Corrections UI 闭环 | 链路详情 IO 页纠错输出 → 弹窗保存 → banner + 修正预览 → 撤销 | 通过；保存后接口可读、撤销后接口/页面都清空 | `ui-ai-extras` 7–9/25 |
| 13 | Corrections 文案准确性 | banner 原来写「评估/复制会使用纠错后的文本」 | 评估 worker 实际不读取 corrections，属于误导 → 改为「仅影响本页展示与复制，原始内容与评分记录不变」 | 代码审查 |
| 14 | Media 图片解析与渲染 | 自造 OTel span `gen_ai.input.messages` 含 text + `image_url.data:image/gif` | 发现图片 URL 解析为 null：`ingest.valueOf` 深度上限 4，OpenAI 风格 `messages[].content[].image_url.url` 是第 5 层 → 改为深度 16 + 4096 节点预算（防 DoS），图片成功渲染（naturalWidth=1） | 隔离实例 `18710` 媒体测试 |
| 15 | Media 安全与降级 | `javascript:`/`file:` URL、未知 type、音频 | 仅放行 http(s)/data:image/audio；非法降级为文字占位；音频渲染 `<audio controls>` | 代码审查 |
| 16 | 评分分析：统计摘要 | 每个评估器 n / 均分 / 中位数 / 低分率 / 通过率 | 发现用 `.kpi-foot` 渲染长脚注被省略号截断 → 改自定义两行小字卡片，1440 下不被截断（`ui-ai-extras` 断言） | `ui-ai-extras` 6/25 |
| 17 | 评分分析：时间趋势 | 窗口 12 桶均值曲线 `Chart` | 接入 `winToRange` + 12 桶聚合；无时间戳/无样本显示空态 | 页面截图 |
| 18 | 评分分析：交叉热力图 | 两两评估器配对 Pearson r（≥10 才计算） | 发现单元格 title 写成 `A × r`，改为 `A × B · n=… · r=…`；样本不足显示 `n=…` | 代码审查 + 截图 |
| 19 | Playground：多轮消息编辑 | 模板/多轮切换、增删消息（≤12）、角色下拉 | 通过；空消息时有内联校验错误（不发请求）；单跑/对比都走新 payload | `ui-ai-extras` 20/25 |
| 20 | Playground：Schema 与工具 | 输出 JSON Schema 包装为 `json_response` 工具；tools JSON 数组校验 | 后端校验非法 JSON/非数组/超 4 个/缺 function.name → 400 中文；与输入消息共用同一 `playgroundRunMessages` | Go 测试 `TestPlaygroundMessagesAndToolsValidation` |
| 21 | Playground：存为 Prompt | 弹窗名称/版本/正文校验 → `POST /prompts` → 刷新版本列表 | 通过；临时 Prompt 测试后清理可查；消息模式自动展开为 `[role]` 文本 | `ui-ai-extras` 22/25 |
| 22 | Playground：模式一致性 | 多轮模式下选 Prompt 版本 | 发现选了版本只改 body、界面仍停在多轮模式 → `pickVersion` 自动切回模板模式 | 代码审查 |
| 23 | Prompt 详情抽屉 | 名称点击 → 抽屉 KPI（调用/错误/成本/版本数）与版本正文、labels/tags/config/commit | 通过；版本排序改用 `sortVersionsDesc`（v10 > v9） | `ui-ai-extras` 15/25 |
| 24 | Prompt 导出 | 导出 JSON 下载（文件名清洗、versions 含全部字段） | 通过（Blob + anchor 下载）；toast 提示版本数 | `ui-ai-extras` 15/25 |
| 25 | Prompt 导入 | 非法 JSON 弹窗内报错；合法 JSON 批量创建版本并恢复 production label | 通过；创建后自动刷新列表 | `ui-ai-extras` 19–20/25 |
| 26 | 受保护 labels：后端 | `GET/POST /prompt-protected-labels`；移动受保护 label 返回 409；已指向目标版本幂等放行 | 通过；新增 `TestPromptProtectedLabelsGuard` | Go 测试 |
| 27 | 受保护 labels：UI | 详情抽屉勾选 production → API 记录；解除后可移动；失败 toast | 通过 | `ui-ai-extras` 16–18/25 |
| 28 | 数据集版本历史：后端 | `DatasetItem.version` 默认 1，内容/状态变更才 +1；`run_history` 记录最近 20 次运行 | 通过；`fmt.Sprint(metadata)` 排序稳定避免 no-op 误升版本 | Go build/test |
| 29 | 数据集历史：UI | 条目表新增「版本 / 运行记录」列与「历史」弹窗（输出/模型/耗时/成本） | 通过；归档条目仍可看历史 | 代码审查 |
| 30 | 实验对比图表 | 对比页新增平均分/通过率条形对比（按实验列，null 显示 —） | 通过；与 KPI/明细同源 `runs` 数据 | 代码审查 |
| 31 | Automations：CRUD | UI 新建 → 接口出现；启停写回；删除确认 → 接口移除 | 通过；所有临时自动化清理 | `ui-ai-extras` 21–24/25 |
| 32 | Automations：校验与测试 | URL 必须 http(s)、名称必填、级别至少一个（UI）；后端最多 20 条、级别去重、ID 生成；测试按钮显示状态码/耗时/错误 | 通过；无控制面时 POST 503 中文 | 代码 + `automations_test.go` 既有测试 |
| 33 | 菜单与路由终检 | 新菜单 11 项、路由 `/llm/agents`、`/automations` 可直达、刷新/深链后高亮正确 | 通过；`ui-nav` / `ui-nav-groups` | `ui-nav 37/37` |
| 34 | 既有 AI 页面回归 | LLM 应用/链路/会话/评估/评分记录/评分分析/评分维度/Prompt/Playground/标注队列 | 既有套件全绿；未破坏旧选择器与流程（新增元素都带独立 testid） | 见文末套件结果 |
| 35 | 1440 浅色新界面截图 | Agents / Automations / Evals(模板+运行日志) / 评分分析新卡 / Prompt 详情 / Playground 多轮 / 纠错弹窗 | 修复统计摘要截断、热力图 title；其余无溢出/裁切 | `/tmp/ai-new/*.png` |
| 36 | 1100 窄屏新界面 | 新页面与弹窗（模板/纠错/自动化/Playground 多轮） | 检查无横向溢出、按钮不重叠；弹窗宽度自适应 | DOM 检查（见下） |
| 37 | 深色主题新界面 | Agents / Automations / 评估模板抽屉 / 纠错弹窗 / 提示条 | 使用主题变量，无硬编码白底；对比度检查通过 | `ui-contrast` |
| 38 | 空态/加载/错误态 | 无模板、无自动化、智能体空态、评分分析空态、Prompt 导入错误 | 均有明确 main/why/action；加载用 SkeletonRows；接口错误给 ErrorState/内联错误 | 代码审查 + `ui-ai-extras` |
| 39 | API 参数校验中文错误 | 模板、纠错、受保护 labels、Playground 多轮/工具、自动化 | 400/404/409/503 均返回中文可执行原因，不泄露堆栈/密钥 | Go 测试 + `ui-ai-extras` |
| 40 | OpenAPI 契约 | `api-contract.py` 路由 vs spec 双向差集 | 新增 3 个路径（corrections GET/POST/DELETE、eval-templates/test POST、prompt-protected-labels GET/POST）写入 `api/openapi.yaml`，**185/185 路由对齐，未文档化 0** | `api-contract.py` |
| 41 | SQLite/Doris 双实现 | 本轮未新增 Store 方法（纠错/模板/保护 labels 走控制面 JSON setting；数据集在控制面文档），ingest/数据面修改双端编译 | `go build ./server/...` 通过；既有 SQLite/Doris 测试通过 | Go 测试 |
| 42 | 三方言准确性回归 | `ai-3format-accuracy.py`（OTel/Dify Phoenix/Langfuse，203 断言） | 通过（本轮新增功能不改变既有口径；模板/纠错/自动化等控制面独立验证） | 203/203 |
| 43 | rollup 回填稳健性 | backdated 数据 + 分钟 rollup 切换窗口 | 脚本等待一轮 RefreshRecent（≥70s）再确认，避免拿到半成品（此前 195/203 抖动） | 203/203 |
| 44 | 纠错/保护 labels 控制面条目治理 | JSON setting 文档上限、去重、幂等 | 纠错 2000 条上限、正确内容长度 8000/备注 500；保护 labels 去重、空标签拒绝；模板/自动化复用既有上限 | 代码审查 |
| 45 | 新回归脚本 | `scripts/test/ui-ai-extras.mjs` 25 条断言覆盖新页面/按钮/接口 | 临时对象自动清理（模板/自动化/Prompt/保护 labels/纠错撤销），可重复运行 | `ui-ai-extras 25/25` |
| 46 | 既有回归套件 | 见文末套件表 | 全部通过（本轮修复新增元素对旧流程无影响） | `/tmp/suite-p2.log` |
| 47 | Console/运行时错误 | `ui-ai-extras` 全流程无 console error；截图脚本监听 pageerror | 0 error | `ui-ai-extras` 25/25 |
| 48 | 无障碍与可读性 | 新按钮/输入有文字或 aria-label/title；自动化 headers 改多行 textarea；评估模板变量/状态有可见文本 | 通过；a11y 扫描无无名按钮/输入 | `a11y.mjs` + 代码审查 |
| 49 | 静态门/构建 | `go build ./...`、`go test ./server/...`、`npx tsc --noEmit`、`gofmt` | 全过 | 见文末 |
| 50 | 部署终检 | `./scripts/rebuild.sh` → Docker 镜像（含新前端 embed）→ `docker compose up -d` → `/healthz` `/readyz` + 新 bundle 文案抽检 | 容器 healthy、新资源 200、`评估模板`/`缓存读取价`/`默认队列`/`没有异常轮次` 上线、`整表替换` 下线 | `docker compose ps` / curl |

## 本轮改动文件（摘要）

- 后端新增：`server/internal/api/{corrections.go,prompt_protected.go,ai_extras_test.go}`；`eval_templates.go`（+试跑预览接口）；`playground_api.go`/`playground_compare.go`（多轮/工具/Schema）；`control/store.go`（DatasetItem version/run_history）；`ingest/pdata.go`（嵌套 AnyValue 深度+预算）；`api.go`（新路由）
- 前端新增：`src/pages/{agents,automations}.tsx`、`src/components/evals/EvalTemplatesPanel.tsx`、`src/data/aiExtrasApi.ts`
- 前端修改：`src/components/IOPreview.tsx`、`src/pages/{quality,trace,playground,score-analytics}.tsx`、`src/components/experiments/ExperimentCompareBoard.tsx`、`src/components/models/ModelEditor.tsx`、`src/shell.tsx`、`src/main.tsx`、`src/styles.css`、`src/data/agentApi.ts`、`src/components/playground/api.ts`
- 测试/文档：`scripts/test/ui-ai-extras.mjs`、`scripts/test/ai-3format-accuracy.py`（并入前三轮）、`api/openapi.yaml`、`docs/ops/testing.md`、本文件
- 构建产物：`server/web/ui/{build.txt,index.html,openapi.yaml,assets/}`

## 边界说明

- Code evaluator（Python/JS 沙箱）未在单二进制内实现：需要隔离运行时，直接 eval 有 RCE 风险；本轮交付的是可编辑 LLM-as-judge 模板 + 规则/内置 judge + 运行日志 + 试跑预览。
- Automations 目前沿用后端的「告警创建 → webhook」触发，未新增评估完成/人工判定等新触发源（后端 `normalizeAutomations` 只接受 alert）。
- Prompt 受保护 labels 只拦截「移动到其它版本」，同版本幂等写入放行；清除 label 仍沿用后端 `set_label` 语义。
- 数据集版本是递增计数（非完整快照），运行历史保留最近 20 次。

## 终检实测结果（Loop 45–50 证据）

- 新回归：`node scripts/test/ui-ai-extras.mjs` → **25/25 passed**（临时对象全部清理）
- 既有 AI 套件：`ui-ai-review 33/33`、`ui-ai-pagination 18/18`、`ui-ai-sweep 38/38`、`ui-llm 17/17`、`ui-eval-loop 15/15`、`ui-annotations-flow 30/30`、`ui-annotations 5/5`、`ui-flows2 15/15`、`ui-plan3 20/20`、`ui-plan5 8/8`、`ui-batch-labels-pg 14/14`、`ui-nav 37/37`、`ui-nav-groups` 通过
- 三方言数据准确性：`ai-3format-accuracy.py` **203/203 passed**；`dialect-check.py` **32/32 passed**
- 对比度：`ui-contrast`（AI 9 页 × 浅/深）**146/146 PASS**（0 FAIL；6 条 ECharts canvas 图内文字按设计跳过）
- 新页面/1100/深色 DOM 审查（Agents / Automations / Evals / Score Analytics / Prompts / Playground / 链路详情）：无横向溢出、无控件裁切、无 console error；截图 `/tmp/ai-final/`
- 媒体自造数据验证（隔离实例 :18710）：OTel `gen_ai.input.messages` 含 `image_url` data URL，解析后 `naturalWidth=1` 成功渲染 `[data-testid="io-media-image"]`
- 构建/测试：`go build ./...`、`go test ./server/...`（含新增 4 个 API 测试 + 3 个 SQLite 回归测试）、`npx tsc --noEmit`、`go vet ./server/...` 全过
- OpenAPI：`api-contract.py` 路由 **185/185 对齐（未文档化 0）**
- 部署：Docker 镜像重建并 `docker compose up -d`，`/healthz`、`/readyz` 通过，容器 `healthy`；新 bundle 200（2.6MB），包含评估模板/自动化/智能体/纠错/时间趋势/受保护 labels 等新文案
- 共享组件影响面（AGENTS 要求）：`src/ui.tsx` 的 `Chart` 把 `showSymbol` 改为 `points.length <= 1` 时显示数据点（`symbolSize: 7`）。影响：所有用 `Chart` 的时间序列图在单时间桶时可见一个数据点（修掉「单点趋势线整条看不见」）；多点/柱状图行为不变。回归 `ui-ai-review`、`ui-ai-sweep`、`ui-flows2`、`ui-llm` 全部通过。

## 收尾补测与共享组件隔离（2026-12-20）

- **APM / LLM 时序隔离**：`TraceTimeseriesView` 增加 `llm` 分支。APM 保留原分组 `service/namespace/status/model` 与原口径文案；LLM 视图使用中文标签与 `service/namespace/status/agent`。共享工具条统一允许换行并禁止子项压扁，避免 1440 下出现逐字竖排。
- **窄屏表格**：LLM 应用重新分配列宽，1100 下成本/模型可读且保留悬停全文；标注队列补全链路 ID 的 `title`；接入指南「明确不支持 / 不采纳」表改为 30%/70% 固定列宽并允许换行，1100 下两张对照表均为 `scrollWidth = clientWidth = 792`，页面无横向溢出。
- **删除清理**：`DeleteDataset` 同步删除 `dataset_items:<id>` 设置文档；删除 Prompt 最后一个版本后清理残留的受保护 label。新增 `TestDatasetDeleteRemovesItemsSetting`、`TestPromptDeletePrunesProtectedLabel`，防止删除后重建同名对象继承脏状态。
- **真浏览器复测**：`/tmp/pw-mcp/final-verify/` 覆盖 APM 时序、LLM 时序（agent）、LLM 应用 1440/1100、标注队列 1440/1100、接入指南矩阵与不采纳表；无页面横向溢出、无 console error。受影响的既有套件：`ui-apm-traces 33/33`、`ui-flows 15/15`、`ui-namespace 11/11`。
- **测试库清理**：仅清理 `/tmp/obs-ai-audit.8zbZLs/test.db*` 中本次临时对象（Prompt、数据集、实验、两条新增标注及对应人工评分），保留原有样本 `an_1797745549093948086`；`prod.db` 未操作。
- **最终内嵌产物**：最新前端重新构建到 `server/web/ui`（`e90b9a6-12-20 15:15`，bundle `index-DGcxmFV7.js`）并重新编译 `bin/obs`；测试实例 `:18792`、生产实例 `:18701` 与静态入口 `:18700` 均加载同一版本。内嵌 UI 端到端 Chromium 复验通过：时序分组正确、1440/1100 无横向溢出、控制台 0 error / 0 warning。
