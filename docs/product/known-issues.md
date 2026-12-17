# 已知问题

## 数据规模硬上限（本轮踩到两次，务必遵守）
- 第二次：2.0M spans 时 `/facets?query=` 又是 25s → 已 prune 到 6h（0.86M / 549MB），回到 0.10s。**说明护栏还没自动化，只是手工 prune**。
- **已做**：`obs prune --keep 3h [--vacuum] [--dry-run]`（小时粒度、分批删、清 rollup、可回收磁盘）+ 启动自检（spans/库大小/rollup 滞后/磁盘余量写日志，并在 `/platform/storage` 的 `warnings` 里显示）+ `retention.keep: 3h`（worker 每小时按窗口裁剪）。
- 当前部署：`OBS_RETENTION_KEEP=3h`，数据实测 705MB → 155MB（--vacuum 一次）。
SQLite 版实测：**spans ≤ 70 万、库 ≤ 500MB** 时全部接口亚秒；到 1,600 万行时 `/facets`、`/problems/{id}`、`/rootcause` 全部 15s 超时（写锁 + 无索引扫描 + rollup 追不上）。
处理：`scripts/rebuild.sh` 重启后跑 `python3 -c "…delete spans older than N"` 或配 retention；演示环境建议保留 4–6 小时数据、sim 速率 ≤1/s。
另注意：磁盘曾被「已删除但仍被进程打开」的 15GB DB 占满 —— 停进程才会真正释放，`VACUUM` 之前先确认 `lsof | grep deleted`。

## A18 已闭环（保留结论）
- `/facets` 带查询：6h 1.1s、无查询 0.22s（此前 >20s）。做法是把可翻译的表达式下推到 rollup（`rollupExprCond`），不可翻译的仍回退 raw。
（内部记录，不对外）

## P1 · 长窗口下 `/overview` 与 `/traces` 的链路数不一致

- 复现：`GET /api/v1/overview?from=24h` → `overview.traces=45332`；`GET /api/v1/traces?from=24h&limit=1` → `total=59598`。`from=6h` 时两者一致。
- 根因：`/overview` 在 rollup 可用时读 `trace_1m`（`store/sqlite/rollup.go:511-517`），`/traces` 直接 `COUNT(*)`（`api/handlers.go:185`）；而 `hasRollup` 的判定 `computeCoverage`（`rollup.go:374-395`）只要水位与窗口有交集就返回 true，rollup 未追上时静默少算。
- 影响：同窗口两个页面/两个端点数字不同；UI 已统一为「同页只用同一来源」，跨页仍可能差 24%。
- 修法（待做，需带测试）：`computeCoverage` 收紧到「水位覆盖窗口末尾（容忍 1 个 rollup 周期）」，并让 `Series/Breakdown/Facets` 的 raw 回退不再受 `clampRaw(2h/6h)` 限制，否则修完会出现"KPI 是 24h、曲线只有 2h"的新矛盾。
- 为什么现在不改：需要同时调整 4 个读路径 + 回退钳制，盲改会把「数字不一致」换成「窗口不一致」，风险更高。

## P2 · 演示数据的时间分布

`server/cmd/sim` 回填时按 `window/total` 均匀取样，所以曲线接近水平线、只有结束点下探。真实感需要按小时分布 + 突发注入（不影响接口与 UI）。

## P1 · `/api/v1/facets?query=...` 会导致连接被重置

- 复现：`curl -s -o /dev/null -w '%{http_code}' 'http://127.0.0.1:18700/api/v1/facets?from=6h&query=status:error'` → `000`（服务端连接中断，无响应体）。
- 影响：链路页无法做“计数随查询变化”的 facet（前端已回退为不带 query 请求）。
- 实测（并行化后）：`from=1h&query=status:error` 10.2s、`query=service:cs-agent` >20s 超时。
- 已做：`newFacetMatrix` 改为 7 个维度并行（串行 14–20s → 单维度最优 10s），但仍不达前端 25s 预算内可交互。
- 待做：facets 应按 `query` 的字段做预聚合（或对 7 维只算前 3 维 + 1h 窗口），属后端性能改造，非前端能兜。
- 前端现状：分面不带 query（诚实标注「本窗口全量，不随筛选变化」），避免“计数看起来变了但其实没变”。
- 新增结论（R10 后实测）：真正瓶颈不是单个 SQL，而是 `newFacetMatrix` 为 7 个维度各发一次 raw 扫描，
  SQLite 读连接数有限 → 串行化，总计 14–20s。要闭环 A18，需要把 7 维合并成一次扫描（或按维度预聚合到 rollup 并对齐表达式）。
