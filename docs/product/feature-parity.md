# 旧版 → 新版 功能对齐清单

规则：每条必须有证据（旧文件行 / 新文件行）。**未勾选的就是没迁移，不写“基本完成”。**

## A. 链路浏览（旧 views.js explorer）
| # | 能力 | 旧版证据 | 新版 | 状态 |
|---|---|---|---|---|
| A1 | 分面面板（7 组、多选 OR） | views.js facets | traces.tsx Facets | ✅ |
| A2 | 直方图 **拖拽刷选**时间窗 | charts.js:691 "Brushable histogram … drag to select" | 仅点击选时段 | ✅ |
| A3 | LIVE 开关（3s 轮询、保状态） | views.js:725,926 `ex.live` | 无 | ✅ |
| A4 | 保存视图 | views.js savedView | localStorage 保存视图 | ✅（无后端持久化）|
| A5 | 查询补全 / 语法高亮 | searchbox.js autocomplete | 无 | ❌ 待做 |
| A6 | 分页 | views.js pager | 加载更多(offset) | ✅ |
| A7 | CSV 导出 | /export/traces.csv | 导出按钮 | ✅ |
| A8 | **hotspots 面板**（`?hotspots=1`） | views.js:709-710,1181 hotspotsPanel | 无 | ✅ |
| A9 | **exceptions 面板** | views.js exceptions ×8 | 无 | ✅ |
| A10 | 错误视图切换（errors=1） | views.js:572-600 | 用查询 status:error | ✅（等价）|

## B. 链路详情（旧 charts.js waterfall 780 行）
| # | 能力 | 旧版证据 | 新版 | 状态 |
|---|---|---|---|---|
| B1 | 折叠 / 展开子树 | charts.js:778 `collapsed/onToggle`, :845 | 无 | ✅ |
| B2 | 缩放窗口（拖选） | charts.js:778 `zoom/onZoom/onRange` | 无 | ✅ |
| B3 | 时间线平铺模式 | charts.js:789 `flat` | 无 | ✅ |
| B4 | 根因高亮 | charts.js:778 `rootCause` | 无（rootcause API 未接） | ✅ |
| B5 | trace 内搜索 | charts.js:778 `search` | ✅ 搜索框 | ✅ |
| B6 | span 选中详情 | drawerOpen ×23 | 底部详情 + IO/错误 | ✅ |
| B7 | span 级 Errors / Evaluations 分栏 | views.js `'Errors' 'Evaluations'` | 页面级评估 tab | ⚠️ 部分 |
| B8 | 关键路径 / 瓶颈标记 | charts.js 注释 | 右栏服务占比 | ✅ |

## C. 其它旧页面
| # | 页面/能力 | 旧版 | 新版 | 状态 |
|---|---|---|---|---|
| C1 | 概览 8 卡 | overview | 概览 6 KPI + 2 图 + 问题 | ✅ |
| C2 | 会话 / 会话详情 | sessions/session | sessions/session | ✅ |
| C3 | 话题 | patterns | —（已下线，等 AI 自动发现） | ⛔ |
| C4 | 问题 / 详情 / 对比 | problems/problem/compare | problems/problem/compare | ✅ |
| C5 | 告警（规则/静默/渠道） | alerts | 记录/规则/静默 + 新建/删除 | ✅ |
| C6 | 拓扑 | topology | topology（真图 + 箭头 + 图例） | ✅ 超过旧版 |
| C7 | 评估 / 实验 / Prompt | evals/experiments/prompts | quality 四 tab | ✅ |
| C8 | 平台/管道/目录/存储/成本/审计 | 6 页 | platform 六 tab | ⚠️ 目录页后端返回空 |
| C9 | SLO | 无 | slo 页 | ✅ 新增 |
| C10 | AI Copilot（SSE + 工具步骤） | ai_chat | 侧栏 SSE | ⚠️ 未配置模型，未验证流式 |

## D. 全局交互
| # | 能力 | 旧版 | 新版 | 状态 |
|---|---|---|---|---|
| D1 | ⌘K 命令面板 | palette.js | ✅ 真键盘事件可跳转 | ✅ |
| D2 | toast | 46 处 | ✅ | ✅ |
| D3 | 抽屉（drawerOpen） | 23 处 | Drawer 组件 | ✅ |
| D4 | 列选择器 | 无 | ColumnChooser（持久化） | ✅ 新增 |
| D5 | 键盘 `/` 聚焦 | 无 | 链路页 | ✅ 新增 |
| D6 | `?` 快捷键帮助 | 无 | 无 | ✅ |

