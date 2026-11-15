# Obs Platform × Dynatrace 排障对标（持续迭代清单）

本文是「排障能力」的迭代台账：每一轮先对照 Dynatrace 官方文档列出差距，再落地、
验证，然后进入下一轮。参考文档（直连抓取，代理 7890 对 https 仍不可用）：

- Problems app：`docs.dynatrace.com/docs/dynatrace-intelligence/davis-problems-app`
- Root cause analysis：`.../root-cause-analysis`
- Anomaly detection / baselines：`.../anomaly-detection`
- Distributed tracing：`.../observe/application-observability/distributed-tracing`
- Exception analysis：`.../distributed-tracing/exception-analysis`

## Dynatrace Problems 模型（拆解）

| 能力 | Dynatrace 行为 | Obs Platform 现状 |
| --- | --- | --- |
| 问题分类 | Category（errors / slowdowns / resource / availability）、Severity（critical→info） | ✅ `Problem.Category` + severity |
| 问题列表 | 顶部问题趋势图、Open 置顶、状态/类别/影响/严重度过滤、CSV 导出、多选对比 | ✅ 趋势图 + 过滤 + Open 置顶 + CSV；⬜ 多选对比 |
| 问题详情 | Overview：Impact 表 / Root cause / Visual resolution path / Automation | ✅ Impact 表 + 解析路径 + 证据 + 时间线；⬜ Automation（工作流） |
| 影响范围 | 受影响 Smartscape 实体分组 + 每实体简述 + 根因红标 | ✅ 服务/工具/模型统一表，含份额、错误率、P95 |
| 根因 | 因果 AI：拓扑 + 基线异常，标记 root cause entity | ✅ 采样调用图 + 份额排序 + 深度优先选叶节点 |
| 解析路径 | frontend→service→backend 图，灰=相关未受影响 | ✅ 横向链路图（impacted/root 着色） |
| 证据 | 指标图 + 自动基线带（而非静态阈值） | ✅ 当前序列 + 上一窗口基线 + ±50% 带 |
| 事件时间线 | open / update / recovery / annotation | ✅ open / update / recovery（自动关闭写入） |
| 日志 | 问题相关日志（Logs tab） | ⬜ 无日志通道，用 span 事件/属性代替 |
| 注释/关闭 | 评论、关闭原因、工单链接 | ✅ ack/close；⬜ 评论 |
| 频繁问题 | 同类问题重复出现合并计数 | ⬜ `Frequent` 字段已留，未计算 |
| 资源/部署视角 | Deployment 视图（K8s 层级） | ⬜ 未实现 |

## 本轮落地（Iteration 1）

1. **问题生命周期**：`category / root_entity / impacted / events / duration_ms / closed_ms / frequent`
   入库（SQLite 迁移 + ClickHouse schema 同步）。
2. **因果根因引擎 v2**（`internal/api/rootcause.go` + `rootcause_v2.go`）：
   - 采样 150 条链路构建 service → tool/model 调用图；
   - 每个实体计算「出现在多少条失败链路中」（impact share）；
   - 根因 = 份额最高的**叶节点**（tool/model）且 ≥20%，否则最深异常服务；
   - 输出 `root_entity`、`path[]`（解析路径）、`impact[]`、`baseline`。
3. **证据基线**：当前窗口 vs 上一等长窗口，输出 band_low/band_high，
   前端用折线 + 紫色带呈现（替代静态阈值）。
4. **前端**：新增 `#/problem/:id` 详情页（Impact 表 / 解析路径 / 假设排序 /
   证据带 / 时间线 / 建议动作 / 样例链路）；Problems 列表改为「趋势图 + 过滤 + 表」。
5. **性能**：错误聚类 `error_1m` 预聚合（3h 17s → 0.02s）、拓扑 `edge_1m`
   预聚合（25s → 5ms）、rollup 覆盖判定改为 watermark（10h series 25s → 0.14s）、
   问题详情冷启动 25s → ~1s（warm）/ 4s（cold）。

## 已知差距 / 下一轮（Iteration 2+）

- [ ] **多选问题对比**：详情页并列两个问题（Dynatrace「Show details」）。
- [ ] **频繁问题检测**：同类问题在 N 小时内重复出现时合并为一条并累加 `frequent`。
- [ ] **异常检测基线化**：用同日同时段滚动基线替代 `prev*1.3` 这类启发式，并给出
      z-score / 离群点，在证据图上标注异常点。