- 已做的改善：无查询时 /facets 走 rollup（6h：0.19s）；`Expr` 可翻译到 rollup 维度的查询（等值/IN/同字段 OR + AND）
  已支持走 rollup（`rollupExprCond`/`rollupWhereFor`），但目前前端未传 query，所以收益尚未体现。

## 2026-11-17 · LLM 开箱即用（review 3 后）

| 项 | 状态 | 说明 |
|---|---|---|
| 首页概览不刷新 | 已修 | 加 10s 轮询；`agentApi` 全部 `cache:'no-store'`（此前 GET 命中浏览器缓存，轮询打的是假请求） |
| rollup 覆盖后 KPI 少一条 | 已修 | `appendRollupTail`：用 `max(trace_1m.bucket)+60s` 之后的部分走明细补，避免与刚写入的桶重叠重复计数 |
| 分组视图一分钟后 400 | 已修 | `analytics` 表达式翻译不到 rollup 时回退明细，不再报「不支持当前过滤条件」 |
| 新建 SLO 显示无数据 | 已修 | rollup 覆盖但 `trace_1m` 该分钟为空时，再数一次 `traces` 明细 |
| 链路详情评估 500 | 已修 | `ScoresForTrace` 的 SELECT 漏了 5 个归因列（Scan 15 列只选了 10 列）→ `expected 10 destination arguments` |
| 打字丢字 / facet 合并丢条件 | 已修 | `useUrlState` 以 `JSON.stringify(defaults)` 做依赖（行内字面量导致 state 每次换身份）；traces 页对「自己写进 URL 的参数」做回声抑制 |
| 属性过滤查询慢 | 缓解 | 简单键先用 `instr(attrs,'"key"')` 挡行再 `json_extract`（6h/500k span：4.2s → 2.5s） |
| 评分记录页慢 | 已修 | `eval_scores` 补 `(ts_ms)`、`(evaluator, ts_ms)` 索引（14.7 万行：0.77s → 0.22s） |
| 超宽查询 500 | 已修 | `/traces` 命中 25s 超时时返回 503 + 可照做的提示，而不是 Internal Server Error |
| `uitest` 偶发失败 | 已知 | 跑在持续写入的演示实例上，重查询断言有 4–6s 上限：3 次连跑 94/94、93/94、91/94、94/94；`e2e-llm` 43/43 稳定 |

## 2026-11-18 · AI 可观测三轮验收（确定性数据 + Playwright）

用 `scripts/test/gt-dataset.py`（20 条链路 / 60 span，数字可手算）+ `scripts/test/gt-check.py`（43 条断言）
+ `scripts/test/ui-llm.mjs`（22 条 UI 断言）做回归。修掉的口径/交互问题：

| 问题 | 现象 | 修复 |
|---|---|---|
| model/agent/tool 维度重复计数 | 8 次调用显示成 16（agent 根 span 也带 model）；多了 `(unknown)` 行 | 维度按“承载该属性的 span”统计（`kindForField`），空值不再出行 |
| p95 来自 16 桶直方图插值 | 12 条链路真实 p95=2.1s，页面显示 1.56s / 3.12s（超过真实最大值） | ≤24h 用窗口函数算最近秩精确值；`rn <= ceil(p·n)` 统一口径 |
| 链路分面是 span 口径 | 服务分面 36，点进去只有 12 行 | 新增 `/facets?scope=trace`，链路/LLM 链路页改用它 |
| 会话成本/token 恒为 0 | 子 span 没有 conversation.id 就被丢弃 | 会话归属按链路（根 span）决定，子 span 的 token/成本并入 |
| 评分记录忽略时间窗 | 选 1 小时仍显示全库最新 100 条 | `from` 生效 + 返回 `total`；页面显示“120 条评分” |
| 话题聚类混入根 span | 20 条调用显示 40 span、50% 未分类 | 只聚 `kind=llm` 且有待分类文本的 span |
| 侧栏切 tab 不生效 | 在 `?tab=prompts` 点「实验」仍显示 Prompt | `useHashTab()`：tab 是 URL 的投影（评估/平台/告警三页统一） |
| Prompt 版本计数与列表不一致 | tab 显示 1，列表“还没有保存的 Prompt” | 未注册版本也列出（带使用量），usage 保留版本号 |
| 话题抽屉 trace_id 不可点 | 文案写“点开下钻”，实际只是文本 | trace_id 渲染为链接并直达详情 |
| LLM 应用页缺 KPI | 与链路/会话页不一致 | 补应用数/请求/错误率/成本/最差应用 |