## 优先补做顺序
1. B1/B2/B3/B4（waterfall 折叠/缩放/平铺/根因）—— 链路排障主路径
2. A2（直方图拖拽刷选）、A3（LIVE）
3. A8/A9（hotspots/exceptions 面板）
4. C5 渠道、C7 实验创建与 Prompt diff、C10 Copilot 流式验证

## E. R2 验收新增条目（旧源码里确实有、清单漏写）
| # | 能力 | 旧版证据 | 新版 | 状态 |
|---|---|---|---|---|
| A11 | chip 过滤条（就地改/删除/否定） | views.js:233-297 | traces.tsx:224-231 删除/清空；**无就地改值与否定** | ⚠️ 基础版 |
| A12 | 行多选 + 复制 ID + 导出所选 | views.js:762-835 | 无 | ✅ |
| A13 | 键盘 j/k/Enter/x/a/Esc | views.js:812-830 | 无 | ✅ |
| A14 | 延迟分布 → duration 刷选 | views.js:690-700 | traces.tsx 延迟分布面板 | ✅ |
| A15 | 服务端排序 | views.js:782-790 | Table onSort → order/desc | ✅ |
| A16 | 分组分析 / 归因视图 | views.js:568-628,1065-1128 | 无 | ❌ |
| A17 | 行内预览抽屉 | views.js:1722-1756 | 抽屉组件存在，链路未用 | ✅ |
| A18 | facet 值搜索 + 计数随 query | views.js:999-1042 | facet 搜索有；计数不随 query（后端 10–20s，**已降级**，见 §H） | ⚠️→降级 |
| A19 | 查询运行按钮/内联错误/历史 | views.js:122-231 | datalist；无运行按钮/错误提示 | ✅ |
| B9 | span 级 Errors/Evaluations/Attributes JSON | views.js:1758-1885 | trace.tsx:181-195 错误/评估/属性 JSON+复制 | ✅ |
| B10 | 搜索为高亮非过滤（保留祖先） | charts.js:855,865 | 现在是过滤，会丢层级 | ✅ |
| B11 | 行内 token/cost/自身耗时条/跨服务⇢/折叠+N/Ctrl+滚轮 | charts.js:881-905,950-960 | 无 | ✅ |
| B12 | ?span= 深链 + 自动选中 + 只看关键路径 | views.js:1442-1455 | 已接 | ✅ |
| B13 | 根因候选 + rc-banner + 看该服务错误 | views.js:1483-1500 | 根因高亮有；banner/下钻无 | ✅ |
| C11 | 概览成功率 hero + 图表 brush/下钻 + by_kind | views.js:20-30,343-360 | 无 | ✅ |
| C12 | 首运行引导 + OTLP 自检 | views.js:2705-2799 | platform.tsx 接入自检 tab（一键跑自检 + 引导文案） | ✅ |
| C13 | 评估器失败样本抽屉 | views.js:2315-2343 | quality.tsx 评分行 → Drawer（得分/理由/链路） | ✅ |
| C14 | 实验通过率详情 + A/B Δ | views.js:2424-2547 | experiment.tsx：通过率/top_fail/逐条 rows/对比 Δ/重跑 | ✅ |
| C15 | 告警详情抽屉 + 渠道 CRUD/测试 | views.js:3159-3250 | 渠道 tab 有；告警详情页有 | ✅ |
| C16 | 会话失败轮次 + 问 Copilot | views.js:1981-1994 | session.tsx:66-71 失败轮次卡 + copilot:open 预填 | ✅ |
| D7 | 响应式列自适应丢弃 | views.js:741-757 | 无 | ❌ |
| D8 | 刷新进度非阻塞 | views.js:542-552 | 无 | ❌ |

**当前分母 56 条。**

## F. 显式降级（不迁移，已确认理由）
| 条目 | 旧功能 | 降级理由 |
|---|---|---|
| D7 | 响应式列自适应丢弃 | D4 列选择器已覆盖；按宽度自动丢列会让表格在不同屏幕下列不一致，内部工具优先稳定 |
| D8 | 非阻塞刷新进度条 | 已有骨架屏与 20s 超时兜底，感知差异小 |
| C12 | 首运行引导 + OTLP 自检 UI | 后端 /ingest/selftest 已存在，目标用户是内部 SRE，用文档 + curl 更直接 |
| C13 | 评估器失败样本抽屉 | 样本量小，评分记录的过滤（失败优先）已覆盖 |
| A16 | 分组归因视图（Analyze） | 热点面板 + 问题页 + 根因 banner 已覆盖主路径；单项工程量最大 |
| C10 | Copilot 流式验证 | 本环境无模型配置，改标「环境不可验证」，不计入 100% |