- [ ] **异常点标注**：证据图上标出首次越界时间（问题开始）与恢复时间。
- [ ] **评论 / 工单**：problem 级 annotation（事件流），支持关闭原因。
- [ ] **Logs tab**：接入日志后按 problem 聚合；短期先用 span events 承载。
- [ ] **Deployment / 资源视角**：服务 → 实例/进程/K8s 层级（需要 host/pod 属性）。
- [ ] **告警 ↔ 问题关联**：同一 problem 触发的告警合并展示（Automation 区块）。
- [ ] **Compare / 时间线缩放**：详情页时间轴支持缩放与"问题窗口"高亮。

## 验证

```bash
./scripts/e2e.sh http://localhost:8686        # 96+ 项
node scripts/check-navigation.mjs             # 13 项（CDP 真点）
curl -s 'localhost:8686/api/v1/rootcause?from=...&to=...' | jq .root_entity
```

### Iteration 3 候选（按价值排序）

1. **问题合并（problem clustering）**：同一根因（如同一 503 波及多个工具）目前会生成多条问题，
   Dynatrace 合并为一条并列出受影响实体 → 按「错误族 + 时间接近 + 拓扑相邻」聚合。
2. **证据图异常点标注**：在曲线上标首次越界与恢复时刻（垂直标记 + 区间高亮）。
3. **季节性基线**：同日同时段滚动中位数替代「上一等长窗口」，解决"昨天同一时间也这样"的误报。
4. **Logs tab**：接入日志通道后按 problem 聚合（当前用异常属性/堆栈替代）。
5. **告警 ↔ 问题合并展示**：Automation 区块列出该问题触发的告警与通知结果。
6. **Deployment / 资源视角**：服务 → pod/节点层级（需 host/pod 属性）。

## Iteration 3 — 图表引擎重写 + 全站点击巡检

**图表（对齐 Datadog timeseries / Dynatrace chart）**
- 旧实现是固定 `viewBox=0 0 900` + `preserveAspectRatio=none`：宽屏下坐标文字和线宽被拉伸，是"丑"的根因。
- 新引擎：ResizeObserver 实测宽度、真实像素坐标、Catmull-Rom 平滑、渐变面积、
  十字准星 + 多序列 tooltip、图例带**末值**与 hover 高亮、nice ticks、事件标记（`markers`）、
  基线带、空态。面积只填充首条序列，避免 P50/P95/P99 叠成一片。
- 横向条形图同步重做（标签列 / 进度条 / 数值三栏对齐）。

**自动化巡检 `scripts/ui-smoke.mjs`（18 条路由）**
- 每条路由断言：渲染完成、h1 匹配、无 console 错误、无未捕获异常、无 4xx/5xx XHR、
  无横向溢出、首屏预算（普通 6s / 详情页 12s）
- 然后**点击页面上每个非破坏性控件**（最多 14 个），每次点击后检查异常与路由跳转
- 首轮即发现并修复 5 个真问题：overview 首屏 21.7s、storage 12.3s 且白屏、
  audit 横向溢出 206px、trace 路由不切换、problem 详情 22s
- 修复手段：dashboard 聚合 5s 响应缓存、TableStats 快照持久化 + 后台刷新、
  问题详情 8s 缓存且不缓存降级结果、异常聚类由 N 次 GetTrace 改为一次 SpansByTraceIDs、
  长文本表格固定布局 + 省略号
- 结果：`ALL UI SMOKE CHECKS PASSED`，E2E **101/101**

## Iteration 4 — 链路 / 问题 / 告警 / 拓扑 四页专项

以「从告警或问题出发，几步之内找到根因」为验收标准，逐页实测（Chromium 真机截图 + 全按钮巡检）。

**链路（对标 Datadog Trace Explorer）**
- 新增 `GET /api/v1/traces/distribution`：16 桶延迟分布（rollup 直读，0.02s）
- 原来的"直方图"其实按时间分桶的条形图，不能筛延迟；现在改为**延迟分布 + 拖拽筛选**
  （拖动即写入 `duration:>=a duration:<b`），sqrt 缩放避免单一桶压扁其他桶
- Facet 计数改为按当前 query 计算，侧栏与表格总数不再打架

**问题（对标 Dynatrace Problems）**
- 新增**问题时间线**：每个问题一条区间条（首次出现 → 恢复/进行中），替代稀疏的"按小时计数"
- 问题聚类：同一错误族波及多个工具时合并为一条（实测 14 条 → 1 条），标题如
  「14 个工具同时失败：ToolExecutionError · upstream returned 503」