## 2026-11-18 · AI 可观测三轮 UI 验收（Playwright MCP）

回归套件：`scripts/{gt-check.py, ui-llm.mjs, ui-nav.mjs, ui-nav-groups.mjs, ui-time.mjs, ui-flows.mjs, ui-flows2.mjs}`

| 轮次 | 问题 | 修复 |
|---|---|---|
| R1 | 评估/Prompt/实验 三页标题都是「评估中心」，KPI 也都是评估器 → 用户不知道自己在哪 | 标题随 tab；KPI 只在评估 tab |
| R1 | 实验页空态写「点右上 + 新建数据集」，右上根本没有该按钮 | 空态自带主按钮（数据集/实验各一个），文案说明用途 |
| R1 | 每个 AI 页看完没有“下一步” | 新增 `NextSteps` 组件，9 个页面统一底部指引 |
| R1 | favicon 404 让 console 每次都有 1 条错误 | 内嵌 SVG favicon |
| R1 | 标注队列 KPI「254 个待复核」= 总数而非待复核数 | 改为「待复核 / 共 N」，样本卡注明“示例数据 · 本队列共 N 条低分” |
| R2 | LLM 链路没有分组入口（Datadog 有 Group by） | 加「按维度分组…」，跳链路探索并带 `group=`；traces 页 `group` 进 URL 可分享 |
| R2 | LLM 应用 → 链路详情仍高亮 APM | 跳转带 `?type=llm`，`detailGroupFor` 按 type 归属（应用详情里的链路也带） |
| R2 | 评分列表只认下界，选“3 天前的 10 分钟”仍返回现在的分数 | `to` 生效（store 接口改动，各后端同步） |
| R2 | toast 是裸 div，无 class/role，自动化与读屏都拿不到 | 加 `.toast` + `role=status` + `aria-live=polite` |
| R3 | 分组/详情/时间范围 全量回归 | 43+22+30+32+12+11+16 全绿 |

## 2026-11-18 · 假按钮清理（第 4 项）

| 位置 | 之前 | 现在 |
|---|---|---|
| LLM 链路「保存视图」 | `toast('示例：保存为 LLM 视图')` | 抽出 `app/SavedViews` 组件，与链路探索共用 localStorage 存储（搜索/应用/★默认/更新/删除），视图可跨页复用 |
| LLM 链路「加入标注队列」 | `toast('已加入…（示例：尚未接标注后端）')` | 真 POST `/api/v1/annotations`，写 control DB（`annotation_items`，唯一键 queue+trace_id） |
| 标注队列整页 | 3 条写死的 QUEUES + 7 条假 SAMPLES，按钮只弹「示例」 | 真数据：列表/队列统计/状态筛选/判定（pass/fail + 备注），空态给「去 LLM 链路挑样本」 |
| 队列统计口径 | — | 统计基于**全部状态**（筛「待复核」时不会显示共 0 条） |

新接口：`GET /api/v1/annotations?queue=&status=`（items + queues 统计）、`POST /api/v1/annotations`、
`POST /api/v1/annotations/{id}/decide`。回归：`scripts/test/ui-annotations.mjs`（7 条）。

## 2026-11-18 · UI/UX 三轮 review（Playwright 实测）