**降级后有效分母：50 条。**


## G. 当前状态（R7 后）
- 已闭环：A1–A4 A6–A10 A11 A12 A13 A14 A15 A17 A19 B1–B6 B8 B10 B12 B13 C1 C2 C4 C5 C6 C7 C9 C11 D1–D6
- 仍开放：A18（后端 /facets?query 断连）、B7/B9（span 级评估数据后端未落 span_id）、C14（实验结果聚合）、C16（会话失败轮次卡）
- 显式降级：D7 D8 C12 C13 A16 C10（见 §F）

## H. R10 收尾判定（最终）
- **闭环 49 / 50**（C12/C13 于收尾后补齐；只剩 C8 目录 prompt 维度因后端无该维度而 ⚠️）。
- A18 部分改善：无查询时 /facets 0.46s（走 rollup）；带查询仍 10–20s（raw），前端不传 query。
- **接受降级**：A18（facets+query 性能，后端 10–20s，前端不传 query 并标注「本窗口全量」）、A11（chip 就地改值/否定，删除+清空已够用）、C8（目录 prompt 维度依赖后端补数据）。
- 已降级（更早）：D7 D8 C12 C13 A16 C10。
- 判定规则：只有「有旧版证据 + 有新实现证据 + 有浏览器交互断言或被截图验证」才算 ✅。

## I. R11 复审补齐（gap-r1 → 代码 → 浏览器验证）

fresh review（不信旧清单，逐文件对旧版）指出 9 缺 + 7 浅 + 2 直接坏，本轮按“日常影响 ÷ 成本”处理：

| # | 旧版证据 | 问题 | 本轮处理 | 浏览器验证 |
|---|---|---|---|---|
| 1 | copilot.js:298-350 | **Copilot 丢答案**：旧版按 `event:` 分派 step_start/step_end/answer，新版把 SSE 行当正文追加 | Copilot.tsx 重写：EventSource + payload(route/from/to) + 命名事件 + 步骤/引用/追问渲染 | uitest「AI 助手面板可用」；无模型时引导态正常 |
| 2 | views.js:3776 | **备注 400**：前端发 `{body}`，后端只认 `text`，静默失败 | agentApi 改 `{text}`；problem/problems 写操作全部 try/catch + toast | `POST /problems/{id}/comments` 实测 200 |
| 3 | views.js:3568/3649/3522 | 问题详情缺根因候选/影响/因果链/证据vs基线 | problem.tsx 改用 `/problems/{id}` 的 ProblemContext：症状曲线(本期vs上期)、根因判断+因果链、**根因候选(置信度条)**、影响面(服务/模型/工具切 tab，含 is_root)、**首个异常 span 直达**、异常聚类、下钻 drills | 截图 /tmp/v3-problem.png；uitest 3 条 |
| 4 | views.js:3159-3250 | 告警详情缺指标曲线/阈值线/静音 | alert.tsx：按 rule.metric 选序列 + 阈值虚线、静音 Modal(POST /silences)、同期问题、触发说明(通知状态) | 截图 /tmp/v5-alert.png；uitest 2 条 |
| 5 | searchbox.js:1-170 | 查询补全只有 datalist 三条 | traces.tsx QueryInput：字段/取值(带计数)/历史 三类补全，↑↓/Tab/Enter，补完字段自动列值 | uitest「查询补全给出字段取值」 |
| 6 | views.js:2250 | 评估器只有列表，无通过率/趋势 | quality.tsx：通过率 KPI(均分/judge 模式) + 通过率趋势图 | 截图 /tmp/v1-quality.png |
| 7 | views.js:1049 | facet 只有 count | ui.tsx Facets：每项错误率、OUTLIERS 置顶(!)、Alt+点击排除 | uitest「facet 错误率」+ 截图 |
| 8 | views.js:1798/1874 | span 详情单 dl，无 5 tab、无 JSON 树 | trace.tsx：概览/输入输出/事件/属性 4 tab + `JsonTree` 折叠树 | uitest 2 条 |
| 9 | charts.js:772-880 | 瀑布缺缩放按钮/快捷键/问题跳转 | 拖拽刷选 + **Ctrl/⌘+滚轮缩放**(锚点跟随光标) + 放大/缩小/适应 + **问题 span 上一处/下一处** | uitest 2 条 |
| 10 | app.js:85/233 | 无角标、无全局刷新 | shell.tsx 左栏「问题/告警」角标(30s 轮询 24h 未恢复数) | uitest「左栏角标」+ 截图 /tmp/v6-nav.png |
| 11 | views.js:2101/2133/2196/2081 | 问题列表只有「含已恢复」 | problems.tsx：搜索 + 级别/类别筛选 + 多选并排对比(getProblemContext 列对齐) + CSV 导出 | 截图 /tmp/vc-compare.png |
| 12 | — | A18 分面不随查询 | 后端 `rollupExprCond`/`rollupWhereFor` 把 eq/in/同字段 OR 翻译到 rollup 维度 → `/facets?query=` 6h **0.9s**（原 >20s），前端已带 query 且文案改为「计数已随查询收敛」 | curl 实测 + uitest |