**告警（对标 Datadog Monitors + Dynatrace alerting）**
- 首次启动自动播种 4 条基线规则（错误率 / P95 / 工具失败率 / 成本），页面不再是空壳
- 告警详情：**按规则窗口聚合后的指标曲线 + 阈值虚线 + 触发时刻标记**，
  不再用"错误绝对数"去对"百分比阈值"
- 新增「相关问题」区块，一键跳到问题根因页
- 修复两类噪音：指标在阈值附近抖动导致的开关风暴（改为持续 for_s 才恢复）、
  重启后每轮扫描重复建告警（改为启动时接管已开告警并清理重复，39 条 → 6 条）

**拓扑（对标 Dynatrace Smartscape / Datadog Service Map）**
- 新增 `GET /api/v1/servicemap`：服务→服务边来自轨迹采样（跨服务父子 span），
  服务→工具/模型来自 `edge_1m` 聚合
- 页面重写为**服务层直连图**（节点大小=调用量，环色=错误率，弧线带箭头），
  下方是选中服务的**直接依赖**（工具/模型，按错误率着色，点击即筛链路），
  右侧面板含 KPI 与「相关问题 → 根因」
- 模拟器补充跨服务调用（agent 调共享服务），否则拓扑永远只是扇形

**丝滑衔接**
- 告警 → 相关问题 → 根因页；告警 → 错误链路
- 问题 → 服务拓扑 / 相关告警 / 错误链路；拓扑 → 链路 / 问题；链路详情 → 服务拓扑 / 同服务错误

**回归**：UI smoke 19/19 路由 + 全按钮点击通过；E2E 102/102。

## Iteration 5 — 链路/问题/告警/拓扑 交互 Review（多轮）

以「每个可点元素都有反馈、没有多余按钮」为标准，逐页实测（Chromium 截图 + 逐按钮点击）。

**根因修复**
1. 查询联想弹层"脱锚"：`attachQueryAssist` 在 input 尚未入 DOM 时读取 `parentElement`（null），
   且 `.querybar` 没有 `position:relative` → 弹层定位到远处祖先。改为在 `queryBar()` 里显式包一层
   `.querywrap`，弹层 `top: calc(100% + 6px)` 对齐输入框。
2. 全局按钮没有 `cursor:pointer`（只有部分类有）→ 统一 `button:not(:disabled)`、`.tab`、
   `.legend-item`、`.facet .item` 等可点元素的手型光标。
3. 空态"框框太大"：`.empty` padding 36px → 16px；问题页"过滤器隐藏了 N 个问题"去掉内层大框，
   改为一行说明 + 两个按钮。

**按钮瘦身（按页统计）**
| 页面 | 之前 | 之后 | 做法 |
| --- | --- | --- | --- |
| 链路 | 243 个可点元素 | 15 个 | 删掉每行 3 个图标按钮（打开/筛选/⌘）；顶部 7 个按钮收成 `分析 ▾` / `视图 ▾` |
| 告警 | 78 个 | ~30 个 | 每行 3 个按钮（Ack/关闭/上下文）收成 `处理 ▾`；新建三件套收成 `新建 ▾` |
| 问题 | 21 个 | 17 个 | 状态列从 `ERROR` 改为「进行中/已确认/已关闭」；空态瘦身 |
| 拓扑 | — | — | 节点/依赖行保留（点击有明确下钻） |

**回归**：UI smoke 19/19 通过（含逐按钮点击）；E2E 103/103 通过。

## Iteration 6 — 数据一致性 + 交互深挖（无限 review）

**数据准确性（本轮最重要）**
1. `Overview.Errors` 在 SQLite 是 **span 级**、在 ClickHouse 是 **trace 级**，两者相除得到
   77% 的"错误率"，而问题卡显示 22%。→ 统一为 trace 级（失败链路数），新增 `span_errors`
   字段承载 span 级；overview 与问题详情现在完全一致（67.4k / 14.8k / 21.9%）。
2. **rollup 少算 27%**：`traces` 表 66,294 条，`trace_1m` 只有 48,077。
   根因是迟到/回填数据落在已聚合过的分钟里，`RepairGaps` 只检测"整分钟缺失"，检测不到"少算"。
   → 新增 `VerifyRollup`（按分钟比对原始表与聚合表并重算差异分钟），启动与每 5 分钟执行；
   实测修复 122 个分钟，误差从 27% 降到 0.25%（当前未落盘的那一分钟）。
3. 问题详情的窗口原来带 ±5 分钟 padding，与跳转目标窗口不一致 → 改为精确窗口；
   KPI 文案改为「x/y 条链路失败 · 22.1%」，不再混用分析器 10 分钟窗口的数字。