### R1 视觉与样式
| 问题 | 原因 | 修复 |
|---|---|---|
| 概览「按类型的调用分布」渲染成一行行文字（`tool33.3%`） | `.hbars/.hbar*` 样式缺失 | 补回 hbar 样式（label/track/fill/val） |
| 链路页分面标题是裸字段名（service/agent/env…） | 分面直接用后端 field 名 | `FacetGroup.label` + `FIELD_LABEL` 中文映射（查询仍用英文字段） |
| 链路页脚注「分面计数按 Span 统计」与实际的链路口径矛盾 | 文案没跟着 scope 改 | 改为「分面计数按链路」 |
| 可用性只有一根满色条，看不出离目标差多少 | 无目标刻度 | 加 99% 目标线 + 「差 X pt」说明 |
| 次要文字对比度只有 2.9:1（`--t3 #8a949e`） | 取色偏浅 | 改为 `#6b7a8b`（≈4.6:1） |
| 键盘焦点不可见 | 只有个别控件有 `:focus-visible` | 统一给 `.btn/.tab/.seg button/a` 加可见焦点环 |
| 空态图标像空框 | 实线方框 | 虚线 + 浅底，看起来是"占位"而不是"渲染失败" |
| 话题页成本分布柱只有 2px | `maxCost = Math.max(1, …)`，$0.0146 被按 1 归一 | 下限改 1e-6，柱子按真实占比 |
| KPI 卡片有永远 disabled 的「导出到看板」 | 看板已下线 | 删除该假按钮 |

> 关键修复：一次错误的 CSS 替换删掉了 63 个样式类（tree-row/pager/hbar/link/chip…），
> 已用 `git checkout` 恢复并用「类名使用 vs 定义」脚本复查（现缺失 0）。

### R2 全菜单交互走查（117 条断言，`scripts/test/ui-ux-audit.mjs`）
- 每页断言：有标题 / 有下一步指引或可操作内容 / **禁用按钮必须有 tooltip** / AI 助手可唤起且带中文上下文；
- 修掉：分页「上一页/下一页」禁用无说明、告警投递「发送测试」禁用无说明、
  告警投递空态无出口（已加「去配置 Webhook / 看告警记录」）、审计脚本把 `?tab=deliveries` 写成错 tab（实际是 `channels`）。

### R3 AI 助手重构（`src/components/Copilot.tsx` + cp2 CSS，`scripts/test/ui-copilot.mjs`）
- 面板：460px、渐变标识、模型/离线徽标、**上下文条**（页面中文名 + 筛选条件）、清空/收起、Esc 关闭；
- 空态：按当前页面给出 3 条「可以问什么」（带解释）+「从这里去」快捷动作（每页 2 个）；
- 消息：用户/AI 气泡 + 头像、可复制、失败可重试、**分析步骤可折叠**（工具 + 耗时）、
  引用渲染成可点 chip（链路/问题/告警 → 直达并收起面板）、「接着问」建议；
- 输入区：textarea（Enter 发送 / Shift+Enter 换行）、发送按钮禁用态带 tooltip、底部口径提示；
- 上下文映射修了两处：`llm/traces`、`quality?tab=evals` 这类二级路由现在按完整路由匹配；
  `apps` 按 `?type=` 显示 LLM 应用 / 普通应用；只有详情页才显示 route chip。

## 2026-11-18 · AI 助手与功能的衔接（二次评审后）

上一轮把面板做漂亮了，但"衔接"仍然很弱：只有右上角一个入口、上下文只有 `?query=`、
回答里的引用只能跳页、页面内没有"问 AI"、回答不知道用户在看哪一条。本轮补的是**连接**：

| 能力 | 之前 | 现在 |
|---|---|---|
| 页面内入口 | 只有右上角按钮（+ 会话页 1 处） | `AskAI` 内嵌按钮 8 处：链路行、LLM 链路行、错误追踪行、告警详情、评分抽屉、日志抽屉、容器详情、数据库/中间件实例抽屉 |
| 上下文 | route + `?query=` | 再带 `win / service / tab / type / group`，并且各页通过 `setCopilotFacts` 发布**当前视图事实**（如「20 条链路 · 3 条失败 · 6h」），显示在面板顶部 |
| 针对单条对象提问 | 只能描述现象 | 提问里带 trace_id 时直接读该链路瀑布，回答"自身耗时最多：llm.chat 2700ms（claude-3-5-sonnet）" |
| 可执行动作 | 只有 refs 文本 chip | 回答带「可以直接做」按钮：打开这条链路 / 看同窗口错误 / 按服务看延迟 / 看成本拆分 / 应用 status:error 筛选 …（带查询的动作会**直接应用到当前页**） |
| 页面建议 | 静态 3 条 | 顶部事实 + 页面建议 + 「从这里去」2 个快捷入口（26 个页面各有映射） |
| 打开行为 | 只预填 | 内嵌按钮预填针对该对象的问题；面板按钮保持"预填可改"，`send:true` 时可直发 |
| 关闭 | 只能点 ✕ | ✕ / Esc；点引用或动作跳转后自动收起 |