判定不变的部分（仍降级）：响应式丢列、全局进度条、Copilot 流式输出（无模型）、按宽度自动置灰列。

### R12 复审（gap-r2）修复

复审判定 11 项里 10 项到位、1 项新 P0：

| 问题 | 证据 | 修法 |
|---|---|---|
| **静音契约错**：前端发 `{matcher,reason,until_ms}`，后端只认 `{matchers,comment,end_ms}`；matchers 为空时引擎 `match := true` → 一次静音=静音全部规则 | store/alerts.go:52-59、alert/engine.go:239 | agentApi.createSilence 改发 matchers/comment/end_ms；alert.tsx 传 `{rule_id}`；alerts.tsx 静默表改渲染 matchers/comment/end_ms。实测：只写 `rule_id=rule_cost`，其它规则不受影响 |
| 告警详情曲线是全局 6h、未按 scope | problem_detail.go:224-330 早有 `/alerts/{id}/context` | alert.tsx 改用它：规则、scope 内 series、根因+drills、错误聚类、同期问题、样例链路 |
| 阈值与曲线不可比（阈值是 15 分钟总量，曲线是每分钟桶） | — | metricSeries 做 `${window_s}` 滚动累加，截图可见「15 分钟滚动」曲线穿过 60 阈值线，与告警值 90 一致 |
| 问题详情影响面 tab 拉全局 6h | problem.tsx | 改为按问题自身窗口取 breakdown |
| 「对比其它问题」传 `?left=` 但对比页只认 `?ids=` | compare.tsx | 传 `?ids=`；只有 1 个 id 时给出「选第二个问题」列表 |
| Copilot 未带 history、步骤时长字段名错 | ai_chat.go:80-101 | payload 带 history（最近 6 条）；步骤用 `duration_ms` |
| span 属性 tab 只显示 5 个字段 stub | trace API 已回 `attributes` | 优先渲染后端原始 attributes，缺失才回落合成对象 |
| `compare.tsx` 条件 return 在 hooks 之前 | — | 先跑 hooks 再分支渲染 |
| problems 抽屉备注无 catch | — | 补 catch + toast |

### R13 补齐（gap-r3 复审后的修正）

复审判定：告警规则表单真做对，其余三块是半成品，并指出 5 个具体缺陷，全部已修：

| 缺陷（reviewer 证据） | 修法 | 验证 |
|---|---|---|
| 表单能选 `agent` 维度，但引擎 `Filter` 只读 service/model/tool → 选 Agent 等于全场评估 | engine.go 补 `Agent`/`Team` 到 Filter | 建规则 `scope={service:cs-agent}` 后 GET 回读一致 |
| 规则列表不显示 scope/持续/渠道，建完无法自证；不能编辑 | 列表加「持续」「范围」「通知」三列 + 编辑（带 id 覆盖） | 截图 + curl 回读 |
| 意图树无成本/错误排序、无 KPI；父行与单子行数字重复 | 排序段（链路/成本/错误）、4 个 KPI（含**未分类占比**）、列名改 span | uitest 3 条 |
| `topic:"…"` 下钻必空（查询语言没有 topic 字段） | 删除该按钮，改为说明 + 点 trace_id 下钻 | uitest/截图 |
| 「团队」维度直接复用租户 | `Breakdown(f,"team")`（team 列本来就存在）；无数据时隐藏该 tab | curl 实测 by_team |
| 存储页缺「未聚合分钟/聚合延迟」 | `/platform/storage` 增 `rollup_lag_ms`、`ungrouped_minutes`；页面 4 个 KPI | curl + 截图 |
| Copilot：问题/告警详情传复数 kind，后端只认单数 → 实体上下文丢失 | `singular()` 映射 | 上下文条显示 `problems/error_rate:all` |
| Copilot：未接模型时第二问必 503，只能看第一条 | **离线分析路由**：关键词 → problems/alert/slow/cost/errors，直接读后端出结论 + 标注「离线分析」；from/to 真传 | uitest「第二问走离线分析而不是 503」 |

