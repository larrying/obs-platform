# 话题聚类 / 话题规则 / 属性映射：与 Langfuse 的源码级对照

> 结论先说：**这三个菜单不是 Langfuse 的三个功能，而是「一条流水线的三段 + 一个外来概念」**。
> Langfuse 只有「Topics」一个功能（配置在弹窗里，结果在 Topics 页），没有关键词规则表，也没有属性映射。
> 我们把它拆成三个平级菜单，才显得看不懂。

---

## 一、Langfuse 的 Topics 到底是什么

源码位置：`web/src/features/topics/`（86 个文件）、`worker/src/features/topics/`、`packages/shared/src/server/topics/`。

### 1. 数据链（worker README 原文）

```
trace（v4，包含全部 observations）
  → facet 摘要（LLM 总结，每个 facet 一份 summary）
  → embedding（摘要向量化）
  → 聚类 fit（numerical/classifier：坐标 + 归属）
  → 命名（LLM 给每个簇起名，topic version）
  → map（坐标 + 话题名 + 归属），按 facet 出多份
```

三个模型角色（项目设置里分别配）：**summary / embedding / naming**，`worker/src/features/topics/llm/models.ts`。
成本也是三块：摘要 + 向量 + 命名（`TopicCostEstimate.tsx`、`topicsAnalytics.ts`）。

### 2. 「规则（rule）」在 Langfuse 里是什么

`web/src/features/topics/TopicRuleDialog.tsx:22` 的注释写得很清楚：

> Edits a map: **filter, facets, live updates, sample rate and name**.

表单字段（同文件 15–17 行）：`name`、`filter: FilterState`、`facetIds: string[]`，加上 `samplingPercent`、`paused`。

也就是说，Langfuse 的「规则」= **一张持续更新的地图**：
- 覆盖哪些 trace：由 **filter**（ingestion 语义的条件）决定
- 看哪些 facet：`facetIds`
- 多久更新：夜跑（`nightlyRefit.ts`，每天一次，30 分钟内的稳定偏移）
- 采样与暂停：`samplingPercent` / `paused`

它**不是**「关键词 → 话题名」的映射表。

### 3. map 有两种，页面上可切

`web/src/features/topics/README.md`：

- **rule map（live）**：属于某个 rule，夜跑持续更新，只列它自己跑出来的 trace
- **snapshot**：手动「Update topics」的一次性快照，冻结在某个时间窗
- URL：`?map=live_<id>` / `?map=snapshot_<executionId>`（老的 `rule:<id>` / `analysis:<id>` 仍兼容）

### 4. 页面长什么样

- 顶部是 **map picker**（切 live / snapshot、看成本估算、刷新地图）
- 主体是 **treemap / 散点地图**（`TopicTreemap.tsx`、`scatter/TopicMapExplorer.tsx`）
- 侧边/下方是 **facet tabs + trace 列表**（`TopicsFacetTabs`、`TopicTraceList`）
- **没有时间选择器**：窗口从「发布地图的 cohort 起点」到 now，上限 `TOPICS_MAX_TIME_RANGE_MS`（README 明确写了）
- 话题是链路的一个 **filter facet**（`facet-topics.ts`），可以在链路列表里按话题筛

### 5. 权限与状态

- `topics:read` / `topics:CUD`（`topicsAccess.ts`），beta
- 自动处理只对「开了开关且三个模型都配好」的项目生效

---

## 二、我们的三个菜单分别是什么（代码事实）

| 菜单 | 路由 | 实现 | 数据从哪来 |
|---|---|---|---|
| 话题聚类 | `/patterns` | `src/pages/llm-topics.tsx`：话题→子话题两级树，点开看样例链路 | `GET /api/v1/patterns` |
| 话题规则 | `/llm/topic-rules` | 关键词表（topic/sub/words）+ PII 正则，存控制面 | 同上接口读规则 |
| 属性映射 | `/attr-mapping` | 映射组 → 规则（`属性 → 平台字段`）+ Test tab | 控制面 JSON |

### 「话题」是怎么算出来的

`server/internal/api/handlers.go:539-570`：

1. 取窗口内的 span，**只留 `kind='llm'` 且有输入预览的**
2. 用 **关键词表** 逐条匹配 `classify(text)`：先命中先归类，都不中 → `其他 / 未分类`
3. 按 (topic, subtopic) 聚合：count、错误、成本、平均耗时、样例、trace_ids

所以我们的聚类 = **关键词规则打标 + 按标签聚合**；
Langfuse 的聚类 = **LLM 摘要 + 向量聚类 + LLM 命名**。
两者都叫「话题」，但一个是规则引擎，一个是机器学习。

### 属性映射目前是「配了不生效」的

`attrmap.Map()` 只被 `/api/v1/attr-mapping/test` 调用（grep：`server/internal/` 下除测试与 attrmap_api 外无调用方）。
摄入、查询、展示都没有消费这份配置 —— 页面上写的「影响展示与统计口径」目前没有落地。
这会让用户更困惑：**配了映射，页面上什么都不会变**。

---

## 三、逐项对照