回归：`scripts/test/ui-copilot.mjs`（9 条）、`scripts/test/ui-copilot-entry.mjs`（7 条，逐个内嵌入口）、
`scripts/test/ui-ux-audit.mjs`（117 条）。

## 2026-11-19 · 真实模型 + 深色主题（三轮 review）

### AI 助手接真实模型
- 本地密钥放 `scripts/dev-env.sh`（`.gitignore` 已加），`scripts/rebuild.sh` 启动前 source；
- provider = `opencode.ai/inference/go/openai/v1`，model = **deepseek-v4.1-flash**（与 pi 配置一致）；
- `/api/v1/ai/status` 返回 enabled + 模型名，面板头部显示真实模型；
- 修复真实模型跑工具时的参数污染：模型会把 refs 原样回传（`trace:xxx`），
  现在 `refID()` 统一剥前缀（`trace:/span:/problem:/alert:`，`span:<trace>:<span>` 取 trace），
  否则 `get_trace` 永远 `not found`；
- 引用 chip 扩展：`service:` → 应用页，`span:` → 链路详情并定位 span，过滤 `(unknown)` 引用；
- 实测：一次问答 8.2s / 480 output tokens / 2 个工具步骤 / 可点引用 / 后续问题。

### 深色主题（默认浅色）
- 新增 `[data-theme="dark"]` token 覆盖（页面/卡片/分栏/文字/状态色/主色），组件层不写死颜色；
- `index.html` 首屏内联脚本先应用主题，避免深色用户看到白屏闪烁；
- 顶栏 ☾/☀ 切换，写 `localStorage['obs:theme']`，刷新保持；
- 图表（ECharts canvas）颜色改为读 CSS 变量，并在主题切换时重绘（`useTheme`）；
- 同时修：成本图小额 Y 轴刻度全是 `0.0`（`axf` 在 peak<1 时保留 3 位小数）；
- 深色下关键文本对比度实测 6.0–15.8（AA 通过）。

回归：`scripts/test/ui-theme.mjs`（6 条）、`scripts/test/ui-ai-model.mjs`（8 条），
其余 11 套 UI 断言 + `gt-check` 全绿。

## 2026-11-19 · AI 助手 P1 项（三轮 loop）

| 项 | 之前 | 现在 |
|---|---|---|
| 长回答阅读 | 620px 面板里一坨纯文本，无折叠 | >620 字折叠为「展开全部（共 N 字）/收起」；回答按 **Markdown** 渲染（段落/列表/加粗/行内代码/代码块） |
| 窄屏遮挡 | 固定 460px，<1200 盖住主体 | `min(460px, 100vw-280px)`；≤1180 → 400px；≤900 → 全宽 + 半透明遮罩，点遮罩关闭 |
| 唤起方式 | 只有右上角按钮 | **Alt+K** 开合（⌘K 留给全局搜索） |
| 当前对象 | 只有页面级上下文 | 面板顶部显示**当前对象 chip**（链路/问题/告警/日志/容器/实例，可点直达），8 处 AskAI 全部带上 |
| 模型模式动作 | 只有离线分析有「可以直接做」 | 服务端 `deriveChatActions()` 按引用 + 路由推导动作下发给 SSE；确定性、不让模型编 URL |
| 写操作 | 无 | 新增安全写动作「加入标注队列」（`kind: enqueue_annotation`，前端调用 `/annotations` 并 toast + 可在标注队列看到） |
| 问题行内提问 | 不带 problem_id，走通用分析 | 从 `entity.to` 解析出 id → 走实体根因路径 |
| 引用协议 | 只有 trace/problem/alert/service/span | 增加 host / container / log / instance 映射 |