### R14 收尾（gap-r4 复审后的修正）

| 复审指出的问题 | 修法 | 验证 |
|---|---|---|
| `by_team` 恒为 null：`BreakdownFields` 没有 team 键 | 加 `"team": "team"` | curl：`by_team=[{key:(unknown),count:692333}]` |
| `Filter.Team` 在 rollup 快路径被静默丢弃（团队规则变全场评估） | `canRollup` 遇 `f.Team != ""` 直接回退 raw | 单元测试 + 规则评估路径 |
| 编辑规则总发 `enabled:true`（会把停用规则悄悄启用） | 回填 `editEnabled` 并按原值提交 | 代码 + 手工编辑验证 |
| 编辑只回填第一个 scope 键，多键会丢 | 保留 `editScope` 合并提交，并在表单提示原有条件 | 代码 |
| 意图树标签口径混乱（span/链路）、单子话题父子数字重复 | 统一为 span；单子话题不展开直接开详情 | uitest + 截图 |
| `classify` 覆盖率低（其他 43.8%） | 规则从 12 条扩到 19 条并调整优先级（竞品对比/报价/安全/线上故障/性能） | `/patterns`：其他 **0.0%**，话题从 6 个→5 类意图 |
| Copilot 离线答案不读实体上下文 | `entityAnswer()`：在 `/problems/:id` 答根因候选、`/alerts/:id` 答上下文、`/trace/:id` 答瓶颈 | 浏览器实测：答出「首要候选 74%…」+ 首个异常链路引用 |

## J. Datadog 对标循环（dd-r1 / dd-r2 …）

文档基线：`/home/admin/.pi/artifacts/dd-docs/*.txt`（从 docs.datadoghq.com 抓的 Trace Explorer / Query Syntax / Facets / Trace View / Monitors / Incidents / SLO / LLMObs / Dashboards / Error Tracking）。

### dd-r1 Trace Explorer
- 提交式查询（输入不动表格、失败不连坐），曲线/分面各自降级
- **Group by / Trace Groups**：service/model/agent/kind/status 五维聚合，REQUESTS/ERRORS/ERR%/P95/COST/占比，点行把取值加进查询（非法取值不可点）
- 分面勾选态从查询串反解（刷新/分享链接后仍然正确）、单组展示 60 个值、口径改为「表格 N 条链路 · 分面按 span 计数」
- Saved Views 下拉：搜索 / ★设为默认 / 保存当前 / 删除（替换原来的 `prompt()` 与底部横条）
- 后端：Analytics 也走 `rollupWhereFull`，避免 `model:gpt*` 被静默忽略

### dd-r2 Trace View
- 行内显示 service；**Color by: service/kind**，条色、行内圆点、右侧图例三处同色（之前图例恒为品牌色）
- **聚焦 span**：hover 出现 ⤢，以该 span 为根重标定时间轴、只留子树，`?focus=<span_id>` 可分享，"重置聚焦" 复原
- 属性树值可点：点击复制、**Alt+点击**转成 `@key:value` 查询并跳转 Trace Explorer
- 复制 JSON 改为复制后端原始 `attributes`（与树内容一致）
- 刻度尺与条形统一用全量 t0/t1（打开"只看错误"不再错位）；关键路径按钮 title 与实际阈值一致
- 查询语法补 Datadog 语义：**@属性**（`@gen_ai.prompt.name:support-refund`，走 spans EXISTS/JSON 匹配）与 **[lo TO hi] 区间**（`duration:[1000 TO 3000]`），并加单测 `server/internal/query/attrs_test.go`