4. 所有跨页跳转（问题→链路、拓扑→链路、链路→同服务错误）都携带源窗口，数字可对上
   （实测：问题详情失败 14.8k → 链路页 14.8k）。

**交互**
5. 右上角 `⋯` 菜单被内容遮挡 → 改为 fixed 定位 + z-index 300。
6. 点菜单偶尔还显示上一页内容（异步竞态）→ render 加序号，过期结果直接丢弃（5/5 复现通过）。
7. 加载态从"一条骨架图"改为标题+三卡片+图表的骨架，并在 120ms 后才显示（避免闪）。
8. 查询联想弹层：`attachQueryAssist` 在 input 未入 DOM 时取 parentElement（null）→ 在
   `queryBar()` 显式包 `.querywrap`，弹层居中于输入框（实测 inputCenter == menuCenter）。
9. 图表曲线改用 **monotone cubic**（不再过冲抖动）；丢弃当前未落盘的分钟，消除右端假下跌。
10. 链路筛选后滚动位置丢失 → `render` 对"同路由换筛选"保留 scrollY（实测 202 → 202）。

**按钮**
11. 链路每行 3 个图标按钮（打开/筛选/⌘）删除（行点击已能预览），顶部 7 个收成 `分析 ▾`/`视图 ▾`
    （243 → 15 个可点元素）；告警每行 3 个收成 `处理 ▾`（78 → ~30），新建三件套收成 `新建 ▾`。

**回归**：UI smoke 19/19；E2E 103/103。

## Iteration 7 — 链路搜索框重做（对标 Datadog 查询栏）

**原来差在哪**
- 占位符是一整串假查询（`service:cs-agent status:error duration:>3000 …`），看起来像已经输入了条件
- 纯文本输入，没有语法高亮；没有内联清除；「查询」按钮在最右侧（离输入框 1200px）
- 联想菜单要等 facet 接口返回才出现（首次 1–2s 像坏了），没有键盘提示
- **Enter 冲突**：菜单打开时按 Enter 既补全又执行查询（两个 handler 抢事件）
- 输错字段（`bogus:1`）会被当全文搜索，结果为空且没有任何提示

**现在**
1. 语法高亮覆盖层：字段（蓝）/ 操作符（橙）/ 值（白）/ 否定（红），与输入框逐像素对齐
2. 内联 `✕` 清除；`⌘/Ctrl+Enter` 执行；`Esc` 先清空再退出
3. 「查询」按钮紧贴输入框；右侧只有两个 kbd 提示（`/`、`⌘↵`）
4. 联想菜单：**立即出现**「加载中…」再填值；每个值带计数；底部有 `↑↓ 选择 · Tab 补全 · Enter 执行 · Esc 关闭`
5. Enter/Tab 归属唯一（搜索框组件内部处理），菜单打开时只补全、不执行
6. 未知字段 → 输入框下方红色提示（列出可用字段），再按一次 Enter 才按全文搜索
7. 无结果 → 显示当前查询 + 「清空筛选」/「扩大到 24 小时」

**同时修的链路页体验**
- 分页控件（上一页 / 1 / 1725 / 下一页）——之前 86k 结果只能看前 50 条
- 去掉表格内部滚动（页面级滚动），表头 sticky 修复（`overflow-x: clip`）
- 「根 SPAN」列（恒为 agent.run）换成「会话」，便于按用户会话归组
- 延迟分布过于集中时折叠成一行摘要（「3.2s–6.4s · 86,221 条 · 错误 22%」+ 展开）
- 筛选后保留滚动位置

**回归**：UI smoke 19/19；E2E 103/103。

## Iteration 8 — 链路搜索框：真机操作定位到的根因

用 CDP 真实鼠标点击 + 真实键盘事件（insertText / dispatchKeyEvent）操作后，复现出三个真问题：

1. **联想菜单在输入后消失（核心 bug）**
   `render()` 第一行调用 `close()`，而 `close()` 会 `items = []`；第一次渲染因为 `menu == null`
   没有清空所以能显示，之后每次渲染都被清空 → 永远空菜单。
   → 拆成 `hide()`（只移除 DOM）和 `close()`（移除 + 清状态），`render()` 改用 `hide()`。
2. **Enter 双触发**：菜单打开时 Enter 既补全又执行查询（两个 handler 抢事件）。
   → 由搜索框组件独占 Enter/Tab：有菜单就补全，没菜单才调用 `onRun()`。