去重：同一链路同时出现在 refs 和 req.ID 时，「加入标注队列」只出现一次。

回归：新增 `scripts/test/ui-copilot-pro.mjs`（10 条，连跑 3 次全绿）；`ui-copilot`、`ui-copilot-entry`、
`ui-ai-model`、`ui-ux-audit`、`ui-theme` 及 9 套页面断言 + `gt-check` 全绿。

## 历史文件考古

旧项目 `agentobs` 的设计文档与部署模板（compose/helm）已在 2026-11 清理。需要时从 git 历史取：`git log --diff-filter=D -- 'docs/legacy/*' 'server/legacy/*'`，或 `git show <commit>:<path>`。当前唯一入口见 `docs/ops/deploy.md` 与 `docs/product/ia.md`。

## 顶栏切换命名空间是整页 reload（有意保留）

试过「navigate + Outlet key 软刷新」：`createHashRouter`（data router）的 `navigate()` 在
`<select>` onChange 场景下 URL 与数据都不更新（Playwright 实测三次：localStorage 已写入、
router location 不动、页面继续用旧 namespace 拉数）。为保证“换作用域=换数据视图”的正确性，
回退为整页 reload。副作用：切换时有闪白；主题选择（localStorage）不受影响。

## 2026-11-29 · 三种属性方言（OTel gen_ai / Phoenix / Langfuse）全功能等价性验证

验证工具（两阶段，都要在 fresh 环境跑）：
- `python3 scripts/demo/gt-semconv.py http://127.0.0.1:14320 <gen_ai|phoenix|langfuse>`（每方言 6 条同语义链路）
- `python3 scripts/test/semconv-equiv.py`（13 条：链路数/错误/token/p95/会话/模型分布 两两一致）
- `python3 scripts/test/semconv-equiv2.py`（39 条：应用归属/成本手算/评估归因/会话/话题聚类/IO 预览/错误明细归属）
- 注意顺序：先跑 gt-check + UI 断言（要求库里只有 gt 数据），再灌三方言跑 equiv —— 互相会污染数字。

本轮修掉的问题：
| 问题 | 根因 | 修复 |
|---|---|---|
| gen_ai 评分归因 app 恒空 | `tracesForEval` SELECT 漏 `t.app`（同"列清单硬编码"族） | 补列 + Scan |
| 评分 API 返回 app/namespace 恒空 | `EvalScores` SELECT/Scan 漏两列 | 补列 |
| 错误归属错服务 | `errors/top` 按 (type,msg) GROUP BY + MAX(service)，三服务的同款错误合并记给一个服务 | GROUP BY 加 service（SQLite+CH） |
| 语义测试数据未归属系统 | 造数没配 service.namespace → namespace='' → 顶栏选命名空间后看不到 | 造数补 namespace；同时确认"未归属"是设计行为 |
| gen_ai.input.messages 400 | 脚本没按 OTLP 包 arrayValue/kvlistValue | 按真实 SDK 编码修 |

验证过的方言差异行为（设计如此）：
- 错误标记：gen_ai/phoenix 走 OTLP `status.code=2`；langfuse 走 `langfuse.observation.level=ERROR`（别名层）——两条路径都实测生效
- 工具类评估器（tool_failure/tool_args_invalid）对无工具调用的链路不产分（6×4=24 而非 36）
- langfuse prompt.name/version 在评分归因与 Prompt 使用统计里正确出现（v1/v2 各计）

## 日志 fixture 不含 trace_id / span_id（日志→链路跳转暂时无真实数据）

现象：`server/internal/logs/fixture.go` 造出的日志记录从不填 `trace_id` / `span_id`，
所以日志详情抽屉的「关联」区在演示环境里恒为灰色的「—」（提示「该日志不是从 trace
上下文写入的」）。这是**如实呈现**，不是渲染 bug：演示日志确实没有 trace 上下文，
填假 ID 只会造一条点过去 404 的死链。