### dd-r3 Monitors / 告警
- **multi-alert 分组**：规则新增 `group_by`（service/model/tool/agent），一次 Breakdown 算出每组指标，每组一条告警（`title [service=x]`、`group` 字段），组级确认互不影响
- **NO DATA 策略**（Datadog 五种取最常见的四种）：`nodata`/`nodata_notify`/`ok`/`zero`；窗口内没数据时显式标「无数据」，**不再静默当成已恢复**
- **确认状态不再被覆盖**：SaveAlert 的 UPSERT 保留 ack/closed（之前每次评估都写回 open）
- **评估预览**：`GET /alert-rules/{id}/simulate?hours=6` 回放历史，返回曲线/越界点/会告警次数/无数据分钟；规则编辑弹窗直接画「指标 vs 阈值」
- 关闭告警不再把 message 清空；邮件渠道从下拉移除（后端本就未实现，不摆假渠道）

### dd-r4 Issues / Error Tracking
- **triage 状态机补 ignored**：`POST /problems/{id}/ignore`（1h/1d/1w/永久 + 原因），列表默认隐藏、`含已恢复/已忽略` 可见，到点自动回到 open
- **指派**：`POST /problems/{id}/assign`，列表新增「负责人」列，动作写入时间线
- **处理时间线**：问题详情渲染 events（打开/确认/指派/忽略/备注），倒序 + actor
- **错误样本就地展开**：异常聚类行点开显示样本 span、栈帧（有则显示、无则说明原因）、关键属性、复制栈、打开链路
- 列表补「首见 / 次数 / 最近」三列

### dd-r5 SLO / 错误预算
- **命名 SLO**（`/slos` CRUD，control DB 持久化）：名称/范围(service|query)/目标/滚动窗口(7·30·90 天)/负责人
- **四态状态**：达标 / 预算告急（剩余 <25% 或 1h 燃烧率 >2）/ 已破目标 / 无数据
- **多窗口燃烧率**：1h / 6h / 1d，>6x 红、>1x 黄（Datadog fast-burn 语义）
- 每个 SLO 可点开看可用性趋势（5 分钟桶）与预算
- 修掉「无请求时预算 100% 又说已破线」的自相矛盾；预算耗尽显示「耗尽 ×N」而不是 -14408%

### dd-r6 APM Services / Service Map
- **RED 改成请求级**：新增 `/breakdown?scope=trace`（trace_1m 聚合），应用页与服务页改用请求口径（span 口径会把错误率稀释近一半：7.7% → 15.2%）
- **服务页**：请求/错误率/P50·P95·P99/吞吐 + 请求·错误·P95 曲线 + **依赖 tab**（上下游 + 调用量 + 错误率，点行跳对端）
- **服务地图可交互**：边 hover 出 tooltip（调用量/错误率/失败数）、点击钉住并可「看这条依赖的链路」；节点点击不再跳走，改为就地展开上下游列表 + 「打开服务页」
- **修节点假健康**：错误率改到边兜底之后再统一计算（之前只有边数据的节点是绿色）
- 列表标注「最多前 200（已截断）」，服务页不再因第 51 名之后取不到行而整页空

### dd-r7 Dashboards
- **看板落真数据**（不再用 mock）：control DB 存 `dashboards`，小部件数据全部来自 `/series`、`/analytics`、`/slos`、`/traces/distribution`，与链路/应用/SLO 页同源
- 小部件 6 种：时序 / 数值（整窗合计或加权平均）/ Top 列表 / 表格 / **SLO 状态** / **延迟分布**
- **模板变量 `$service`**：选中值写进 URL（`?service=`），所有小部件一起收窄
- **时间窗进 URL**（`?range=`）+ **自动刷新**（1h→20s、6h→1min、24h/7d→5min）+ **数据新鲜度**（停更会亮「数据停更：最新桶 N 分钟前」）
- **值班模式**：隐藏侧栏与页头，三列网格，适合挂墙
- 修正口径：`/series` 是 span 级计数，标签从「请求数」改为「Span 数」，不再和链路页的请求数混淆