| 维度 | Langfuse | 我们 | 差距性质 |
|---|---|---|---|
| 话题怎么产生 | LLM 摘要 + embedding 聚类 + LLM 命名 | 关键词表匹配 | 机制不同，不是 UI 问题 |
| 「规则」的含义 | 一张持续更新的地图（filter + facet + 采样 + 夜跑） | 关键词 → 话题 的映射行 | 同名不同物，这是最大歧义 |
| 配置在哪里 | 弹窗（Configure / Setup flow），页面只有结果 | 独立菜单页 | 信息架构不同 |
| 属性映射 | **没有**这个功能；字段归一在摄入层（semconv）硬编码 | 独立菜单页（借自 SigNoz） | 外来概念，与话题无直接关系 |
| 话题能否筛选链路 | 能（topic 是 filter facet，链路列表有 Topic 列） | **不能**（`topic:` 不是合法过滤字段；实测被忽略） | 结构性缺口 |
| 时间窗 | 无时间选择器，跟地图 cohort | 全局时间窗 | 取舍不同，可接受 |
| 成本可见性 | 摘要/向量/命名三块成本估算 | 无 | 我们没有 LLM 调用成本 |
| 更新节奏 | 每天自动 refit + 手动刷新 | 实时按关键词算（无缓存） | 我们更简单 |

---

## 四、为什么这三个菜单看不懂（具体到 5 个原因）

1. **三个平级菜单其实是一条流水线的三段**：属性映射（字段归一）→ 话题规则（打标）→ 话题聚类（看结果）。平铺之后，用户看不到先后。
2. **两个「话题」指的是不同东西**：规则是引擎，聚类是视图；名字却一样。
3. **属性映射与话题没有直接关系**：它服务的是所有 LLM 字段（model/token/cost），却挂在话题旁边，且当前不生效。
4. **缺少因果反馈**：改规则后聚类不会立刻变（要重新查询），页面没有「规则已更新 / 结果待刷新」的提示。
5. **没有出口**：从聚类页看不到「这条链路为什么被归到这个话题」，也点不进规则的命中词。

---

## 五、三种整理方案（先选方向，不动代码）

### 方案 A：合并成一个「语义」页，三个 tab

菜单从 3 项变 1 项：`/semantics`，tab = 字段映射 / 分类规则 / 聚类结果。
- 改动小（三个页面都有现成组件，加一层 tab 壳）
- 关系仍然靠 tab 顺序表达，不够直观

### 方案 B：菜单收成「话题」一项；属性映射挪走（推荐，短期）

- AI 可观测下只留 **「话题」** 一项：页内两个 tab —— **结果（聚类）** / **规则（分类）**
- **属性映射** 移到「接入 / 设置」分组（它本质是接入层配置，和模型定义、数据源同类）
- 聚类页顶部保留一条三步说明（已有 `SemanticFlow` 组件可直接复用）
- 改动中等：路由可保留旧地址重定向，测试改动可控

### 方案 C：对齐 Langfuse 的结构（推荐，中期）

把「话题」变成**链路/span 的可筛选属性**，而不是一个孤立页面：

1. 关键词规则继续用（不引入 embedding，成本与复杂度都不划算），但结果**落到 traces/spans 的 topic 列**
2. 链路表加 Topic 列、搜索支持 `topic:`、链路详情显示话题徽标（Langfuse 三处都有）
3. 「话题」页 = 结果视图（按话题聚合 + 点进去看链路），配置收进「设置 → 话题规则」
4. 属性映射要么真正接入摄入/查询，要么先下线（不要留一个配了不生效的页面）

C 的关键工作量在后端：`topic` 落列 + 过滤 + 回填历史数据，粗估 3–5 人天；前端 2 人天。
收益是「聚类结果终于能用于排障」——这正是当前最大的价值缺口。

---

## 六、如果走方案 C，要补的能力清单

| 能力 | 现状 | 缺口 | 粗估 |
|---|---|---|---|
| topic 落到 trace/span | 无（只有 `/patterns` 聚合） | 建表列 + 打标 worker（或查询时算并缓存） | 2 天 |
| `topic:` 过滤 | 不支持（实测被忽略） | DSL 字段 + 白名单 + 索引 | 1 天 |
| 链路表 Topic 列 / 详情徽标 | 无 | 列 + 徽标 + 空态 | 0.5 天 |
| 规则命中解释 | 只有计数 | 「这条为什么归到退款」展示命中词 | 0.5 天 |
| 规则生效状态 | 无 | 保存后显示「下次聚类生效 / 立即重算」 | 0.5 天 |
| 属性映射接入 | 未消费 | 摄入或查询时应用（并在页面标注影响范围） | 2 天 |

---

## 七、建议的菜单与命名

**短期（B）**

```
AI 可观测
├── Agent 概览 / LLM 应用 / 链路 / 会话
├── 评估 / 评分分析 / Prompt / Playground / 实验 / 标注
├── 话题            ← 合并原「话题聚类 + 话题规则」，两个 tab
└── …
接入与设置
├── 数据源 / 模型定义 / 属性映射   ← 属性映射挪到这里
```

**中期（C）**：话题不再单独占一个菜单，而是链路页的一个维度；「话题」页只保留结果视图，配置进设置。

---

## 八、不建议做的

- 不做 embedding 聚类（三模型 + 夜跑 + 成本估算，投入产出比不划算；关键词规则对「意图分类」够用）
- 不做 topic 版本化与地图快照（Langfuse 那套是为"持续观测"设计的，我们先把话题用于排障即可）
- 不保留"配了不生效"的属性映射（要么接入，要么下线）