影响：P4 跨信号跳转（日志 → 链路 / span）在真实数据上暂时只能靠手工粘贴 trace id 验证；
`scripts/test/ui-entity.mjs` 用 fetch 拦截把本环境真实的 trace/span ID 注入 rows 响应来覆盖
这一段（注入的是真实 ID，点过去能真的打开那条链路）。

解除条件：内部日志系统 API 接入（`internal/logs` 新增真实 Source 实现，Record 已带这两个
omitempty 字段）后，日志自然带上 trace 上下文，此时应把 ui-entity 的 mock 降级为可选。

## 演示数据会随时间滑出时间窗（待定方案）

现象：`OBS_DEMO_SEED=1` 只在首次启动灌一次演示数据；此后数据随窗口滑出，
默认 6h 窗口内越来越空，隔夜后所有页面变空态（曾连续 9.5 小时巡检记录到
"no traces in 6h window"，一轮不缺）。

影响：演示/验收前必须手动重灌（`python3 scripts/test/gt-dataset.py`），否则看到空命名空间。

候选修法（未实施）：
1. `OBS_DEMO_SEED_INTERVAL=10m`：服务端定时续灌（幂等、可关）——推荐；
2. `scripts/demo/send-span.py --loop` + 运维定时任务（不改服务端）。

注意：不要把"巡检脚本"当成解药——巡检只能发现问题，产品侧仍需要一个续灌机制。

## obs 长跑 RSS 涨到 ~1.5GB 被内核 OOM（未定位）

**现象**：全量 UI 回归跑到第 10~12 套时，内核日志出现
`Out of memory: Killed process (obs) ... anon-rss:1544884kB`（共发生 4 次）。

**已排除**：重压以下端点各 60~120 次，RSS 稳定在 22–33MB，无增长：
`/api/v1/query`（logs rows 500、traces series 1m/6h）、`/api/v1/facets`（4 字段）、
`/api/v1/traces?limit=200`、`/api/v1/traces/{id}`、`/api/v1/problems`、`/api/v1/breakdown`。

**判断**：Go heap 只有 2–28MB（`obs_go_heap_bytes`），而 RSS 能到 1.5GB → 增长在 **off-heap**
（cgo SQLite / 线程栈 / 其它）。`GOMEMLIMIT` 只约束 Go heap，因此治不住。

**当前缓解**（已生效）：
1. `scripts/run-all.sh` 每 6 套 `reap()` 回收浏览器 + `restart_main()` 重启 obs（数据在 SQLite，不掉数据），
   重启前打印 RSS；
2. 所有起 obs 的脚本带 `GOMEMLIMIT=600MiB GOGC=70~80`；
3. `/metrics` 新增 `obs_process_rss_bytes`（Go heap 之外的占用只有这里能看见）；
4. `OBS_PPROF=1` 可挂 `/debug/pprof/`。

**下一步**：下次出现时用 pprof 抓一次 `heap`/`goroutine`/`threadcreate`，若确认是 cgo SQLite 的
statement/连接泄漏，就在 store 层补 `Close()` 审计。

## spans 表没有 span_kind 列（影响 External Calls 判定）

**现状**：`ingest/otlp.go` 的 `rawSpan.Kind`（OTel SpanKind）在 `buildSpan` 时被丢弃，spans 表
没有 `span_kind` 列；`model.Span.Kind` 存的是 genai 语义（agent/llm/tool）。现网 63 条 span 里
attrs 含 `span.kind` 的为 0 条。

**影响**：`GET /api/v1/services/{name}/calls?kind=external` 只能靠"属性证据"判断客户端调用：
1) attrs 里有 `span.kind`/`span_kind`/`otel.span_kind` 且值为 client → 算；
2) 三个键都缺失时，带 `peer.service`/`rpc.service`/`net.peer.name` → 算（semconv 里这些只在出站侧出现）；
3) 都不满足 → 不算。
若某个 SDK 只发 `span.kind` 以外的信号、又不带这些属性，会漏统计。

**修复**：ingest 增加 `span_kind` 列（SQLite `ALTER TABLE` + 后端 schema + `insertRows` 列清单同步
——注意 CH 的 insert 列必须与 map 一致，历史上这里踩过一次），之后 external/db 判定改为读列，
属性回退仅作兼容。代码里已留 `TODO(schema)`。