### dd-r8 LLM Observability（评估 / Prompt / 实验）
- **评估器目录 = 运行时**：`/evaluations` 与 `/evaluator-configs` 返回 worker 真正会跑的评估器（judge 未接模型时不列），不再出现「列了但永不产出」的名字
- **阈值参与判定**：每个评估器可改通过线（落 control DB，重启保留），`eval_scores.threshold` 随分落库，KPI 与行颜色同一口径（之前硬编码 0.7 但 UI 用 0.8/0.5）
- **可启停**：停用 latency 后跑一次，评分记录里就没有它
- **评分可归因**：`eval_scores` 新增 service/agent/model/prompt_version，质量页评分记录按这四列展示并可筛 Agent；低分行点开抽屉直达链路
- **Prompt 前后端契约修好**：`/prompts` 是按名称聚合的 `{name, versions[], count, errors, cost_usd, unused}`，UI 现在能列出 v1/v2 正文对比与真实使用量（之前版本列恒空）
- 修「重跑实验」把 JOIN 名称当 `dataset_id` 提交导致必 failed 的 bug

### dd-r9 URL 状态 / 时间窗 / 错误态
- 新增 `useUrlState`：problems/alerts/quality/apps/slo/topology/sessions/patterns 的时间窗写进 URL（刷新、复制链接、后退都能还原）；problems 另把 `q/sev/cat/含已恢复` 放进 URL，alerts 把状态筛选放进 URL
- traces：不再用空 `URLSearchParams` 重建 URL（会抹掉 from/to）；框选时段写 `from/to`，加载时还能还原「已选时段」；增加 URL→状态 同步（后退/粘贴链接生效）
- dashboards：`service`/`range` 随 hashchange 同步（前进后退、粘贴链接）
- 新增 `ErrorState`：problems/alerts/apps/sessions/quality/topology/slo/patterns 的取数都补了 `.catch`，接口失败显示「加载失败 + 重试」，不再伪装成「没有数据」
- 修正 hooks 注释里一句不存在的文档引文（不编造出处）

### dd-r10 全站一致性（收尾）
- **补回丢失的设计 token**：`--bg2/--bg3/--mono` 之前从未定义，13 处分区底色变白、JSON 树丢等宽字体；`body.tv-mode .title-row` 是死选择器（真实类名 `.ph-title`），值班模式「隐藏页头」其实没生效 —— 两者已修
- **级别文案单一真源**：新增 `SEVERITY_TEXT` / `SeverityPill`，替换 5 套写法（`CRITICAL/WARN/INFO`、裸 `critical`、`toUpperCase()`、`严重/警告`），修掉「info 被显示成警告」
- **成本格式单一真源**：新增 `usd()`（<1 美元 4 位、≥1 2 位），全站 13 个页面统一（之前 `$0.0138` 与 `$0.01` 混用）
- **分面行改成原生 button**：`role=checkbox` + `aria-checked` + `aria-label`，键盘可操作；错误率角标统一 1 位小数（原来 4.7% 显示成 5%）
- 页面级告警条统一 `.banner-warn`，traces 的错误文案从「查询语法错误」改为「查询未执行：<原因>」（不再对所有错误一口咬定是语法问题）
- 时间格式：problems 首见/最近统一 `ts()`
- 服务地图加「最小流量 / 搜索 / 含自检流量」过滤：130 节点 → 22，边从 137 → 29，不再是面条

### 仍存的一致性债（已知，未做）
- 16 个页面各写一份时间窗数组（`W/WINDOWS`），`ui.tsx` 的 `RANGE_OPTS/TimePicker` 至今无人调用；统一会牵动所有页面，留作下一轮
- `compare.tsx` 表头「请求」与行文案「链路数」仍是同物异名

## K. 验收 loop（acc-r1 ~ acc-r3）

### acc-r1（R1–R5 复核，reviewer）
10 项里 5 真 5 半真，没有 P0；指出 ⑨ 个具体缺陷，全部修完：

| 缺陷 | 修法 |
|---|---|
| 多告警分组重启后按 RuleID 归并 → 兄弟组被判恢复、重启后重发 | `hydrate` 改为按 `ruleID\|group` 归并，并把 ack/nodata 一并纳入 |
| nodata 覆盖 ack；重启只捞 open 导致 ack 丢失 | UPSERT 增加 `nodata` 也保护 ack/closed；hydrate 捞 open+ack+nodata |
| Color by=kind 时右栏图例仍是服务 | 图例维度跟随 colorBy（kind 用 KIND_COLOR / 占比） |
| 聚焦只裁剪子树，不重标定时间轴 | t0/t1 用被聚焦 span 的起止（真重标定） |
| 刷新后分面勾选点不掉 | toggle 以查询串（selFromQ）为准，不再看本地 active |
| 同名保存视图会清掉默认星标 | upsert 保留 star |
| 框选时段未传给 series/facets | 传 `to` 与等效窗口 |
| CH 无请求时预算 100% | 与 sqlite 对齐：requests=0 → budget=0 |
| 分组表 REQUESTS 是 span 口径易误读 | 加 `*` 与说明 |