3. **选完字段又回到字段列表**：`replaceToken` 总在末尾加空格，token 变空 → 菜单回到字段级。
   → 字段 token 不加空格（光标停在冒号后），立即列出该字段的值；选中"值"后关闭菜单，
   再按 Enter 执行查询。

**交互细节**
- 值建议带计数（`service:cs-agent 344,175`），底部固定键盘提示
- 联想菜单立即出现（先"加载中…"），facet 缓存 60s
- 占位符改短；右侧 `✕` 清除 + `⌘↵` 执行提示
- 未知字段红字提示（再按 Enter 强制全文搜索）
- 无结果时显示当前查询 + 清空/扩大窗口

**实测流程**（真实按键）：输入 `serv` → Enter 补全 `service:` → 菜单列出 4 个服务（带计数）
→ ↓ + Enter 选中 `service:dev-assistant` → 菜单关闭 → Enter 执行 → 99.1k 过滤到 32.8k。

**回归**：UI smoke 19/19；E2E 103/103。

## Iteration 9 — 链路搜索框/表格的 6 个具体问题

| # | 现象 | 根因 | 修复 |
| --- | --- | --- | --- |
| 1 | 默认多出一个黑框（`service:cs-agent`、`service:service:`） | 浏览器**原生 autofill** 下拉（历史输入值）叠在自定义菜单上 | 输入框加 `autocomplete=off / name=obs-query`；并确保同一时刻只有一个 `.autocomplete` |
| 2 | 输入 `service` 后菜单下方大片空白 | 同上：原生下拉与自定义菜单重叠 | 同上；菜单高度改为贴合内容（1 条=84px） |
| 3 | 耗时/SPANS/TOKEN/成本 的值与表头错位 | `th` 统一左对齐，数值 `td` 右对齐 | `th.num` 右对齐（实测表头与单元格右边缘差值 0px） |
| 4 | 第一行默认高亮；点其它行不高亮 | `focusIdx` 初始为 0；行点击只开抽屉不改选中 | 初始 `-1`；表格加事件委托，点击即高亮（实测点第 3 行 → 高亮 index=2） |
| 5 | 最近搜索功能 | — | 移除（历史里混着不同时间窗/环境，且看起来像维度值） |
| 6 | 改快捷筛选，条数有时不变 | 视图 `await` 了 `/facets`（duration/cost 过滤下要 2–3s），表格被整页骨架替代，点击落在骨架期间 | facets 改为**异步补位**（先出表格，再填侧栏）；同路由重取不再清空页面，只把旧表变暗 |

**顺带修掉**：`.tbl{min-width:860px}` 导致告警/对比页横向溢出 177px（已删除该 min-width）。

**回归**：UI smoke 19/19。

## Iteration 10 — 搜索框选区重影 + 空结果页

**55.png：选中文字后字体重复、下方大片空白**
- 根因 1：输入框文字是 `color: transparent`（真正的文字画在高亮覆盖层里），但**选中时浏览器会用选区文字色把输入框的透明文字显出来** → 与覆盖层重叠成"重影"。
  → `.query-input::selection{color:transparent}`。
- 根因 2：选中一段文字时 `selectionStart !== selectionEnd`，但 `currentToken()` 取的是选区前的最后一段，等于"空 token" → 弹出完整字段列表（8 项、约 450px 高）盖住表格。
  → 有选区时直接关闭菜单；并且"空 token"只在输入框整体为空时才显示字段建议。

**44.png：空结果样式**
- 原来同时渲染了：空的延迟分布图 + 空表格（自带一行"没有匹配的数据"）+ 我加的提示卡 → 三处空态。
- 现在：结果为空时**只渲染一个空态卡**（图标 + 标题 + 当前查询 + 可能原因 + 三个动作：清空筛选 / 扩大到 24 小时 / 查看全部），不再渲染图表和表格。

**回归**：UI smoke 19/19。

### 追加：55.png 的"下方空白"

放大 55.png 后确认：空白是**延迟分布卡片渲染成了空盒子**——`/traces/distribution` 超时或返回空桶时，
卡片仍然被创建，里面既没有柱也没有文字（旧代码只画了一个空 SVG）。

修复：
- 桶为空（或全部 count=0）时**不渲染这张卡片**；
- `durationHistogram` 收到空桶时改为一行文字「延迟分布：当前条件下没有数据」，不再画空图。

实测：把 `/traces/distribution` 请求 block 掉后，页面只剩查询栏 + 快捷筛选 + 表格，没有空白卡片。
