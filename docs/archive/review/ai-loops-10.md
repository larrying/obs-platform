# AI 可观测十轮巡检（开箱即用 / 数据准确性 / Langfuse 交互对标）

- 数据：test 环境塞满演示数据（6 系统 × 2 服务后缀 × (20 LLM + 8 标准)）+
  `_fresh` 自带的 120 条，单个系统约 **60 条 LLM 链路 / 300 个 span**
- 两个新脚本（可重复跑）：
  - `scripts/test/ai-accuracy.py` —— 把明细拉全，自己算 token/成本/错误率/p95/会话/话题，再和各个聚合接口对账
  - `scripts/test/ui-ai-sweep.mjs` —— 走遍 AI 可观测每个页面，检查主要按钮、页面数字与接口是否一致
- 现有套件：`ui-llm` / `ui-attr-mapping` / `ui-annotations` / `ui-time` / `ui-ux-audit`

---

## R1 · 开箱即用 + 数据准确性基线

**发现（4 个真 bug，都影响数字）**

1. **链路行的会话/用户永远是空**：`session.id` 只挂在 `agent.run` 子 span 上，而 `traces` 聚合只在根 span 时取 session —— 于是「链路表会话列」空、`session:` 过滤失效，但会话页却有数据（同一事实两处不一致）。
2. **`kind:llm` 过滤被静默丢弃**：`whereTraces` 只处理 `model/text/expr`，`f.Kind` 落到 `whereSpans` 才用。数据里只有 LLM 链路时看不出来，一旦混入标准服务，「LLM 视图」会把全部链路列出来。
3. **模型分布的 token/成本对不上应用合计**：`kindForField("model")` 只算 `kind='llm'`，embedding/rerank 的模型被排除（实测差 8%）。rollup 的 edge 表同样只收 `kind='llm'`。
4. **`/breakdown?scope=trace&field=model` 返回 "breakdown failed"**：真实原因（不支持的维度）被吞掉。

**改动**
- `store/sqlite/sqlite.go`：聚合时任意 span 的 session/user 都能补齐（根 span 优先覆盖）；`whereTraces` 补 `kind`/`tool` 的 `EXISTS` 子查询。
- `store/sqlite/rollup.go`：model 维度改为「只要有 model 就算」，edge 表同步。
- `api/handlers.go`：breakdown 错误原样返回「分类统计不支持该维度：…」。

**证据**
- 修前：`session=''`、`kind:llm` = 全部链路、模型 token 66810 vs 明细 72550、错误信息为 "breakdown failed"
- 修后：`ai-accuracy.py` **12/12**（n=60，tokens=72550，cost=$0.272023，p95=2500ms，会话 5 个与去重一致，话题份额合计 100%）

---

## R2 · LLM 应用页

- 列表只含有模型/token 的应用（标准服务不再混进来）；KPI 调用数 = 接口 LLM 应用汇总（ui=60 / api=60）
- 行点击 → 统一链路页并带 `app:` 过滤；空态给「看清空筛选 / 去接入」

**证据**：`ui-ai-sweep` 前 2 条断言；截图见 `demo-llm-apps.png`

---

## R3 · LLM 链路页（统一链路页的 LLM 视图）

- 命中数 = 接口 `kind:llm`（60/60）——修完 R1 的 `kind` 过滤后才成立
- 默认列含 输入/输出、模型、Token、成本；IO 两行摘要，hover 看全文
- 快捷筛选「只看错误」= 接口 6 条；全文搜索「退款」能在 prompt 里命中
- 分类统计（facets）有真实取值，点取值即筛

**证据**：`ui-ai-sweep` 第 3–7 条断言；`ui-apm-traces` 31/31（同一实现的四视图/排序/聚合）

---

## R4 · 链路详情与 span 侧栏

- 瀑布能开、span 侧栏有 概览/属性/事件/关联 span/评论/评分
- 头部显示 输入/输出、模型、token、成本；「加入标注队列」单条可用
- **本轮新增**：表格多选 + 批量「加入标注队列」（Langfuse 的 row selection + batch action），选中后出现工具条「已选 N 条」，条件变化自动清空选择

**证据**：`ui-ai-sweep` 第 8–10 条 + 批量入队断言；`ui-annotations` 5/5

---

## R5 · 会话