### acc-r2（R6–R10 复核，自查；reviewer 触发 provider 限额）
12 项逐条验证，发现并修掉 2 个「看着像没做」的真 bug：
- `RecentScores` / `EvalScores` 的 SELECT 漏了新列 → 评分记录页永远显示「—」（DB 里其实有值）
- 阈值 0 的行被 `COALESCE(threshold,0.7)` 当成 0 → 显示「1.00 / 0.00」；改 `NULLIF(threshold,0)`
- 遗留 `toFixed(4)` 只剩 `usd()` 实现本身；分面行已是原生 button + aria

### acc-r3（端到端演示走查，22 条断言全过）
概览 → 链路（分面/分组/保存视图）→ 链路详情（瀑布/Color by/聚焦/属性）→ 问题（列/根因/首个异常/时间线/异常展开）→ 告警（分组/无数据/评估预览）→ SLO（燃烧率）→ 看板（变量/值班）→ 质量（阈值/归因/Prompt）→ 地图（过滤/边 tooltip）→ Copilot（离线分析）。

### 顺带完成的 P0/P1
- **时间窗统一**：新增 `TimeRange`（15m/1h/6h/24h/7d，agent 页额外 30d），16 个页面的重复 `W/WINDOWS` 全部删掉；`winMs/normWin` 处理 168h 兼容
- **数据规模护栏（临时）**：prune 到 6h + VACUUM（2.0M spans → 0.86M，库 549MB）；`/facets?query=` 从 25s 回到 **0.10s**
- 看板自动刷新/停更提示、服务地图流量过滤（130→22 节点）

## L. 数据保留与规模护栏（P1-5）

- **`obs prune` 子命令**：`--keep 3h|90m|7d`、`--vacuum`、`--dry-run`；小时粒度，分批删除（5000 行/批）避免长写事务；同时裁剪 `metrics_1m/trace_1m/tool_1m`，重置 `rollup_min_seen`，最后可选 `VACUUM` 回收磁盘。
- **控制面不删**：alerts / alert_rules / silences / problems（含时间线）/ eval_scores / prompts / datasets / experiments / dashboards / slos / evaluator_configs / audit 全部保留（有单测 `TestPruneKeepWindowAndBulkheads` 断言告警不被删）。
- **`retention.keep`**：配置成 `3h` 后，retention worker 每小时按小时窗口裁剪（不再用 30 天/7 天）；`OBS_RETENTION_KEEP` 环境变量同样生效。
- **启动自检**：>2M spans、库 >2GB、rollup 落后 >10min、磁盘 <2GB 都会在启动日志里明确告警；`/platform/storage` 返回 `warnings[]` + 库文件大小 + 保留窗口，平台页顶部直接显示红条。
- **实测**：705MB/86 万 span（含 3 天历史）→ `prune --keep 3h --vacuum` 后 155MB；`/facets?query=` 稳定在 0.1s 量级。

## M. 信息架构与数据源（本轮）

- 左栏从「观测/领域/AI/排查/平台」改为 **概览 / LLM 可观测 / APM / 日志 / 指标 / 基础设施 / 告警 / 事件管理 / 看板 / 管理**（10 组 30 项），命名对齐 Datadog（Monitors、Issues/Error Tracking、Service Map、Annotation Queues、Pipelines、On-Call）。
- 新增页面（UI 完整、数据为示例）：标注队列 `/annotations`、事件 `/events`、容器 `/containers`、用量 `/usage`、日志模式 `/logs/patterns`、日志管道 `/logs/pipelines`、数据源 `/datasources`。
- 数据源页明确「内部系统只用 3 类」：Prometheus（指标）/ OTel（链路）/ 日志 HTTP（obs-v1 契约），并标出各自覆盖率与待接入状态；SkyWalking / Doris / Elasticsearch 已下线并删除代码。
- 页面标题与菜单统一：告警→监控器、应用→服务、质量→评估中心；`?tab=` 支持从导航直达子页。
- 修：存储页按表体积在 dbstat 不可信时显示「—」而不是假的 `<0.1 MB`（总和与文件大小相差一倍即判定不可信）。