- 会话数 = 接口（5/5）；成本合计 = LLM 明细成本（±0.0001，accuracy 脚本）
- 详情有问答 transcript（问/答各 ≥3 条），轮次列与接口 turns 一致

**证据**：`ui-llm` 19/19、`ui-ai-sweep` 会话两条

---

## R6 · 评估与评分分析

- 评估条数与接口一致（`N 条评分` 由接口 total 生成）
- 评分分析页渲染分布 / 散点 / 混淆矩阵；28 条 selftest 在 `score-analytics` 组件内跑
- 分数全部指向本窗口链路，无越界 trace_id（accuracy 脚本）

**证据**：`ui-ai-sweep`；`ai-accuracy.py` 评估两条

---

## R7 · 话题 / 话题规则 / 属性映射

- 话题份额合计 100%，未分类占比可见；点话题 → 带 `trace_ids` 打开链路
- 话题规则表有数据、有保存按钮；PII 规则同页
- 属性映射：分组/规则/测试 tab 全部可用，保存后 id 稳定（`ui-attr-mapping` 19/19）

**证据**：`ui-ai-sweep` 第 14–18 条；`ui-attr-mapping` 19/19

---

## R8 · Prompt / Playground / 实验 / 模型 / 成本

- 四页都能打开，主按钮存在（新建 Prompt / 运行 Playground / 标注队列空态出口 / 价目表行）
- **成本页首屏成本 = 明细成本合计**（0.2720，±0.01）

**证据**：`ui-ai-sweep` 第 19–24 条

---

## R9 · 交互对标 Langfuse（源码级）

| Langfuse 做法 | 我们的状态 |
|---|---|
| Tracing 页只有表格 + 列可见性 + 行高 | 已对齐（默认表格、列宽表、列选择器） |
| Input / Output 是列表核心列（`TracesTable` + `ConnectedIOTableCell`） | 已对齐（IO 列 + `preview=1`） |
| 行选 + 批量动作（batch actions） | **本轮补齐**（多选 → 批量入队）；导出/打标签未做 |
| 行点击开右侧 peek（`TablePeekViewTraceDetail`） | **已补**（`TracePeek.tsx`）：点行出 420px 预览（IO / KPI / 评分 / 最慢 5 span / 打开完整链路 / 入队 / 复制链接），双击直达详情 |
| 搜索范围 `searchType: id/content/input/output` | **已补**（`traceSearchScope.ts`）：全部 / 链路 ID / 名称 / 服务，进 URL `?scope=`，与表达式共存（已写字面条件则不改写） |
| 结构化 filter sidebar（字段注册表 + 操作符） | 部分：chips 只支持等值，比较符要手写表达式 |

**结论**：列表与详情的「信息密度」已接近 Langfuse；差距集中在 peek 预览、搜索范围开关、结构化筛选三处，都不是数据问题。

---

## R10 · 大数据量 + 全量回归

- 数据量：单系统 60 条 LLM / 300 span，全环境 336 条链路；接口 6h 查询 P95 < 200ms
- 准确性：`ai-accuracy.py` **12/12**（明细自算 vs 应用/模型/会话/话题/评估五处对账）
- 交互：`ui-ai-sweep` **28/28**（每页 + 按钮 + 数字）
- 回归：`ui-llm 19/19`、`ui-attr-mapping 19/19`、`ui-annotations 5/5`、`ui-time 16/16`、`ui-ux-audit 113/113`
- 无 console error

---

## 已知问题（未修，按优先级）

1. **标注队列的环境隔离不一致**：入队按 `?env=` 路由到对应实例，但 `/api/v1/annotations` 列表读的是主实例控制面 → 可能出现「入队成功但列表看不到」。
2. **全文搜索性能**：7 天/10 万 span 窗口约 1–2s（`EXISTS` + LIKE），需要 FTS 索引。
3. 搜索范围没有「输入/输出」独立档（后端 DSL 没有该字段，靠 `all` 的裸词覆盖）。
4. 批量入队上限 500（后端限制），UI 未提示。
5. peek 的最慢 span 行在 420px 宽度下右侧 kind 会轻微截断（可换成两行布局）。

## 本轮改到的文件

- `server/internal/store/sqlite/{sqlite.go,rollup.go}`、`server/internal/api/handlers.go`
- `src/components/traces/{ApmTraceExplorer.tsx,TraceTableView.tsx}`
- `scripts/test/{ai-accuracy.py,ui-ai-sweep.mjs}`
