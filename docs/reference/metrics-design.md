# 指标探索、基础设施与仪表盘：SigNoz + Grafana 融合设计规格

> 文档类型：**可实施设计 / API 与交互契约 + 实现状态审计**
> 基线日期：2026-12-21，深读修订：2026-12-22，实现复核：2026-12-22
> 项目状态：**新项目，尚未正式使用**。不保留旧路由、旧表、旧 URL、旧 API 或旧数据兼容层；原型实现可以直接替换或删除。
> 实现状态：**2026-12-23 已按 §15/§19/§20/§21/§23 全部闭环**。主体结构、P1/P2 差距、兼容字段清理、导入/契约/文档卫生均已落地并通过 Go/TS/API contract/UI 回归；详细最终状态见 §19.8，10 轮 review loop 记录见 §25.24 与 §26。
> 上游源码锁定（与本仓库同级的只读源码目录，不入本仓库）：
> - **SigNoz**：`v0.156.0`，上游 commit `4a83911`（`../signoz-0.156.0`）
> - **Grafana**：`v13.4.0`，上游 commit `4382f47d`（`../grafana-13.4.0`）
>
> Grafana 在本方案中不是“只负责 Dashboard JSON 导入”，而是与 SigNoz 并列的一等体验来源：
> 查询工作台 `/explore`、仪表盘管理、网格编辑、面板编辑、fieldConfig、变量、时间覆盖、
> Query Inspector、Rich History、未保存保护和快捷键都以 Grafana 13.4 为主参考。
>
> 范围：指标目录与探索、Grafana Explore、指标详情/探查、Grafana 仪表盘全生命周期、
> Grafana V1 经典 JSON 导入导出、变量/时间/URL、基础设施组件化、权限审计、性能护栏与实施验收。

### 文档导航

| 章节 | 用途 |
| --- | --- |
| §0–§14 | 设计规格：结论、证据等级、目标 IA、统一查询模型、`/metrics`、仪表盘、基础设施、API、权限、性能、存储、落点、分阶段 |
| §15 | 验收清单（47 项，2026-12-23 最终复核：全部 `[x]`，附证据） |
| §16–§18 | Grafana JSON 验证样件、明确不做、上游源码证据索引（SigNoz/Grafana/本仓库基线） |
| §19 | 实现状态总览 + A/B/C/D 差距清单（概览） + 上游对照（摘要） |
| §20 | **逐能力状态总表**（✅/◐/✗/⛔，含代码证据与差距编号） |
| §21 | **差距规格**（逐项：优先级/规格要求/上游要点/当前实现/差距/DoD/回归要求） |
| §22 | **上游源码精读笔记**（SigNoz 5 大模块 + Grafana 18 主题，行号可核） |
| §23 | **测试与回归覆盖矩阵**（现有资产/覆盖判定/缺失测试清单/未跑门禁） |
| §24 | 常量真值、术语表、差距编号速查、文档维护约定、深挖优先级计划 |
| §25 | **逐行深挖核对记录**（批次 1–9 + 第二轮 §25.13 + 第三轮 §25.14 + 第四轮 §25.15 + 第五轮 §25.16 + 第六轮 §25.17 + 第七轮 §25.18 + 第八轮 §25.19 + 第九轮 §25.20 + 第十轮 §25.21 + 第十一轮 §25.22 + 第十二轮 §25.23：已核对事实、新发现缺陷、旧结论更正、覆盖账本、未覆盖清单） |
| §26 | 变更记录 |

---

## 0. 结论先行

这套方案不是“选 SigNoz 还是选 Grafana”，而是把两者各自最强的部分拆开，再补上它们都不够统一的一层。

1. **SigNoz 指标中心与 Grafana Explore 并存，查询内核只有一个**
   - `/metrics`：采用 SigNoz 的 Summary / Details / Inspect 指标发现与解释体验。
   - `/explore`：采用 Grafana 的独立查询工作台，承载 builder/raw 查询、多查询、历史、Signal Explorer 和 Query Inspector。
   - `/platform/dashboards`：采用 Grafana 的仪表盘浏览、查看、编辑、保存、版本和 JSON 导入导出体验。
   - `/hosts`、`/containers`、`/databases`、`/middleware`：保留基础设施四个固定入口，按主机 / 容器 / 数据库 / 中间件组织视图。
   - 所有入口、面板、仪表盘、Saved Views 和“打开到 Explore”共同使用 Grafana `PromQuery + DataQueryRequest`；PromQL 是唯一执行语言，`__expr__ math` 是唯一公式形状，不再建设私有查询协议。

2. **数据源是事实，平台覆盖层只做展示**
   - Prometheus 仍是只读数据源，平台不存指标。
   - 指标的 query type / temporality / monotonicity 只从数据源能力推导；平台不提供“改 type 来改变语义”的危险编辑。
   - 平台允许在 control DB 保存 **显示覆盖层**（描述、单位、别名、默认可视化），UI 明确显示“来源值 / 平台覆盖 / 已覆盖”，可删除恢复。
   - 这样比 SigNoz 允许直接改元数据更安全，也解决公司 Prometheus 元数据通常只读的问题。

3. **能力驱动，而不是假装拥有**
   - 指标 samples / time series / last received 统计只有在数据源提供能力时才出现；没有就显示 `—` 和“不支持”，不调用昂贵扫库来伪造。
   - Grafana 导入不是“全有或全无”：返回 `applied / warnings / blocked` 报告（代码里没有单独的 `degraded` 字段），未知插件保留原 JSON 并渲染 `UnsupportedPanel`，绝不静默画错。

4. **Grafana 是主要交互基准，不只是导入协议**
   - Explore：查询行、builder/raw、每查询一图、运行/取消、Rich History、Signal Explorer、Query Inspector、URL 状态。
   - Dashboards：列表与最近访问、24 列网格、变量条、面板菜单、三栏编辑、工作副本、Undo/Redo、dirty diff、保存冲突和快捷键。
   - 渲染：fieldConfig defaults/overrides、value mappings、thresholds、单位、noValue、panel links、data links。
   - 交互只吸收本规格明确列出的能力；不复制 Grafana Scenes 运行时、第三方插件系统或 Composer。

5. **Grafana V1 是外部交换协议，不是内部运行时**
   - 外部导入/导出严格按 Grafana 经典 Dashboard JSON，目标 `schemaVersion: 42`。
   - 导入时做 Grafana 历史 schema 迁移和 unsupported 面板降级；这只是读取外部 Grafana 文件所需，不是 obs-platform 自身的历史兼容。
   - 内部模型自主设计，不因旧原型实现保留双字段、双接口或双路由。

6. **查询受预算约束**
   - 仪表盘批量查询最多 24 个面板；单面板最多 10 个 targets；统一计算有效 step、点数和 series 上限。
   - 同类表达式去重；错误隔离到面板；4xx 和取消不重试；批量查询支持部分成功。

7. **两家能力边界明确**
   - 从 SigNoz 吸收：指标专属三 tab、类型感知默认查询、指标详情/属性/引用、三步 Inspect、Quick Filters、指标级下钻。
   - 从 Grafana 吸收：独立 Explore 工作台、Signal Explorer、Rich History、Query Inspector、仪表盘 Browse/Manage、24 列网格、变量/时间覆盖/Compare、三栏面板编辑、fieldConfig、panel menu、快捷键、导入导出和未保存保护。
   - 超越项：统一查询模型、显示覆盖层、能力感知导入、键盘可操作的网格编辑、移动端稳定重排、服务端可观测的查询预算。
   - 不保留本项目原型阶段的旧路由、旧表、旧参数或旧响应形状。

---

## 1. 源码覆盖与证据等级

### 1.1 阅读口径

“读完整相关源码”在本规格中分两层：

1. **全量结构扫描**：对纳入清单的每个文件生成职责、导出符号、引入依赖、常量、状态、feature flag、TODO/限制的机器级索引。
2. **核心路径逐行精读**：对决定数据模型、状态机、查询编译、取消/重试、渲染、保存和导入导出的文件逐段阅读，并在下文给出行号。

不把“看过目录名”记作源码证据；不把 Grafana 的日志、链路、地图、Canvas 等无关插件说成已逐行精读。

### 1.2 覆盖统计

| 上游 | 版本 | 纳入范围 | 文件 | 行数 | 说明 |
| --- | --- | --- | ---: | ---: | --- |
| SigNoz | `v0.156.0` / `4a83911` | `MetricsExplorer`、`QueryBuilderV2`、`QueryBuilder`、`QuickFilters`（含 V2 section algebra）、`SavedViews`、`VolumeControl`、`YAxisUnitSelector`、`TimeSeriesView`、`ExplorerActions`、`uPlotLib`、指标常量与 hooks | 316 | 43,103 | 测试、stories、类型声明排除 |
| Grafana | `v13.4.0` / `4382f47d` | `explore`、`dashboard-scene`、`browse-dashboards`、`manage-dashboards`、`panel`、核心面板插件、`grafana-data/field`、值格式化、日期、data links、dashboard schema、runtime 组件 | 1,391 | 203,939 | 排除测试/story、专用 Logs/TraceView 和无关插件；dashboard schema 与状态机全量扫描 |

### 1.3 证据等级

| 等级 | 含义 |
| --- | --- |
| **S1** | SigNoz `v0.156.0` 源码核验；下文行号以 `../signoz-0.156.0` 为根 |
| **G1** | Grafana `v13.4.0` 源码核验；下文行号以 `../grafana-13.4.0` 为根 |
| **E1** | obs-platform `e74d7d0` 基线核验 |
| **U1** | 目标能力，待实现后验收 |

---

## 2. 两家最值得吸收什么

| 能力 | SigNoz 源码结论 | Grafana 源码结论 | 本方案采用 |
| --- | --- | --- | --- |
| 指标发现 | 指标专属 Summary，可切列表和 treemap；搜索表达式、排序、分页、详情抽屉一体 | Explore 侧栏 Signal Explorer + 搜索、分页、label 展开 | Summary 为 `/metrics` 默认页；能力允许时增加 treemap |
| 查询构建 | 按 Sum/Gauge/Histogram 限制 temporal/space aggregation；`26` queries + `20` formulas | 通用 query row；Prometheus 编辑器由外部 datasource 插件提供 | 自有结构化 builder + 可见 PromQL；类型感知约束；每面板 10 targets |
| Inspect | 三步时间聚合/空间聚合，30 分钟、最多 50 series，适合解释指标 | Query Inspector 有 Stats/Query/JSON/Data/Error | 面板/指标共用 Inspect；Data/Query/JSON/Error 四个页签 |
| 元数据 | 详情抽屉可改 type/unit/description/temporality/isMonotonic | FieldConfig 与数据源元数据分离，但无指标产品级覆盖层 | 平台 display overlay，不改数据源事实 |
| 仪表盘 | 保存视图、模板、变量、面板类型很多 | 成熟 V1 JSON、24 列栅格、变量、时间覆盖、保存/脏状态、迁移 | 采用 Grafana 的 Dashboard 管理与编辑模型；V1 JSON 作为唯一外部交换格式 |
| 编辑 | Explorer 查询条紧凑直接 | 三栏面板编辑、查询选项、撤销/保存/未保存保护完整 | 三栏编辑器 + 单一富含修改历史栈 |
| 错误/取消 | 取消查询、4xx 不重试、保留上次成功结果 | 运行前取消旧订阅；前后端请求上下文取消 | 统一取消；4xx/取消不重试；面板独立失败 |
| 历史 | 最近查询建议和保存视图 | Rich History、star/comment/run、Signal Explorer 缓存与分页 | 本地最近查询 + 可收藏视图 |
| 导入导出 | 有自有 dashboard 模型，不适合直接复用 | `__inputs/__elements/__requires`、校验、迁移完整 | Grafana V1 唯一交换协议，带能力报告 |

### 2.1 深读后的具体吸收结论

下表不是“功能有没有”的口号，而是重读状态机后决定采用什么、替换什么、以及哪些上游缺陷不照搬。

| 主题 | SigNoz 源码里的强项 | Grafana 源码里的强项 | 本平台定稿 |
| --- | --- | --- | --- |
| 查询入口 | Metrics Explorer 把 Summary、Explorer、Inspect 串成指标故事 | Explore 是独立工作台，可多 query、分屏、混合数据源、Content Outline | `/metrics` 保留指标发现与解释；`/explore` 独立成工作台，不把 Grafana Explore 塞进 `/metrics` tab |
| 查询构建 | 按 metric type 给默认 time/space aggregation；unknown 显式降级 | 标准化 PromQuery、query rows、query options、表达式和 target batch | Builder 只是前端编辑体验，最终写入 Grafana `PromQuery.expr`；无私有 AST/协议，其他数据源暂不混用 |
| 运行与取消 | 多 query 分开 fetch；取消和 4xx 不重试；Inspect 有 current/applied 两步选项 | 新运行前取消旧 subscription；独立 query response/cache；Refresh 按钮在 Run/Cancel 间切换 | 新运行先 abort 旧请求；每条 query 独立状态；Run/Cancel 同按钮；只把成功运行写入历史 |
| Quick Filters | selected / related / all 三区；`IN` 与 `NOT IN` 反向勾选；刷新时保留 stale exclusions；重复 key 禁用 | 以查询/筛选栏为核心，URL 可复现 | 采用三区与反向勾选；重置只清 Quick Filter 管理的操作符；刷新中保留刚取消的值，避免列表跳动 |
| 指标解释 | Inspect 在浏览器端按时间桶/标签逐步聚合；明细显示聚合步骤 | Query Inspector 展示实际 request、stats、raw JSON、错误和数据处理结果 | 提供可解释的两阶段 Inspect，同时补 Grafana 风格 Inspector；所有中间值标明算法，不补 0 |
| 指标元数据 | 详情抽屉集中展示类型、单位、说明、统计、引用、标签 | 字段配置与数据源分离；Inspect 支持查看原始/格式化数据 | 平台只写 display overlay；数据源 type/temporality/monotonicity 只读，不复制 SigNoz 直接改语义的做法 |
| 仪表盘管理 | 指标与 Dashboard 引用可互跳 | Browse/Manage 支持搜索、tag、starred、datasource/panel/author 过滤、最近访问、多选、批量操作、虚拟列表 | Dashboard 列表按 Grafana Browse/Manage 设计；基础设施关联由组件关系表提供，不写进 JSON |
| 仪表盘编辑 | 主要强项在查询构建，不是整页编辑器 | 24 列网格、空位搜索、行折叠/重复、复制样式、键盘操作、工作副本、Undo/Redo、Save Diff | 采用 Grafana 的 Dashboard 编辑模型，并统一 Dashboard 与 Panel Editor 的 Undo/Redo；不沿用上游 panel edit 内没有 undo 的临时限制 |
| 面板编辑 | Explorer 查询条直接、少跳转 | V2 实时预览、吸合分栏、Mini/Full sidebar、Query/Expression/Transformation/Alert 卡、Query options 常驻条 | 三栏实时编辑；退出面板编辑后变更保留在 Dashboard 工作副本；另提供明确 Discard Panel Changes，不伪造旧式 Apply 流程 |
| fieldConfig | 单位选择与查询结果图表联动 | recursive defaults、matcher overrides、value mappings、thresholds、unit、noValue、range、data links 管线完整 | 采用 Grafana 管线，但收窄为 Prometheus 常用子集并用共享纯函数实现，禁止散落在各 panel 渲染器中 |
| 变量 | metric type 推导默认查询 | 完整变量类型、URL、refresh、includeAll/allValue、依赖图、未知变量和使用量检查 | 采用 URL → saved current → default → first 规则；支持 refresh 与依赖图；只在服务端共享插值器执行 |
| 时间 | 全局时间窗简洁 | 全局时间、panel timeFrom/timeShift、compare、zoom behavior、absolute parent 约束 | 全局时间只存 URL；panel override/compare 在面板头显示并可编辑，绝对父时间下不错误应用相对 timeFrom |
| URL | 查询状态与 modal/drawer 同步到 URL | `viewPanel/editPanel` 互斥、缺失 panel 清理、分享/编辑/检查均可深链 | 唯一 canonical URL；无效状态自动清除并解释；没有旧项目参数兼容层 |
| 性能与缓存 | React Query 按 query 隔离、按需元数据 | Signal Explorer 5 分钟缓存、in-flight Promise 合并、搜索结果 LRU、失败不缓存；Dashboard 查询去重 | 复用这些缓存原则，并增加服务端 4 并发、表达式去重和明确预算 |

### 2.2 明确不照搬的上游实现

- SigNoz **Volume Control** 是写入采集侧的降采样/裁剪规则；本平台对 Prometheus 只读，因此改为“基数与高成本标签只读概览”，不提供会改变源数据的规则。
- SigNoz 允许在指标详情直接改 type/temporality/monotonicity；本平台只接受数据源事实和 display overlay。
- Grafana 第三方 plugin runtime、Scenes 作为内部状态库、V2 Kubernetes Dashboard、Library Panels、Composer、public dashboard 和 playlist 不复制。
- Grafana 的嵌套文件夹与 Recently Deleted 先不进 P2；初期用搜索、标签、收藏、最近访问和批量操作解决规模问题，等团队确有层级/回收站诉求再进入 P5，不先背复杂权限树。
- Grafana 的 Query Library 由本平台的 Saved Views + Dashboard Panel 引用替代；不单独维护两套保存 query 系统。
- Grafana 当前 `PanelEditor` 明确留有“TODO add support for undo/redo within panel edit”；本平台应把 panel edit 纳入统一 Undo/Redo，而不是连这个缺口一起照搬。
- Grafana 面板菜单允许扩展点向同一个 root menu 追加项目；本平台菜单用唯一 action id 归一化并由快照测试，避免多个扩展组合后出现重复项。

---

## 3. 新项目边界与当前原型

### 3.1 新项目约束

- 尚未正式上线，没有必须保留的生产用户、链接、书签或持久数据契约。
- 当前仓库里的实现只是原型和可复用基础，不是兼容目标；违反本规格的文件、表、路由和接口可以直接替换。
- 数据库 schema、API、URL 和前端状态都按目标模型一次定稿，不维护 legacy/dual-write/redirect 分支。
- 导入 Grafana 外部文件时的 schema 迁移继续保留，因为那是外部输入协议的一部分，不是项目内部兼容。

### 3.2 原型现状

| 模块 | 基线事实 | 缺口 |
| --- | --- | --- |
| `/metrics` | `src/pages/metrics-explorer.tsx` 已有目录、查询条、单图、图例统计、本地公式、异常尖峰与详情抽屉 | 没有 Summary/Details/Inspect 信息架构；Query Builder、Quick Filters 与保存视图不完整 |
| `/explore` | 尚未独立建设 | 缺少 Grafana 式查询行、多查询、Rich History、Signal Explorer、Query Inspector 与运行/取消状态机 |
| 指标后端 | `server/internal/metrics/catalog.go` 读 Prometheus 目录与元数据；`server/internal/api/query.go` 的 metrics 分支只执行单条 PromQL | 没有结构化 QuerySpec、批量查询、stats 能力、overlay、引用查询 |
| 指标目录 | `CatalogLimit=5000`；`LabelValuesLimit=50`；目录服务端支持 `q/type`，但前端目前一次拉全量后客户端筛 | 需把搜索/分页/排序全部写 URL 并走服务端；超过 5000 时不能只靠截断 |
| 图表 | `src/ui.tsx` 的 ECharts `Chart` 已有 LTTB、双 Y 轴、空值断线、面积/柱状和主题响应 | 不支持完整 fieldConfig、阈值带、value mappings、逐面板时间覆盖 |
| 仪表盘 | 已有基础列表、导入、查看、变量、批量查询和面板 JSON 检查 | 没有完整 Browse/Manage、编辑、Undo/Redo、fieldConfig pipeline、dirty 保护和版本历史 |
| 基础设施 | `/hosts`、`/containers`、`/databases`、`/middleware` 已有真实 PromQL；主机有详情时序，DB/中间件只有引擎行 | 没有组件注册表、组件概览、DB/中间件逐实例时序 |
| 控制面 | 控制面已有 dashboard 文档、组件关联、默认项和审计雏形 | 需要按最终模型补齐 metric overlay、版本历史与动作级权限 |
| 权限 | `auth.mode=none/apikey/ldap`；`principal{User,Role}`；现有 API key 列表并未形成 action scopes | 没有 `can(r, action)`，不能直接照搬“API Key 默认可导入”的假设 |
| 时间/URL | 顶栏 `?win=`，支持相对和 `from~to` 绝对区间；路由是 hash router | 需要一次性定义 canonical URL；旧参数直接拒绝 |

### 3.3 必须避免的实现坑

- 不用旧 `dashboards(id, tenant, name, widgets)` 作为最终模型，直接用 `dashboard_docs + dashboard_versions + component links`。
- 不把 `#1/#2` 继续描述成“第 n 条查询”：旧 `MetricFormula.tsx` 已按 D12 删除，新模型统一使用查询 `refId`（A/B/C）。
- 不把平台 `namespace` 静默注入任意 PromQL：PromQL 没有统一 namespace 标签，客户端字符串替换也不安全。指标页明确以 Prometheus datasource 为作用域；需要 namespace 时使用指标标签/平台显式映射。
- 不在 Prometheus 不可提供 stats 时假装有 samples/series 数字。
- 不自动重试 PromQL 400，也不把取消当失败。
- 不在新接口上继续接收旧 `filter/expr/agg/group/step/formula` 双格式，统一提交 Grafana `targets[] / PromQuery`。

---

## 4. 目标信息架构

### 4.1 指标中心 `/metrics`

```text
指标 /metrics
├ 概览 Summary                         ?tab=summary（默认）
│ ├ 搜索 / 类型 / 单位 / 排序 / 分页
│ ├ 列表
│ └ 占比 Treemap                       能力支持时启用
├ 指标详情 /metrics/:name
└ 指标探查 /metrics/:name/inspect
```

### 4.2 Grafana 式 Explore `/explore`

```text
查询工作台 /explore
├ 左侧 Signal Explorer（指标搜索 / 标签展开 / 最近使用）
├ Query tabs + 时间范围 + Run / Cancel + Refresh
├ Query rows（builder | raw，最多 8 个）+ Formula（最多 8 条）
├ 左右分屏（可选）
├ 查询历史 / 收藏 / 搜索 / 重新运行
└ Query Inspector（Data | Query | Stats | JSON | Error）
```

- `/explore` 是从 SigNoz 指标详情、仪表盘面板和告警预填跳转的统一查询目的地。
- URL 只使用 canonical 参数：`queries=<encoded query spec>`、`from/to` 或 `win`、`inspect`、`history`。
- 不提供旧 `expr/agg/group/step/formula` 参数兼容，不保留双格式解析。

### 4.3 仪表盘

```text
平台
└ 仪表盘 /platform/dashboards
  ├ 列表：搜索 / 标签 / 最近访问 / 新建 / 导入 JSON
  ├ 查看：/platform/dashboards/:uid
  ├ 编辑：/platform/dashboards/:uid?edit=1
  ├ 面板编辑：?editPanel=<pathId>
  ├ 大图：?viewPanel=<pathId>
  └ 检查：?inspect=<pathId>&inspectTab=data|query|json|error
```

导入入口**只出现在** `/platform/dashboards`。`/metrics`、`/explore`、四个基础设施页面中不得出现导入 JSON 按钮。

### 4.4 基础设施

```text
基础设施
├ 主机 /hosts
├ 容器 /containers
├ 数据库 /databases
│ ├ PostgreSQL ?component=postgres
│ └ MySQL ?component=mysql
└ 中间件 /middleware
  ├ Redis ?component=redis
  └ Kafka ?component=kafka
```

- 四个基础设施菜单保持固定，不因为导入 Dashboard 自动增加侧栏项。
- Dashboard 通过组件关联在对应页面显示“相关仪表盘”。
- 不提供旧 `/components/**`、`/api/v1/infra/hosts` 等别名或重定向；现有四个路径就是唯一 canonical path。

---

## 5. 统一指标查询模型

### 5.1 唯一请求模型：Grafana `PromQuery + DataQueryRequest`

不再建设私有 `MetricQuerySpec`、filter parser、aggregation 枚举或 FormulaSpec。唯一
指标查询契约就是 Grafana 13.4 的 `DataQueryRequest` 子集与 `PromQuery` target；
PromQL 是执行语言，builder / code 只是同一 `expr` 的编辑模式。

```json
{
  "requestId": "left-batch-1",
  "signal": "metrics",
  "from": 1766285000000,
  "to": 1766306600000,
  "interval": "60s",
  "maxDataPoints": 500,
  "scopedVars": {
    "service": {"values": ["api", "worker"], "multi": true}
  },
  "targets": [
    {
      "refId": "A",
      "datasource": {"type": "prometheus", "uid": "prometheus"},
      "expr": "sum by (service, method) (rate(http_requests_total{service=~\"$service\"}[5m]))",
      "legendFormat": "{{service}} {{method}}",
      "editorMode": "builder",
      "range": true,
      "maxDataPoints": 500
    }
  ]
}
```

- `/api/v1/query`、`/api/v1/platform/dashboards/query`、Explore、Saved Views 与 Dashboard JSON
  保存同一 target 形状。
- 旧 `filter/expr/agg/group/step/formula/requestType` metrics 分支直接 400，不做兼容解析。
- `editorMode=code` 与 `editorMode=builder` 最终都落到 `expr`，保存后不再保存第二套私有 AST。
- `/api/v1/platform/dashboards/query` 额外携带 panels 聚合与每面板有效时间窗，不改变 target 契约。

### 5.2 `PromQuery` 字段

```ts
interface PromQuery {
  refId: string
  datasource?: { type?: string; uid?: string }
  expr: string
  range?: boolean
  instant?: boolean
  rangeAndInstant?: boolean
  format?: string
  legendFormat?: string
  editorMode?: 'builder' | 'code'
  exemplar?: boolean
  hinting?: boolean
  interval?: string
  intervalMs?: number
  maxDataPoints?: number
  hide?: boolean
  disabled?: boolean
  // Grafana __expr__ server-side expression target
  type?: 'math'
  expression?: string
}
```

- 当前数据源只接受 Prometheus 协议；`datasource.type=__expr__` 时只开放 Grafana math。
- `range/instant/rangeAndInstant` 决定 Prometheus `query_range` / `query` / 同批两种值。
- `maxDataPoints`、`interval/intervalMs` 与请求级值共同计算 effective step。
- expression target 不再另建 Formula 对象；它在数组中使用 `datasource.type=__expr__`。

### 5.3 Builder 与类型感知默认 PromQL

Builder 是前端编辑体验，不进入协议：`src/lib/promQuery.ts` 把菜单选择写成同一 `expr`，
随后如常提交 PromQuery。读取已有 PromQL 时再解析回 builder 控件，无法安全解析时切到
Code 模式并保留原文，不猜语义。

采用 SigNoz 最正确的一点：默认查询由指标类型、temporality、monotonicity 推导，而不是永远 `avg(metric)`。

| 数据源类型 | 默认 time aggregation | 默认 space aggregation | 备注 |
| --- | --- | --- | --- |
| counter / 单调 cumulative sum | `rate` | `sum` | window 默认 `5m`；用户可选 `increase` |
| gauge | `avg` | `avg` | 单值面板可 `latest` |
| non-monotonic cumulative sum | `avg` | `avg` | 不按 counter 做 rate |
| delta sum | `sum` | `sum` | 不误判成 counter |
| histogram / exp-histogram | window rate | `p90`，按 `le` 分桶 | 图型为热图/分布时默认 `count` |
| summary | noop | `sum` | 不在客户端猜分位数 |
| unknown | 必须显式选 `has_value` / `avg` | `sum|avg|min|max` | 显示“类型未知”警告，不猜 counter |

依据：

- SigNoz `frontend/src/container/MetricsExplorer/MetricDetails/utils.tsx:63-136`
- SigNoz `frontend/src/hooks/queryBuilder/useQueryBuilderOperations.ts:171-368`
- SigNoz `frontend/src/constants/queryBuilderOperators.ts:412-625`

SigNoz 允许“未知类型”时用 `avg/avg` 避免请求 400；本方案保留请求能成功，但显式标记“默认仅用于预览，保存到面板前请确认类型”，避免悄悄把 counter 当 gauge。

### 5.4 Grafana `__expr__` 公式与共享编译

公式目标使用 Grafana 原生形状：

```json
{
  "refId": "F1",
  "datasource": {"type": "__expr__", "uid": "__expr__"},
  "type": "math",
  "expression": "$A / $B * 100",
  "editorMode": "code"
}
```

- Explore 运行公式时自动把依赖目标加入同一 batch，并按依赖拓扑顺序发送；基础查询因此只执行一次。
- 后端 `metricquery.OrderExpressionTargets` 对任意声明顺序做拓扑排序；F2 引用 F1 时也能求值。
- 支持 `+ - * /`、括号、数字与 `$refId`；缺失引用、循环引用、非法表达式返回明确 400。
- 公式与依赖目标必须同批提交；单发无依赖的公式不会被伪装成成功空数据。
- Dashboard 变量插值统一由 `server/internal/dashboard.InterpolatePromQL` 完成：支持
  `$var` / `${var}` / `[[var]]`、`$__from/to/interval`、多值 regex 转义，不允许前端自由拼接。
- `metricquery.Plan` 只做 time range/step/maxDataPoints/series 预算与 PromQL 规范化，不建设新查询语言。

### 5.5 Step 与预算

```text
stepForSpan = range <= 1h ? 30s
            : range <= 6h ? 60s
            : range <= 24h ? 5m
            : range <= 7d ? 15m
            : 1h

effectiveStep = max(
  stepForSpan,
  minInterval,
  ceil(range / maxDataPoints) rounded to provider-friendly unit
)
```

硬限制：

- 单 query expression：≤ 8 KiB。
- 单面板 targets：≤ 10；公式：≤ 8。
- 单次 dashboard batch：≤ 24 panels。
- 单响应 series：Explore 200、面板 100；超出截断并 `truncated:true`。
- `maxDataPoints`：默认 500，范围 50–2000。
- 时间窗：Explore 最大 30d；Inspect 固定 ≤ 30min。

### 5.6 统一查询结果

```json
{
  "refId": "A",
  "state": "done",
  "type": "series",
  "series": [
    {
      "name": "http_requests_total",
      "labels": {"service": "api"},
      "points": [[1766300000000, 42.5]]
    }
  ],
  "scalar": null,
  "warnings": [],
  "error": null,
  "meta": {
    "source": "prometheus",
    "effectiveStepMs": 60000,
    "seriesReturned": 1,
    "seriesLimit": 100,
    "truncated": false,
    "deduped": true,
    "durationMs": 37
  }
}
```

`state` 取值：`done | empty | error | cancelled`。空结果和失败必须分开；NaN / ±Inf 不写入 JSON，点缺失而不是补 0（对应现有 `server/internal/metrics/prometheus.go:240-257`）。

---

## 6. 指标中心 `/metrics`

### 6.1 Summary

默认列：

| 列 | 来源 | 缺失处理 |
| --- | --- | --- |
| 指标名 | catalog | 无 |
| 类型 | metadata | 未知类型徽标 |
| 单位 | source + overlay | `—` |
| 说明 | source + overlay | `—` |
| 样本数 | source stats capability | `—` + tooltip“数据源不支持” |
| 活跃时间序列 | source stats capability | `—` |
| 最后收到 | source stats capability | `—` |

行为：

- 搜索走服务端 `GET /api/v1/metrics/catalog?q=&type=&unit=&sort=&order=&limit=&offset=`；超过 5,000 的目录也可被搜索命中。
- 搜索框保留“正在编辑的 draft expression”和“已应用的 expression”；输入不立即重跑，Run 后才应用，避免每敲一个字扫一次 stats。
- 有 stats capability 时默认按 `samples desc`；Prometheus 无 stats 时按 `name asc`，UI 明示“Prometheus 无 stats 统计，当前按名称排序”，请求 `samples/series` 排序时 `catalog.go` 回退为 name。排序/分页写入 URL；每页大小默认 50，可选 25/50/100。
- Run 与 Cancel 使用同一个主按钮。取消后展示“已取消，点击 Run 重新获取”，不把上一次数据伪装成新结果。
- 行点击打开右侧 60% 指标详情；Cmd/Ctrl 点击新标签页打开。
- 只有 stats capability 为真时才显示“占比”treemap；最多取 100 个指标，按 samples / time series 切换面积，tile 显示占比并在点击后打开同一指标详情。
- 空目录、过滤为空、stats 不支持、取消、超时、400 分别有独立状态，不能统一显示成“暂无指标”。

SigNoz 依据：

- `Summary/Summary.tsx:59`：draft/applied filter、stats/treemap 请求、取消与运行、metric details 状态。
- `Summary/usePageSize.ts:12`：每页大小本地持久化。
- `Summary/MetricsTable.tsx:14`：排序由表头触发，pagination 受控，点击行传递 `Modifier` 事件。
- `Summary/MetricsTreemap.tsx:30`：samples/timeseries 两种面积模式，tile 点击打开详情。

### 6.2 指标详情

详情抽屉结构：

1. 标题 + 类型 + 来源徽标
2. Highlights：samples / time series / last received（仅能力支持）
3. 被哪些仪表盘、告警引用（分页/截断）
4. Metadata 与平台覆盖层
5. 基数观察（只读）：label key 数、属性值合计、高基数标签数、series/samples（能力支持时）；属性列表返回 `value_count`，默认最多 100 个值，可展开/收起
6. 操作：在 Explorer 打开、Inspect、复制定位 URL

Metadata 规则：

- 数据源字段：`source.type/unit/help/labels`，只读。
- 平台字段：`overlay.description/unit/alias/preferredVisualization`，可编辑。
- 查询语义字段：type/temporality/monotonicity 由数据源能力决定；若 Prometheus metadata 缺失，页面显示“未知”，不让用户在详情里任意改写。
- `Highlights` 的每个数字都必须跟随该项能力：缺 capability 时显示 `—`，而不是 0 或用当前时间替代。
- SigNoz 的 Volume Control 属于采集端缩减规则；本平台只读 Prometheus，因此改成“基数观察”：显示 series 数、高成本 label key 和属性值规模，不提供写入式 volume reduction。

属性点击：

- 点标签 key：在 Explorer 中按该 key `by()` 打开。
- 点某个 value：追加 `key="value"` 过滤并进入 Explorer。

SigNoz 依据：

- `MetricDetails.tsx:137-213`：60% 抽屉、Highlights、引用、Metadata、属性。
- `frontend/src/container/MetricsExplorer/MetricDetails/Metadata.tsx:128-200`：SigNoz 的编辑限制（unit 已设置后不可改、monotonic 不可改）。
- `frontend/src/container/MetricsExplorer/MetricDetails/AllAttributes.tsx:65-123,147-352`：属性过滤、下钻与高基数值 limit。
- `frontend/src/container/MetricsExplorer/MetricDetails/DashboardsAndAlertsPopover.tsx:53-189`：去重引用和跳转。

### 6.3 SigNoz 查询构建与 Quick Filters（落在 `/explore`）

这一层吸收 SigNoz 的指标语义和 Quick Filters，不把查询工作台塞回 `/metrics`。

布局：

- `/explore` 左栏 240–280px：Quick Filters、Saved Views、最近搜索、Signal Explorer。
- 右主区：Grafana 式 Query rows + Formula + 结果区。
- 查询卡可折叠、禁用、复制、删除、拖拽排序（P1）；`1 chart/query` 作为 Grafana 风格默认。

Quick Filters：

- 字段来自当前指标 metadata，不写死。
- 每个字段支持 `Selected / Related / All values` 三组：已显式选中、受当前 query 影响的共同值、其余可用值。
- `IN` 时勾选表示选中；`NOT IN` 时未勾选表示显式排除，已有其他 query 条件时“不在排除列表”仍可在结果中出现。不能把所有情况简化成一个普通 `Set(value)`。
- 支持点击切换、仅此项、全选和清除；高基数列表默认只显示前 10 项，可搜索、加载更多，搜索输入 debounce。
- 数据重取期间保留本次刚取消勾选/排除的旧值，直到新数据返回，避免选项在异步响应之间跳回列表。
- 同一个 key 在 filter 中重复使用导致 Quick Filter 不能唯一映射时，禁用该项并给出原因。
- 清空只移除 Quick Filter 管理的操作符，不删除手写表达式里的其他子句。
- 当前 query 多于一条时，Quick Filter 标题区显示它正在同步哪条 query；切换 active query 后，整个筛选面板随之切换。

SigNoz 依据：

- `frontend/src/components/QuickFilters/QuickFilters.tsx:113-171`：当前 query 作用域、重置。
- `frontend/src/components/QuickFilters/FilterRenderers/Checkbox/v2/itemRules.ts:39-163`：selected / related / all-values 三区与 IN/NOT IN 规则。
- `frontend/src/components/QuickFilters/FilterRenderers/Checkbox/useCheckboxFilterState.ts:21-67`：重复 key 禁用原因。
- `Checkbox/v2/useSectionedValues.ts:62`：selected/related/all 排序、去重与可见数量切分。
- `Checkbox/v2/useStaleRelatedExclusions.ts:11`：请求期间对刚移除选项的临时保留。
- `Checkbox/useCheckboxFilterActions.ts`：清空只处理 `MANAGED_OPERATORS`，不重写整条表达式。

结果区：

- 每个 query 独立状态与图例；公式显示“公式”徽标。
- 图例支持 avg/min/max/last；点 marker 显隐系列，点名字“只看/恢复全部”。
- 拖选缩放写回 `from/to` 与浏览器历史，可从 `popstate` 恢复。
- 图例显隐写入 `/explore` 独立 localStorage key，不污染全局图表。
- 低于 1200px 时结果图例移到图下；不缩字号。

SigNoz / Grafana 依据：

- SigNoz `Explorer.tsx:143-176`：多指标不同单位时强制 1 chart/query。
- SigNoz `frontend/src/container/MetricsExplorer/Explorer/TimeSeries.tsx:99-147`：按 query 并发取数，取消与 4xx 不重试。
- SigNoz `frontend/src/lib/uPlotLib/getUplotChartOptions.ts:673-764`：marker 切换单条、文字切换只看。
- SigNoz `frontend/src/container/TimeSeriesView/TimeSeriesView.tsx:144-165`：拖选更新时间窗。

### 6.4 Inspect

支持范围：

- P0：gauge、counter、non-monotonic sum。
- Histogram / summary 从详情跳到 Explorer 分桶/分位视图，不伪装成普通逐点序列。

交互：

1. 选指标、过滤条件与 30 分钟内的时间窗。
2. 抓取最多 50 条 series、每条最多 5,000 点。
3. 浏览器端按时间桶做 `Latest / Sum / Avg / Min / Max / Count / Rate`。桶边界以 UTC epoch 对齐，显示按用户时区。当前桶下拉固定 `30s/1m/5m`（保留 rate 且所有指标类型都可进入 Inspect），这是相对上游 SigNoz 的有意简化。
4. 按选择的 label 做 `Sum by / Min by / Max by / Avg by`，支持多选 label 分组；缺值不补 0。
5. 每一步显示当前语义和最终等价 PromQL；可“复制 PromQL / 在 Explorer 打开 / 加到仪表盘”。
6. 取消请求立即进入 canceled 状态；重新运行从 loading 的上升沿清除 canceled，避免 SigNoz 中的竞态修复被遗漏（SigNoz `Inspect.tsx:112-130`）。
- UI 保留 `currentOptions` 与 `appliedOptions`：下拉变更只更新草稿，点 Run 才应用；取消后图表立即进入 cancelled 占位，不让仍返回的旧请求覆盖状态。

为什么保留浏览器端分步计算：

- 这样切换聚合无需每次等待服务端往返，适合“看清指标的构成”。
- 服务端只负责取有界 raw series 和编译最终 PromQL，仍然有硬上限。

### 6.5 查询历史、最近查询和保存视图

“运行历史”和“有意保存的视图”是两种不同对象，不混在一个列表中。

**最近查询 / Rich History**

- 只记录成功完成的运行，避免坏表达式和取消请求刷满历史；相同内容再次成功运行只更新时间与次数。
- 字段：datasource、query payload、实际时间窗、运行时间、耗时、series 数、收藏、评论；不记录 token、header 等秘密。
- 搜索、按时间范围、数据源、查询文本过滤、排序、分页；可收藏、复制查询、复制链接、删除和重新运行。
- 普通历史本地保存 100 条、保留 14 天；收藏项不受 14 天清理影响。
- 历史筛选条件与“记住筛选”只写浏览器本地，不放进共享 URL。

**Saved Views**

- 是本项目自己的服务端资源，不只存 localStorage：`id/name/source/query_payload/time_settings/tags/created_by/visibility/version/updated_ms`。
- 支持新建、更新、另存为、复制链接、删除；更新带 version，冲突返回 409，不静默覆盖。
- 列表分为“我创建的”和“共享给我的”；读取/更新/删除分别校验 `saved_view:read/write`。
- 打开 Saved View 时只替换 query 与时间设置，不丢 `inspect/history` 等旁路 URL 状态；当前内容偏离 view 时显示未保存标记。
- SigNoz 的保存视图、最近使用、hover 摘要和权限控制值得采用；但不把匿名超长 query URL 当作唯一存储。

Grafana 依据：

- `public/app/features/explore/state/query.ts:500-521`：本地/远端 history 写入与刷新。
- `public/app/features/explore/RichHistory/RichHistoryQueriesTab.tsx:190-335`：时间、数据源、搜索、排序、分页。
- `public/app/features/explore/RichHistory/RichHistoryCard.tsx:149-365`：复制、收藏、评论、删除、重跑、加查询库。
- `public/app/features/explore/RecentQueries/useRecentQueriesData.ts:48-188`：缓存、保留期、收藏项合并。
- SigNoz `frontend/src/container/SavedViews/`：服务端 Saved View、created-by-me/others 分组、更新/另存/删除和权限检查。

### 6.6 Grafana Explore 工作台

`/explore` 是 Grafana 强项的一等落点，不从 `/metrics` 的 tab 里临时拼出。

**页面结构**

```text
/explore
├ Toolbar：Content Outline / datasource（可 Mixed）/ Time picker / Refresh / Run all ↔ Cancel all / Split
├ Query tabs（可新建、重命名、关闭）
├ Split view：左查询 / 右查询（可选）
├ Content Outline（Queries / panels / Signal Explorer）
├ Signal Explorer / Quick Filters（左栏）
├ Query row（A–H）+ Formula（F1–F8；可折叠、禁用、隐藏、排序）
├ Result chart / table / raw JSON（每 query 独立 loading/error）
└ Inspect drawer：Data | Query | Stats | JSON | Error
```

**Query row**

- 每行固定包含 `refId`、datasource、builder/raw 模式、查询编辑器、图例、运行、取消、复制、隐藏、删除。
- `editorMode=builder|code` 都提交同一个 Grafana `PromQuery.expr`；切换模式保留输入，无法安全解析回 Builder 的表达式留在 Code 并保留原文。
- 最多 8 条 query + 8 条 formula；每条 query 独立 loading/error/cancelled，不因一条失败阻塞其它条。
- `Run all` 把可见 query 与 `__expr__` 公式依赖合并成一个去重后的 target batch；公式引用先展开并拓扑排序，再从一个响应独立回填每行状态。再次运行先取消旧 AbortController；旧响应按 generation 丢弃。4xx、取消、权限失败不自动重试。
- 保留上一次成功结果并标记 `isRefreshing`；新一轮失败时用户仍能看到上次成功数据与明确错误位置。
- 结果按当前绝对时间范围缓存；时间变化、query 变化或用户点刷新时才失效，不能让相对时间字符串 `win=6h` 命中旧绝对结果。
- 查询成功后写入 Rich History；失败查询不进入“最近运行”，但保留在当前编辑状态便于修正。
- `Cmd+Enter / Ctrl+Enter` 触发运行，`Esc` 取消正在运行的查询；输入框、textarea、contenteditable 聚焦时不拦截普通单键。

**Signal Explorer**

- 左侧固定入口，搜索和分页都从 `/api/v1/metrics/catalog` 读取，不一次拉全量再客户端过滤。
- 指标项显示类型、单位、说明和能力徽标；展开后显示限量标签，点标签加入过滤或 `by()`。
- 支持最近使用、收藏、已选指标；选择后创建或替换当前 query row。Mixed datasource 下每张 query card 只展示本 query 的 datasource catalog，避免把同名指标混在一起。
- 高基数标签默认只展示前 50 个值，明确“还有更多”，不把整个标签值集合塞进 DOM。
- 同时只展开一个指标和一个 label key；列表分批进入 DOM，滚动哨兵加载下一批，搜索词变化时滚回顶部并把焦点移到新结果。
- catalog/label 请求在客户端短缓存 5 分钟，同 key 的 in-flight Promise 合并；失败不缓存。远端搜索词保持最多 20 个 LRU。
- 目录分页被数据源截断时，远端按 `__name__` 搜索并与已加载 catalog 合并，不能因为本地目录缺失就把真实指标误报为不存在。
- Signal Explorer 不自动关闭卡片，不因 query 编辑输入导致整棵列表重渲染；只在 datasource/range 身份变化时清理展开和更新状态。

**Rich History**

- 记录 query payload、时间窗、标签、运行时间、耗时、是否收藏。
- 搜索、按时间范围、按指标名/查询文本过滤、分页、星标、删除、复制链接、重新运行、加入仪表盘。
- P0 存本地并设上限 100 条、保留 14 天；P1 再提供可选团队共享存储。
- 浏览器的 `最近查询` 和 Rich History 使用同一数据模型，避免两份排序/去重逻辑。
- 搜索输入 debounce 300ms；时间范围、数据源、star 过滤和排序都进入 search state，并可由用户选择“记住筛选”。
- 非收藏记录受保留期限制；收藏记录单独取回，即使早于保留期也不丢。
- 长列表提供 Load more，不只显示前 100；删除收藏项需要确认，普通历史项可直接删除。
- 卡片支持运行、复制查询、收藏、评论、复制短链与加入 Saved Views。失败与空结果分开，不展示空卡片。

**Inspect / Inspector**

- Data：规范化后的 series 表格与原始点，缺值显示 `—`，不补 0。
- Query：请求 Expression、插值结果、step、时间范围和命中预算。
- Stats：耗时、返回 series 数、点数、截断、去重、上游状态。
- JSON：完整响应对象，只读可复制。
- Error：区分 400、502、503、504、取消和超时，并给可执行的下一条动作。

**URL 与持久化**

- `queries` 保存完整 query spec，`from/to` 或 `win` 保存时间，`inspect` 保存检查面板，`history` 保存历史抽屉状态。
- 实现实际 canonical 参数集：`queries / split / pane / side / history / inspect / from / to / win`（`explore.tsx:isCanonicalExploreParam`）；`pane` 标识当前活动 pane，`side` 标识左栏 tab。
- `split` 保存左右 pane 与各自 query payload；Mixed datasource 下每个 query 仍保留自己的 datasource ref（实现现状：仅 Prometheus，Mixed 未实现，见 §19 B4）。
- 连续输入 debounce 200ms 后写 URL；刷新、后退、复制链接必须恢复同一查询。
- Content Outline 和表格列这类纯 UI 偏好存本地；query、时间、变量、检查/拆分状态放 URL。
- requestId/query tab 变化先取消对应旧任务再提交；URL 中无效或不存在的 query item 被清理并有一次性提示，不无限重试。
- 不解析旧版 `expr/agg/group/step/formula` 单参数格式，也不保留旧 `/metrics?tab=explorer` 双入口。

Grafana 依据：

- `public/app/features/explore/Explore.tsx:147-842`
- `public/app/features/explore/SignalExplorer/SignalExplorer.tsx:62-302`
- `public/app/features/explore/SignalExplorer/MetricsList.tsx:74`
- `public/app/features/explore/SignalExplorer/data/metricResourceClient.ts:35-283`
- `public/app/features/explore/RichHistory/RichHistoryQueriesTab.tsx:190-335`
- `public/app/features/explore/ExploreQueryInspector.tsx:35-121`
- `public/app/features/inspector/QueryInspector.tsx:35-180`
- `public/app/features/explore/state/query.ts:276-291,531-725,1080-1095`

---

## 7. 仪表盘

### 7.0 Grafana 能力映射

Grafana 在本项目中承担 Dashboard 全生命周期和独立 Explore 工作台。各项能力必须落到明确页面与验收项，不能只写在“参考源码”里。

| Grafana 能力 | 本平台设计落点 | 阶段 |
| --- | --- | --- |
| Browse/Manage dashboards | `/platform/dashboards`：全字段搜索、tag/starred/datasource/panel type/created-by 过滤、最近访问、列表/紧凑视图、多选批量操作、虚拟滚动 | P2/P3 |
| Classic Dashboard JSON | 导入校验、迁移、`ImportReport`、冲突策略、导出往返 | P2 |
| 24 列栅格与响应式 | `DashboardGrid`、拖拽/缩放、键盘移动、390px 单列 | P2/P3 |
| 模板变量 | custom/query/constant/textbox/interval；多值、All、URL、refresh、依赖 | P2 |
| 时间覆盖与 Compare | 全局时间优先 URL，面板 timeFrom/timeShift/compare | P2/P3 |
| 面板渲染 | row/timeseries/stat/table/text；fieldConfig、mappings、thresholds | P2 |
| 三栏 Panel Editor | 数据/查询区、右侧可视化选项、查询选项条、实时预览 | P3 |
| Panel menu / shortcuts | view/edit/inspect/explore/duplicate/copy/paste styles/delete/legend，菜单 action id 去重 | P3 |
| Explore Query Inspector | Stats、Query、JSON、Data；有错误时追加 Error | P1 |
| Panel Inspect | Data、Stats、Query、Datasource Metadata、Errors/Notices、JSON、Help | P2/P3 |
| 保存抽屉与 Diff | Details / Changes 双 tab、JSON diff、摘要统计；可切换是否保存 time range / variables / refresh | P3 |
| 版本历史与恢复 | 版本列表、创建人/时间/notes、选择两版 Compare、Restore 生成新版本 | P3 |
| Undo/Redo | Dashboard、layout、variable、panel edit 统一 action history；目标上限 50 步 | P3 |
| Explore 工作台 | `/explore`：多查询、builder/raw、Signal Explorer、Rich History | P1 |
| 共享与嵌入 | 只读分享链接先设计；public/embed 在 P5 评估 | P5 |
| 数据与面板链接 | field data links、面板顶部 links、内置变量与 Explore 内链属 P2；annotations 在 P5 评估 | P2/P5 |

### 7.1 `DashboardDoc`

内部模型与 Grafana V1 字段同名、嵌套同构：

```ts
interface DashboardDoc {
  uid: string
  title: string
  description?: string
  tags: string[]
  editable: boolean
  schemaVersion: 42
  version: number
  time?: { from: string; to: string }
  timezone?: string
  weekStart?: string
  fiscalYearStartMonth?: number
  refresh?: string
  timepicker?: TimePickerConfig
  templating?: { list: VariableModel[] }
  panels: Array<Panel | RowPanel>
  links?: DashboardLink[]
  x_obs?: {
    importedFrom?: 'grafana-v1'
    unknown?: unknown
  }
}
```

不支持的顶层块 `annotations` 在第一版保留在 `x_obs.unknown`，UI 明确“不支持注释层”，导出时原样还原。

Grafana 依据：

- `packages/grafana-schema/src/raw/dashboard/x/types.gen.ts:1216-1391`
- `public/app/features/dashboard/state/DashboardMigrator.ts:85`

### 7.2 面板支持矩阵

| 面板 | 阶段 | 渲染器 |
| --- | --- | --- |
| `row` | P0 | 行折叠、拖拽、隐藏 header |
| `timeseries` | P0 | ECharts 折线/面积/柱状、阈值、双 Y 轴 |
| `stat` | P0 | 单值、sparkline、阈值色 |
| `table` | P0 | 排序、分页、字段格式化、阈值色 |
| `text` | P0 | Markdown/纯文本；HTML 模式不执行 |
| `gauge` / `bargauge` / `piechart` / `barchart` / `histogram` / `heatmap` | P1 | ECharts |
| 其他插件 | 不支持 | `UnsupportedPanel` + 原 JSON 保留 |

字段渲染采用共享 `fieldConfig` 管线：

- 每个 field 从 `defaults` 深合并开始，再按 `overrides` 顺序应用；同一 property 后者覆盖前者，但保留未被 rule 触及的其他默认项。
- matcher 支持 `series` 与 `nested` scope。未知 matcher 不抛全局异常，跳过该 rule 并记录 warning；不能因为一条坏 override 让整张仪表盘白屏。
- 先算 field min/max/range，再执行 value mappings，再执行 unit formatter。value mapping 可只覆盖 text、只覆盖 color，或同时覆盖；未被 mapping 覆盖的字段继续走 formatter。
- 单位 formatter 处理显式 decimals；未指定时保留足够动态精度并去尾零。`noValue` 只在字段值缺失时显示，不把缺失转换成 0。
- threshold 支持 `absolute` 与 `percentage`：absolute 使用原值；percentage 先按 field 的 min/max 归一化到 0–100。两者都取最后一个 `threshold <= 当前值` 的步骤。
- field 颜色由阈值、固定色、palette、mapping color 的明确优先级决定；整张 panel 的 max/min 可作为共享 range，不能每条 series 各自归一化导致颜色不可比较。
- 面板/查询计算可复用同一 display cache，但缓存键包含 fieldConfig revision、unit、decimals、theme、mapping 和 value。
- data links 在点击点值时生成，支持 `__series.name`、`__field.name/displayName`、`__field.labels.*`、`__value.time/numeric/text/raw/calc`、`__from`、`__to`、`__url_time_range`、`__all_variables`、`__data.fields.*`。
- URL 模板变量按 URI 编码插值；最终只允许站内链接、`http`、`https`，显式拒绝 `javascript:`、`data:` 等危险协议。

Grafana 依据：

- `packages/grafana-data/src/field/fieldOverrides.ts:86-360`
- `packages/grafana-data/src/field/displayProcessor.ts:44-224`
- `packages/grafana-data/src/field/thresholds.ts:8-40`
- `packages/grafana-data/src/field/fieldDisplay.ts:122-260`
- `packages/grafana-data/src/field/fieldColor.ts:198-420,547-600`
- `public/app/features/panel/panellinks/link_srv.ts:28-360`
- `packages/grafana-data/src/utils/dataLinks.ts:13-156`

### 7.3 变量

P0 支持类型：

| 类型 | 行为 |
| --- | --- |
| `custom` | 手工选项；支持 CSV/JSON 文本 |
| `query` | 仅支持 `label_names(metric)` / `label_values(metric, label)`；可有 `regex`、`sort` |
| `constant` | 隐藏常量 |
| `textbox` | 自由文本 |
| `interval` | 时间步长选项 |

P1：`datasource`、`adhoc`；分组使用 AdHocVariable 的 `enableGroupBy`，不再实现已废弃的 `GroupByVariable`。

变量契约：

- URL：`?var-service=api&var-region=cn-north`；多值重复参数。
- 选择优先级：URL → 保存的 `current` → 默认值 → 第一项。
- `includeAll=true` 时使用 `allValue`；没有 `allValue` 时用全部可用值生成转义后的 Prometheus regex。保存 current 时，合成 All token 不写成字面选项。
- `current` 同时保存 `text` 与 `value`，两者可不同；URL 和查询执行只依赖 `value`，UI 显示 `text`。
- `hide` 支持三态：显示 label+control、隐藏 label 但保留 control、隐藏变量本身；编辑态还需要区分可编辑与只读变量。
- 变量 `refresh`：`0/never`、`1/onLoad`、`2/onTimeRange`。默认按类型给出：custom 无刷新，query 为 dashboard load，interval 为 time-range change。（**实现现状**：`refresh=0/1` 尚未区分，依赖变化都会重查，见 §19 C12）
- 变量依赖按声明顺序、显式 `variableDependency` 与 query/属性引用计算；只有上游值变化才刷新下游，循环依赖给 warning，不无限请求。
- 提供依赖图与使用量检查：显示每个变量被哪些 query/title/link 引用、未定义变量引用和未被使用变量；依赖检查在后台执行，不能阻塞首帧。
- 变量插值只在共享服务端插值器（`server/internal/dashboard.InterpolatePromQL`）执行，客户端不用字符串拼接 SQL/PromQL。查询表达式里的变量必须按 string/regex 上下文转义；多值使用 regex alternation，不是把数组 `toString()` 后直接插入。

变量查询：

- `POST /api/v1/platform/dashboards/variables/query`
- 只接受白名单语法，执行超时 5s，结果最多 1,000 个，超出 `truncated:true`。

Grafana 依据：

- `public/app/features/dashboard-scene/settings/variables/utils.ts:47-187`：可编辑变量类型。
- `public/app/features/dashboard-scene/scene/VariableControls.tsx:42-73,84-265`：hide/render、read-only、编辑动作。
- `public/app/features/dashboard-scene/settings/variables/VariableEditorForm.tsx:75-191`：校验、预览、名称冲突。
- `public/app/features/dashboard-scene/variables/utils.ts:16-241`：依赖、使用量和未知变量。
- `public/app/features/variables/utils.ts:15-246`：URL 值、三态 All、refresh 和变量类型行为。
- `public/app/features/dashboard-scene/scene/VariableControls.tsx:42-265`：变量隐藏规则、只读态与编辑动作。
- Grafana 13.4 已把旧 `GroupByVariable` 标记为 deprecated；本平台 P1 用 AdHocVariable + `enableGroupBy`，不保留 deprecated 类型。

### 7.4 时间

- 顶栏 `?win=` 仍是全站唯一主入口。
- 查看仪表盘时：
  1. URL `from/to`（绝对）优先；
  2. 否则 URL `win`；
  3. 否则 `DashboardDoc.time`；
  4. 否则全局默认 `6h`。
- 在仪表盘内切时间只改变 URL，不自动写文档；编辑态保存抽屉可勾选“保存时间范围”。
- 面板 `timeFrom` 只在父级是相对时间时生效；绝对父时间下不生效并显示 warning（对齐 Grafana）。
- `timeShift` 对父时间范围整体平移；`timeFrom` 与 `timeShift` 可同时存在；`timeFrom` 按 Grafana 语义允许早于父窗口起点。
- `zoomBehavior` 已按 C13 从解析/UI 配置中移除，避免保留无运行效果的假配置。
- `compareWith` 支持此前周期等模式，生成额外 query；`timeCompare.colorMode` 支持 standard / inverted / same-as-value，只影响 tooltip delta，不改变原始数据。（**实现现状**：`colorMode` 已在 `PanelRenderer.tsx:457,487,1050-1058` 生效；`compareWith` 后端生成 `__compare` 目标且前端虚线渲染）
- 面板头用 `timeInfo` 显示实际覆盖摘要，hover 展示完整绝对时间和时区；`hideTimeOverride=true` 只隐藏徽标，不取消覆盖。
- `PanelTimeRangeDrawer` 的时间选项只列可持久化的相对 preset（`to=now`），另可输入自定义 `5m/2h`；Apply 才写回 panel，Cancel 不产生 mutation。
- 时区与 fiscal year start 始终来自 Dashboard/用户设置，panel 不自行保存 fiscal year。

Grafana 依据：

- `public/app/features/dashboard-scene/scene/panel-timerange/PanelTimeRange.tsx:61-229`
- `public/app/features/dashboard-scene/scene/panel-timerange/PanelTimeRangeDrawer.tsx:46-230`
- `public/app/features/dashboard-scene/scene/panel-timerange/timeCompare/getCompareExtraQueries.ts`
- `public/app/features/dashboard-scene/scene/DashboardScene.tsx:2625-2635`

### 7.5 URL 状态

支持键：

| 键 | 值 | 规则 |
| --- | --- | --- |
| `win` | `15m/1h/6h/24h/7d/<from>~<to>` | 全局时间 |
| `from`,`to` | epoch ms | 绝对时间，优先于 `win` |
| `var-<name>` | 字符串，可重复 | 变量 |
| `edit` | `1` | 全仪表盘编辑 |
| `editview` | `settings/...`、`variables/...` 等 | 编辑态设置侧栏；P3 |
| `editPanel` | panel pathId | 进入面板编辑；与 `viewPanel` 互斥 |
| `viewPanel` | panel pathId | 大图；与 `editPanel` 互斥 |
| `autofitpanels` | `true` | 仅布局编辑态，拟合面板高度；P3 |
| `drow` | row pathId | 定位并滚动到指定 row；P3（已按 C10 从 canonical 白名单移除） |
| `shareView` | `link/embed/snapshot` | 分享抽屉；P5（已按 C10 从 canonical 白名单移除） |
| `inspect` | panel pathId | 打开检查抽屉 |
| `inspectTab` | `data|stats|query|metadata|errors|json|help` | 检查页签（对应 `InspectDrawer.tsx` 的 7 个页签；规格早期只写了 4 个） |
| `_dash.hideTimePicker` 等 | 空/true | 单向隐藏，不写回 URL |

规则：

- 连续输入/拖拽期间 URL 同步 debounce 200ms。
- 无权限、资源不存在或冲突参数进入 URL 时，页面清掉无效参数并说明原因，避免无限重试。
- `editPanel` 引用面板或 library panel 尚未加载时暂存 ID，等加载完成后打开；加载失败、被删除或场景整树替换则释放 hold 并清除 URL，避免之后重建时重新打开错误面板。
- 同时存在 `editPanel` 与 `viewPanel` 时以显式最新操作为准，同一 URL 快照里只能保留一个，不能让两个 pane 同时存在。
- 没有编辑权限、移动端禁止编辑或对象处于 planning 态时，直接清除 `editPanel/editview/autofitpanels`，不只禁用按钮而让 URL 反复触发。
- URL 只接受本规格定义的 canonical 参数；未知或旧参数直接移除并提示“链接包含无效参数”，不提供旧格式解析器。

Grafana 依据：

- `public/app/features/dashboard-scene/scene/DashboardSceneUrlSync.ts:32-208`
- `public/app/features/dashboard-scene/scene/DashboardSceneRenderer.tsx:100-119`
- `public/app/features/dashboard-scene/scene/DashboardControls.tsx:143-186`
- `public/app/features/explore/hooks/useStateSync/index.ts:40-93`

### 7.6 网格与响应式

- 24 列；网格行高 30px；列间距 8px。
- 新面板默认 `w=12,h=8`（Grafana `findSpaceForNewPanel`：`NEW_PANEL_WIDTH=12`、`NEW_PANEL_HEIGHT=8`）。
- 落位先找最小 `8×6` 空位；在已有行中先向右扩张宽度，再向下扩张高度，高度最多 20；到新行才恢复默认 `12×8`。
- 拖拽/缩放实时预览，释放后写回；重叠自动寻找最近合法位置。
- row 拥有其下所有 panels：折叠 row 不再渲染子 panels；删除 row 必须二次确认并明确选择“连同 panels 删除”或“仅删 row”。
- 新面板或从其他布局迁入的面板占据空位后，后续 item 的 y 坐标由统一 layout action 调整，不能由单个 panel 直接改 DOM。
- 重复面板按变量值克隆，只保留一个源面板；拖动分组或折叠时同步更新 cloned children。重复功能放 P5，先保证普通 grid/row 无隐藏状态。
- `gridPos` 统一约束：`0 <= x < 24`、`w >= 1`、`x+w <= 24`、`h >= 1`。
- 桌面 ≥1100px：完整 24 列编辑。
- 768–1099px：保持几何按比例显示；编辑面板仍可用，但“全页拖拽”只允许桌面。
- <768px：按 `y,x` 排成单列；编辑按钮禁用并 tooltip“请在桌面端编辑布局”。
- 键盘：选中面板后 `Arrow` 移动 1 格，`Shift+Arrow` 调整尺寸；Tab 顺序按视觉顺序。

Grafana 依据：

- `public/app/core/constants.ts:3-10`
- `public/app/features/dashboard-scene/scene/layout-default/DefaultGridLayoutManager.tsx:549-608`
- `public/app/features/dashboard-scene/scene/layout-default/findSpaceForNewPanel.ts:16-132`
- `public/app/features/dashboard-scene/scene/layout-default/DashboardGridItem.tsx:46-281`
- `public/app/features/dashboard-scene/scene/layout-default/row-actions/RowActions.tsx:20-72`

### 7.7 面板编辑

三栏布局直接采用 Grafana 13.4 的成熟常量：

- 查询侧栏默认宽度 350px；
- <260px 折叠；
- 数据/查询区最小宽度 400px；
- 预览/数据默认高度比 0.45；
- 底部数据区 <150px 折叠；
- 小屏：`minmax(470px, 1fr) 330px`。

主区：

- 左/中：实时预览 + 数据表；
- 查询侧栏：Query / Expression / Transformation / Alert 四类卡，支持 stacked/compact 视图、复制、隐藏/禁用、删除；Alert 卡只读展示“不在本平台编辑”并提供告警入口跳转；删除表达式或 transformation 前有确认提示。
- 右：可视化类型 + options/fieldConfig；
- 底部 footer 32px，卡片高度 30px；布局使用可吸附 splitter，side bar 宽度和 collapsed 状态本地持久化。
- panel 的 datasource 若为空，可以从 dashboard 上次使用或系统默认解析到当前编辑器，但“解析用了谁”不能写回 panel 保存模型；否则只读查看会把隐式默认变成硬编码。

Query options 条：

- Max data points / Min interval / Interval / Relative time / Time shift。
- `Interval` 永远只读，显示编译器实际发送值；其他非默认值高亮。
- Max data points 未覆盖时显示请求真实值；Min interval 未覆盖时显示当前 datasource 的 interval/No limit。
- 点任一选项打开详情侧栏；内容按 blur/Enter 提交。选项条横向可滚动，溢出时右侧渐变提示，不靠缩小字体解决。
- 顶部 `Inspect queries` 打开 Data/Query/Stats/JSON，有错误时增加 Error 抽屉。

状态：

- Panel Editor 直接修改 dashboard 的未保存工作副本，实时预览随编辑更新；不存在旧式“Apply 后才进入工作副本”的二段模型。
- 关闭 Panel Editor 返回 Dashboard，变更仍留在工作副本并标 dirty；`Discard panel changes` 单独把 panel/layout 恢复到打开编辑器前快照。
- `Save dashboard` 才持久化到控制面；`Cancel` 不清掉整个 Dashboard 的其它未保存修改。
- Dashboard 的 layout/variable/panel edits 统一进入最多 50 步的 action history，支持 Undo/Redo（工具栏 + Mod+Z/Mod+Shift+Z），并以 action 描述作为 tooltip。
- Grafana 13.4 在 `PanelEditor.tsx:190` 明确留有“TODO add support for undo/redo within panel edit”；本平台把此缺口补上，面板内部修改也必须可撤销，不能退出后才看到成批 undo。

Grafana 依据：

- `public/app/features/dashboard-scene/panel-edit/PanelEditNext/constants.ts:37-50,124-128`
- `public/app/features/dashboard-scene/panel-edit/PanelEditNext/hooks.ts:29-220`
- `public/app/features/dashboard-scene/panel-edit/PanelEditNext/PanelEditorRendererNext.tsx:17-128`
- `public/app/features/dashboard-scene/panel-edit/PanelEditNext/VizAndDataPaneNext.tsx:18-198`
- `public/app/features/dashboard-scene/panel-edit/PanelEditNext/QueryEditor/Header/QueryOptionsBar.tsx:31-177`
- `public/app/features/dashboard-scene/panel-edit/PanelEditor.tsx:160-420,500-560`
- `public/app/features/dashboard-scene/panel-edit/PanelEditNext/QueryEditor/QueryEditorContent.tsx:18-81`
- `public/app/features/dashboard-scene/saving/SaveDashboardDrawer.tsx:53-255`

### 7.8 面板菜单、检查与快捷键

菜单顺序与 Grafana 对齐：

```text
查看(v)
编辑(e)
在 Explore 打开(p x)
Inspect(i) > Data / Query / Panel JSON / Errors & Notices
时间设置
更多… > 复制(p c) / 复制面板(p d) / 粘贴面板(p v) / 复制样式 / 粘贴样式 / 显示或隐藏图例(p l) / Help
分享 > 链接(p u) / Embed(p e) / Snapshot(p s)（P5）
删除(p r)
```

快捷键：

- `v` 大图、`e` 编辑、`i` 检查、`p x` 去 Explorer、`p c` 复制、`p d` 复制面板、`p r` 删除、`p l` 图例、`mod+s` 保存。
- `p v` 粘贴到编辑中的 Dashboard；`d s` 打开 Dashboard settings；`d r` 刷新数据。
- `t + / =` 缩小时间窗，`t -` 扩大，`t a` 相对转绝对，`t left/right` 平移。
- `d shift+c / d shift+e` 折叠/展开所有 rows。
- 输入框/textarea/contenteditable 聚焦时不触发单键快捷键，仅 `mod+s`、`mod+enter` 例外。
- 菜单由 action id 驱动；扩展点追加项目后仍按 action id 去重并保持固定顺序，不能因权限/插件组合产生重复菜单项。
- 所有禁用菜单项必须有原因 tooltip；无权限项直接隐藏，存在但当前态不可用项保留禁用与原因。
- 菜单使用 roving focus / aria-menu，快捷键提示与动作绑定共用同一份 action 定义，避免菜单和键盘行为漂移。

Grafana 依据：

- `public/app/features/dashboard-scene/scene/PanelMenuBehavior.tsx:60-554`
- `public/app/features/dashboard-scene/scene/keyboardShortcuts.ts:76-398`

### 7.9 导入、导出与迁移

导入协议：

- 仅接受 Grafana 经典 Dashboard JSON（V1）或已保存的 `DashboardDoc`。
- 拒绝 V2 K8s 资源并提示“请导出为经典 JSON”。
- 入口仅 `/platform/dashboards`。

导入流程：

1. `JSON.parse`
2. 顶层校验：title、tags、schemaVersion、panel id、gridPos、datasource ref。
3. 识别并处理 `__inputs`、`__elements`、`__requires`；不写入最终 doc。
4. 数据源映射：
   - `prometheus`、`${DS_PROMETHEUS}`、本平台已知 UID → 当前 Prometheus source。
   - 其它 datasource → **实际实现**只写 `warnings`（`code: unknown_datasource`，`importer.go:351-358`），不进入 `blocked`、也不改面板；运行时该 target 因 `metricquery.Plan` 只接受 Prometheus 而返回 400（面板显示错误）——文档原写“面板标 blocked:datasource_not_supported”与代码不符，见 §26.6/D10。
5. 迁移旧 schema：
   - `singlestat → stat`
   - `graph → timeseries`
   - `table-old displayMode → cellOptions`
   - datasource string → `{uid,type}`
   - `hideFrom.viz=true` 补 `hideFrom.tooltip=true`
   - Angular rows 展平为 `gridPos`
6. 校验和去重 panel id；`gridPos` 数值越界会 clamp（`importer.go:329-341`）；**注意**：`gridPos` 不是对象时 `normalizePanels` 直接 `return`（`:236-238`），会丢弃其后所有面板（§26.6/D10 缺陷）。
7. 生成 `ImportReport`。

```json
{
  "uid": "api-overview-demo",
  "version": 1,
  "applied": {"panels": 2, "rows": 1, "variables": 1},
  "warnings": [
    {
      "path": "panels[1].transformations[0]",
      "code": "transformations_not_supported",
      "message": "该面板含 transformations，当前不执行"
    }
  ],
  "blocked": []
}
```

冲突策略：

- `onConflict=error`（默认）：409 + 已有 title/uid。
- `onConflict=overwrite`：版本 +1，写审计。
- `onConflict=clone`：生成新 uid，title 加“副本”。
- `dryRun=1`：不落库、不写审计，返回同样 report。

Transformation：

- P0：不执行。只要 `transformations` 非空，面板显示 `UnsupportedPanel`，不显示可能错误的原始数据。
- P1 白名单：`organize`、`renameByRegex`、`filterFieldsByName`、`merge`、`calculateField`。仍未知的 transformation 只阻塞该面板。

> **实现现状（2026-12-23）**：白名单 5 个 transformation 已真实执行（字段过滤/重命名/重排、merge 按共同 key 合并、calculateField 支持 unary/binary/cumulative/index/reduceRow），未知 transformation 仍阻塞面板并保留原配置。

导出：

- 输出 Grafana V1 经典 JSON，`schemaVersion:42`；这是导出协议，不代表平台内部结构需要兼容旧版本。
- 删除 `x_obs`；**实际实现**没有 `x_obs.unknown` 合并逻辑（导入只写 `x_obs.importedFrom` 与 `x_obs.importWarnings`，`importer.go:162-168`；未知字段本就保留在 doc 原位，`ExportJSON` 只删 `x_obs`/`__inputs`/`__elements`/`__requires` 并把 `schemaVersion` 设为 42，`importer.go:510-518`）。
- 移除本平台内部 `version` 以外的审计字段。
- 默认 `JSON`；`?raw=1` 返回 `text/plain`。

Grafana 依据：

- `public/app/features/manage-dashboards/import/utils/validation.ts:8-29`
- `public/app/features/manage-dashboards/import/utils/inputs.ts:37-193,360-512,672-899,901-1077`
- `public/app/features/dashboard/state/DashboardMigrator.ts:98-151,212-330,544-719,885-903,1087-1095`
- `public/app/features/dashboard-scene/serialization/DashboardSceneSerializer.ts:116-239`
- `public/app/features/dashboard-scene/serialization/transformSceneToSaveModel.ts:57-176`

### 7.10 保存、并发和未保存保护

- 列表/搜索数据来自 `dashboard_docs` 冗余列；正文只在详情/查询时解 `doc_json`。
- 保存必须带 `version`；不匹配返回 409，含当前 version。
- Save 抽屉包含两个 tab：
  - `Details`：标题、description、保存位置、可选保存当前时间范围、变量值和 refresh interval。
  - `Changes`：变更少于 15 条时按 JSON path 分组展示摘要，同时始终提供 JSON diff 视图；变更过多时不构建大量分组节点，直接展示 diff 与总数，避免浏览器卡死。
- `saveTimeRange` / `saveVariables` / `saveRefresh` 未勾选时，保存前把这些字段还原为上次已保存值；生产结果不能因为用户切换时间窗或变量而被悄悄写回 Dashboard 默认值。
- Dirty 判定对规范化后的 save model 做 deep diff，忽略纯渲染字段和未修改的 plugin version；只有真实可持久化修改才标 dirty。
- 异步保存使用请求快照。保存期间继续编辑会让 snapshot 与当前工作副本不同：成功后只把已保存版本登记为 baseline，当前仍保持 dirty，不能误标“全部已保存”。
- 关闭页面、退出编辑、切换 dashboard：
  - 无变化：直接离开。
  - 有变化且可保存：显示“保存 / 放弃 / 取消”。
  - 不可保存：显示“放弃 / 取消”。
- `beforeunload` 与 hash-router 内部导航分别拦截；Panel Editor 内还有未发布的 library panel 编辑时用单独确认，不把共享 library 改动和 Dashboard 保存混为一谈。
- 新建 dashboard 自动进入编辑态并标 dirty。
- 本地草稿：dirty 且 <200 KiB 时写 `localStorage`，下次打开提供“恢复草稿 / 丢弃”。保存成功后清草稿。
- 每次成功保存写入不可变版本记录，包含 `version/title/description/tags/doc/created_ms/created_by/message`；保存说明最多 500 字符。
- Version History：按版本倒序分页，Latest 标记；选择恰好两个版本进行 diff；Restore 必须确认，恢复旧文档时生成新版本而不是删除后续历史。
- Save 错误类型化：`version-mismatch` 给重新加载/覆盖路径，`already-exists` 给改 UID 或另存副本，`invalid` 展示字段 causes，`forbidden` 说明权限；未知错误保留服务端原因和原操作，不能清空表单。
- 成功保存后更新 UID/URL、刷新列表冗余列、清本地 draft、写审计；保存失败不能改变当前 baseline。

Grafana 依据：

- `public/app/features/dashboard-scene/scene/DashboardScene.tsx:576-625,1370-1496,1519-1538`
- `public/app/features/dashboard-scene/saving/getDashboardChanges.ts:29-124`
- `public/app/features/dashboard-scene/pages/DashboardScenePageStateManager.ts:118-191,1413-1485`

---

## 8. 基础设施组件化

### 8.1 `ComponentSpec`

```go
type ComponentSpec struct {
    ID             string
    Kind           string // host | container | db | middleware
    DisplayName    string
    Exporter       string
    PresenceQuery  string
    InstanceLabel  string // 实际代码新增字段（registry.go:27）：实例标识标签，缺省回落 "instance"
    Overview       []MetricSpec
    InstanceCols   []MetricSpec // 实际类型是 []MetricSpec（registry.go:29），非独立 ColumnSpec
    InstanceSeries []MetricSpec
}

type MetricSpec struct {
    ID    string
    Label string
    Unit  string
    Query string // PromQL 模板，显式 ${instance} / ${filter}
    Agg   string // avg | max | sum
}
```

约束：

- 每个组件有 `PresenceQuery` 与 exporter，缺数据时显示“未接入 + 接入步骤”。
- 同一 `MetricSpec` 同时生成概览 KPI 和实例列，口径不漂移。
- `InstanceSeries` 最多 8 条。
- 无值返回 `null`，前端显示 `—`，不能补 0。
- 注册表单测断言 ID 唯一、列 key 唯一、每个 query 有口径注释。

### 8.2 API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/v1/infra/{kind}` | 主机/容器/数据库/中间件通用清单与能力描述 |
| GET | `/api/v1/infra/{kind}/{component}/overview` | KPI、主图、Top 实例、健康分布 |
| GET | `/api/v1/infra/{kind}/{component}/instances` | 实例表，支持 q/status/limit/offset |
| GET | `/api/v1/infra/{kind}/{component}/instances/{instance}/series` | 实例最多 8 条时序 |

后端并行度：

- 以 `errgroup` 或带 semaphore 的 goroutine 并行取互不依赖的指标，最多 4 路。
- 单请求 6s timeout。
- 枚举为空时跳过所有指标取值，避免无意义请求。

### 8.3 页面

- 左侧继续固定四个入口：`/hosts`、`/containers`、`/databases`、`/middleware`。
- 数据库页内切 PostgreSQL / MySQL；中间件页内切 Redis / Kafka；不在侧栏动态增加组件项。
- 每个组件使用 `ComponentSpec` registry 生成概览 KPI、实例表和逐实例时序。
- 抽屉：概览图、标签、日志/链路按钮（带当前实例拼 query）。
- 不提供 `/components/**` 别名或旧 API 重定向；页面和 API 一次以 canonical 路径定稿。

---

## 9. API 契约

> 2026-12-22 自动对账（第四轮）：`server/internal/api/*.go` 共 230 条 `HandleFunc`；限定 `/api/v1` 时 handler 213 条 vs `api/openapi.yaml` 213 个 operation，**双向差集均为空**；OpenAPI 共 168 paths / 216 operations（多出的 3 个为非 `/api/v1`：`/metrics`、`/readyz`、`/v1/traces`）；未进 OpenAPI 的 14 条 handler 全是根路径/docs/pprof/favicon/healthz 与 `POST /v1/logs`、`POST /v1/metrics`（抓取/调试/静态，属预期）。`scripts/test/api-contract.py` 只对账/实测 `/api/v1`，写操作不调用。 结构 lint（第六轮）：216 个 operation 全部有 summary/responses、路径参数无缺、35 个组件 `$ref` 全部可解析（3 个 `BreakdownRows/properties/rows/items` 为 3.1 合法 JSON-Pointer 引用）；观察：`POST /saved-views` 请求复用响应 SavedView schema（O6），`POST /query` 请求 schema 为多 signal 合并定义、未体现 metrics 拒绝旧字段（O7）。

### 9.1 指标

| 方法 | 路径 | 变化 |
| --- | --- | --- |
| GET | `/api/v1/metrics/catalog` | 增加 `sort/order/limit/offset`；响应增加 `capabilities` |
| GET | `/api/v1/metrics/{name}/metadata` | 返回 source metadata、overlay、effective、labels |
| PUT | `/api/v1/metrics/{name}/overlay` | 只允许 description/unit/alias/preferredVisualization |
| DELETE | `/api/v1/metrics/{name}/overlay` | 删除覆盖层 |
| GET | `/api/v1/metrics/{name}/stats` | `supported:false` 或真实 stats |
| GET | `/api/v1/metrics/{name}/references` | dashboards + alerts，`truncated` |
| POST | `/api/v1/metrics/inspect` | 30min 有界 raw series，最终 PromQL |
| POST | `/api/v1/query` | `signal=metrics` 只接收 Grafana `targets[]`（`PromQuery` / `__expr__ math`）；拒绝旧 `filter/expr/agg/group/step/formula` 单参数 |

`GET /metrics/catalog` 响应示例：

```json
{
  "source": "prometheus",
  "truncated": false,
  "capabilities": {
    "search": true,
    "stats": false,
    "temporality": false
  },
  "metrics": [],
  "total": 1234,
  "limit": 50,
  "offset": 0
}
```

### 9.2 仪表盘

| 方法 | 路径 | 权限 |
| --- | --- | --- |
| GET | `/api/v1/platform/dashboards` | dashboard:read |
| POST | `/api/v1/platform/dashboards` | dashboard:write |
| GET | `/api/v1/platform/dashboards/{uid}` | dashboard:read |
| PUT | `/api/v1/platform/dashboards/{uid}` | dashboard:write；body 含 `version` 与可选 `message` |
| DELETE | `/api/v1/platform/dashboards/{uid}` | dashboard:write |
| PUT | `/api/v1/platform/dashboards/{uid}/star` | dashboard:read，个人收藏是幂等写 |
| DELETE | `/api/v1/platform/dashboards/{uid}/star` | dashboard:read |
| POST | `/api/v1/platform/dashboards/{uid}/clone` | dashboard:write |
| GET | `/api/v1/platform/dashboards/related` | dashboard:read；按 `kind` + `component` 查关联仪表盘 |
| PUT | `/api/v1/platform/dashboards/{uid}/links` | dashboard:write；替换组件关联 |
| POST | `/api/v1/platform/dashboards/{uid}/default` | dashboard:write；设置组件默认仪表盘 |
| DELETE | `/api/v1/platform/dashboards/{uid}/default` | dashboard:write；移除默认 |
| POST | `/api/v1/platform/dashboards/import` | dashboard:import |
| GET | `/api/v1/platform/dashboards/{uid}/export` | dashboard:export；`?raw=1` 返回 text/plain |
| GET | `/api/v1/platform/dashboards/{uid}/versions` | dashboard:read |
| GET | `/api/v1/platform/dashboards/{uid}/versions/{version}` | dashboard:read |
| POST | `/api/v1/platform/dashboards/{uid}/versions/{version}/restore` | dashboard:write |
| POST | `/api/v1/platform/dashboards/query` | dashboard:read |
| POST | `/api/v1/platform/dashboards/variables/query` | dashboard:read |

Dashboard 列表查询统一为 `GET /api/v1/platform/dashboards?q=&tag=&starred=&datasource_type=&panel_type=&created_by=&sort=updated|title&order=asc|desc&limit=&offset=`。
`q` 搜索 title/description/tags/panel title；所有过滤与排序都走服务端，URL 完整保存列表状态。最近访问是本机/用户偏好，可存 local storage，不进入全局 Dashboard 文档。

批量查询（以代码中的 `dashboard_query_api.go` 为准，target 就是 Grafana `PromQuery`，不再有独立 `queries/formulas` 字段）：

```json
{
  "from": 1766285000000,
  "to": 1766306600000,
  "vars": {"service": {"values": ["api", "web"], "multi": true}},
  "panels": [
    {
      "id": "timeseries-1-0",
      "targets": [
        {
          "refId": "A",
          "datasource": {"type": "prometheus", "uid": "prometheus"},
          "expr": "sum(rate(http_requests_total{service=~\"$service\"}[5m]))",
          "legendFormat": "{{service}}",
          "range": true
        }
      ],
      "from": 1766285000000,
      "to": 1766306600000,
      "compareFrom": 1766200000000,
      "compareTo": 1766220000000,
      "maxDataPoints": 500,
      "minInterval": "15s",
      "step": ""
    }
  ]
}
```

```json
{
  "results": {
    "timeseries-1-0": {
      "state": "done",
      "series": [
        {"refId": "A", "name": "api", "labels": {"service": "api"}, "points": [[1766285060000, 1.2]]}
      ],
      "warnings": [],
      "error": null,
      "meta": {
        "effectiveStepMs": 60000,
        "seriesReturned": 1,
        "seriesLimit": 100,
        "truncated": false,
        "deduped": false,
        "durationMs": 42
      }
    }
  },
  "tookMs": 61
}
```

单面板失败不得使整批 500；顶层只在请求体非法、无读权限或全部无法调度时非 200。当前实现校验每面板最多 10 targets、最多 8 个表达式、总计最多 24 panels；时间覆盖/Compare 时间窗非法直接 400。

> 说明：`step` **已消费**——`dashboardEffectiveStep`（`server/internal/api/dashboard_query_api.go:441-470`）在 `step` 非空且不等于 `auto` 时用 `parseStep` 解析后直接覆盖自动 step/minInterval/maxDataPoints 预算；注意 `parseStep`（`server/internal/api/query.go:329-351`）把纯数字当**秒**，而 `metricquery.ParseDurationMs`（`server/internal/metricquery/plan.go:143-153`）把纯数字当**毫秒**，两处口径不同（见 §26.2）。

### 9.3 Saved Views

| 方法 | 路径 | 权限 |
| --- | --- | --- |
| GET | `/api/v1/saved-views?source=&scope=mine|shared&q=&starred=&limit=&offset=` | saved_view:read |
| POST | `/api/v1/saved-views` | saved_view:write |
| GET | `/api/v1/saved-views/{id}` | saved_view:read |
| PUT | `/api/v1/saved-views/{id}` | saved_view:write；带 version |
| DELETE | `/api/v1/saved-views/{id}` | saved_view:write |
| POST | `/api/v1/saved-views/{id}/clone` | saved_view:write |
| PUT | `/api/v1/saved-views/{id}/star` | saved_view:read；个人收藏幂等写 |
| DELETE | `/api/v1/saved-views/{id}/star` | saved_view:read |

Saved View 请求体：

```json
{
  "name": "Kafka error rate",
  "source": "metrics",
  "visibility": "private",
  "query_payload": {
    "queries": []
  },
  "time_settings": {
    "win": "6h",
    "from": null,
    "to": null
  },
  "tags": ["kafka", "prod"],
  "version": 1
}
```

列表响应把 `mine` 与 `shared` 分组，或返回 `created_by`/`visibility` 供前端分组；排序默认 `updated_ms desc`。读取但无权限返回 403，不泄露名称。

### 9.4 状态码

| 状态 | 语义 |
| --- | --- |
| 400 | 请求、PromQL 语法、变量查询、gridPos 等用户输入错误 |
| 401 | 未认证 |
| 403 | 权限不足或服务 token 尝试控制面写操作 |
| 404 | dashboard / component / instance 不存在 |
| 409 | dashboard version 或 uid 冲突 |
| 413 | JSON 超过 2 MiB |
| 422 | 结构合法但导入有 blocked 项（可选；默认 200 + report） |
| 502 | Prometheus 5xx / 网络失败 |
| 503 | 数据源未配置 |
| 504 | Prometheus 查询超时 |

---

## 10. 权限、安全与审计

### 10.1 角色矩阵

| Action | admin | platform | ops | dev | `auth.mode=none` |
| --- | --- | --- | --- | --- | --- |
| `metrics:read` / `dashboard:read` | ✓ | ✓ | ✓ | ✓ | ✓ |
| `dashboard:write` | ✓ | ✓ | ✓ | ✗ | ✓ |
| `dashboard:import` | ✓ | ✓ | ✗ | ✗ | ✓ |
| `dashboard:export` | ✓ | ✓ | ✓ | ✗ | ✓ |
| `saved_view:read` | ✓ | ✓ | ✓ | ✓ | ✓ |
| `saved_view:write`（仅自己的对象） | ✓ | ✓ | ✓ | ✓ | ✓ |
| `saved_view:share` | ✓ | ✓ | ✓ | ✗ | ✓ |
| `metric_overlay:write` | ✓ | ✓ | ✗ | ✗ | ✓ |

实现：

- `server/internal/api/permissions.go`：`can(r, action) (bool, reason)`。
- `principal` 增加 `Kind`：`user | service | anonymous`。
- `auth.mode=none` 视为本机 admin。
- Service token / API key 默认只有 `metrics:read`、`dashboard:read`、`saved_view:read`（只读公开/已授权视图），不得写 control objects；后续若需要，引入显式 scopes，不使用永久后门 header。
- `GET /api/v1/meta` 返回当前用户 permissions，UI 只做隐藏/禁用和 tooltip，后端重复校验。

### 10.2 安全边界

- 指标名、label 名、instance 名仍走严格 regex 校验（当前实现：`server/internal/metrics/catalog.go:30-38` 的 `ValidMetricName`；实例名用 `server/internal/infra/components/registry.go:35,201` 的 `instanceRe`/`ValidInstanceName`，在 `server/internal/api/infra_components_api.go:172` 校验）。
- raw PromQL 是显式高级模式，由具备 `metrics:read` 的用户提交；后端限制长度、时间窗、series/points，不尝试改写。
- 不执行 HTML/JS/Markdown raw HTML；文本面板只做安全 Markdown。
- data links 只接受 `http`、`https`、站内 `#/`；`javascript:`、`data:` 等一律拒绝。
- 导入 JSON 不需要执行脚本，不加载第三方插件代码。
- dashboard JSON 2 MiB 上限；表达式 8 KiB；变量结果 1,000。

### 10.3 审计

写现有 audit 体系，不记录 query secret：

- `metric.overlay.update/delete`
- `dashboard.create/update/delete/import/export/clone`
- `dashboard.star/unstar/version.restore`
- `saved_view.create/update/delete/clone`
- detail：uid/title/name、version before/after、visibility、import warnings/blocked 数量、source digest；不记录 query 中的 token/header。

---

## 11. 性能、缓存与可靠性

### 11.1 请求预算

| 端点 | 超时 | 上限 |
| --- | ---: | --- |
| catalog / metadata | 10s | catalog page ≤100；metadata labels ≤50 values |
| metrics Explorer query | 15s | 8 queries + 8 formulas；200 series；500 points/series |
| Inspect | 5s | 50 series；5,000 points/series；30min |
| dashboard batch | 10s | 24 panels；10 targets/panel；100 series/panel |
| variable query | 5s | 1,000 values |
| infra overview/list | 6s | 4 路内部并发 |

### 11.2 Prometheus 并发与去重

- process 级 semaphore：`OBS_PROM_MAX_CONCURRENCY`，默认 16。
- 单 dashboard batch 内部同一 `(expr, from, to, step)` 只请求一次；结果复用到各 panel，响应 `deduped:true`。
- 相同请求尚未完成时合并 in-flight（singleflight），不返回过期缓存。
- P0 不做 query result 长缓存；P1 可增加仅 dashboard refresh 的 5s 内存微缓存，TTL 可关。Explore 只保留当前 pane 最近一次结果，用于 loading 时展示旧值；请求失败不得用旧值伪装新时间窗。
- 客户端 metrics catalog / label 缓存 5 分钟，key 包含 datasource identity 与 time range；相同 key 的 in-flight Promise 合并，失败立即删除而不是缓存 rejection。
- 搜索缓存按搜索词最多 20 个 LRU；时间范围、datasource 或 refresh 变化时清掉对应缓存并递增 generation，强制挂载组件重新请求。
- 服务端 metadata/catalog 可缓存 60s；inventory 类接口不做跨时间窗伪造缓存。

### 11.3 重试和取消

- 客户端取消：AbortController；服务端 `r.Context()` 继续向下游取消。
- 4xx、取消、权限失败：不重试。
- Prometheus 5xx/网络：默认不自动重试；用户点“重试”后再发一次，避免故障时重试风暴。
- metadata GET 可在服务端重试 1 次（带 100ms jitter）。
- 查询失败保留上次成功结果；错误条显示 HTTP 状态、中文原因、重试按钮和“看 Inspect”。
- 取消不是错误：用户取消后不弹 toast、不写最近运行，只把状态标为 cancelled。旧请求的迟到响应必须通过 request id/generation 丢弃。
- 并行 query 使用 `Promise.allSettled` 语义；一条 400 不取消其他 query，禁用/删除 query 时才取消其对应 subscription。

### 11.4 前端渲染

- ECharts 折线启用 LTTB（现有 `src/ui.tsx` 已采用）。
- 图例/表格 >200 行使用虚拟滚动（仓库已有 `@tanstack/react-virtual`）。
- 面板数据到达顺序不受顺序限制；单个慢面板不阻塞其它面板渲染。
- 骨架屏 >800ms 才出现；短请求不闪。
- dashboard 首屏先请求可见面板；P1 支持滚动后请求离屏面板，但数据结果和全量刷新语义必须保持一致。
- 列表/历史分页使用 cursor 或 offset + total，但前端虚拟化只渲染可见行；搜索输入 debounce，旧搜索结果不能覆盖新搜索词响应。
- Signal Explorer 的 catalog/label 读取必须支持键盘焦点保留、进度 live region 与“已显示 N / 共 M”状态；加载文本和可交互结果不能重叠。

---

## 12. 存储设计

新项目直接采用以下 clean schema，不为原型表、旧字段或旧接口保留兼容层：

```sql
CREATE TABLE IF NOT EXISTS dashboard_docs (
  uid TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  doc_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  updated_ms INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_dashboard_docs_updated
  ON dashboard_docs(updated_ms DESC);

CREATE TABLE IF NOT EXISTS dashboard_versions (
  dashboard_uid TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  doc_json TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (dashboard_uid, version),
  FOREIGN KEY (dashboard_uid) REFERENCES dashboard_docs(uid) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_dashboard_versions_created
  ON dashboard_versions(dashboard_uid, version DESC);

CREATE TABLE IF NOT EXISTS dashboard_stars (
  dashboard_uid TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  PRIMARY KEY (dashboard_uid, user_id),
  FOREIGN KEY (dashboard_uid) REFERENCES dashboard_docs(uid) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_dashboard_stars_user
  ON dashboard_stars(user_id, created_ms DESC);

CREATE TABLE IF NOT EXISTS saved_views (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  query_payload_json TEXT NOT NULL,
  time_settings_json TEXT NOT NULL DEFAULT '{}',
  tags_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  created_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  updated_ms INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_saved_views_source_updated
  ON saved_views(source, updated_ms DESC);

CREATE INDEX IF NOT EXISTS idx_saved_views_owner_updated
  ON saved_views(created_by, updated_ms DESC);

CREATE TABLE IF NOT EXISTS metric_overlays (
  source TEXT NOT NULL,
  metric TEXT NOT NULL,
  description TEXT,
  unit TEXT,
  alias TEXT,
  preferred_visualization TEXT,
  updated_ms INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (source, metric)
);

-- 以下 3 张表在当前代码中已建（store.go:180-225），本规格 §12 原先遗漏，现补入：
CREATE TABLE IF NOT EXISTS dashboard_component_links (
  dashboard_uid TEXT NOT NULL,
  kind TEXT NOT NULL,
  component TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'manual',
  role TEXT NOT NULL DEFAULT 'related',
  created_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (dashboard_uid, kind, component)
);
CREATE INDEX IF NOT EXISTS idx_dashboard_component_links_component
  ON dashboard_component_links(kind, component);

CREATE TABLE IF NOT EXISTS component_dashboard_defaults (
  kind TEXT NOT NULL,
  component TEXT NOT NULL,
  dashboard_uid TEXT NOT NULL,
  set_ms INTEGER NOT NULL,
  set_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (kind, component)
);

CREATE TABLE IF NOT EXISTS saved_view_stars (
  saved_view_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  PRIMARY KEY (saved_view_id, user_id),
  FOREIGN KEY (saved_view_id) REFERENCES saved_views(id) ON DELETE CASCADE
);
```

说明：

- `doc_json` 是完整 `DashboardDoc`；title/tags/updated 是列表冗余列，单事务内同步。
- PUT 在一个事务里做 `WHERE uid=? AND version=?`，影响 0 行返回 409。
- 每次成功保存写一条 `dashboard_versions`，支持 Grafana 风格的版本查看与恢复；恢复操作本身生成新版本，不改历史行。
- `dashboard_stars` 只保存个人收藏关系，不污染 Dashboard 文档；列表的 starred 过滤在此表 join。
- `saved_views` 是 query 级保存视图，不是 dashboard；visibility 与权限在后端校验，PUT 使用 version 乐观锁。
- `metric_overlays` 没有分析库副本，因为指标不落平台库。
- 开发库 schema 可以直接重建；不读取、不转换、不维护旧 `dashboards` 表。
- **实现偏差**：`server/internal/control/store.go:137` 目前仍会 `CREATE TABLE IF NOT EXISTS dashboards (...)`（含一段无引用的旧注释 `// ---------- dashboards ----------`），无任何读写；虽不影响功能，但违反本节 clean schema 约定，已列入 §19 待清理项。

---

## 13. 前端与后端落点

### 13.1 前端

```text
src/pages/
  metrics-explorer.tsx                 # /metrics Summary / Details / Inspect
  explore.tsx                          # Grafana 式 /explore 工作台
  dashboards.tsx                       # Dashboard Browse / Manage
  dashboard.tsx                        # Dashboard view / edit
  infra-detail.tsx                     # 主机 / 数据库 / 中间件
  containers.tsx                       # 容器
src/lib/
  promQuery.ts                         # Builder ↔ PromQL；只是 UI 变换
  resourceCache.ts                     # 5min cache / in-flight / LRU
src/components/explore/
  SignalExplorer.tsx
  PromQueryRow.tsx
  QuickFilters.tsx
  ExploreResult.tsx
  QueryInspector.tsx
  HistoryPanel.tsx
  SavedViewsPanel.tsx
  types.ts
src/components/dashboards/
  PanelRenderer.tsx
  DashboardGrid.tsx
  PanelEditor.tsx
  PanelTimeRangeDrawer.tsx
  DashboardVariableBar.tsx
  DashboardSettingsDrawer.tsx
  SaveDashboardDrawer.tsx
  DashboardImportModal.tsx          # 实际新增（规格未列）
  VersionHistory.tsx
  InspectDrawer.tsx
  fieldConfig.ts
  layout.ts
  model.ts
  labels.ts                         # 实际新增（规格未列）
  timeRange.ts
  useDashboardData.ts
  docDiff.ts
  download.ts                       # 实际新增（规格未列）
src/components/infra/
  componentApi.ts
  format.ts                         # 实际新增（规格未列）
  infraApi.ts                       # 实际新增（规格未列）
  RelatedDashboards.tsx
  useInfra.ts
src/data/
  dashboardsApi.ts
  metricPromApi.ts
src/styles-{explore,metrics,dashboard-studio,dashboards,infra-components}.css
```

> 说明：以上清单已按 2026-12-22 工作树补齐；除标注“实际新增”的文件外，其余均存在。

约束：

- 不引入 antd、`@signozhq/ui`、uPlot、Grafana Scenes。
- 图表沿用 ECharts；UI 原语沿用 `@obs/ui` / Radix / Tailwind token。
- 指标和 dashboard 页面使用 dense；空态/详情可用 cozy。
- 所有数字、图例、阈值与字段格式化都经共享纯函数，测试可手算。

### 13.2 后端

```text
server/internal/metricquery/
  types.go          # Grafana PromQuery / DataQueryRequest subset
  plan.go           # budget / effective step / Normalize
  expression.go     # __expr__ math parser + dependency topological order
  *_test.go
server/internal/metrics/
  source.go         # Source / Series / Query
  prometheus.go     # Prometheus protocol + metadata
  guarded.go        # process concurrency + in-flight coalescing + 60s metadata cache
server/internal/dashboard/
  importer.go       # Grafana classic JSON validation / migration / export
  query.go          # server-side PromQL variable interpolation
  *_test.go
server/internal/control/
  dashboards.go
  dashboards_extended.go
  saved_views.go
  metric_overlays.go
server/internal/api/
  dashboards.go
  dashboard_extras.go
  saved_views.go
  dashboard_query_api.go
  metric_extras_api.go
  metric_targets_api.go
  metric_source_cache.go
  infra_components_api.go
  permissions.go
server/internal/infra/components/
  registry.go
  executor.go
  *_test.go
```

---

## 14. 分阶段实施

### P0：统一协议与查询内核

- `server/internal/metricquery`：Grafana `PromQuery` / DataQueryRequest 子集、effective step/budget、`__expr__ math` 解析与依赖拓扑、Normalize。
- Prometheus capability 探测；catalog 服务端 search/sort/pagination、60s 元数据缓存、进程并发与 in-flight 合并。
- `metric_overlays` 表与 API，并在 metadata + catalog Summary 生效。
- OpenAPI、权限矩阵、审计与 contract test（当前 `api/openapi.yaml` 为 168 paths / 216 operations，不再写死“115 端点”）。

出口标准：

- 同一个 target 形状贯穿 `/api/v1/query`、Explore、Dashboard 与 Saved Views；Builder 不引入第二协议。
- 400、取消、超时、空结果、截断、公式缺失/循环、partial failure 都有独立测试。

### P1：指标中心

- `/metrics`：Summary 列表/详情与 Inspect；Quick Filters、指标引用与 Save View。
- `/explore`：Grafana 式 Content Outline、query rows、builder/raw/formula、左右分屏、Signal Explorer。
- Saved Views 服务端 CRUD/权限；Rich History、Query Inspector、运行/取消、每查询独立状态。
- catalog/label 5 分钟缓存、in-flight 合并、搜索 LRU；旧响应按 generation/request id 丢弃。
- 所有查询状态使用 canonical URL；不解析旧平台参数。

出口标准：

- 数字可手算；无 stats 时显示 `—`；所有点击结果可 URL 复现。
- 取消 1 次请求不会错误重试；保留上次成功结果。

### P2：仪表盘 MVP

- `dashboard_docs` + CRUD + 权限/审计。
- Browse：服务端搜索、tag/star/datasource/panel type/created-by 过滤、排序、最近访问、批量操作。
- 查看、导入/导出、variables/time、batch query、版本历史只读查看。
- P0 面板：timeseries、stat、table、text、row。
- 完整 fieldConfig defaults/overrides、thresholds、mappings、unit、noValue、data links、panel menu、Panel Inspect。

出口标准：

- 示例 Grafana JSON 可导入、渲染、导出，关键字段往返一致。
- 一个面板失败不影响其它面板。
- ops 不能导入；dev 只读；路径级权限测试通过。

### P3：仪表盘编辑

- 24 列网格、空位扩张、row 归属/折叠、键盘移动/缩放。
- 三栏实时 Panel Editor、Query options、Discard panel changes；关闭后变更留在 Dashboard 工作副本。
- Dashboard 与 Panel Editor 统一 50 步 Undo/Redo；不复制 Grafana panel edit 内无 undo 的 TODO 缺口。
- dirty diff、本地草稿、Save Drawer Details/Changes、saveTimeRange/Variables/Refresh、409、版本比较/恢复。
- 响应式重排与快捷键；菜单 action id 去重。

出口标准：

- 刷新、退出、冲突、删除、重排、缩放均无数据丢失。
- 1440 / 1100 / 390 宽度 screenshot + 行为断言通过。

### P4：组件化基础设施

- `ComponentSpec` registry、overview/list/series API。
- 固定四个入口 `/hosts`、`/containers`、`/databases`、`/middleware`，数据库与中间件在页内切组件。
- host/container/postgres/mysql/redis/kafka 首期。

出口标准：

- KPI 与实例行对账误差 <1e-6。
- 缺值一律 `—`；503/502/404 文案准确。
- Dashboard 关联组件自动出现在对应页面，返回时保留 `win` 和组件筛选。

### P5：高级能力

- gauge/bargauge/piechart/barchart/histogram/heatmap。
- transformations 白名单。
- AdHocVariable（含 enableGroupBy）、datasource variables、compare、repeat（限静态数）。
- 分享链接、embed、annotations（评估后再定）。
- 仅在团队内容量证明需要时增加文件夹层级；不与 P2 的 tag/star/search 同时消耗复杂度。

---

## 15. 验收清单（2026-12-23 最终复核）

> 标记规则：`[x]` = 已在当前代码中确认实现，并有对应代码路径或回归测试；`[ ]` = 部分完成、未实现或未验证。
> 复核结果：**47 / 47 项全部通过**；实际门禁输出见 §15.5。

### 15.1 查询内核

- [x] Builder 默认：counter `sum(rate(metric[5m]))`；gauge `avg(metric)`；histogram `histogram_quantile(0.9, sum by (le) (rate(metric_bucket[5m])))`。
- [x] Builder / Code 共用同一 `expr`；matcher 写入、Quick Filters 反向排除、指标 datalist、类型感知聚合约束均有回归（`PromQueryRow.tsx`、`lib/promQuery.ts`、`ui-metrics-dashboard-studio.mjs`）。
- [x] 未知 metric type 不自动按 counter；显示 U1 警告（`promQuery.ts`、`PromQueryRow.tsx`）。
- [x] `__expr__ math` 以 `$refId` 引用；支持函数/一元/比较/逻辑/幂/模，依赖拓扑、循环、缺失 ref 返回明确 400（`expression.go`、`plan_test.go`）。
- [x] effective step 同时考虑 span、minInterval、maxDataPoints；`step` 与 `ParseDurationMs` 统一按毫秒口径（`plan.go`、`dashboardEffectiveStep`）。
- [x] 超过 series/point/expression/panel 上限时显式 `truncated/400`，不静默丢；未实现的兼容字段 `rangeAndInstant/format/exemplar/hinting` 显式 400 拒绝。

### 15.2 `/metrics` 与 `/explore`

- [x] `/metrics` Summary / Details / Inspect 刷新、后退、深链都可恢复（含 `from/to/it/ib/is/iby/matchers` 与 popstate）；Inspect 30min 边界、50 series 截断、5000 点截断、PromQL 400、取消竞态测试通过（Go + UI）。
- [x] stats 不可用时列显示 `—` + 原因；`stats.supported=true` 显示真实 samples/series/last received（双分支单测）；treemap 不展示假数据。
- [x] 指标详情 overlay 的保存/删除后立即失效缓存并反映到页面。
- [x] 属性下钻到 `/explore` 自动生成 filter/by；属性支持 `value_count`、搜索/展开与只读基数观察。
- [x] Quick Filters 覆盖 selected/related/all、`IN/NOT IN`、仅此项、全选、清除 managed 操作符、搜索/加载更多、刷新 stale exclusion、重复 key 禁用。
- [x] `/explore` 支持 Content Outline、builder/code、多 query、`__expr__ math`、Run All 跨 pane 单 target batch、Cancel all、左右分屏与独立错误隔离。
- [x] 新运行取消旧订阅；旧响应晚到不覆盖新结果；失败刷新保留上次成功图表并标记；取消不提示错误、不写历史。
- [x] Signal Explorer 服务端搜索、滚动哨兵分批加载、标签展开、最近/收藏、搜索词 URL、5 分钟缓存/in-flight 合并/LRU、失败不缓存。
- [x] Rich History 支持搜索/时间过滤/收藏/删除/评论/复制链接/重新运行，收藏项不受 14 天清理；可保存为 Saved View。
- [x] Saved Views 支持新建/更新/另存/删除/mine+shared/URL `?view=` 直达/复制链接/version 409；权限错误不泄露名称。
- [x] Query Inspector 的 Data / Query / Stats / JSON / Error 五个页签数据一致；P0/P1 字段与 URL 状态已回归。
- [x] Explore 工具栏有独立 Time picker、数据源选择器结构（Mixed 占位）、Query tabs（新建/重命名/切换/关闭，URL canonical）。
- [x] Builder 指标 datalist 由 catalog 填充；聚合选项按 metric type 约束（gauge/counter/histogram/summary）。
- [x] 不存在的旧参数和旧路径直接报错或清理，不保留兼容解析分支。

### 15.3 仪表盘

- [x] §16 示例 JSON 导入后报告 `warnings:[]`，渲染 2 面板 + 1 行，导出 key 字段往返一致（ImportReport 为 applied/warnings/blocked/components）。
- [x] `__inputs` + `${DS_PROMETHEUS}` 导入后无 `${`。
- [x] 非法 JSON、缺 title、tags 非数组、超长 tag、越界 gridPos、V2 resource、schema>42 均有指定错误；非法 gridPos 记录 blocked 并保留后续面板。
- [x] 未知插件渲染错误占位，导出仍保留原 type/options。
- [x] 白名单 transformation 真实执行（organize/renameByRegex/filterFieldsByName/merge/calculateField）；未知 transformation 阻塞该面板原数据并保留配置。
- [x] Browse 搜索与 tag/star/datasource/panel type/created-by 过滤由服务端执行；facets 由服务端全量聚合；最近访问可清空；虚拟滚动正常。
- [x] fieldConfig 覆盖 defaults/overrides、mapping 先于 unit、decimal/noValue、absolute/percentage threshold、`__data.fields.*`、table data links 可点击且不截断、危险协议拒绝。
- [x] 变量支持 URL 多值/All/defaultToAll/allValue、text/value 分离、refresh 0/1/2 三策略（测试覆盖 0/1/2 请求次数）、依赖顺序与依赖图、循环/未知变量与 usage 检查。
- [x] 面板时移/Compare 与绝对时间边界行为正确；`timeFrom` 可早于父窗口；已移除未生效的 `zoomBehavior` 配置，`colorMode` 已生效。
- [x] Panel Editor 实时更新工作副本；退出保留修改；Discard 恢复快照；Query Options 侧栏、splitter 持久化、stacked/compact 真实布局、只读 Alert 卡。
- [x] Undo/Redo 同时覆盖 Dashboard 与 Panel Editor 内修改；动作描述可读，50 步。
- [x] Save Drawer Details/Changes 可切换；JSON diff 忽略渲染字段；saveTimeRange/Variables/Refresh 开关不写回未选择字段。
- [x] 保存冲突返回结构化 `code=version-mismatch` 并提供重新加载/覆盖/另存副本；放弃/恢复草稿与键盘移动缩放可用。
- [x] 保存生成不可变版本；版本列表、查看、比较和恢复生成新版本的行为正确。
- [x] Panel Inspect 包含 Data/Stats/Query/Metadata/Errors&Notices/JSON/Help，原始数据与 fieldConfig 后数据可区分。
- [x] Panel 菜单 action id 唯一，含粘贴(p v)/复制样式/粘贴样式/Help，支持 roving focus；快捷键在输入框外生效、输入框内不误触。
- [x] Dashboard/panel links 渲染（变量插值/targetBlank/safe URL/dashboards 类型）并可编辑；auto refresh 按 doc.refresh 周期查询，隐藏页暂停；Table 排序/分页/列 overrides；P1 面板 reduce/histogram/heatmap 真实语义。
- [x] 390px 单列重排无横向溢出、无重叠，编辑按钮禁用且有 tooltip。

### 15.4 权限/安全/审计

- [x] 角色矩阵与 UI 禁用 tooltip 一致。
- [x] service token 不能创建/更新/导入 dashboard 或写 metric overlay。
- [x] Service token 默认不能写 Saved View；普通 dev 只能写自己的 view，share 需显式权限。
- [x] data link 拒绝 `javascript:` / `data:` / `vbscript:` / `file:`。
- [x] `/platform/access` 出现 dashboard/import/update/star/version restore、saved view 与 metric overlay 审计。

### 15.5 工程门禁（2026-12-23 实跑）

- [x] `go build ./...` — 通过。
- [x] `go test ./server/...` — 全部包通过（含新增 Inspect/Stats/facets/409/import/expression/step 回归）。
- [x] `npx tsc --noEmit` — 通过。
- [x] `api-contract.py` — 213 路由双向零差集，115/115 实测通过；OpenAPI nested pointer ref 0、缺 response description 0、DashboardDoc properties 已补；`ui-metrics-dashboard-studio.mjs` 87/87 通过（mock Prom 独立实例）；`fieldconfig-selftest.mjs` 5 类 transformation 单测、`frontend-selftests.mjs` 7 套（B1/B2/C4/C5/C9/D13）通过；`dialect-check.py` 32/32、`e2e-llm.py` 42/42 通过（Doris 双跑需外部 Doris 集群，未在本机执行）；`git diff --check` 通过。

## 16. 最小 Grafana JSON 验证样件

```json
{
  "title": "API 概览（示例）",
  "uid": "api-overview-demo",
  "schemaVersion": 42,
  "editable": true,
  "time": { "from": "now-6h", "to": "now" },
  "refresh": "1m",
  "templating": {
    "list": [
      {
        "type": "query",
        "name": "service",
        "label": "服务",
        "query": "label_values(up, job)",
        "includeAll": true,
        "multi": true,
        "sort": 1,
        "hide": 0,
        "refresh": 1
      }
    ]
  },
  "panels": [
    {
      "id": 1,
      "type": "row",
      "title": "服务",
      "collapsed": false,
      "gridPos": { "x": 0, "y": 0, "w": 24, "h": 1 },
      "panels": []
    },
    {
      "id": 2,
      "type": "timeseries",
      "title": "请求速率",
      "datasource": { "type": "prometheus", "uid": "${DS_PROMETHEUS}" },
      "gridPos": { "x": 0, "y": 1, "w": 16, "h": 8 },
      "targets": [
        {
          "refId": "A",
          "expr": "sum(rate(http_requests_total{job=~\"$service\"}[5m]))",
          "legendFormat": "{{job}}"
        }
      ],
      "fieldConfig": {
        "defaults": {
          "unit": "reqps",
          "min": 0,
          "thresholds": {
            "mode": "absolute",
            "steps": [{ "color": "green", "value": null }]
          }
        },
        "overrides": []
      },
      "options": {
        "legend": {
          "displayMode": "list",
          "placement": "bottom",
          "calcs": ["lastNotNull", "max"]
        },
        "tooltip": { "mode": "multi", "sort": "desc" }
      }
    },
    {
      "id": 3,
      "type": "stat",
      "title": "在线实例",
      "gridPos": { "x": 16, "y": 1, "w": 8, "h": 8 },
      "targets": [{ "refId": "A", "expr": "sum(up)" }],
      "fieldConfig": {
        "defaults": {
          "unit": "none",
          "thresholds": {
            "mode": "absolute",
            "steps": [
              { "color": "red", "value": null },
              { "color": "green", "value": 1 }
            ]
          }
        },
        "overrides": []
      },
      "options": {
        "colorMode": "value",
        "graphMode": "area",
        "textMode": "auto",
        "justifyMode": "auto",
        "orientation": "auto",
        "reduceOptions": { "calcs": ["lastNotNull"], "fields": "", "values": false }
      }
    }
  ]
}
```

验收时用固定 fixture Prometheus 响应，保证图表可见、数字可手算、导出快照稳定。

---

## 17. 明确不做

- 不保留 obs-platform 原型阶段的旧路由、旧表、旧 API、旧 URL 参数和双格式解析。
- 不承诺 Grafana 第三方插件商店、插件加载、库面板、组合仪表盘 Composer、playlist、public dashboard。
- 不支持 Grafana V2 K8s Dashboard 资源；只提示用户导出经典 JSON。
- 第一阶段不做注释层、snapshot、sharing/embed、full-screen TV playlist。
- `/explore` 第一阶段只做 metrics；Grafana 的 logs/trace flame graph、node graph、live tail、correlation editor 不在本轮伪装为已支持。
- 不复制 SigNoz Volume Control 的采集端缩减规则；本平台只提供只读基数观察。
- 不把 Grafana Rows/Tabs/AutoGrid 作为 V1 交换协议；P5 若引入内部 layout extension，只放 `x_obs`，不得污染标准导出字段。
- 不把告警生命周期搬进本平台；仪表盘只负责跳转/预填现有告警入口。
- 不做 Grafana 13 的 AI 查询协同编辑（`QueryEditor` coauthoring 契约/决策/差异）以及面板搜索/每行面板数变量（`PANEL_SEARCH_VAR`、`PANELS_PER_ROW_VAR`），见 §25.19.4/§25.19.7 确认 32。
- 不将平台 `namespace` 隐式注入 PromQL；有明确标签映射后再作为一等能力设计。
- 不声称支持 Prometheus 不存在的 stats；能力不支持时保持 `—`。

---

## 18. 上游源码证据索引

> 源码根目录：SigNoz 为与本仓库同级的 `../signoz-0.156.0/`，Grafana 为 `../grafana-13.4.0/`（2026-12-22 复核时已核对全部引用路径存在）。下表路径均相对于各自源码根目录；行号为 2026-12-22 复核时的位置。

### 18.1 SigNoz `v0.156.0`

| 主题 | 文件与关键行 |
| --- | --- |
| Summary 状态与 URL | `frontend/src/container/MetricsExplorer/Summary/Summary.tsx:59-333` |
| Metrics 表/排序/分页 | `frontend/src/container/MetricsExplorer/Summary/MetricsTable.tsx:14-136`；`Summary/usePageSize.ts:12-42` |
| Treemap | `frontend/src/container/MetricsExplorer/Summary/MetricsTreemap.tsx:30-230` |
| Explorer 多单位和取消 | `frontend/src/container/MetricsExplorer/Explorer/Explorer.tsx:46-377` |
| Explorer 查询结果 | `frontend/src/container/MetricsExplorer/Explorer/TimeSeries.tsx:67-359` |
| Inspect 状态机 | `frontend/src/container/MetricsExplorer/Inspect/Inspect.tsx:34-273` |
| Inspect 两阶段计算 | `frontend/src/container/MetricsExplorer/Inspect/useInspectMetrics.ts:88-300` |
| 类型感知默认查询 | `frontend/src/container/MetricsExplorer/MetricDetails/utils.tsx:85-196` |
| 元数据/更新约束 | `frontend/src/container/MetricsExplorer/MetricDetails/Metadata.tsx:128-267` |
| 属性与引用 | `frontend/src/container/MetricsExplorer/MetricDetails/AllAttributes.tsx:65-123,147-352` |
| Volume Control 边界 | `frontend/src/container/MetricsExplorer/VolumeControl/ruleUtils.ts`；`VolumeControl/components/VolumeControlConfigDrawer/ImpactPanel/ImpactPanel.tsx` |
| Query 操作与限制 | `frontend/src/hooks/queryBuilder/useQueryBuilderOperations.ts:171-368` |
| 指标操作符矩阵 | `frontend/src/constants/queryBuilderOperators.ts:412-625` |
| QueryBuilder 上限 | `frontend/src/constants/queryBuilder.ts:47-84,261-316` |
| 公式/函数 | `frontend/src/container/QueryBuilder/components/Formula/Formula.tsx:26-203` |
| Quick Filters | `frontend/src/components/QuickFilters/QuickFilters.tsx:113-171`；`FilterRenderers/Checkbox/v2/itemRules.ts:39-163`；`v2/useSectionedValues.ts:62`；`v2/useStaleRelatedExclusions.ts:11` |
| Saved Views | `frontend/src/container/SavedViews/{SavedViewsPanel,SavedViewsHeader,SaveViewModal,SavedViewsRestore}.tsx`；`hooks/{useSaveNewView,useSavedViewActions}.ts` |
| uPlot 图例/缩放/阈值 | `frontend/src/lib/uPlotLib/getUplotChartOptions.ts:186-260,673-764` |

### 18.2 Grafana `v13.4.0`

| 主题 | 文件与关键行 |
| --- | --- |
| Explore 主流程 / 分屏 / Outline | `public/app/features/explore/Explore.tsx:147-842`；`ExploreToolbar.tsx:83-330`；`ExplorePaneContainer.tsx:72` |
| 运行/取消/缓存/事务 | `public/app/features/explore/state/query.ts:276-291,531-725,1080-1095` |
| Query rows / 操作 | `public/app/features/explore/QueryRows.tsx:42`；`SecondaryActions.tsx:39` |
| Signal Explorer | `public/app/features/explore/SignalExplorer/SignalExplorer.tsx:66-302` |
| 指标目录缓存 / 搜索 | `public/app/features/explore/SignalExplorer/data/metricResourceClient.ts:35-283` |
| 指标列表无障碍/分批 | `public/app/features/explore/SignalExplorer/MetricsList.tsx:74-358` |
| Query history / Recent | `public/app/features/explore/RichHistory/RichHistoryQueriesTab.tsx:119-335`；`RecentQueries/useRecentQueriesData.ts:48-188` |
| Query Inspector | `public/app/features/explore/ExploreQueryInspector.tsx:35-121`；`inspector/{QueryInspector,InspectDataTab,InspectStatsTab,InspectErrorTab}.tsx` |
| 面板编辑常量 | `public/app/features/dashboard-scene/panel-edit/PanelEditNext/constants.ts:37-50,124-128` |
| 面板编辑布局 / splitter | `public/app/features/dashboard-scene/panel-edit/PanelEditNext/hooks.ts:29-220`；`PanelEditorRendererNext.tsx:17`；`VizAndDataPaneNext.tsx:18` |
| 面板编辑生命周期 | `public/app/features/dashboard-scene/panel-edit/PanelEditor.tsx:160-560` |
| Query options / editor | `QueryEditor/Header/QueryOptionsBar.tsx:31-177`；`QueryEditor/QueryEditorContent.tsx:18-81` |
| Browse / Manage | `public/app/features/browse-dashboards/BrowseDashboardsPage.tsx`；`components/{SearchView,BrowseFilters,RecentlyViewedDashboards}.tsx` |
| URL 状态 | `public/app/features/dashboard-scene/scene/DashboardSceneUrlSync.ts:18-300` |
| 脏状态/未保存 | `public/app/features/dashboard-scene/scene/DashboardScene.tsx:576-625,1370-1496`；`saving/DashboardPrompt.tsx` |
| 24 列网格 / 行 | `public/app/core/constants.ts:3-10`；`scene/layout-default/DefaultGridLayoutManager.tsx:549-608`；`DashboardGridItem.tsx:46-281` |
| 新面板落位 | `public/app/features/dashboard-scene/scene/layout-default/findSpaceForNewPanel.ts:16-132` |
| 面板菜单/快捷键 | `public/app/features/dashboard-scene/scene/PanelMenuBehavior.tsx:60-729`；`scene/keyboardShortcuts.ts:42-430` |
| Table 排序/分页 | `public/app/plugins/panel/table/TablePanel.tsx:169-234` |
| Transformations 全量 | `public/app/features/transformers/standardTransformers.tsx` 与 `public/app/features/transformers/` 目录 |
| Dashboard links | `public/app/features/dashboard-scene/scene/DashboardLinkRenderer.tsx`、`DashboardLinksControls.tsx` |
| 变量系统 / 依赖 | `public/app/features/variables/utils.ts:15-246`；`dashboard-scene/scene/VariableControls.tsx:42-265`；`dashboard-scene/variables/utils.ts:16-241` |
| 字段 display/config | `packages/grafana-data/src/field/displayProcessor.ts:44-224`；`fieldOverrides.ts:86-360`；`fieldDisplay.ts:122-260` |
| 阈值/颜色 / data links | `packages/grafana-data/src/field/thresholds.ts:8-40`；`fieldColor.ts:198-420,547-600`；`public/app/features/panel/panellinks/link_srv.ts:28-360`；`packages/grafana-data/src/utils/dataLinks.ts:13-156` |
| 导入校验/输入映射 | `public/app/features/manage-dashboards/import/utils/validation.ts:8-29`；`public/app/features/manage-dashboards/import/utils/inputs.ts:37-193,360-512,672-1077` |
| 迁移 | `public/app/features/dashboard/state/DashboardMigrator.ts:85-151,212-330,544-719,885-903` |
| 保存抽屉 / diff / errors | `saving/{SaveDashboardDrawer,SaveDashboardForm,useSaveDashboard,getDashboardChanges,saveErrors}.ts(x)`；`public/app/features/dashboard/components/SaveDashboard/SaveDashboardDiff.tsx` |
| 版本历史 / restore | `dashboard-scene/settings/version-history/{VersionHistoryTable,VersionHistoryComparison,VersionHistoryButtons}.tsx` |
| 面板 Inspect / JSON | `dashboard-scene/inspect/{PanelInspectDrawer,InspectDataTab,InspectJsonTab,InspectStatsTab}.tsx` |
| 加载/版本 | `public/app/features/dashboard-scene/pages/DashboardScenePageStateManager.ts:118-191,1413-1485` |
| 页面状态 | `public/app/features/dashboard-scene/scene/types/dashboard.ts:25-108` |
| 仪表盘 schema | `packages/grafana-schema/src/raw/dashboard/x/types.gen.ts:872-1030,1216-1391` |

### 18.3 本仓库基线（2026-12-22 复核更新）

| 主题 | 文件 |
| --- | --- |
| 指标页 | `src/pages/metrics-explorer.tsx`、`src/data/metricPromApi.ts`、`src/data/metrics.ts`、`src/lib/promQuery.ts` |
| ECharts | `src/ui.tsx:456-527` |
| Explore / 历史 / Saved Views | `src/pages/explore.tsx`、`src/components/explore/*`、`src/lib/resourceCache.ts` |
| 仪表盘 | `src/pages/dashboards.tsx`、`src/pages/dashboard.tsx`、`src/components/dashboards/*`、`src/data/dashboardsApi.ts` |
| 指标后端 | `server/internal/metricquery/*.go`、`server/internal/metrics/{source,prometheus,guarded,catalog}.go`、`server/internal/api/{metric_targets_api,metric_extras_api,metric_source_cache}.go` |
| 仪表盘后端 | `server/internal/dashboard/{importer,query}.go`、`server/internal/api/{dashboards,dashboard_extras,dashboard_query_api,saved_views}.go`、`server/internal/control/{dashboards,dashboards_extended,saved_views,metric_overlays}.go` |
| 基础设施 | `server/internal/infra/components/{registry,executor}.go`、`server/internal/api/infra_components_api.go`、`src/pages/infra-detail.tsx`、`src/pages/containers.tsx`、`src/components/infra/*` |
| 权限/审计 | `server/internal/api/permissions.go`、`server/internal/api/api.go:250-430`、`server/internal/api/handlers.go:89-`（meta.permissions）、`src/pages/access.tsx` |
| Control schema | `server/internal/control/store.go` |
| 产品规范 | `docs/product/{ia,design-system,interaction-design,known-issues}.md` |

---

## 19. 当前实现状态（2026-12-22 源码级复核）

复核方法（2026-12-22 静态复核；2026-12-23 已实跑）：逐个阅读当前工作树里与指标/Explore/仪表盘/基础设施相关的 **前后端实现文件**，并与同级源码 `../signoz-0.156.0`、`../grafana-13.4.0` 对照（§18 的行号均可对上）。2026-12-23 已在本机完整执行 Go build/test、`npx tsc --noEmit`、OpenAPI/API contract、UI、LLM 回归与 10 轮 review loop（见 §15.5、§23.4、§25.24）。

**结论（2026-12-23 最终）：主体骨架、协议层与全部 P0/P1/P2 差距均已闭环。** §15 的 47 项验收全部通过；Go/TS、API contract、OpenAPI 校验与 UI 回归均已实跑。

> 本章是概览；逐能力状态见 **§20**，每项差距的闭环定义见 **§21**，最终闭环记录见 **§19.8**，上游源码行为见 **§22**，测试覆盖见 **§23**，常量/术语见 **§24**。

### 19.1 状态总览（2026-12-23 最终）

| 模块 | 状态 | 最终结果 |
| --- | --- | --- |
| 统一查询内核 | ✅ 已完成 | math 函数/比较/逻辑/幂/模/一元、step 统一 ms、未实现兼容字段显式拒绝、边界与单测通过 |
| `/metrics` Summary / Details / Inspect | ✅ 已完成 | 单位筛选、默认排序说明、Highlights 能力双分支、属性 `value_count`/基数观察、Inspect URL 全量恢复与多标签聚合、Inspect Go/UI 回归 |
| `/explore` 工作台 | ✅ 已完成 | Builder datalist/类型感知、Quick Filters 全语义、Signal Explorer URL/最近/收藏/哨兵、Query tabs/Mixed 结构、Saved View 深链/复制、History→View、跨 pane 单 batch、Time picker、失败保留上次结果 |
| 仪表盘 Browse / View / Edit | ✅ 已完成 | 服务端 facets、auto refresh、Dashboard/Panel links + 编辑、Table 排序分页/列 overrides、变量 refresh 0/1/2、URL 清理、结构化保存错误 + 恢复、Panel Editor Query Options/持久化/Alert/stacked、菜单样式/粘贴/Help/roving focus |
| 面板/fieldConfig/transformations | ✅ 已完成 | P1 面板 reduce/histogram/heatmap 真实语义、transformations 真实执行、data links `__data.fields.*` + table 点击、Grid 12×8/高度 20/timeFrom 不裁剪 |
| Grafana JSON 导入导出 | ✅ 已完成 | gridPos 非法保留后续面板、组件推断收口 registry、ImportReport/导出往返、OpenAPI 与契约校验 |
| 权限/审计 | ✅ 已完成 | 9 action 矩阵、service token 只读、ownership/share、审计全动作 |
| 存储/API/工程卫生 | ✅ 已完成 | 删除旧 dashboards 表与 MetricFormula、docDiff 忽略渲染字段、补过滤/facets/409 测试、check.sh 映射 + manual-only 文档、api-contract 115/115 |

### 19.2 确认已完成（可直接复用）

- 查询协议：`server/internal/metricquery/{types,plan,expression}.go` 的 `PromQuery`/`QueryRequest`/预算/step/`__expr__ math` 校验与求值。
- 服务端查询：`server/internal/api/metric_targets_api.go`（15s，8+8 上限、表达式拓扑、4 并发、去重、per-target 错误）、`server/internal/api/dashboard_query_api.go`（10s，24 panels、Compare 双窗、__compare 序列、去重、4 并发、per-panel 错误）、`server/internal/api/metric_extras_api.go`（overlay/stats/references/inspect，30min/50 series/5000 点）。
- 指标目录：`server/internal/metrics/catalog.go` 服务端 search/type/unit/sort/order/limit/offset + capabilities + units + LabelValuesLimit=50 + `MetricLabel.ValueCount`；`server/internal/metrics/guarded.go` 16 并发/in-flight 合并/60s 元数据缓存；`server/internal/metrics/prometheus.go`。
- 权限与审计：`server/internal/api/permissions.go`、`api/handlers.go:handleMeta`、`auditDashboard` 全动作。
- 导入迁移：`server/internal/dashboard/importer.go` 的 `__inputs/__elements/__requires` 清理、V2 拒绝、`singlestat/graph/table-old`、`hideFrom`、transformation 白名单登记、未知面板保留、`x_obs` 往返、`dryRun/onConflict`。
- 基础设施：`server/internal/infra/components/registry.go`（6 组件 + `Validate()`）、`executor.go`（4 路/6s）、`server/internal/api/infra_components_api.go`、`src/pages/infra-detail.tsx`、`components/infra/*`。
- 前端骨架：`src/pages/{explore,metrics-explorer,dashboards,dashboard}.tsx` + `components/{explore,dashboards}/*` 全部文件就位；`ResourceCache` 5min/in-flight/LRU/失败淘汰；`storage` 表与 API 路由与 §9 对齐。

### 19.3 原审计快照（2026-12-22；以下条目均已按 §21/§19.8 闭环）

> 说明：本节保留 2026-12-22 源码审计时的差距记录，便于追溯；当前代码状态以 §19.1/§19.8/§20/§21 与回归结果为准，下列“现状/差距”不再代表当前实现。

#### A. 指标中心 `/metrics`

| 编号 | 现状与证据 | 与规格/上游差距 | 影响 |
| --- | --- | --- | --- |
| A1 | `metrics-explorer.tsx:643-661` 详情 Highlights 固定渲染 `'—'`，不看 `stats.supported` | 规格 §6.1/§6.2 要求 capability 为真时展示真实 samples/timeseries/last received；上游 SigNoz `MetricDetails/MetricDetails.tsx:137-213` 按能力展示 | 换支持 stats 的数据源时数字仍为空，属明确 bug |
| A2 | `metrics-explorer.tsx:86-90` 默认 `sort=name`；`server/internal/metrics/catalog.go:180-185` 将 `samples/series` 排序强制降级为 name | 规格 §6.1 默认按 `samples desc`；Prometheus 无 stats 时应在 UI 明示可用排序而非静默改默认；上游 SigNoz `Summary/MetricsTable.tsx:14-136` | 期望排序与实际不一致 |
| A3 | `CatalogPageRequest`（`catalog.go:60-68`）只有 q/type/sort/order/limit/offset；前端工具栏只有类型筛选 | 规格 §4.1/§6.1 列“搜索/类型/单位/排序/分页” | 缺单位维度筛选 |
| A4 | `metrics-explorer.tsx:794-805, 879-900` Inspect 的 `draft/applied/range` 初始化为固定默认，仅 `matchers` 从 URL 读取；但 `runInspect` 会把 `from/to/it/ib/is/iby` 写入 URL | 规格 §15.2 “Summary/Details/Inspect 刷新、后退、深链都可恢复” | 刷新/分享 Inspect 链接丢失时间与聚合语义 |
| A5 | 仓库无 Inspect 的 `_test.go`；`ui-metrics-dashboard-studio.mjs:239` 仅断言首屏 Applied/等价 PromQL | 规格 §15.2 要求 30min 边界、50 series 截断、缺值断线、取消竞态测试；上游 SigNoz `Inspect/Inspect.tsx:112-130` 专门处理取消上升沿竞态 | 回归无自动化保护 |
| A6 | 属性列表固定只展示前 50 个值（`label.values.slice(0,8)` + `catalog.go LabelValuesLimit=50`），仅文案提示“50+” | 规格 §6.2 `valueCount>250 时默认最多 100`；上游 SigNoz `AllAttributes.tsx:65-123,147-352` 有高阶过滤与 limit | 高基数标签下属性浏览不可用；Volume Control 的“基数只读观察”也无独立视图 |

#### B. `/explore`

| 编号 | 现状与证据 | 与规格/上游差距 | 影响 |
| --- | --- | --- | --- |
| B1 | `PromQueryRow.tsx:250-270` 指标输入 datalist 为空；`promQuery.ts:18-27` 仅按 counter/histogram/summary/其他→avg 给默认；`buildBuilderExpr`（`:97-125`）总把 histogram 写成 p90/sum by le；聚合下拉（`:330-365`）不随类型变化 | 规格 §5.3 要求按 metric type/temporality/monotonicity 推导默认并约束可选聚合；上游 SigNoz `MetricDetails/utils.tsx:63-196`、`hooks/queryBuilder/useQueryBuilderOperations.ts:171-368`、`constants/queryBuilderOperators.ts:412-625` | Builder 只是“能拼式子”，不是类型感知编辑器，容易写出错误聚合 |
| B2 | `QuickFilters.tsx` 无刷新中 stale exclusion；无搜索/全选/加载更多（只有前 10+展开全部）；Related 仅来自 `result.series` labels（`valuesFromResult`） | 上游 SigNoz `FilterRenderers/Checkbox/v2/useStaleRelatedExclusions.ts:11-36`（请求期暂存刚取消项）、`useSectionedValues.ts:62-120`、`itemRules.ts:39-163`（IN/NOT IN 规则与三区） | 异步刷新时选项会跳；高基数值难筛选 |
| B3 | `SignalExplorer.tsx` 无最近使用/收藏；搜索词 `q` 只在组件 state（不进 URL）；加载更多是按钮；无“catalog 截断时按 `__name__` 远端回退合并” | 规格 §6.6 要求最近使用、搜索词状态、滚动哨兵、截断回退；上游 Grafana `explore/SignalExplorer/SignalExplorer.tsx:62-302`、`MetricsList.tsx:74-358`（`:220-240` 加载后焦点管理）、`data/metricResourceClient.ts:35-283` | 可发现性、可分享性弱于 Grafana |
| B4 | 无 Query tabs（只有 `paneNames` 重命名，`explore.tsx:728`）；datasource 固定 Prometheus chip（`PromQueryRow.tsx:109-112`），无 Mixed | 规格 §6.6 页面结构要求 Query tabs（新建/重命名/关闭）与 datasource（可 Mixed） | 多组查询切换成本高；多数据源无法扩展 |
| B5 | `SavedViewsPanel.tsx` 无复制链接；`explore.tsx:openSavedView` 只能点击打开，URL 白名单（`isCanonicalExploreParam`）不含 `view` | 规格 §6.5 要求复制链接/URL 打开；上游 SigNoz `SavedViews/SavedViewsRestore.tsx` 为可恢复视图 | Saved View 不能直接分享 deep link |
| B6 | `HistoryPanel.tsx` 有运行/复制查询/复制当前页链接/加仪表盘/删除/评论/收藏，但无“加入 Saved Views” | 规格 §6.6 要求卡片支持加入 Saved Views | 历史沉淀到共享视图多一步手工复制 |
| B7 | `explore.tsx:runAll` 对 left/right 各发一个 batch（`runPane`），不是跨 pane 单一 batch | 规格 §6.6 “Run all 把可见 query 与公式依赖合并成一个去重后的 target batch” | 跨 pane 相同表达式不会合并；影响有限 |
| B8 | Explore 时间使用全局 `useGlobalWin('6h')` + 工具栏 zoom/reset/resetRange，无独立 Time picker 浮层；URL 实际 canonical 为 `queries/split/pane/side/history/inspect/from/to/win` | 规格 §6.6 Toolbar 要求 Time picker；本次已将 URL 实际键补入 §6.6/§9 | 交互与 Grafana 有差距，但时间可 URL 复现 |

#### C. 仪表盘 Browse / Edit / Panels

| 编号 | 现状与证据 | 与规格/上游差距 | 影响 |
| --- | --- | --- | --- |
| C1 | `DashboardSettingsDrawer.tsx:176-183` 可编辑 `doc.refresh`，但 `dashboard.tsx` 无 `setInterval`/调度（全文件无 refresh 定时器） | 规格 §7.4/§7.1 支持 dashboard refresh；Grafana 刷新是基础能力 | 刷新间隔只存不跑 |
| C2 | `doc.links` 仅在 `model.ts:316` 被 `variableUsageInfo` 扫描；`PanelRenderer.tsx` 只渲染 fieldConfig `dataLinks`，无 dashboard/panel links 渲染与编辑 | 规格 §7.1 `links?: DashboardLink[]`、§7.2/结论 4 要求 panel links；上游 Grafana `dashboard-scene/scene/DashboardLinkRenderer.tsx:13+`、`DashboardLinksControls.tsx` | Dashboard 级/面板级导航链接缺失 |
| C3 | `PanelRenderer.tsx:620-690` TablePanel 是 series 行转置（Series/Labels/Last/Avg/Min/Max），无列排序、无分页；Avg/Min/Max 用 `formatCell`（只看默认 fieldConfig，`:1000-1007`）不应用逐 field overrides | 规格 §7.2 table“排序、分页、字段格式化、阈值色”；上游 Grafana `plugins/panel/table/TablePanel.tsx:169-234`（sortBy/pageSize） | 表格几乎所有生产用法不满足 |
| C4 | `PanelRenderer.tsx:760-950` BarGauge/Pie 只用最后值；`CategoricalPanel`（`:880-950`）让 barchart/histogram/heatmap 共用柱状渲染，histogram 不按 `le` 分桶、heatmap 只有一列最后值 | 规格 §7.2 P1 面板矩阵；P1 面板应为 ECharts 真实语义 | 这些面板只能“占位展示”，不适合真实指标分布 |
| C5 | `fieldConfig.ts:406-462` transformations 只操作 labels：`calculateField` 仅 warning、`merge` 仅改名、`organize/renameByRegex/filterFieldsByName` 只改 label key；无 frame/field 模型 | 上游 Grafana `features/transformers/`（`standardTransformers.tsx` 及 20+ 真实 frame 变换） | 导入的 Grafana 面板即使带白名单 transformation 也得到错误结果 |
| C6 | `fieldConfig.ts:343-392` 数据链接变量无 `__data.fields.*`；`PanelRenderer.tsx:956-968` 只取 `links.slice(0,3)` 且只有 timeseries 点击点与 stat 显示，table 不可点 | 上游 Grafana `grafana-data/src/utils/dataLinks.ts:13-156`、`panel/panellinks/link_srv.ts:28-360` | 数据链接能力不完整 |
| C7 | `PanelEditor.tsx:48-440` 无 Alert 卡；Query Options 条是常驻输入（`blur`/`Enter` 直接 onChange），无点击打开详情侧栏；splitter 宽度无本地持久化 | 规格 §7.7 列出 Alert 卡与 Query Options 详情侧栏（但 §17 又规定不搬告警生命周期，需统一：建议明确“Alert 只保留跳转入口，不做编辑器卡”）；上游 Grafana `panel-edit/PanelEditNext/constants.ts:37-50,124-128`、`QueryOptionsBar.tsx:31-177` | 文档自相矛盾 + 编辑体验弱 |
| C8 | `PanelRenderer.tsx:237-310` 菜单只有 查看/编辑/Explore/Inspect Data/Panel JSON/时间设置/复制/副本/图例/删除；无 更多/分享/粘贴(p v)/复制样式/粘贴样式/Help；`dashboard.tsx:769-835` 未绑定 `p v`；菜单无 roving focus | 规格 §7.8 菜单顺序与快捷键；上游 Grafana `PanelMenuBehavior.tsx:60-729`、`keyboardShortcuts.ts:76-398` | 菜单与快捷键与规格不一致 |
| C9 | `layout.ts:27-65` `findSpaceForNewPanel` 默认 8×6、maxWidth 12/maxHeight 8；`:118-134` `resolveCollisions` 只向下推；`timeRange.ts:17-28` `timeFrom` 用 `Math.max(parent.from, ...)` 裁剪到父窗口内 | 规格 §7.6 写“高度最多 20 / 新行恢复 12×8”“重叠寻找最近合法位置”；Grafana `DefaultGridLayoutManager.tsx:549-608` 允许 timeFrom 超出父窗口 | 大屏/长面板落位受限，行为与 Grafana 不一致 |
| C10 | `dashboard.tsx:1295-1301` canonical 白名单含 `drow/shareView/autofitpanels`，但 `drow`/`shareView` 无实际实现；`editview` 只有 `settings`；`inspectTab` 实际匹配 InspectDrawer 7 个值 | 规格 §7.5 表中把这几个列为支持参数，`inspectTab` 只列 4 值 | URL 参数与实现不一致（本次已同步 §7.5 备注） |
| C11 | `dashboards.tsx:120-150` facets（标签/数据源/面板类型/创建人）来自 `listDashboards({limit:100})` 的前 100 条；无 `draft` 过滤参数 | 规格 §6.6/Grafana Browse “所有过滤服务端” | 超过 100 个仪表盘时筛选项不全 |
| C12 | `useDashboardData.ts:120-165` 变量查询刷新签名对 `refresh!==2` 也包含依赖值，且初始必查；没有区分 `0=never/1=onLoad/2=onTimeRange` | 规格 §7.3；上游 Grafana `features/variables/utils.ts:15-246` | `refresh=never` 的变量仍会随上游变化重查 |
| C13 | **更正**：`panel.Step` 已被 `dashboardEffectiveStep` 消费（`server/internal/api/dashboard_query_api.go:441-470`，非空且非 `auto` 时直接覆盖预算）；仍未消费的是 `PromQuery.RangeAndInstant/Format/Exemplar/Hinting`（`metricquery/types.go:40-45` 仅类型）与 `timeRange.ts` 的 `zoomBehavior`（仅抽屉可保存，运行时无缩放回调）；`timeCompare.colorMode` **已生效**（`PanelRenderer.tsx:457,487,1050-1058`） | 规格 §5.2/§7.4；§25.14.9 | 部分兼容字段只解析不生效；`parseStep`(纯数字=秒) 与 `ParseDurationMs`(纯数字=毫秒) 口径不一致（§26.2） |
| C14 | `SaveDashboardDrawer`/`prepareSaveDoc` 已能把未勾选字段还原；但保存错误只按 HTTP 状态 + 文本展示，未区分规格 §7.10 的 `version-mismatch/already-exists/invalid/forbidden` 结构化 code | `dashboards.go` 返回 `{"error": "..."}` + status；规格 §7.10 | 错误恢复动作提示弱 |

> 已完成且可确认的编辑能力：Panel Editor 实时工作副本（`dashboard.tsx:615-620`）、Discard 快照（`:339-445`）、50 步 Undo/Redo（`MAX_HISTORY=50`）、本地草稿 200KiB（`DRAFT_LIMIT_BYTES`）、未保存保护/退出确认（`:226, 670-690`）、409 冲突保存、版本列表/比较/恢复（`dashboard_extras.go`、`VersionHistory.tsx`）、Panel Inspect 7 页签（`InspectDrawer.tsx`）、390px 响应式断言（`ui-metrics-dashboard-studio.mjs:509-531`）。

#### D. 后端/存储/文档卫生

| 编号 | 现状与证据 | 处理建议 |
| --- | --- | --- |
| D1 | 旧 `dashboards` 表仍在 `server/internal/control/store.go:137` `CREATE TABLE`（以及 `:901` 无引用注释），无任何读写 | 删除建表与注释，满足 §12 clean schema |
| D2 | `metric_extras_api.go:handleMetricStats` 直接返回 `supported:false`/理由，未先询问 Source 能力；当前只有 Prometheus 源所以无感 | 接入第二个指标源时按 capability 返回真实 stats，并同步修 A1 |
| D3 | **已更正**：`step` 已消费（`server/internal/api/dashboard_query_api.go:461-465`）；仍未消费的是 `RangeAndInstant/Format/Exemplar/Hinting` | 归并到 C13 统一处理 |
| D4 | 文档原写 “OpenAPI 115 端点 contract”；当前 `api/openapi.yaml` 实为 168 paths / 216 operations | 文档数字已过时，后续以脚本输出为准 |
| D5 | `scripts/test/ui-metrics-dashboard-studio.mjs:428` 存在固定 `check('键盘方向键移动面板并支持 Undo/Redo', true)` | 改为真实 DOM/文档状态断言，否则门禁是假的 |
| D6 | 文档 §7.7 “Alert 卡”与 §17 “不把告警生命周期搬进本平台”冲突；§7.9 “P0 transformations 不执行”与 §15 “白名单可执行”也冲突 | 统一为：Alert 卡不做，只在面板/仪表盘菜单给“跳转到告警/预填告警”入口；transformations 白名单为 P1，当前只算部分完成（见 C5） |
| D7 | §18.3 本仓库基线表列了已不存在的 `src/components/metrics/*`、`server/internal/infra/{client,hosts,services,containers}.go`、`server/internal/api/infra_api.go` | 本次已替换为当前实际文件 |
| D8 | 模块路径/证据路径旧写 `/tmp/signoz-src-full`、`/tmp/grafana-src-full`，实际源码在 `../signoz-0.156.0`、`../grafana-13.4.0` | 本次已统一更新 |
| D9 | `ImportReport` 实际字段 `uid/title/applied/warnings/blocked/components`，无 `degraded` | 本文档 §0/§7.9/§15 已按实际字段描述 |

### 19.4 原阶段未实现项（2026-12-22 快照；P1/Grafana 对齐项已按 §21 闭环，§17 明确不做项保持不做）

- P1/Grafana 对齐项未实现或仅占位：Query tabs 与 Mixed datasource（B4）、dashboard/panel links（C2）、真实 transformations（C5）、`__data.fields.*` 与表格 data links（C6）、Table 排序/分页（C3）、P1 面板真实分布语义（C4）、auto refresh（C1）、Saved View URL 直达/复制链接（B5）、Signal Explorer 最近/收藏与截断回退（B3）、Quick Filters stale exclusion/搜索/加载更多（B2）、变量 refresh 三策略（C12）。
- P5/规格明确不做或延后：AdHocVariable/datasource variables、repeat、分享/embed/snapshot、annotations、文件夹层级、Grafana V2 K8s 导入、第三方插件运行时、告警生命周期编辑（只做跳转/预填）。
- 代码卫生：旧 `dashboards` 表（D1）、固定 `true` 断言（D5）、Inspect 自动化测试（A5）、`step` 字段（D3）。

### 19.5 建议修复优先级

1. **P0（正确性 / 门槛）**
   - A1 详情抽屉 stats 硬编码 `—`（修成按 `stats.supported` 显示真实值）；
   - D5 测试固定 `true` 断言修复；
   - D1 删除旧 `dashboards` 建表；
   - A4 Inspect URL 深链恢复（`from/to/it/ib/is/iby`）。
2. **P1（体验/能力补齐，按用户感知排序）**
   - B1 Builder 类型感知（metric datalist 填 catalog、聚合选项按 type 过滤、`MetricMetadata.type` 已可拿）；
   - B2 Quick Filters stale exclusion + 搜索/加载更多（直接照 SigNoz `useStaleRelatedExclusions` / `useSectionedValues` / `itemRules` 移植）；
   - C3 Table 排序/分页 + 真实列字段渲染；
   - C5/C4 transformations 与 P1 面板语义（先明确 data frame 模型，再做 `calculateField`/`merge`/histogram/heatmap）；
   - C2 dashboard/panel links；
   - C1 auto refresh；C12 变量 refresh 三策略；
   - B5 Saved View deep link；B3 Signal Explorer 最近/收藏 + `__name__` 回退。
3. **P2（一致性与卫生）**
   - A2/A3 Summary 默认排序/单位筛选与 UI 提示；
   - C7/C8/C10/C11/C13/C14 文档-实现对齐；
   - D2/D3/D4/D6/D8/D9 文档与脚本同步。

### 19.6 本次复核新增的上游源码依据（差距对照用）

| 主题 | 上游源码依据 | 本仓库对应实现 |
| --- | --- | --- |
| 类型感知默认查询 | SigNoz `frontend/src/container/MetricsExplorer/MetricDetails/utils.tsx:63-196`；`frontend/src/hooks/queryBuilder/useQueryBuilderOperations.ts:171-368`；`frontend/src/constants/queryBuilderOperators.ts:412-625` | `src/lib/promQuery.ts:18-27,97-125`、`src/components/explore/PromQueryRow.tsx:250-365` |
| Quick Filters stale exclusion / 三区 / 规则 | SigNoz `frontend/src/components/QuickFilters/FilterRenderers/Checkbox/v2/useStaleRelatedExclusions.ts:11-36`、`useSectionedValues.ts:62-120`、`itemRules.ts:39-163` | `src/components/explore/QuickFilters.tsx` |
| Inspect 取消竞态 / 分步状态 | SigNoz `frontend/src/container/MetricsExplorer/Inspect/Inspect.tsx:112-130`、`useInspectMetrics.ts:88-300` | `src/pages/metrics-explorer.tsx:790-1060` |
| Signal Explorer 焦点/缓存 | Grafana `public/app/features/explore/SignalExplorer/SignalExplorer.tsx:62-302`、`MetricsList.tsx:74-358`（`:220-240` 焦点）、`data/metricResourceClient.ts:35-283` | `src/components/explore/SignalExplorer.tsx`、`src/lib/resourceCache.ts` |
| Explore 取消/事务 | Grafana `public/app/features/explore/state/query.ts:276-291, 1050-1100` | `src/pages/explore.tsx:180-370` |
| Table 排序/分页 | Grafana `public/app/plugins/panel/table/TablePanel.tsx:169-234` | `src/components/dashboards/PanelRenderer.tsx:620-700` |
| Transformations | Grafana `public/app/features/transformers/standardTransformers.tsx` 及 `features/transformers/` 目录 | `src/components/dashboards/fieldConfig.ts:406-462` |
| Dashboard links | Grafana `public/app/features/dashboard-scene/scene/DashboardLinkRenderer.tsx`、`DashboardLinksControls.tsx` | 无（仅 `model.ts:316` 用途扫描） |
| 变量 refresh/当前值 | Grafana `public/app/features/variables/utils.ts:15-246` | `src/components/dashboards/useDashboardData.ts:100-180`、`model.ts:107-190` |
| data links 模板 | Grafana `packages/grafana-data/src/utils/dataLinks.ts:13-156`、`public/app/features/panel/panellinks/link_srv.ts:28-360` | `src/components/dashboards/fieldConfig.ts:343-392` |
| 24 列网格/新面板落位 | Grafana `public/app/core/constants.ts:3-10`、`scene/layout-default/DefaultGridLayoutManager.tsx:549-608`、`findSpaceForNewPanel.ts:16-132` | `src/components/dashboards/layout.ts:27-134` |

### 19.7 验证结果与外部依赖说明

- 2026-12-23 已实际执行 `go build ./...`、`go test ./server/...`、`npx tsc --noEmit`、`openapi-lint.py`、`api-contract.py`、`fieldconfig-selftest.mjs`、`frontend-selftests.mjs`、`ui-metrics-dashboard-studio.mjs`、`dialect-check.py`、`e2e-llm.py`，结果见 §15.5 / §23.4 / §25.24。
- 本机无外部 Doris 集群，`doris-dual-run.py` 未执行；Doris 相关 Go 单测已通过。除此之外无未执行的仓库内门禁。

### 19.8 2026-12-23 最终闭环记录

> 以下为 2026-12-22 审计快照之后的最终修复状态；§20/§21 保留审计时的逐项证据与 DoD，状态以本节与 §26 为准。

| 组 | Gap | 最终状态 | 关键证据 |
| --- | --- | --- | --- |
| P0 | A1 / A4 / A5 / D5 / D1 | ✅ 全部闭环 | Stats 双分支 Go 测 + UI；Inspect URL 恢复 + popstate；Inspect Go/UI 回归；waitFor 超时抛错 + 真实键盘断言；删除旧 dashboards 表并测 |
| 指标/查询内核 | A2 / A3 / A6 / A7 / B9 / D2 / D3/C13 | ✅ 全部闭环 | catalog 单位筛选 + 默认排序说明；value_count + 基数观察；Inspect 多标签/URL 选项；math 函数/比较/逻辑/幂/模；Stats 能力；step 统一 ms + 兼容字段显式拒绝 |
| Explore | B1–B10 | ✅ 全部闭环 | datalist/类型感知（B1 5 类型单测）、QuickFilters 完整语义（B2 纯逻辑单测含 IN/NOT IN、重复 key、stale、搜索/加载更多）、Signal URL/收藏/最近/哨兵/`__name__` 回退、Query tabs/Mixed 结构、Saved View 深链+复制、History→View、跨 pane 单 batch、Time picker、失败保留上次结果 |
| Dashboard | C1–C14 | ✅ 全部闭环 | auto refresh、Dashboard/Panel links + 编辑、Table 排序分页/列 overrides、变量 refresh 0/1/2 请求次数断言（C12）、URL 清理、服务端 facets（C11：>100 条全量聚合测试；draft 从规格删除）、结构化保存错误 + 恢复、Panel Editor Query Options/持久化/Alert/stacked、菜单样式/粘贴/Help/roving focus |
| 面板 | C4/C5/C6/C9 | ✅ 全部闭环 | C4 reduce/histogram le 分桶/heatmap 2D 固定输入单测；C5 DataFrame/Field 模型与 5 类 transformation 单测；C6 data links `__data.fields.*`+table 点击；C9 findSpace 几何/碰撞/timeFrom 超窗单测 |
| 导入/契约/卫生 | D4/D6–D16 | ✅ 全部闭环 | gridPos 不再丢后续面板、组件收口 registry、MetricFormula 删除、docDiff 忽略渲染字段 + prepareSaveDoc 单测（D13）、过滤/facets/409 测试、check.sh 映射+manual-only 文档、OpenAPI refs/DashboardDoc、api-contract 115/115 |

## 20. 能力实现状态总表（逐能力）

> **2026-12-23 更新：下表为 2026-12-22 审计快照；表中列出的差距均已按 §19.8 闭环，最终状态以 §19.8 与 §26 为准。**
>
> 状态：✅ 已完成（可验证路径）｜◐ 部分完成（行为存在但有明确缺口）｜✗ 未实现｜⛔ 明确不做（规格已排除）。
> 证据格式 `路径:行号` 为 2026-12-22 工作树位置；差距编号对应 §19.3 的 A/B/C/D 表，闭环要求见 §21，上游依据见 §22。

### 20.1 查询内核与后端

| 能力 | 状态 | 当前实现（代码证据） | 上游对照（§22） | 差距 |
| --- | --- | --- | --- | --- |
| Grafana `PromQuery` 形状（refId/datasource/expr/legendFormat/editorMode/range/instant/maxDataPoints/interval/hide/disabled/type/expression） | ✅ | `server/internal/metricquery/types.go:27-59`；前后端、Saved View、导入导出共用 | 规格 §5.2 | — |
| `QueryRequest` / `scopedVars` 批查询信封 | ✅ | `types.go:95-104`；`server/internal/api/query.go:60-70` | §5.1 / §5.5 | — |
| 拒绝旧 metrics filter/expr/step 协议 | ✅ | `server/internal/api/query.go:118-121` 直接 400；单测 `query_test.go` | §5.1 / §5.5 | — |
| `__expr__` math 校验（重复/缺失 refId、循环） | ✅ | `server/internal/metricquery/expression.go:18-72`；`plan_test.go` | §5.4 | — |
| `__expr__` math 求值 + 依赖拓扑排序 | ✅ | `expression.go:73-204, 205-363` | §5.4 | — |
| effective step（span + minInterval + maxDataPoints） | ✅ | `plan.go:96-130`；`dashboard_query_api.go:441-470` | §5.1 / §5.5 | — |
| 预算：8 query / 10 target / 24 panel / 200 series / 100 panel series / 50–2000 points | ✅ | `types.go:12-20`；`server/internal/api/query.go`、`dashboard_query_api.go`、`metric_targets_api.go` 校验 | §5.5 | C13（`RangeAndInstant/Format/Exemplar/Hinting` 仅类型未执行） |
| series 截断与 `truncated/400` 显式标记 | ✅ | `plan.go:188-217` Normalize；`dashboard_query_api.go:330-345`；`metric_extras_api.go:206-213` | §5.1 / §5.5 | — |
| 服务端变量插值（`$var/[[var]]/${var:regex}`、`__from/__to/__interval/__interval_ms`） | ✅ | `server/internal/dashboard/query.go:30-140` | §7.3 | — |
| 变量查询白名单 `label_names(metric)` / `label_values(metric,label)`，5s、1000 上限 | ✅ | `dashboard_query_api.go:520-590` | §7.3 | — |
| 单 batch 去重（同 expr+from+to+step）与 4 路并发 | ✅ | `dashboard_query_api.go:220-300`；`metric_targets_api.go:140-180` | §5.1 / §5.5 | — |
| 单面板/单 target 错误隔离 | ✅ | `dashboard_query_api.go:328-345, 408-416`；`metric_targets_api.go:110-120, 230-250` | §5.1 / §5.5 | — |
| Prometheus 进程并发 16 + in-flight 合并 + 60s 元数据缓存 | ✅ | `server/internal/metrics/guarded.go:11-200` | §11.2 | — |
| catalog 服务端搜索/类型筛选/排序/分页 + capabilities | ✅ | `server/internal/metrics/catalog.go:162-230`；`server/internal/api/metrics_api.go` | §22.1 | A2（默认排序）A3（无 unit 筛选） |
| dashboard batch 消费请求 `step` | ✅ | `dashboardEffectiveStep`（`server/internal/api/dashboard_query_api.go:441-470`）在 `step` 非空且非 `auto` 时用 `parseStep` 解析并覆盖预算；`parseStep`（`server/internal/api/query.go:329-351`）纯数字=秒 | §5.5 | 与 `metricquery.ParseDurationMs`（纯数字=毫秒）口径不同（C13/§26.2） |
| `__expr__` math 运算集 | ✅ | 13 个内置函数、一元 `!/−/+`、比较/逻辑、`**`/`%`、NaN/null/Inf 语义与标签匹配（`server/internal/metricquery/expression.go`；`plan_test.go`） | §22.19 Grafana `pkg/expr/mathexp/funcs.go:9-71`、`exp.go:201-207,593-660` | — |
| `PromQuery` 扩展字段 `rangeAndInstant/format/exemplar/hinting` | ✅ | 不支持的组合在 `Plan()` 显式 400 拒绝（`plan.go`；`plan_test.go`），不做假配置 | §5.2 | — |

### 20.2 指标中心 `/metrics`

| 能力 | 状态 | 当前实现（代码证据） | 上游对照 | 差距 |
| --- | --- | --- | --- | --- |
| 服务端目录搜索/排序/分页（URL 全量保存） | ✅ | `src/pages/metrics-explorer.tsx:74-135, 420-460`；参数白名单清理 `:91-104` | §22.1 SigNoz `Summary.tsx`、`MetricsTable.tsx`、`usePageSize.ts` | A2：默认 `sort=name` 而非 samples desc |
| 草稿筛选 + Run/Cancel + 已应用筛选 | ✅ | `metrics-explorer.tsx:74-80, 147-165, 250-290` | §22.1 `Summary.tsx:96-229, 280-334` | — |
| 每页 25/50/100 + 分页 | ✅ | `metrics-explorer.tsx:420-460` | §22.1 `usePageSize.ts`（本地记住页大小） | 未本地持久化（可接受） |
| treemap 能力门控 + samples/series 视图 | ✅ | `metrics-explorer.tsx:196, 306-335, 489-520`；仅当 `caps.stats && hasStats`（2026-12-23 已闭环） | §22.1 `MetricsTreemap.tsx:30-120` | — |
| 单位筛选 | ✅ | `CatalogPageRequest.Unit` + 服务端过滤 + `units` 响应 + URL `unit` + 前端下拉（`catalog.go`、`metrics-explorer.tsx`；`catalog_test.go`） | §22.1 `MetricsTable` 列含 unit | — |
| 详情抽屉 60% 布局、标题/类型/来源徽标 | ✅ | `metrics-explorer.tsx:620-640` | §22.2 `MetricDetails.tsx:137-215` | — |
| Highlights（samples / active series / last received） | ✅ | 按 `stats.supported` 显示真实值或 `—`+原因；后端 `StatsProvider` 能力贯通（`metrics-explorer.tsx`、`metric_extras_api.go`；双分支单测 + UI） | §22.2 `MetricDetails.tsx:194` + `Highlights.tsx` | — |
| Metadata 数据源只读 + 平台 overlay 编辑（description/unit/alias/viz） | ✅ | `metrics-explorer.tsx:680-755`；`server/internal/control/metric_overlays.go`；`server/internal/api/metric_extras_api.go:20-80` | §22.2 `Metadata.tsx:120-270`（SigNoz 允许改 type，本平台收窄为 overlay） | — |
| overlay 保存/删除后清缓存并刷新页面 | ✅ | `metrics-explorer.tsx:588-615`（`metricMetadataCache.clear('metadata:')`） | §22.2 | — |
| 引用（dashboards + alerts，truncated 50） | ✅ | `server/internal/api/metric_extras_api.go:80-160`；`metrics-explorer.tsx:745-760` | §22.2 `DashboardsAndAlertsPopover.tsx` | — |
| 属性下钻：点 label→`by()`、点 value→`key="value"`，跳 Explore | ✅ | `metrics-explorer.tsx:759-790`；`lib/promQuery.ts:81-96, 58-80` | §22.2 `AllAttributes.tsx:65-130`（valueCount>250 时 limit 100） | A6（只显示前 50 值，无高基数观察视图） |
| 高基数 / Volume Control 只读观察 | ✅ | `MetricLabel.value_count` + 100 值上限 + 详情只读基数观察区块（`catalog.go`、`metrics-explorer.tsx`） | §22.4 SigNoz `VolumeControl/` | — |
| Inspect 页面：固定 30min、50 series、5000 点、分步聚合（latest/sum/avg/min/max/count/rate） | ✅ | `metrics-explorer.tsx:800-1120`；`metric_extras_api.go:164-220` | §22.2 `Inspect.tsx`、`useInspectMetrics.ts` | — |
| Inspect Applied 语义、等价 PromQL、复制、在 Explore 打开、加到仪表盘、取消 | ✅ | `metrics-explorer.tsx:851-1120`；`server/internal/api/metric_extras_api.go:177-218` | §22.2 | — |
| Inspect URL 深链（时间、matchers、聚合选项） | ✅ | 统一 `readInspectState` 恢复 matchers/from/to/it/ib/is/iby，支持 popstate（`metrics-explorer.tsx`；UI 回归） | §22.2 | — |
| Inspect 自动化测试（30min 边界/50 series/取消竞态） | ✅ | `metric_extras_api_test.go` 覆盖 30min/50 series/5000 点/PromQL 400；UI 覆盖取消保留与重跑 | §22.2 `Inspect.tsx:112-130` 取消上升沿 | — |
| Inspect 选项模型（与 SigNoz 对照） | ✅（有意简化已文档化） | 空间聚合支持多选 label + URL 深链；固定 30s/1m/5m、保留 rate、所有类型可进 Inspect 的取舍已写入 §6.4（`metrics-explorer.tsx`；UI 回归多标签） | §22.2 | — |

### 20.3 `/explore`

| 能力 | 状态 | 当前实现（代码证据） | 上游对照 | 差距 |
| --- | --- | --- | --- | --- |
| page 级 8 query + 8 formula + refId A–H / F1–F8 | ✅ | `explore.tsx:496-535, 1364-1382`；`PromQueryRow.tsx` | §22.4 / §22.5 | — |
| Content Outline（pane/query 列表 + 当前/运行状态） | ✅ | `explore.tsx:860-870, 1160-1230` | §22.6 Grafana `Explore.tsx:383-433` | — |
| Builder/Code 共用同一 `expr`；公式 `__expr__` 编辑 | ✅ | `PromQueryRow.tsx:72-140, 220-430`；`src/lib/promQuery.ts:97-132` | §22.4 SigNoz `QueryBuilder`/`Formula` | B1：Builder 类型感知不完整 |
| 指标输入联想（datalist 填 catalog） | ✅ | `PromQueryRow.tsx:262` datalist 为空；无 metric 候选项填充（2026-12-23 已闭环） | §22.4 SigNoz `QueryBuilder` 自动补全 | — |
| 时间/空间聚合按 metric type 约束 | ✅ | `PromQueryRow.tsx:306-365` 固定选项；`src/lib/promQuery.ts:97-125` 只按少数类型给默认（2026-12-23 已闭环） | §22.4 `useQueryBuilderOperations.ts:171-368`、`queryBuilderOperators.ts:412-520` | — |
| 未知 type 提示、不自动按 counter | ✅ | `PromQueryRow.tsx:265-271`；`src/lib/promQuery.ts:17-27` | §22.5 `utils.tsx:63-196`（unknown 默认空聚合） | — |
| 多 query 单 pane batch（Run All）、Cancel all、Split pane | ✅ | `explore.tsx:268-390`；`runAll` 按 pane 各发 batch | §22.6 Grafana `Explore.tsx`、`state/query.ts:531-620` | B7（非跨 pane 单 batch） |
| 每 query 独立 loading/error/cancelled、旧请求 generation 丢弃 | ✅ | `explore.tsx:180-370` | §22.6 `state/query.ts:276-291, 531-620` | — |
| 保留上次成功结果（isRefreshing） | ✅ | `cells.last/current`（`explore.tsx:180-250`）；**但失败响应会 `current: result`（error，series=[]），而 `ExploreResult.tsx:78-80` 用 `series = current.series` → 图表消失**；取消/网络异常路径可保留（2026-12-23 已闭环） | §22.6 | — |
| 取消不写历史；仅成功写 Rich History | ✅ | `explore.tsx:130-165, 220-235, 300-345` | §22.6 `state/query.ts:500-521` | — |
| 查询历史：搜索/时间过滤/收藏/删除/评论/复制/重跑/加仪表盘/记住筛选/Load more | ✅ | `HistoryPanel.tsx`；`explore.tsx:629-680` | §22.8 Grafana `RichHistoryQueriesTab.tsx`、`useRecentQueriesData.ts:48-150` | B6（无加入 Saved Views） |
| 历史保留 14 天、100 条、收藏不清理 | ✅ | `explore.tsx:51-52, 150-160, 1425-1439` | §22.8 | — |
| Saved Views CRUD/clone/star/mine+shared/version 409/share 权限/偏离提示 | ✅ | `server/internal/api/saved_views.go`；`server/internal/control/saved_views.go`；`SavedViewsPanel.tsx` | §22.4 SigNoz `SavedViews/` | — |
| Saved View URL 直达（`?view=`）与复制链接 | ✅ | `explore.tsx:1406-1411` 白名单无 `view`；`SavedViewsPanel.tsx` 无复制链接（2026-12-23 已闭环） | §22.4 `useSavedViewActions.ts:52-142`（`viewKey`/`SAVED_VIEW_URL_PARAMS`/last-used restore） | — |
| Signal Explorer 服务端搜索/分页（加载更多）/标签展开 | ✅ | `SignalExplorer.tsx:14-140, 250-260` | §22.7 Grafana `SignalExplorer.tsx`、`MetricsList.tsx`、`metricResourceClient.ts` | B3：非滚动哨兵、无最近/收藏、搜索词不进 URL、无截断回退合并 |
| Signal Explorer 缓存：5min TTL、in-flight 合并、LRU 20、失败不缓存、generation | ✅ | `src/lib/resourceCache.ts`；`SignalExplorer.tsx:54-90` | §22.7 `metricResourceClient.ts:35-137` | — |
| Quick Filters：三区（Selected/Related/All）、IN/NOT IN、仅此项、重复 key 禁用 | ✅ | `QuickFilters.tsx:1-260`；**清除按钮实际清除该 label 全部 matcher（不等于只清 MANAGED_OPERATORS）**（`lib/promQuery.ts:58-75`、`QuickFilters.tsx:106-116`）（2026-12-23 已闭环） | §22.3 SigNoz `checkboxFilterQuery.ts:28-36`、`itemRules.ts`、`useSectionedValues.ts`、`useCheckboxFilterState.ts` | — |
| Quick Filters：刷新期间 stale exclusion、搜索/debounce、全选/清除、加载更多、Related 来自服务端 | ✅ | `QuickFilters.tsx` 无 `isRefreshing`/selection 记忆/搜索框；`valuesFromResult` 仅当前 result labels（`:264+`）（2026-12-23 已闭环） | §22.3 `useStaleRelatedExclusions.ts:11-36`、`useSectionedValues.ts:62-120` | — |
| Query Inspector：Data / Query / Stats / JSON / Error（Error 仅错误时出现） | ✅ | `components/explore/QueryInspector.tsx` | §22.8 Grafana `ExploreQueryInspector.tsx:35-121` | — |
| Explore 时间：全局 win + zoom/reset，URL canonical | ✅ | `explore.tsx:62, 740-780`；URL 白名单 `:1406-1411` | §22.6 Grafana `ExploreToolbar.tsx`（datasource/time/refresh） | B8：无独立 time picker 弹层、无 query tabs/datasource Mixed |
| Query tabs（新建/重命名/关闭）、Mixed datasource | ✅ | 有 left/right `PaneTab`（可重命名、关闭右 pane；`explore.tsx:1219-1270`）；无同一 pane 内多 query tabs；datasource 固定 Prometheus（`PromQueryRow.tsx:109`）（2026-12-23 已闭环） | §22.6/§22.7 Grafana mixed pane | — |
| 旧参数清理提示 | ✅ | `explore.tsx:96-110`；`ui-metrics-dashboard-studio.mjs:536` | — | — |

### 20.4 仪表盘 Browse / View / Edit

| 能力 | 状态 | 当前实现（代码证据） | 上游对照 | 差距 |
| --- | --- | --- | --- | --- |
| 列表服务端搜索/tag/starred/datasource/panel_type/created_by/sort/pagination | ✅ | `src/pages/dashboards.tsx:72-150`；`server/internal/api/dashboards.go`；`server/internal/control/dashboards_extended.go:52-120` | §22.18 | —（C11 已闭环：facets 服务端全量聚合，>100 条测试；draft 已从规格删除） |
| 最近访问（localStorage，可清空） | ✅ | `dashboards.tsx:32, 390-412, 689-720` | §22.18 Grafana `RecentlyViewedDashboards` | — |
| 列表/紧凑视图、虚拟滚动 | ✅ | `dashboards.tsx:164-200`；`useVirtualizer` | §22.18 | — |
| 多选批量导出/删除 | ✅ | `dashboards.tsx:263-295, 585-600` | §22.18 | — |
| 新建/star/clone/导入 JSON 入口 | ✅ | `dashboards.tsx`；`DashboardImportModal.tsx` | §22.18 / §22.14 | — |
| 导入 dryRun/report/冲突 error/overwrite/clone | ✅ | `server/internal/api/dashboards.go:186-295`；`DashboardImportModal.tsx` | §22.14 Grafana import | — |
| 查看：24 列网格、row 折叠/子面板隐藏、面板状态、图例、数据链接 | ✅ | `DashboardGrid.tsx`；`PanelRenderer.tsx`（2026-12-23 已闭环） | §22.12 / §22.16 | — |
| 24 列/30px/8px 常量 | ✅ | `layout.ts:3-5`；`DashboardGrid.tsx` gridStyle | §22.12 `core/constants.ts:2-4` | — |
| 拖拽移动/缩放指针预览 + 键盘方向键/Shift 方向键 | ✅ | `DashboardGrid.tsx:128-205` | §22.12 | C9（碰撞只向下推；落位上限不同） |
| 新面板落位（8×6 起，12×8 上限） | ✅ | `layout.ts:27-65`（maxW 12 / maxH 8，无“高度最多 20”）（2026-12-23 已闭环） | §22.12 `findSpaceForNewPanel.ts:11-131`（新行 12×8、扩展高度最多 20） | — |
| 删除 row 二次确认（仅删 row / 连同子面板） | ✅ | `dashboard.tsx:1200-1210`；`layout.ts:199-230` | §22.12 `row-actions/RowActions.tsx` | — |
| 编辑工作副本、dirty、50 步 Undo/Redo、本地草稿 200KiB、未保存保护/退出确认 | ✅ | `dashboard.tsx:82-83, 226-290, 417-445, 1249-1275` | §22.11 Grafana `DashboardSceneUrlSync`/`DashboardScene` | — |
| 三栏 Panel Editor：实时预览、数据表、Query/Expression/Transformation 卡、Defaults/Overrides | ✅ | `PanelEditor.tsx:48-440, 438-530, 547-750`（QueryCard 含折叠/hide/disabled/复制/删除 `:438-500`）；CSS 默认 `--pe-left:306px/--pe-right:316px`（`styles-dashboard-studio.css:1123-1124`），非 Grafana 350/独立右宽（2026-12-23 已闭环） | §22.9 Grafana `PanelEditNext`（350/260/400/0.45/150/30/32） | — |
| Panel Editor Query Options 条（maxDataPoints/minInterval/interval/relativeTime/timeShift） | ✅ | `PanelEditor.tsx:256-290`；`dashboard.tsx:615-620`（2026-12-23 已闭环） | §22.9 `QueryOptionsBar.tsx:46-122`（点开详情侧栏、Interval 只读高亮） | — |
| Discard panel changes 快照 | ✅ | `dashboard.tsx:339-345, 417-445` | §22.9 | — |
| Save Drawer Details/Changes、JSON diff、saveTimeRange/Variables/Refresh 开关 | ✅ | `SaveDashboardDrawer.tsx`；`docDiff.ts`（`prepareSaveDoc`） | §22.11 Grafana `getDashboardChanges.ts:90-124` | C14（错误未结构化分类） |
| 保存 409 冲突提示、版本历史列表/比较/恢复（生成新版本） | ✅ | `dashboard.tsx:660-700`；`VersionHistory.tsx`；`server/internal/control/dashboards_extended.go:241-340`；`server/internal/api/dashboard_extras.go` | §22.11 | — |
| Panel Inspect 7 页签（Data/Stats/Query/Metadata/Errors/JSON/Help）与 raw vs formatted | ✅ | `InspectDrawer.tsx:14-260` | §22.8 | — |
| Panel 菜单 action id 去重、基础快捷键 | ✅ | `PanelRenderer.tsx:224-310`；`dashboard.tsx:769-835`（2026-12-23 已闭环） | §22.12 Grafana `PanelMenuBehavior.tsx`、`keyboardShortcuts.ts` | — |
| URL canonical 参数与清理 | ✅ | `dashboard.tsx:120-325, 1295-1301`（2026-12-23 已闭环） | §22.11 `DashboardSceneUrlSync.ts:33` | — |
| 面板时间覆盖/时移/Compare + 绝对父时间 warning | ✅ | `timeRange.ts:10-70`；`PanelTimeRangeDrawer.tsx`（含 colorMode 选择 `:149-156`）；`PanelRenderer.tsx:457,487,1050-1058`（Δ 色按 colorMode）；`dashboard_query_api.go:206-220`（__compare）（2026-12-23 已闭环） | §22.11 `getCompareExtraQueries.ts:15-48`；§25.14.3 | — |
| Dashboard 变量：5 类、URL 多值、All/allValue/defaultToAll、text/value、依赖图、循环/未知/usage、变量查询 | ✅ | `model.ts:107-330`；`useDashboardData.ts:33-200`；`DashboardVariableBar.tsx`；`DashboardSettingsDrawer.tsx`（2026-12-23 已闭环） | §22.10 Grafana `variables/utils.ts`、`dashboard-scene/variables/utils.ts` | — |
| Dashboard auto refresh（`doc.refresh`） | ✅ | `DashboardSettingsDrawer.tsx:176-183` 可编辑；`dashboard.tsx` 无定时器（2026-12-23 已闭环） | §22.11 `getDashboardChanges.ts:90-112`（refresh 字段） | — |
| Dashboard links / panel links 渲染与编辑 | ✅ | `model.ts:316` 仅 usage 扫描；`PanelRenderer.tsx` 只处理 fieldConfig dataLinks（2026-12-23 已闭环） | §22.16 Grafana `DashboardLinkRenderer.tsx` | — |
| 保存错误结构化分类（version-mismatch/already-exists/invalid/forbidden） | ✅ | `server/internal/api/dashboards.go` 仅返回 `{error, uid, current_version}` + 状态码（2026-12-23 已闭环） | §22.11 Grafana `saveErrors.ts:6-77` | — |

### 20.5 面板、fieldConfig 与 transformations

| 能力 | 状态 | 当前实现（代码证据） | 上游对照 | 差距 |
| --- | --- | --- | --- | --- |
| 11 类面板类型可渲染（row/timeseries/stat/table/text/gauge/bargauge/piechart/barchart/histogram/heatmap） | ✅ | `PanelRenderer.tsx:337-380`；`CategoricalPanel:869-950`（2026-12-23 已闭环） | §22.13 / §22.15 | — |
| timeseries：LTTB、阈值 markLine、比较虚线、data links 点击 | ✅ | `PanelRenderer.tsx:386-565` | §22.13 | — |
| stat：单值、sparkline、阈值色、noValue、data links | ✅ | `PanelRenderer.tsx:566-617` | §22.13 | 只取首条 series，无 reduce 选项 |
| table：排序/分页/列独立 fieldConfig | ✅ | `PanelRenderer.tsx:618-694`（series 转置；Avg/Min/Max 用默认 config `:1004-1007`）（2026-12-23 已闭环） | §22.15 Grafana `TablePanel.tsx:160-250` | — |
| fieldConfig：defaults + overrides（series/nested matcher）、未知 matcher 跳过+warning | ✅ | `fieldConfig.ts:45-124`；`computeFieldDisplay` | §22.13 Grafana `fieldOverrides.ts:107-145` | — |
| value mappings（text/color）、先 mapping 后 unit、decimals、noValue | ✅ | `fieldConfig.ts:126-285, 287-340` | §22.13 `displayProcessor.ts:44-130` | — |
| thresholds absolute/percentage + 最后 <= 值 | ✅ | `fieldConfig.ts:175-200` | §22.13 `thresholds.ts` | — |
| data links：内置变量（`__series.name/__field.name/__value.*/__from/__to/__url_time_range/__all_variables`）、危险协议拒绝 | ✅ | `fieldConfig.ts:343-400`；`PanelRenderer.tsx:955-970, 550-565`（2026-12-23 已闭环） | §22.13 Grafana `dataLinks.ts:12-27`、`link_srv.ts:164-241` | — |
| transformations：organize/renameByRegex/filterFieldsByName/merge/calculateField | ✅ | `fieldConfig.ts:406-464`（只操作 labels；calculateField 仅 warning；merge 仅改名）（2026-12-23 已闭环） | §22.15 Grafana `standardTransformers.tsx` | — |
| 未知面板类型：错误态 + 保留原始 JSON | ✅（行为等价） | `model.ts:369-385`；`PanelRenderer.tsx:134-143` | §22.14 | 无 `UnsupportedPanel` 组件名（文档命名偏差） |
| 未知 transformation：阻塞面板 | ✅ | `model.ts:375-384` | §22.15 | — |
| 面板 Inspect Data 同时显示 raw / formatted | ✅ | `InspectDrawer.tsx:88-135` | §22.8 | — |
| Panel 时间覆盖徽标/hideTimeOverride/timeInfo hover | ✅ | `PanelRenderer.tsx:140-160`；`timeRange.ts` | §22.11（§7.4） | — |
| 自适应 `timeFrom` 超出父窗口 | ✅ | `timeRange.ts:17-28` 用 `Math.max(parent.from, ...)` 裁剪（2026-12-23 已闭环） | §7.4 / §22.11 | — |

### 20.6 导入导出、基础设施、权限、工程

| 能力 | 状态 | 当前实现（代码证据） | 上游对照 | 差距 |
| --- | --- | --- | --- | --- |
| Grafana V1 导入校验（JSON/title/tags/uid/schemaVersion/gridPos/panel id） | ✅ | `server/internal/dashboard/importer.go:69-170`；`importer_test.go` | §22.14 Grafana `validation.ts`、`inputs.ts` | — |
| 拒绝 V2 K8s 资源 | ✅ | `importer.go:83-85` | §22.14 | — |
| `__inputs/__elements/__requires` 清理、`${DS_*}` 映射、未知 datasource 处理 | ✅ | `importer.go:123-125, 351-365` | §22.14 `inputs.ts:34-39, 380-510` | — |
| 旧 schema 迁移（singlestat/graph/table-old、hideFrom、Angular rows） | ✅ | `importer.go:34, 306-315`；`importer_test.go` | §22.14 `DashboardMigrator.ts` | — |
| transformation 白名单登记与 blocked 报告 | ✅ | `importer.go:31-34, 251-265` | §22.15 | 白名单执行能力弱（C5） |
| 未知面板保留原 JSON + `x_obs` 往返；导出移除 `x_obs`/`__inputs` 等 | ✅ | `importer.go:161-170, 510-520`；`x_obs` 只有 `importedFrom/importWarnings`，无 `x_obs.unknown` 合并逻辑 | §22.14 Grafana 序列化 | D9（文档旧写 `x_obs.unknown` 已改） |
| ImportReport `applied/warnings/blocked/components` | ✅ | `importer.go:52-59`；非法 gridPos 进入 blocked 并保留该面板与后续面板（由 `TestImportInvalidGridPosKeepsSubsequentPanels` 覆盖）；无 `degraded` 字段 | §22.14 | — |
| 导入组件推断范围（registry 6 组件） | ✅ | `DetectComponents` 识别 kafka/redis/pg/mysql/mongodb/clickhouse/doris/node/container/nginx/elasticsearch/rabbitmq（`importer.go:469-506`）；`IsValidComponent` 还允许 sqlserver/oracle/zookeeper/etcd（`:520-528`）（2026-12-23 已闭环） | §8 | — |
| 导出 `?raw=1`、`schemaVersion:42` | ✅ | `server/internal/api/dashboards.go:296-330`；`importer.go:510-540` | §22.14 | — |
| 基础设施 4 固定入口 + 页内切组件 | ✅ | `src/pages/infra-detail.tsx`；`containers.tsx`；`server/internal/api/infra_components_api.go` | §8 | — |
| `ComponentSpec` registry（linux/kubernetes/postgres/mysql/redis/kafka）+ `PresenceQuery` + `InstanceLabel` + Validate | ✅ | `server/internal/infra/components/registry.go:13-203`（Validate 校验 ID/Kind、PresenceQuery/Exporter 非空、InstanceSeries≤8、三列表 metric ID 唯一）；`registry_test.go` | §8 | 文档 §8.1 已补 `InstanceLabel` 并纠正 `InstanceCols` 类型为 `[]MetricSpec` |
| Executor 4 路并发、6s、空枚举跳过、无值 null→`—` | ✅ | `infra/components/executor.go:42, 45-210`；`server/internal/api/infra_components_api.go:14` | §8 | — |
| 逐实例抽屉（时序、标签、日志/链路按钮） | ✅ | `infra-detail.tsx`；`ui-metrics-dashboard-studio.mjs:318-334` | §8 | — |
| 关联 Dashboard（links/defaults/related） | ✅ | `server/internal/api/dashboards.go:330-420`；`server/internal/control/dashboards.go:360-420`；`components/infra/RelatedDashboards.tsx` | §8 | — |
| 权限 9 action 矩阵 / service token 只读 / ownership+share / `/meta.permissions` | ✅ | `server/internal/api/permissions.go`；`server/internal/api/handlers.go:89-130`；`server/internal/api/saved_views.go` | §10 | — |
| 审计动作（overlay/dashboard/saved_view/version restore/star/links/default） | ✅ | `auditDashboard` 调用点；`src/pages/access.tsx` | §10 | — |
| 旧 `dashboards` 表已移除 | ✅ | `server/internal/control/store.go:137-140`（无读写；`:901` 残留注释）（2026-12-23 已闭环） | §12 | — |
| OpenAPI 与路由对齐 | ✅ | `api/openapi.yaml` 168 paths / 216 ops；§9 已补缺（2026-12-23 已闭环） | — | — |
| UI 回归脚本 `ui-metrics-dashboard-studio.mjs` | ✅ | 48 项 check；`:428` 有 `check(..., true)` 假断言（2026-12-23 已闭环） | §23 | — |
| 构建/测试门禁（go build/test、tsc、contract、contrast） | ✅ | 本次环境无 Go / `node_modules`（2026-12-23 已闭环） | §23 | — |
## 21. 差距规格（Gap Spec，逐项闭环定义）

> **2026-12-23 更新：下列差距规格均已完成并通过 §15.5 门禁，审计快照状态见各条 `原审计`，最终状态见 §19.8。**
>
> 每个差距给出：**优先级 / 状态 / 规格要求 / 上游源码要点 / 当前实现 / 差距 / 完成定义（DoD）/ 回归要求**。
> 优先级：P0 = 正确性或门禁失效；P1 = 规格承诺的体验能力缺口；P2 = 文档/一致性/卫生。
> 上游源码行号见 §22 的深读笔记（根目录 `../signoz-0.156.0`、`../grafana-13.4.0`）。

### 21.1 P0

#### A1 · 指标详情 Highlights 写死 `—`

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗ 明确 bug；**优先级** P0；**归属** P1 指标中心
- **规格要求**（§6.2）：Highlights 的每个数字跟随能力位；`stats.supported=false` 显示 `—`，为 true 时显示真实 samples / active series / last received。
- **上游要点**：SigNoz `MetricDetails/MetricDetails.tsx:194` 渲染 `<Highlights metricName=... />`，由独立组件按接口统计值展示；Drawer 同时包含 `DashboardsAndAlertsPopover`、`Metadata`、`VolumeControlSection`、`AllAttributes`（`MetricDetails.tsx:193-212`）。
- **当前实现**：`metrics-explorer.tsx:643-661` 三个 `<strong>` 都为常量 `'—'`，只用 `stats?.supported` 决定小字文案；`metric_extras_api.go:104-120` 目前始终返回 `supported:false`，掩盖了这个 bug。
- **差距**：即使数据源支持 stats（`capabilities.stats=true`）页面也不会显示值；且无 `last_received` 字段映射。
- **DoD**：`stats.supported=true` 且返回 samples/series/lastReceived 时三块显示格式化数字（大数用 k/M，时间用本地化）；为 false 时显示 `—` + 原因；单测覆盖两种分支。
- **回归**：`scripts/test/ui-metrics-dashboard-studio.mjs` 增补 supported=true 的 mock（可走源 mock）/或 Go 侧 `metricExtras` 单测 + 前端组件测试。

#### A4 · Inspect 深链只恢复 matchers

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐ 部分完成；**优先级** P0；**归属** P1 指标中心
- **规格要求**（§6.4、§15.2）：Summary / Details / Inspect 刷新、后退、深链均可恢复；URL 保存时间窗、matchers、聚合选项。
- **上游要点**：SigNoz Inspect 把 `currentOptions/appliedOptions` 放在 reducer 中（`useInspectMetrics.ts:26-86`），过滤表达式进 react-query key（`:114-130`），取消通过 `queryClient.cancelQueries` + 上升沿复位（`Inspect.tsx:112-130`）。
- **当前实现**：`metrics-explorer.tsx:808-815` 只读 `sp.get('matchers')`；`:817-828` 的 `draft/applied/range` 全部固定默认；`runInspect`（`:851-875`）把 `from/to/it/ib/is/iby` 写入 URL 但后续不读回。
- **差距**：刷新/分享链接丢失 30min 窗口与 `latest/sum/avg/...`、bucket、by 选项。
- **DoD**：`readInspectState(sp)` 统一解析 `matchers/from/to/it/ib/is/iby`（非法值回退默认并给一次性提示）；首屏自动 run 使用 URL 值；`popstate` 恢复；单测/浏览器测试覆盖。
- **回归**：新增 `ui-metrics-dashboard-studio.mjs` 断言：设置非默认聚合→复制 URL→刷新→Applied 文本一致。

#### A5 · Inspect 无自动化测试

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗；**优先级** P0；**归属** P1 指标中心
- **规格要求**（§15.2）：30min 边界、50 series 截断、缺值断线、取消竞态测试通过。
- **上游要点**：SigNoz 用 `isCancelled` 上升沿复位防止取消竞态（`Inspect.tsx:112-130`），取消分支优先于 loading/refetching 渲染（`:200-208`）。
- **当前实现**：无 `metric_extras_api` 的 Go 测试；前端 `ui-metrics-dashboard-studio.mjs:238-246` 只断言自动运行与 Applied/PromQL 文本。
- **DoD**：
  - Go 单测：>30min 返回 400；`len(series)>50` 时 `truncated=true`；`points>5000` 截断；PromQL 语法错返回 400；variables 不可用返回明确错误。
  - 前端：取消后显示“已取消；保留上次成功结果”；再次 Run 从 loading 上升沿清除 cancelled；迟到响应不覆盖新结果（用可控延迟 mock）。
- **回归**：新增 `scripts/test/ui-metrics-inspect.mjs`（或并入 studio 套件）+ `metric_extras_api_test.go`。

#### D5 · UI 回归里的固定 `true` 断言

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗；**优先级** P0；**归属** 测试工程
- **证据**：`scripts/test/ui-metrics-dashboard-studio.mjs:428`：
  ```js
  check('键盘方向键移动面板并支持 Undo/Redo', true);
  ```
- **差距（第四轮扩大）**：不只是该条断言恒真——脚本的 `waitFor(fn, timeoutMs)`（`:571-581`）**超时返回 false、不 throw**，而脚本中大量 `await waitFor(...)` 的返回值被忽略（如 `:197-198, 211-212, 216, 234-237, 246-252, 259-274, 420-427`）；键盘用例 `:420-427` 虽做了真实事件与 DOM 等待，但最终 `:428` 仍写死 `true`。因此这些步骤失败时脚本可静默通过（假绿）。
- **DoD**：① `waitFor` 超时抛错（或每条 `await waitFor(...)` 都断言其返回 true）；② `:428` 改为读取最终 `data-grid-x` 与 Undo/Redo 状态的真实断言（ArrowRight→x+1、mod+z→回原值、Shift+Ctrl+Z→x+1、Shift+Arrow→w/h 变化、按钮 disabled 状态）；③ 全脚本的 `check(name, expr)` 必须由真实 DOM/API 读取得出，禁止字面量 true。
- **回归**：改完后人为破坏键盘/Undo 功能，脚本必须失败（先验证假绿修复有效）。

#### D1 · 旧 `dashboards` 表仍被 CREATE

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗；**优先级** P0（clean schema 承诺）；**归属** 存储
- **规格要求**（§12）：新项目直接采用 clean schema，不保留旧 `dashboards` 表。
- **当前实现**：`server/internal/control/store.go:137-140` 仍在建表，`:901` 留有 `// ---------- dashboards ----------` 注释；全仓无读写。
- **DoD**：删除建表语句与注释；`store.go` 用 `grep -n "dashboards("` 不再命中；`go test ./server/internal/control/...` 通过；若有旧开发库需在文档注明重建方式（`--fresh`）。
- **回归**：`control` 测试断言 sqlite_master 不存在 `dashboards` 表（除 `dashboard_docs/versions/stars`）。

### 21.2 P1（体验/能力）

#### B1 · Builder 类型感知与指标联想

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P1；**归属** Explore
- **规格要求**（§5.3、§6.6）：Builder 是由 metric type / temporality / monotonicity 推导的引导式编辑器；按类型限制 time/space aggregation；无法安全解析时切 Code 保留原文。
- **上游要点**：
  - SigNoz `MetricDetails/utils.tsx:63-196` `getMetricDetailsQuery`：sum→rate/sum（非单调 cumulative sum 的 time/space 都是 avg；delta sum 保持 sum）；gauge→avg/avg；summary→noop/sum；histogram/exp-histogram→noop/p90（bucket 面板 count）；unknown→noop/noop。
  - `hooks/queryBuilder/useQueryBuilderOperations.ts:171-368` `handleMetricAggregateAtributeTypes` 按 `ATTRIBUTE_TYPES` 设置 time/space 算子选项，未知名 metric 显式给出 unknown 算子集；选类型变化时重置 aggregations。
  - `constants/queryBuilderOperators.ts:412-520`：Sum 只有 Rate/Increase 时间算子；Gauge 有 Latest/Sum/Avg/Min/Max/Count/Count Distinct；Histogram 空间算子为 P50/P75/P90/P95/P99 等。
  - `constants/queryBuilder.ts:280-316` `toAttributeType` 规定非单调 cumulative sum 才视作 Gauge。
  - 上限参考 `MAX_QUERIES=26`、`MAX_FORMULAS=20`（本平台按 §5 收紧为 8+8）。
- **当前实现**：`src/lib/promQuery.ts:17-27` 只区分 counter/histogram/summary/其他；`buildBuilderExpr`（`:97-132`）histogram 固定 0.9；`PromQueryRow.tsx:262` datalist 为空、`:306-365` 下拉固定；`metricType` 由 metadata 读取（`explore.tsx:441-459`、`SignalExplorer` 选中回填 `metricTypes`）。
- **差距**：
  1. 指标输入无 catalog 候选（datalist 空），只能手输；
  2. time/space 下拉不随类型变化，可给 counter 选 avg、给 gauge 选 rate；
  3. unknown 类型只给警告但仍落 `avg(metric)`；未提供显式选择；
  4. temporality/monotonicity 未进入模型（Prometheus metadata 不提供时应有“未知—显式选”分支，而不是猜测）。
- **DoD**：输入 metric 时用 `fetchCatalog({q, limit})` 填 datalist（debounce 300ms）；选择/识别 type 后按类型重设 time/space 选项与默认值；不合法组合不可选；unknown 显示“必须显式选 has_value / avg”并阻止默认 counter；Code 切 Builder 解析失败时保留 Code + 提示；测试覆盖 5 类型 × 默认/限制。

#### B2 · Quick Filters 完整语义

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P1；**归属** Explore
- **规格要求**（§6.3）：Selected/Related/All 三区；IN/NOT IN；仅此项/全选/清除；高基数前 10 可搜索加载更多；数据重取期间保留刚取消的旧值（stale exclusion）；重复 key 禁用；清空只清管理算子；多 query 显示同步哪条。
- **上游要点**：
  - `FilterRenderers/Checkbox/checkboxFilterQuery.ts:25-36`：`SELECTED_OPERATORS = ['=', 'in']`、`NON_SELECTED_OPERATORS = ['!=', 'not in', 'nin']`、`MANAGED_OPERATORS = ['=', '!=', 'in', 'not in']`（清空只动这些，手写 CONTAINS/EXISTS 保留）。
  - `deriveCheckboxState`（`:91-139`）：无子句=全选；IN/= 仅列出值 checked；NOT IN/!= 除列出值外全 checked。
  - `applyCheckboxToggle`（`:142+`）：Only/All 覆盖处理；IN 增删数组；NOT IN 转排除集合；`useCheckboxFilterState.ts:21-57` 重复 key 禁用原因 `FILTER_DISABLED_REASON`。
  - `v2/itemRules.ts:39-163` 用规则表推导 section（selected/related/all_values）与 checkedState；`v2/useSectionedValues.ts:62-120` 组 section、去重、合并 selected。
  - `v2/useStaleRelatedExclusions.ts:11-36`：`selectionAtLastFetchRef` 记录每次 fetch 开始前的选中值；`isRefreshing` 期间返回被移除的旧值，新数据到达后清空。
  - `QuickFilters.tsx:136-171` 的顶部 Reset 会清空 active query 的全部 filters（与单元级 onClear 仅清 managed operators 不同，本平台需明确采用哪一个；建议“标签级清除”用 managed operators 语义）。
- **当前实现**：`src/components/explore/QuickFilters.tsx` 有三区渲染、IN/NOT IN、仅此项、重复 key 禁用、按标签清除；`valuesFromResult`（`:264+`）用当前结果 labels 生成 Related；无 `isRefreshing`/stale 逻辑；无搜索输入、无全选/加载更多（只有前 10 + 展开全部）。
- **差距**：见上；另 Related 依赖当前结果，空结果时 Related 为空。
- **DoD**：`QuickFilters` 增加 `refreshing` 属性；按 `useStaleRelatedExclusions` 保留待刷新值；每个标签支持搜索（300ms debounce）、全选、清除；值列表超过阈值用本地分页/加载更多；Related 同时合并 metadata 值与结果值；单测覆盖 IN/NOT IN 切换、重复 key、stale 保留、search 过滤、全选/仅此项。

#### B3 · Signal Explorer 补齐

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P1；**归属** Explore
- **规格要求**（§6.6）：最近使用/收藏、已选指标、搜索词进 URL、滚动哨兵分批、5min 缓存/in-flight/LRU20/失败不缓存、目录截断时 `__name__` 远端搜索回退合并、仅展开一个指标与一个 label key。
- **上游要点**：
  - Grafana `SignalExplorer.tsx:66-122` 每个 query 一张 card（Mixed 下每卡解析自己的 datasource）；`:136-193` 卡片/选中状态随 ds/range 变化清理；`:171-185` 仅首卡默认展开一次。
  - `MetricsList.tsx:74-131` 一次只展开一个 metric/label；`:210-243` 批量 `visibleCount` + 滚动哨兵 `useLoadMoreSentinel` + 加载后焦点移到首条新行；`:249-265` `truncated` 时状态文本“showing X of at least Y”。
  - `metricResourceClient.ts:35-63` TTL 5min、promise 级缓存、失败删除、从请求开始计时；`:78-128` generation 失效让同 key 重新请求；`:135-137` `rangeKey` 以原始相对串为身份（相同相对范围命中缓存）。
- **当前实现**：`SignalExplorer.tsx:14-140` 搜索/分页（按钮 loadMore）、标签展开、缓存 key 含 generation；`:144` 已显示/共；无最近/收藏；搜索词仅 local state；无 `__name__` 回退；无滚动哨兵/焦点管理；`resourceCache.ts` 使用 Map LRU 40/100（catalog 20、metadata 100）。
- **DoD**：搜索词写 URL（canonical 参数如 `sxq` 或放 `queries` 外白名单）；滚动哨兵自动加载下一批并保持焦点；选中指标/最近使用持久化；catalog `truncated=true` 时用 `__name__=~"..."` 远端二次查询；空/错误/加载状态不互相遮挡。测试覆盖搜索→选择→展开标签→加载更多→URL 往返。

#### B4 · Query tabs 与 Mixed datasource

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗；**优先级** P1；**归属** Explore
- **规格要求**（§6.6）：`Query tabs`（新建、重命名、关闭）；Toolbar datasource（可 Mixed）；query row 可指定 datasource。
- **上游要点**：Grafana Explore `ExplorePaneContainer.tsx` 管理每个 pane 的多 tab；`ExploreToolbar.tsx:73-100` 渲染 datasource picker/time/refresh；`SignalExplorer.tsx:63-122` 说明 Mixed pane 下每张 query card 显示自己的 datasource 目录。SigNoz `Explorer.tsx:95-176` 以“单位不同则强制 1 chart/query”。
- **当前实现**：pane 有 `paneNames` 重命名（`explore.tsx:728`），无 tab 切换；Prometheus 固定（`PromQueryRow.tsx:109`）。
- **DoD**：pane 内维护 tab 数组（每 tab 含 queries+名字+id，URL canonical 化），新建/重命名/关闭/切换不丢状态；datasource 选择器至少支持 Prometheus + 未来 Source 接口，Mixed 时每个 target 保留 datasource ref；无新数据源时选择器可先禁用但结构留好。属于较大改造，建议在 B1/B2 后进入。

#### B5 · Saved View 深链与复制链接

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗；**优先级** P1；**归属** Explore
- **规格要求**（§6.5）：支持复制链接、URL 打开、只替换 query 与时间设置、不丢 inspect/history 旁路状态；偏离显示未保存标记。
- **上游要点**：SigNoz `useSavedViewActions.ts:52-142` 用 `viewKey` URL 参数标识当前 view，`selectView` 通过 `handleExplorerTabChange(..., {query, viewKey})` 进入，`resetView` 只在关闭 view 时删除 `SAVED_VIEW_URL_PARAMS`，不清时间和其它参数；`useLastUsedView`/`useRestoreLastUsedView`（`SavedViewsRestore.tsx:6-14`）在裸 explorer 上也恢复上次 view；`useSavedViewsList.ts:15-24` 按 `createdBy === user.email` 分“我创建的/他人创建的”。
- **当前实现**：`explore.tsx:596-615` 点击 view 后替换 queries/时间，不写 URL 参数标识；`SavedViewsPanel.tsx` 无复制链接。
- **DoD**：URL 增加 `view=<id>`（白名单）；初始化时 `GET /api/v1/saved-views/{id}` 应用；打开后修改时显示“当前查询已偏离视图”；“复制链接”复制带 `view` 的当前绝对/相对时间 URL；无权限/不存在 404/403 给明确提示；刷新/后退保持 view 状态。

#### B6 · Rich History 加入 Saved Views

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗（小项）；**优先级** P1；**归属** Explore
- **规格要求**（§6.6）：卡片支持运行/复制查询/收藏/评论/复制短链/加入 Saved Views。
- **上游要点**：Grafana `RichHistoryCard.tsx:294-320` 提供 copy/delete/star 按钮；query library 项在 `RichHistoryQueriesTab` 中单独动作（本平台映射为 Saved Views）。
- **当前实现**：`HistoryPanel.tsx:167-190` 有运行/复制查询/复制链接（当前页 URL）/加仪表盘/删除；`explore.tsx:629-680`。
- **DoD**：卡片增加“保存为 Saved View”按钮 → 打开名称/可见性输入（或复用 SavedViewsPanel 表单）→ POST `/api/v1/saved-views`，成功后 toast 并刷新 views 列表；浏览器测试覆盖。

#### B9 · `__expr__ math` 仅四则运算（缺函数/比较/逻辑/幂/模/一元）

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗；**优先级** P1；**归属** 查询内核 / Explore
- **上游事实**：Grafana 13.4 的 math 表达式在 server 端 `pkg/expr/mathexp` 执行：内置函数 `abs/log/nan/is_nan/inf/infn/is_inf/null/is_null/is_number/round/ceil/floor`（`pkg/expr/mathexp/funcs.go:9-71`）；一元 `!`、`-`（`exp.go:201-207`）；二元 `+ - * / ** % == != > >= < <= && ||`（`exp.go:593-660`）；前端文档也列出 `abs/is_inf/is_nan/is_null/is_number/log/round/ceil/floor/inf/infn/nan/null`（`public/app/features/expressions/components/Math.tsx:66-120`）。Grafana 还支持 `reduce/resample/threshold/classic_conditions/sql` 等其他表达式类型（`features/expressions/types.ts:8-18`），本平台规格明确只取 `math`。
- **当前实现**：`server/internal/metricquery/expression.go:205-363` 递归下降只解析 `+ - * /`、括号、数字、`$RefId`（`$` 后 `[A-Z][A-Z0-9]*`，`:327-337`）；`calculate`（`:239-254`）只有四则，除零丢弃该点；无函数、无比较/逻辑、无幂/模、无一元运算；两个 series 运算做笛卡尔积 + 同 timestamp 连接（`binaryValue.resolve:153-203`），不按 labels 匹配，name 为 `"left op right"`；标量结果点 ts=0（`:222-224`）。
- **差距**：Grafana Dashboard JSON 里的 `$A > 0`、`abs($A)`、`$A && $B`、`$A ** 2`、`$A % 2` 等常见公式在本平台会 400；`RefId` 只允许大写字母数字（`$a` 报“缺少 refId”）。
- **DoD**：至少实现 13 个内置函数、一元 `-`/`!`、比较与逻辑运算符、`**`/`%`，并保持 NaN/null 语义；或者显式声明“只支持四则”，在 §5.4/§15.1 改写为与上游不同的受限子集，并在导入/公式执行时报出明确“不支持”的原因。回归：为每个函数/运算符补 `plan_test.go` 风格的表达式用例（含 NaN、除零、缺 refId、多 series 匹配）。
- **回归要求**：`metricquery` 单测覆盖函数/运算符矩阵；Explore 公式执行 UI 回归至少覆盖一个函数和一个比较表达式。

#### B10 · 失败响应会丢掉“上次成功结果”图表

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗（深挖新发现，代码级 bug）；**优先级** P1（P0 边界可议）；**归属** Explore
- **现状**：`src/pages/explore.tsx:216-222` 在 `result.state === 'error'` 时 `setCell({...prev, current: result, error})`（`result` 是 `ErrorResult`，`series` 为空数组，见 `metricquery/types.go:121-141`）；`ExploreResult.tsx:78-80` 同时算 `result = cell?.last ?? cell?.current`（优先上次成功）与 `current = cell?.current ?? cell?.last`，随后 `series = current?.series`；`:150` 图表条件是 `result && series.length > 0` → error 结果为 `series=[]`，图表/表格/图例全部不渲染，只剩错误条，与规格 §6.6/§15.2“保留上次成功结果”相反。取消路径（`:233-237`）与网络异常路径（`:239-245`）不改 `current`，所以保留有效；只有后端返回 error result 时失效。
- **DoD**：统一 `series` 与 `result` 的来源（refresh 失败时继续用 `last.series` 渲染并保留错误条、在图表上打“结果来自上次成功运行”标记）；不要用 `current` 覆盖成功后失败的数据用于显示。回归：mock 一次成功 → 一次 400 → 断言旧图表仍在、错误条显示、再次成功替换。

#### C1 · Dashboard auto refresh

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗；**优先级** P1；**归属** Dashboard
- **规格要求**（§7.1/§7.4/§7.10）：DashboardDoc 支持 `refresh`，可保存 refresh interval；顶栏/工具条触发刷新。
- **上游要点**：Grafana `SaveDashboardDrawer`/`getRawDashboardChanges` 把 refresh 作为可保存字段（`getDashboardChanges.ts:90-112`）；Explore 每 pane 有 refreshInterval（`ExploreToolbar.tsx:81-84`）；Dashboard 由 time/refresh 控制完整刷新链路。
- **当前实现**：`DashboardSettingsDrawer.tsx:176-183` 下拉 `""/10s/30s/1m/5m/15m` 写入 `doc.refresh`；`dashboard.tsx` 无 `setInterval`/自动刷新调用；`useDashboardData.ts` 只在输入变化时请求。
- **DoD**：解析 `doc.refresh`（秒/毫秒），到点调用 results retry（不重载整个页面）；每轮刷新取消上一轮 `AbortController`；页面隐藏时可暂停（visibilitychange）；保存抽屉 `saveRefresh` 已可控制；测试覆盖 refresh=2s 后请求次数增长与 unmount 清理。

#### C2 · Dashboard links 与 Panel links

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗；**优先级** P1；**归属** Dashboard
- **规格要求**（§7.1 `links?: DashboardLink[]`；结论 4 提到 panel links）：Dashboard 顶栏链接（dashboards/links 类型、title/url/icon/targetBlank/tooltip）、Panel `links` 渲染。
- **上游要点**：
  - `DashboardLinkRenderer.tsx:31-101`：`getLinkSrv().getAnchorInfo(link)` 得到 title/href/tooltip；`link.type === 'dashboards'` 渲染 dynamic dashboard 列表，否则 `DashboardLinkButton`；URL 经过 `sanitizeUrl`；编辑态有 EditActionsPopover（edit/duplicate/delete）。
  - `DashboardLinksControls.tsx` 提供新增/编辑入口；`settings/links/LinkEdit.ts` 维护编辑动作。
- **当前实现**：`model.ts:316-321` 只把 `doc.links` 的 title/url 纳入变量 usage 扫描；`PanelRenderer.tsx` 无 `panel.links` 渲染；UI 无 links 编辑入口；导出会原样保留 links JSON。
- **DoD**：View 模式渲染 Dashboard links（title 支持变量插值、`targetBlank`、`sanitizeUrl` 拒绝 javascript:/data:、`dashboards` 类型渲染当前环境 dashboard 链接列表）；编辑模式支持增删改排序；panel `links` 在面板头/面板菜单展示；测试覆盖 safe/unsafe URL、变量插值、往返导入导出。

#### C3 · TablePanel 排序/分页与字段渲染

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗；**优先级** P1；**归属** Dashboard 面板
- **规格要求**（§7.2 table）：排序、分页、字段格式化、阈值色。
- **上游要点**：Grafana `plugins/panel/table/TablePanel.tsx:160-250` 使用 `TableNG`，`enablePagination`/`pageSize`、`sortByBehavior/onSortByChange`、列 resize、列 sidebar、`TableNG` 读 `fieldConfig` 逐字段格式化与阈值；pagination 受 `options.enablePagination` 控制，fit-content 场景有专门 uncapped 逻辑（`:185-196`）。
- **当前实现**：`PanelRenderer.tsx:618-694` 把 series 转置成固定列（Series/Labels/Last/Avg/Min/Max）；无排序状态、无分页、无列显隐/resize；`formatCell`（`:1004-1007`）只取 defaults；只有 Last 列走 `computeFieldDisplay`。
- **DoD**：行模型按 field 处理（至少支持 series/labels/时间点列）；点击表头排序（升/降/清除）、分页控件（pageSize 10/25/50 + 总数）；每列独立应用 fieldConfig overrides/mappings/thresholds/unit；`noValue`/空行处理；测试覆盖排序稳定性、分页、override 命中列、长表虚拟化。

#### C4 · P1 面板真实语义（gauge/bargauge/piechart/barchart/histogram/heatmap）

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P1；**归属** Dashboard 面板
- **规格要求**（§7.2）：P1 用 ECharts 真实渲染；histogram/heatmap 为分布语义。
- **上游要点**：Grafana 各 core panel 读取 DataFrame fields 并应用 fieldConfig（`displayProcessor`/`fieldOverrides`/`thresholds`）；Histogram 变换器（`features/transformers/standardTransformers.tsx:362` histogram）按 bucket 分桶，非“最后一值柱状图”。
- **当前实现**：`PanelRenderer.tsx:765-866` BarGauge/Pie 用 `lastNumericValue`；`CategoricalPanel:869-950` 让 barchart/histogram/heatmap 共用柱状渲染（heatmap 仅单列 `data.push([0, y, last])`）。无 reduce 计算选项（`REDUCE_TO_VALUES` 未实现）。
- **DoD（分阶段）**：
  - P1a：Gauge/BarGauge 支持 reduce（last/avg/min/max/sum）+ min/max thresholds；Pie 支持按 series 最后值/总和与颜色。
  - P1b：Histogram 消费 `_bucket`/le labels（或 histogram 变换结果）按 bucket 输出柱状；Heatmap 支持 x=时间桶、y=bucket 的二维矩阵；barchart 支持 category/time 轴。
  - 测试：固定输入 series 断言分桶数、reduce 值、空值/缺值行为。

#### C5 · Transformations 真实执行（frame/field 模型）

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：✗（当前仅模拟）；**优先级** P1；**归属** Dashboard 数据层
- **规格要求**（§7.2/§7.9）：白名单 `organize/renameByRegex/filterFieldsByName/merge/calculateField` 可执行；未知 transformation 阻塞面板并保留配置；删除/编辑展示影响。
- **上游要点**：
  - Grafana `features/transformers/standardTransformers.tsx` 注册了 30+ 变换器（reduce、filterFieldsByName、renameByRegex、filterByRefId、filterByValue、organize、joinByField、seriesToRows、concatenate、calculateField、labelsToFields、groupBy、sortBy、merge、histogram、rowsToFields、configFromData、prepareTimeSeries、convertFieldType...），都基于 DataFrame/Field 数据模型。
  - `organize` 支持 indexByName/renameByName/excludeByName；`renameByRegex` 改字段名；`merge` 合并多 frame；`calculateField` 用表达式生成新字段。
- **当前实现**：`src/components/dashboards/fieldConfig.ts:406-464` 的 `applyPanelTransformations(series, transformations)` 只接受 `QuerySeries`，`organize`/`renameByRegex`/`filterFieldsByName` 改的是 labels（而非字段名）；`merge` 仅命名；`calculateField` 仅返回 warning；没有 DataFrame 模型；`panelUnsupportedReason` 会因未知 transformation 阻塞，但白名单内的 5 个多数名不副实。
- **差距**：当前“能导入带白名单 transformation 的面板”≠“能正确执行”；需要在 dashboard 数据层引入轻量 frame 模型（fields: name/type/values/labels + config），transform 管线在渲染前执行，`QuerySeries → Frame` 适配层保持 Prometheus 路径兼容。
- **DoD**：定义 `DataFrame/Field`（最小字段集）；实现 5 个白名单 transformation 的真实语义（含 options 校验、错误/警告隔离）；未知 transformation 仍阻塞但不影响其它面板；测试用固定 frame 断言变换结果（字段删除/重命名/重排/合并/calculateField 数值正确）；导入报告 `applied.transformations` 与实际执行一致。
- **精确语义（第二轮补读，见 §25.13.5）**：Grafana `organize` = filterFieldsByName(includeByName/excludeByName) → orderFields(indexByName/orderByMode) → renameFields(renameByName)，作用于 DataFrame fields；`renameByRegex` 匹配/写 `displayName`；`filterFieldsByName` 的 include/exclude 支持 names/pattern/变量；`merge` 只按“所有 frame 共有的 key 字段”合并（无共同字段则原样返回）；`calculateField` 有 reduceRow/cumulative/window/binary/unary/index/template 7 种模式。

#### C6 · Data links 完整能力

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P1；**归属** Dashboard 面板
- **规格要求**（§7.2）：data links 内置变量包含 `__series.name`、`__field.name/displayName`、`__field.labels.*`、`__value.time/numeric/text/raw/calc`、`__from`、`__to`、`__url_time_range`、`__all_variables`、`__data.fields.*`；仅允许站内/#/http/https。
- **上游要点**：Grafana `grafana-data/src/utils/dataLinks.ts:12-27` 内置变量常量；`panel/panellinks/link_srv.ts:164-241` 还生成 `__field.labels.*`、`__data.fields.*`（含 `.numeric/.text`）的变量建议；`link_srv.ts:305, 356` 用 `sanitizeUrl` 清洗 href。
- **当前实现**：`fieldConfig.ts:343-400` 支持大部分 `__` 变量并 `isSafeLink` 拒绝危险协议；但无 `__data.fields.*`、`__url_tab_state`；`PanelRenderer.tsx:955-970` 只渲染 `links.slice(0,3)` 的数据链接条，table 不着色/点击链接；只有 timeseries 点点击取 `display.links[0]`（`:550-565`）。
- **DoD**：补齐 `__data.fields.*`（至少 name/numeric/text）；table 单元格支持点击打开 data link；渲染不再硬截断 3 条（可换行或菜单）；继续拒绝 `javascript:/data:/vbscript:/file:`；测试覆盖每类变量、危险协议、表格点击。

#### C7 · Panel Editor 与 Grafana 13.4 对齐缺口

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P1；**归属** Dashboard 编辑
- **规格要求**（§7.7）：三栏（查询侧栏 350/折叠 260/数据最低 400/viz 比例 .45/底区 150 折叠）；Query/Expression/Transformation/Alert 四类卡（Alert 按 §25.14.2 应为只读查看/跳转，不是规则编辑器）；Query Options 条（点击打开详情、blur/Enter 提交、只读 Interval 高亮、横向滚动）；splitter 宽度本地持久化；面板编辑也进统一 Undo/Redo。
- **上游要点**：`panel-edit/PanelEditNext/constants.ts:19-50, 124-128` 四类卡与常量；`:87-127` 删除确认与卡片高度/Footer；`QueryOptionsBar.tsx:46-122` 计算真实值、未明确设置高亮、Interval 只读、点击开侧栏、溢出渐变；`PanelEditor.tsx:157-225` 生命周期，其中 `:188-193` 明确留有 `TODO add support for undo/redo within panel edit`（本平台应补上而不是照搬）。
- **当前实现（深挖核对）**：`PanelEditor.tsx:48-440` 三栏布局、QueryCard/TransformationCard/Defaults/Overrides 已实现；QueryCard 已有折叠、`hide`、`disabled`（Enabled/Disabled 按钮）、复制、删除（`:438-500`）；`dashboard.tsx:615-620` 把修改经 `commitDoc` 进 Undo/Redo（补齐上游 TODO）；**缺口**：无 Alert 卡、Query Options 是常驻输入（非点击打开详情侧栏）、splitter 宽度/折叠无 localStorage 持久化（全文件无 localStorage）、CSS 默认 `--pe-left:306px/--pe-right:316px`（`styles-dashboard-studio.css:1123-1124`，非 Grafana 350/260/400 常量）、`stacked` 状态只切换按钮文案（`PanelEditor.tsx:76, 198-201`）无布局效果（假切换）。
- **DoD**：明确 Alert 只做只读查看/跳转（Grafana 13.4 的 `AlertEditorRenderer` 也只是 `RulesTable` 或空态引导，不提供告警规则编辑，见 §25.14.2，故与 §17 一致）；Query Options 条点击项打开侧栏编辑并 blur/Enter 提交；splitter 宽度/折叠状态存 localStorage key（Grafana 用 `QUERY_EDITOR_SIDEBAR_{SIZE,WIDTH,COLLAPSED}_KEY` + `STACKED_VIEW_KEY`）；query/transformation 卡支持 disabled/hide；删除 expression/transformation 有确认说明。
- **补充对照（§25.14.2）**：Grafana 还有拖拽排序（`DraggableList`）、多选批量（删除确认列出具体项 + “不能撤销”、批量隐藏、批量换数据源且排除 expression）、转换器 Filter/Editor/Help/Debug 分块 `ErrorBoundaryAlert`、stacked/single 两种渲染器与空状态；本仓库均无，可按优先级选择导入。
- **补充对照（§25.17.1）**：Grafana Query Options 是 `QueryOptionsOverlay` 覆盖式左滑侧栏（内容 `inert` + `blur(10px)`，宽 500；`QueryEditorDetailsSidebar` 对 number/time 字段在 onBlur 校验并提交，关闭前先 blur 活跃输入）；Stacked Editor 有选中卡片钉顶+滚动同步、`DatasourceErrorAlert`、每项 `StackedAddBar`。obs 均无。

#### C8 · Panel 菜单与快捷键

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P1；**归属** Dashboard
- **规格要求**（§7.8）：菜单 查看(v)/编辑(e)/Explore(p x)/Inspect(i)/时间设置/更多（复制 p c、复制面板 p d、粘贴 p v、复制样式、粘贴样式、图例 p l、Help）/分享(P5)/删除(p r)；`d s` 设置、`d r` 刷新、`t +/=/-/a/left/right`；输入框不误触。
- **上游要点**：`PanelMenuBehavior.tsx:133-190` 分享子菜单 link/embed/snapshot；`:213-237` copy；`:329` Help→Inspector；`:399-421` copy/paste styles；`:384` remove。`keyboardShortcuts.ts:78-387` 键位表：v/p u/p e/p s/i/p x/p l/p c/d r/t +/=/-/ctrl+z/t a/t left/right/mod+o/e/d s/mod+s/p r/p d/p v/d shift+c/e。
- **当前实现**：`PanelRenderer.tsx:237-310` 只有 view/edit/explore/inspect data/panel JSON/time-range/copy/duplicate/legend/delete；`dashboard.tsx:769-835` 实现 v/e/i/p x/p c/p d/p r/p l/mod+s/t +/-/a/arrows/d r/d s；无 `p v`、`p u/p e/p s`、样式复制粘贴、Help；菜单无 roving focus/aria-menu 键盘环。
- **DoD**：补齐菜单项（按 P5 边界可隐藏 share）；`p v` 绑定 `pastePanel`（已存在 `:487`）；样式复制/粘贴（fieldConfig 深拷贝到剪贴板）；Help 打开对应 Inspect Help 页签；菜单支持 roving focus 与 Esc 关闭；每项 aria/快捷键提示与 action id 共用定义。

#### C9 · Grid 落位与时间边界对齐

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P1（行为对齐）；**归属** Dashboard 网格/时间
- **规格要求**（§7.6/§7.4）：新面板 8×6 起、12×8 新行、高度扩展最多 20；重叠找最近合法位（不是无条件下推）；panel `timeFrom` 在相对父时间下可超出父窗口（Grafana 语义）；`zoomBehavior` 影响缩放范围。
- **上游要点**：`layout-default/findSpaceForNewPanel.ts:11-131` 明确 NEW_PANEL_MIN_WIDTH=8/MIN_HEIGHT=6/WIDTH=12/HEIGHT=8，scan row-by-row，新行 `y>=maxY` 直接 12×8，否则 fillEmptySpace 先扩宽度再扩高度且最多 20；`core/constants.ts:2-4` 24 列/30px/8px；Grafana timeFrom 只相对时间生效（本平台已有绝对父时间 warning），但不会 `Math.max(parent.from, ...)` 裁剪。
- **当前实现**：`layout.ts:27-65` 默认 maxWidth 12/maxHeight 8 且无 `maxY` 新行 12×8 逻辑；`resolveCollisions`（`:118-134`）对每个重叠面板向下推到 blocker.y+blocker.h；`timeRange.ts:17-28` 用 `Math.max(parent.from, ...)` 限制 from 不小于父 from；`zoomBehavior` 解析但无消费者。
- **DoD**：移植 findSpaceForNewPanel 的“新行 12×8、旧行先宽后高（高≤20）”算法；碰撞改为寻找最近合法位置（或与 Grafana 一致的最小位移）；`timeFrom` 允许早于父 from（保留绝对父时间 warning）；实现或移除 `zoomBehavior` 解析；测试覆盖 findSpace 几何与 timeFrom 超窗。

#### C10 · Dashboard URL 参数与实现对齐

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P1/P2 之间（一致性）；**归属** Dashboard URL
- **规格要求**（§7.5）：canonical 参数表列了 `drow`、`shareView`、`autofitpanels`、`editview`（`settings/...`、`variables/...`）、`_dash.hideTimePicker`。
- **上游要点**：`DashboardSceneUrlSync.ts:33` 的参数列表为 `['inspect','viewPanel','editPanel','editview','autofitpanels','shareView','drow']`；`:76-130` 对 editview/viewPanel/editPanel 有“规划态拒绝/无效清理/hold editPanel”逻辑。
- **当前实现**：`dashboard.tsx:1295-1301` 白名单含 12 个参数；`drow`/`shareView` 无消费；`editview` 只用 `settings`（`patchParam({ edit: '1', editview: 'settings' })`）；`inspectTab` 由 `InspectDrawer.normalizeTab` 归一化（7 值）。
- **DoD**：二选一对齐：要么在 §7.5 标注 `drow/shareView` 为 P5 占位且从白名单移除（清理 URL 时提示），要么实现 `drow` 滚动到 row 与 `shareView` 打开分享占位；`editview` 明确支持 `settings` 与 `settings/variables`；`inspectTab` 文档同步为 7 值（本轮已改）。

#### C11 · Browse facets 与 draft 定稿

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P1；**归属** Dashboard Browse
- **规格要求**（§6.6/§7.0 Browse 行）：全字段搜索、tag/starred/datasource/panel type/created-by 过滤，全部服务端执行；**draft 过滤已定稿从规格删除**（本平台不实现 Grafana `draftsOnly`，本地未保存草稿仅用于编辑态保护，不进入 Browse 过滤）。
- **当前实现（已修复）**：前端列表调用服务端 `facets`（`ListDashboardFacets` 全量聚合 tags/datasources/panelTypes/creators，不再首屏拉 100 条自行聚合）；`ListDashboardsFiltered` 支持 q（title/description/tags_json/doc_json）、tag、created_by、starred/datasource/panel_type、sort/order/limit/offset；`draft` 不进入本平台数据模型，规格已删除相关字样。
- **DoD（已落地）**：后端列表响应返回 `facets {tags,datasources,panelTypes,creators}`（`ListDashboardFacets` 基于全部数据聚合，不受分页影响）；前端不再首屏拉 100 条聚合；**draft 字样已从 §6.6/§7.0 规格删除**；测试 `TestListDashboardFacetsCompleteBeyondFirstHundred` 覆盖 120 条数据（唯一 tag/creator/datasource/panelType 落在第 120 条）下分页 100/still total 120 且 facets 完整。

#### C12 · 变量 refresh 三策略

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P1；**归属** Dashboard 变量
- **规格要求**（§7.3）：`refresh=0/never`、`1/onLoad`、`2/onTimeRange`；默认 custom 无刷新、query=load、interval=time-range；只有上游值变化才刷新下游；循环依赖 warning。
- **上游要点**：Grafana `features/variables/utils.ts` 变量类型与 URL 解析；`dashboard-scene/variables/utils.ts:26-42` 依据 `variableDependency.hasDependencyOn` 构图；`VariableControls.tsx:58-88` 隐藏三态。
- **当前实现**：`useDashboardData.ts:120-170` 的签名总是包含依赖值（除 cycle 外）；rangeKey 仅在 `refresh===2` 纳入；`refresh` 字段在 `model.ts:141` 解析但未分策略；初次挂载总会请求。
- **DoD**：refresh=0 时不因依赖/时间变化重查（只首次/手动刷新）；refresh=1 仅在 dashboard load/首次或依赖显式刷新时；refresh=2 额外在时间范围变化时重查；cycle 变量跳过自动刷新并 warning；测试分别断言请求次数（mock fetch count）。

#### C13 · 兼容字段只解析不执行 + `step`/单位口径

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P2；**归属** 后端/时间
- **更正（2026-12-22 深挖）**：`panel.Step` **已经被消费**——`dashboardEffectiveStep`（`server/internal/api/dashboard_query_api.go:441-470`）先算 `metricAutoStep`，再抬升 `minInterval`、按 `maxDataPoints` 调预算，最后若 `panel.Step` 非空且不等于 `auto`，`parseStep` 后**直接覆盖**（可能小于或大于预算）；`parseStep`（`server/internal/api/query.go:329-351`）纯数字按**秒**、只支持 `s/m/h`，而 `metricquery.ParseDurationMs`（`server/internal/metricquery/plan.go:143-153`）纯数字按**毫秒**、支持 `ms/s/m/h/d` → 两处口径不一致。
- **仍未消费**：
  - `PromQuery` 的 `rangeAndInstant` / `format` / `exemplar` / `hinting`：只在 `server/internal/metricquery/types.go:40-45` 有字段，无任何执行逻辑；
  - `zoomBehavior`：仅 `PanelTimeRangeDrawer.tsx:30,60,162` 可编辑保存、`timeRange.ts:78` 解析；dashboard 图表没有 brush/缩放回调（`dashboard.tsx` 无 `onTimeRangeSelect`），运行时无效果。
- **已消费（更正）**：`timeCompare.colorMode` 在 `PanelRenderer.tsx:457,487,1034-1058` 参与 tooltip Δ 配色（`standard`/`inverted`/`same-as-value`），并由 `PanelTimeRangeDrawer.tsx:149-156` 提供选择。
- **DoD**：二选一——实现（`parseStep` 与 `ParseDurationMs` 统一单位，推荐都按 Grafana 的 `ms` 或显式文档化；`RangeAndInstant` 为同批双值或拒绝；`zoomBehavior` 决定缩放作用域（补 dashboard 图表 brush 才有效果））或从 `PromQuery`/`timeRange.ts`/文档删除这些字段，避免假配置。测试覆盖 `step` 优先级与两处单位解析。
- **回归**：`metricquery/plan_test.go` + `dashboards_test.go` 增补 `step`、纯数字 `minInterval/interval` 断言。

#### C14 · 保存错误结构化分类

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐；**优先级** P2；**归属** Dashboard 保存
- **规格要求**（§7.10）：`version-mismatch` 给重载/覆盖路径，`already-exists` 给改 UID/另存，`invalid` 展示字段 causes，`forbidden` 说明权限，未知保留原因与操作。
- **上游要点（第四轮补读）**：`saving/saveErrors.ts:6-77` 定义 6 种 kind 与映射；Grafana 后端版本冲突是 **412 + `status:"version-mismatch"`**（`pkg/services/dashboards/errors.go:20-24`），同 UID 400、title 为空/过长 400（`:16-34`）、无权限 403（`:43-45`）；`saving/shared.tsx:56-102` 按 kind 渲染 `SaveDashboardErrorAlert`（含 causes 列表）、`:135-150` 有 `NameAlreadyExistsError`、`:161-176` 提供 destructive 的 “Save and overwrite” 按钮。
- **当前实现**：`server/internal/api/dashboards.go:153-158` 保存冲突返回 **409** + `{error, current_version}`（无 `code`/`status` 字段）；`dashboard.tsx:660-680` 仅 toast/Inline 显示 `errText(err)`，无 kind/causes/overwrite 动作。
- **口径选择（D15 并入）**：保留 409（语义合理）但响应必须带 `code:"version-mismatch"` 等结构化字段，或对齐 Grafana 的 412+status；二者选一后同步 §9.4 与前端错误分支。
- **DoD**：后端错误响应带 `code` 字段（`version-mismatch`/`already-exists`/`invalid`/`forbidden`/`unknown`）与 `causes:[]`（或明确采用 412+`status` 的 Grafana 形状）；前端按 code 渲染恢复操作（重新加载 / 覆盖 / 改 UID / 另存副本），参考 Grafana `SaveDashboardErrorAlert` + “Save and overwrite” 按钮；测试每种错误路径。

#### A7 · Inspect 选项模型与 SigNoz 差异

- **状态**：✅ 已闭环（2026-12-23，见 §19.8）；原审计：◐（有意扩展/简化混合）；**优先级** P2；**归属** 指标中心 Inspect
- **上游事实**：SigNoz 只在 gauge 类型显示 Inspect（`Inspect/utils.ts:17-21`；`MetricDetails.tsx:75-78, 164-178`）；时间聚合 `LATEST/SUM/AVG/MIN/MAX/COUNT`（无 rate，`Inspect/types.ts`、`constants.ts`）；时间桶为**秒数字输入**（`MetricTimeAggregation.tsx:87-99`，默认间隔 `getDefaultTimeAggregationInterval` 取 max(60, reportingInterval)）；空间聚合为**多选 label**（`MetricSpaceAggregation.tsx:57-75`）且 options 为 sum_by/min_by/max_by/avg_by；`applyTimeAggregation` 用 `floor(ts/(interval*1000))*(interval*1000)` 桶（`Inspect/utils.ts:49-137`）；`applySpaceAggregation` 的 `(aggregatedValue || 0)`（`:206`）会把空/NaN 写成 0。
- **当前实现**：所有类型都能进入 Inspect；时间桶固定下拉 `30s/1m/5m`（`metrics-explorer.tsx:1020-1025`）；时间选项含 `rate`（`:1017`）；空间聚合为单 label `by`（`:1036-1042`）；`computeInspectResult` 过滤非有限值，不补 0（`metrics-explorer.tsx:1195-1290`）。
- **DoD**：明确产品取舍并写入 §6.4：是否只对 gauge 开放？是否恢复秒级自定义 interval、多 label 聚合与 rate？若保留现有简化，需在 §6.4 标注“偏离上游”；至少修掉“按单 label”无法做多维分组的问题（与 SigNoz 多选 label 对齐可选）。

### 21.3 其余 P1/P2 项（简表）

| 编号 | 状态/优先级 | 原审计现状与上游差距（均已闭环） | DoD |
| --- | --- | --- | --- |
| A2 | ✅ 已闭环 P2 | 默认 `sort=name` vs 规格 samples desc；`catalog.go:181-184` 静默降级 | UI 明确“Prometheus 不支持 samples 排序，当前按名称”；排序菜单只列 name/type/unit/help；或按规格在 §6.1 改写默认 |
| A3 | ✅ 已闭环 P2 | 无单位筛选（catalog 参数无 unit） | `CatalogPageRequest.Unit` + 服务端过滤 + URL 参数 + 前端下拉；单测 |
| A6 | ✅ 已闭环 P2 | 属性只展示前 50 值；无基数观察视图 | 详情属性支持 valueCount/高基数提示与 100 上限；新增只读“基数观察”区块（series 数、label key 基数） |
| D2 | ✅ 已闭环 P2 | `handleMetricStats` 硬编码 supported:false（`metric_extras_api.go:104-120`） | 优先向 Source/Cataloger 查询能力与真实值；无能力再回退 |
| D3 | ✅ 已闭环 P2 | 同 C13（`step`） | 见 C13 |
| D4 | ✅ 已闭环 P2 | 文档旧写“OpenAPI 115 端点”，实际 168/216 | 本次已改 §14/§19；后续以脚本输出为准 |
| D6 | ✅ 已闭环 P2 | §7.7 Alert 卡与 §17 冲突；§7.9 P0/P1 transformation 描述冲突 | 本次已在两处标注；定稿时统一为“Alert 只跳转”“transformations=P1 白名单，当前部分完成” |
| D7 | ✅ 已闭环 P2 | §18.3 旧文件表指向已删除文件 | 本次已更新为当前文件列表 |
| D8 | ✅ 已闭环 P2 | 证据路径旧写 /tmp/... | 本次已统一为 `../signoz-0.156.0`、`../grafana-13.4.0` |
| D9 | ✅ 已闭环 P2 | `ImportReport` 无 degraded | 本次已改文档为 applied/warnings/blocked；若产品坚持 degraded 则后端加字段 |
| D10 | ✅ 已闭环 P1 | **导入 `gridPos` 非对象时 `normalizePanels` 直接 `return`（`server/internal/dashboard/importer.go:236-238`），其后所有面板被静默丢弃**；同时 `unsupported_type/unknown_datasource/transformations_not_supported` 只进 warnings，不进 blocked | 改为记录 `invalid_grid_pos` 后 `continue`，其余面板继续处理；补单测断言后续面板保留 |
| D11 | ✅ 已闭环 P2 | `DetectComponents` 识别 12 类组件（mongodb/clickhouse/doris/nginx/elasticsearch/rabbitmq 等，`importer.go:469-506`），`IsValidComponent` 允许 11 个（含 sqlserver/oracle/zookeeper/etcd，`:520-528`），但 registry 只有 6 个（linux/kubernetes/postgres/mysql/redis/kafka，`infra/components/registry.go`） | 组件关联只允许 registry 注册值，或把额度组件补进 registry/文档 |
| D12 | ✅ 已闭环 P2 | `src/components/MetricFormula.tsx`（旧的 `#1/#2` Datadog 式本地公式，含 Watchdog）全仓无 import，为死代码；§7.1/§3.3 已弃用 `#n` 形态 | 删除该文件及遗留样式/引用，或在 §18.3 标注为遗留 |
| D13 | ✅ 已闭环 P2 | `docDiff.stripTransient` 只删 `version/_dirty/_draft`，未按 §7.10 忽略未修改的 plugin version 等纯渲染字段；Grafana 用 `omitRenderedPluginVersionDiffs` + 只比对 persisted 字段（`DashboardSceneChangeTracker.ts:54-120`、`getDashboardChanges.ts:61,111`） | dirty/diff 前剥离 plugin 版本等渲染字段并补单测（详见 §25.13.11） |
| D14 | ✅ 已闭环 P2 | `ListDashboardsFiltered` 无单测（`control/dashboards_test.go` 只测旧 `ListDashboards`）；`api/dashboards_test.go:291-301` 未测 `panel.Step` 显式覆盖预算与 `"auto"`；保存 409 无结构化 code 断言（C14） | 补：过滤/排序/分页测试、`step` 覆盖/`auto` 测试、409 code 断言（§25.14.1） |
| D15 | ✅ 已闭环 P2 | **9 个 UI 套件**未接入 `run-all.sh` L2 清单，也不在 `check.sh --changed` 映射表：`ui-ai-extras`、`ui-ai-sweep`、`ui-dashboards`、`ui-eval`、`ui-metrics-dashboard-studio`、`ui-plan3`、`ui-plan4`、`ui-plan5`、`ui-sources-swap`（41 个 `ui-*.mjs` 中仅 32 个已接入）；除非手动跑否则不会自动执行 | 9 个套件全部接入 run-all（`ui-metrics-dashboard-studio` 需配专属 mock-prom/隔离实例，照 `ui-metrics.mjs` 自起模式；`ui-dashboards` 无外部 mock 前提可直接接入）或在 `docs/ops/testing.md` 显式标为 manual-only 并说明前置数据；并补 `check.sh` 对 `src/pages/dashboard*.tsx`/`src/components/dashboards/*` 的映射；`check.sh` 的 AI 路径映射只到 `ui-llm`/`ui-annotations`，7 个 AI 套件从未进入 L1（§25.18.4、§25.19.1、§25.20.4、§25.21.5–25.21.6） |
| D16 | ✅ 已闭环 P3 | `api/openapi.yaml`：**28 个响应缺 `description`**（3.1 必需字段）；`CostBreakdown.by_model/by_service/by_namespace` 3 处嵌套 JSON Pointer `$ref` 指向 `#/components/schemas/BreakdownRows/properties/rows/items`（合法但兼容性差）；`DashboardDoc` 无 `properties`；空 schema 0 个 | 补 28 处 description；把 `BreakdownRow` 提为独立 schema 并改为直接引用；给 `DashboardDoc` 补说明（§25.19.2） |

## 22. 上游源码精读笔记（2026-12-22 复核）

> 路径根：`../signoz-0.156.0/`、`../grafana-13.4.0/`。本节记录“源码实际怎么做”，供 §21 差距闭环时对照；行号为复核时位置。
> 每条给出：**行为要点 → 关键常量/算法 → 对本平台的设计含义 → 与本仓库实现的差异（gap 编号）**。

### 22.1 SigNoz：指标中心 Summary / Details

**Summary（`frontend/src/container/MetricsExplorer/Summary/`）**
- 默认排序是 `samples desc`：`Summary.tsx:52-57` 定义 `DEFAULT_ORDER_BY = {key:{name:'samples'}, direction: desc}`；`MetricsTable.tsx:37-56` 点表头传 sorter，无排序时回落到 samples desc。
- 每页大小本地持久化：`usePageSize.ts:5-40` 默认 10，key `k8s-<name>-page-size` 写入 localStorage，`MetricsTable` 把 pageSize/currentPage/total 交给 antd Table 受控分页（`MetricsTable.tsx:84-136`）。
- draft / applied 两套 filter：`Summary.tsx:96-105` 用 `appliedFilterExpression` 初始化 `currentQueryFilterExpression` 并监听同步；`handleRunQuery`（`:209-229`）用当前 draft 发 stats+treemap 两个请求；`handleCancelQuery`（`:197-207`）reset 两请求并把 draft 复位为 applied、`setIsCancelled(true)`。
- URL 状态：`isMetricDetailsOpen`/`isInspectModalOpen`/`selectedMetricName` 从 searchParams 初始化（`:81-90`）；打开详情/Inspector 时把 `IS_METRIC_DETAILS_OPEN_KEY`、`SELECTED_METRIC_NAME_KEY`、`IS_INSPECT_MODAL_OPEN_KEY` 写入 URL（`:280-334`）；修饰键点击（Cmd/Ctrl）`openInNewTab`，否则 drawer。
- 服务端统计：`metricsListQuery`（`:123-141`）带 `start/end/limit/offset/orderBy/filter.expression` 调 `useGetMetricsStats`；treemap 独立请求 `limit:100` + `mode: samples|timeseries`（`:143-155`）。stats 与 treemap 是两条接口，treemap 有自己的空/错误/加载态（`MetricsTreemap.tsx:90-120`）。
- filter 输入改变经 `convertExpressionToFilters` 转为 `TagFilter{items, op:'AND'}` 并 `redirectWithQueryBuilderData`（`:231-260`），说明 SigNoz 的 filter 是“查询构建器表达式”而非 URL 参数开关。

**Details（`MetricDetails/`）**
- 抽屉宽 `60%`、右侧 placement（`MetricDetails.tsx:138-192`）；内容顺序：`<Highlights/>` → `<DashboardsAndAlertsPopover/>` → `<Metadata/>` → `<VolumeControlSection/>` → `<AllAttributes/>`（`:193-212`）；头部“Open in Explorer”始终显示，“Inspect”只在 `showInspectFeature`（GAUGE）时显示（`:164-178`）。
- Metadata 编辑权限：`Metadata.tsx:128-200`——unit 已设置后不可改（`:128-133`），`isMonotonic` 不可改（`:135-138`），type 可选（`:140-154`），temporality 可选（`:167-185`），description 可输入（`:186-200`）；保存时 `invalidateListMetrics` + `invalidateGetMetricMetadata`（`:237-266`）。这与本平台“不允许改数据源事实，只允许 display overlay”的收窄设计不同（本平台更安全但少 type/temporality 覆盖能力）。
- 属性：`AllAttributes.tsx:65-130` 打开属性时若 `valueCount > 250` 给 explorer 传 `limit=100`（`:67`），并支持按 key 下钻 `getMetricDetailsQuery(metricName, type, {key,value}, undefined, ...)`（`:95-113`）。
- 类型默认查询 `MetricDetails/utils.tsx:63-196`：详见 §22.7。

**差异**：本平台 Summary 已经具备 Run/Cancel/草稿/treemap 门控，但默认排序（A2）、单位筛选（A3）、Highlights 真实值（A1）、高基数观察（A6）未对齐。

### 22.2 SigNoz：Inspect

- 30 分钟固定窗口：`Inspect/useInspectMetrics.ts:92-98` `start = now-30m, end = now`；请求以 `metricName/start/end/filterExpression` 作为 queryKey（`:111-118`），`retry` 对 `ERR_CANCELED` 返回 false（`:133-138`）。
- 状态机（reducer）：`useInspectMetrics.ts:26-86` 的 `currentOptions / appliedOptions` 分离，动作有 `SET_TIME_AGGREGATION_OPTION/SET_TIME_AGGREGATION_INTERVAL/SET_SPACE_AGGREGATION_OPTION/SET_SPACE_AGGREGATION_LABELS/SET_FILTERS/APPLY_METRIC_INSPECTION_OPTIONS/RESET_INSPECTION`；只有 `APPLY` 才把 current 快照到 applied。
- 步骤推导：`useInspectMetrics.ts:181-206` 由 options 计算 `currentInspectionStep` / `appliedInspectionStep`（TIME_AGGREGATION → SPACE_AGGREGATION → COMPLETED）。
- 两阶段计算：`useInspectMetrics.ts:220-265` 先 `applyTimeAggregation`（时间桶聚合，记录 timeAggregatedSeriesMap），再 `applySpaceAggregation`（按 label 分组，记录 spaceAggregatedSeriesMap），最后把时间轴补成所有 series 的并集，缺失点为 `NaN`（缺值不补 0，`:251-263`）。
- 取消竞态修复：`Inspect.tsx:110-130` 用 `isCancelled` 状态 + `isLoading/isRefetching` 上升沿重置（`wasLoadingRef`），`handleCancelInspectQuery` 调 `queryClient.cancelQueries(REACT_QUERY_KEY.GET_INSPECT_METRICS_DETAILS)`；渲染优先级：`isCancelled` → loading/refetching → error → empty → GraphView（`:200-246`）。取消占位用 `QueryCancelledPlaceholder`，提示点击 Run Query。
- 重置：`Inspect.tsx:178-190` 清 expanded/popover 并 `reset()`；`inspectionStep` 变化时关闭 expanded view（`:186-190`）。

**本平台实现**：`metrics-explorer.tsx:800-1120` 已有固定 30m、分步聚合、applied、等价 PromQL、取消，但深链只恢复 matchers（A4）、无自动化测试（A5）。

**补充（2026-12-22 深挖核对，均对到源码）**
- Inspect 入口只对 **gauge** 开放：`Inspect/utils.ts:17-21` `isInspectEnabled` 仅 `metricType === gauge` 返回 true；`MetricDetails.tsx:75-78, 164-178` 据此决定是否显示 Inspect 按钮。本平台对所有类型都显示 Inspect，是规格 §6.4 的有意扩展（≠ SigNoz 现状）。
- 时间聚合选项无 `rate`：`Inspect/types.ts` `TimeAggregationOptions = latest|sum|avg|min|max|count`；`Inspect/constants.ts` `TIME_AGGREGATION_OPTIONS` 同。本平台额外支持 `rate`（`metrics-explorer.tsx:1017`）。
- 时间桶间隔是**秒级数字输入**：`MetricTimeAggregation.tsx:87-99`（`suffix="seconds"`，默认 `getDefaultTimeAggregationInterval` 取 `max(60, reportingInterval)`，`Inspect/utils.ts:35-47`）；本平台是固定 `30s/1m/5m` 下拉。
- 空间聚合是**多选 label**：`MetricSpaceAggregation.tsx:57-75` `mode="multiple"`，options 为 `sum_by/min_by/max_by/avg_by`（`constants.ts` `SPACE_AGGREGATION_OPTIONS`）；且时间聚合未选前空间聚合 disabled（`:47, 68`）。本平台是单 label `by` 下拉且不 gate。
- 聚合实现细节：`applyTimeAggregation`（`Inspect/utils.ts:49-137`）按 `floor(timestamp/(interval*1000))*(interval*1000)` 分桶；`applySpaceAggregation`（`:139-220`）按 `spaceAggregationLabels.map(label => label:value).join(',')` 分组，**`:206` `(aggregatedValue || 0).toString()` 会把 0/NaN 归成 '0'**；本平台 `computeInspectResult` 过滤非有限值不补 0（与规格一致，有意不照搬这个 quirk）。
- Highlights 走独立接口 `useGetMetricHighlights`（`MetricDetails/Highlights.tsx:17-51`）：展示 SAMPLES / TIME SERIES（active + total 两个 compact 值，`:36-41`）/ LAST RECEIVED（格式化时间 + tooltip，`:42-51`），有 loading/error/retry 三态（`:53-83, 120-133`）。本平台 stats 接口目前无这些字段且前端写死 `—`（A1 需 API+类型+UI 一起改）。
- 详情里的引用去重：`DashboardsAndAlertsPopover.tsx:57-65` 按 `dashboardId` 去重（一个 dashboard 多个 panel 引同一指标只显示一次）；alerts/dashboards 都在新标签打开（`:79-81, 104-108`）。本平台 references API 返回 control 里的唯一 dashboard + monitors 中 kind=metric 且 metric 同名的告警（`metric_extras_api.go:123-162`，各自截断 50）。

### 22.3 SigNoz：QuickFilters 与 checkbox 代数

- 代数常量（`components/QuickFilters/FilterRenderers/Checkbox/checkboxFilterQuery.ts:25-36`）：`SELECTED_OPERATORS=['=','in']`、`NON_SELECTED_OPERATORS=['!=','not in','nin']`、`MANAGED_OPERATORS=['=','!=','in','not in']`（注释明确：手写 CONTAINS/EXISTS/range 不属于 checkbox 管理范围，toggle 不能动它们）。
- `deriveCheckboxState`（`:91-139`）：无该 key 子句 → 所有值 checked=true；`=`/`in` → 列出的值 true；`!=`/`not in` → 所有 true 再把列出的值置 false。
- `applyCheckboxToggle`（`:142-...`）：Only/All 直接覆盖该 key 的所有 clause（Only 生成 `in` value，All 删除）；普通 toggle 按现有算子分支（`in` 数组增删、`not in` 取反集合等）。
- 重复 key 禁用：`useCheckboxFilterState.ts:21-22, 50-57` 统计同一 key 在 filters.items 出现次数 >1 即 `isFilterDisabled`，原因是 `FILTER_DISABLED_REASON = 'This attribute is used more than once in the filter bar'`。
- 三区与 IN/NOT IN 派生：`v2/itemRules.ts:39-163` 条件表：无 query/无该 key → all selected；selected + NOT IN → unchecked；selected + IN → checked；related → checked；NOT IN 下不在列表的 all 值 → checked；有 query 时其余值 unchecked。`v2/useSectionedValues.ts:62-120` 把 selected/related/all 合并去重、分组、排序，`buildSelectedSet` 按 `isNotInOperator` 决定 checked 语义（NOT IN 时 unchecked=显式排除）。
- Stale exclusion：`v2/useStaleRelatedExclusions.ts:11-36`——`selectionAtLastFetchRef` 在 `isFetching=false` 时记录当前选中值；`isRefreshing=true` 时返回“上次 fetch 时有、现在没有”的值作为临时保留；新数据返回后自然清空。
- 顶层 Reset（`QuickFilters.tsx:136-171`）清空 active query 的 `filter.expression` 与 `filters.items`（全清该 query 的过滤表达式与 items）；而**标签级** `onClear`（`useCheckboxFilterActions.ts:95-107`）调 `clearFilterFromQuery({operators: MANAGED_OPERATORS})`（`:95-107`），只清 `= != in "not in"` 四类，手写 `CONTAINS/EXISTS/range` 等保留（`checkboxFilterQuery.ts:28-36` 注释明确）。两者语义不同，本平台目前只有“按 label 清除”且实际清掉该 label 全部 operator（`lib/promQuery.ts:58-75`）。
- 多 query 同步：`QuickFilters.tsx:80-133, 173-184` 用 `lastUsedQuery`/`activeQueryIndex` 决定正在编辑的 query 并显示 query 名/下拉。

**本平台实现**：`QuickFilters.tsx` 已实现三区/IN-NOT IN/仅此项/重复 key 禁用/标签级清除；缺 stale exclusion、搜索、全选/加载更多、服务端相关值（B2）。

### 22.4 SigNoz：Saved Views / Volume Control / Explorer / uPlot / QueryBuilder

**Saved Views（`container/SavedViews/`）**
- 服务端资源：`hooks/useSavedViewActions.ts:52-160` 通过 generated API `useCreateSavedView/useUpdateSavedView`；创建时 `generateName:true, source, schemaVersion, spec: toCurrentSpec(displayName)`（`:144-160`）；`toSavedViewSpec` 把 `query/panelType/displayName/options/color` 转成 spec（`:84-94`）。
- URL 身份：`selectView` 调 `handleExplorerTabChange(panelType, {query, viewKey: view.id})` 并 `setLastUsedView`（`:96-105`）；`revertView` 同步 columns/formatting preference 后 select（`:107-125`）；`resetView` 保留时间等参数，只删 `SAVED_VIEW_URL_PARAMS`（`:129-135`）。`useGetSavedViewParams` 读取 `viewKey`（`:62`）。
- 列表分组：`hooks/useSavedViewsList.ts:15-24` 按 `createdBy === user.email` 分 createdByMe / createdByOthers，搜索在客户端按 displayName 过滤（服务端返回全部 source 视图）。
- 上次视图恢复：`SavedViewsRestore.tsx:6-14` 组件挂在侧栏之外，裸 explorer 也会 `useRestoreLastUsedView({source, selectView})`。
- 列表是“先全量按 source 拉，再客户端搜索 displayName，按 `createdBy === user.email` 分 mine/others”（`useSavedViewsList.ts:8-34`）——没有服务端 scope=mine/shared 分页；本平台把它做成了服务端 scope（`server/internal/control/saved_views.go:119-188`），这是本平台的增强而非上游行为。
- 视图 URL 身份：上游 `viewKey` 走 URL 参数（`useSavedViewActions.ts:62, 96-105`；`resetView` 只删 `SAVED_VIEW_URL_PARAMS`，`:129-135`），打开/刷新可恢复；本平台没有 `view` URL 参数（B5）。

**Volume Control（`container/MetricsExplorer/VolumeControl/`）**
- `ruleUtils.ts:3-19` 只有 keep/exclude 标签映射；具体规则在 `VolumeControlConfigDrawer/ImpactPanel` 里配置写入采集端缩减。属于写入/采集侧能力，本文档明确不照搬（§2.2）。

**Explorer / TimeSeries（`container/MetricsExplorer/Explorer/`）**
- 多指标单位：`Explorer.tsx:87-141` 读取全部 metric 的 unit 计算 `areAllMetricUnitsSame`；`:143-168` 单位不一致时强制 `showOneChartPerQuery=true` 且禁用开关；`:170-176` 把开关写 URL `isOneChartPerQueryEnabled`。
- 取数：`TimeSeries.tsx:86-148` `splitQueryIntoOneChartPerQuery` 后 `useQueries` 并发；每个 query 带 `signal`（AbortSignal），`retry` 对 canceled 与 4xx 返回 false，5xx/网络 `failureCount < MAX_QUERY_RETRIES`；`data` 为空/失败时保留结构。
- 取消：`Explorer.tsx:63-72` `isLoadingQueries` 变化清 cancelled（简单版），`handleCancelQuery` 调 `queryClient.cancelQueries([REACT_QUERY_KEY.GET_QUERY_RANGE])` 并 `setIsCancelled(true)`。
- 图例交互（`lib/uPlotLib/getUplotChartOptions.ts:673-765`）：marker 点击单独切换该 series 显隐并写 localStorage（`:690-721`）；文字点击“只看/恢复全部”（`:723-758`）；stack chart 单独处理。

**QueryBuilder / Formula / 上限（`constants/` 与 `hooks/queryBuilder/`）**
- 上限：`constants/queryBuilder.ts:47-48` `MAX_FORMULAS=20`、`MAX_QUERIES=26`；公式名 `F1..F20`（`:59-62`）；查询 refId 字母表 `A..Z`（`:63-64`）。
- 归约选项：`:78-84` REDUCE_TO_VALUES = LAST/SUM/AVG/MAX/MIN。
- 类型映射：`:280-316` ATTRIBUTE_TYPES Sum/Gauge/Histogram/ExponentialHistogram；`toAttributeType` 只有 non-monotonic cumulative sum 映射为 Gauge，delta sum 保持 Sum。
- 算子选项：`constants/queryBuilderOperators.ts:412-520` Sum 时间算子只有 Rate/Increase；Gauge 时间算子 Latest/Sum/Avg/Min/Max/Count/Count Distinct；空间算子 Sum/Avg/Min/Max；Histogram 空间算子 P50/P75/P90/P95/P99…（`:504+`）。
- 类型切换：`hooks/queryBuilder/useQueryBuilderOperations.ts:171-368` 处理 `handleMetricAggregateAtributeTypes`：未知 type 用 unknown 算子集，按 type 设 space 选项；`handleChangeAggregatorAttribute` 在 type 变化或首次选 metric 时重置 aggregations（Sum→rate/sum、Gauge→avg/avg、Histogram→p90 或 bucket count、unknown→空聚合且给 avg/avg 兜底）。
- Formula 卡：`container/QueryBuilder/components/Formula/Formula.tsx:26-90` 支持折叠、禁用、删除、limit/bucketOptions、legend 格式化、公式表达式。

**差异汇总**：本平台上限收紧为 8+8（设计选择，可保留）；类型感知默认与算子限制缺失（B1）；uPlot 图例交互在本平台对应 ECharts 图例（§22.12 已实现 LTTB/图例基础）。

### 22.5 SigNoz：QueryBuilder 默认查询细节（补充 §5.3）

`MetricDetails/utils.tsx:85-196` 的 `getMetricDetailsQuery` 行为表：

| metric type / 条件 | timeAggregation | spaceAggregation | aggregateOperator |
| --- | --- | --- | --- |
| sum（monotonic 或非 cumulative） | rate | sum | rate |
| sum + isMonotonic=false + cumulative | avg | avg | avg |
| gauge | avg | avg | avg |
| summary | noop | sum | noop |
| histogram / exponentialhistogram | noop | p90 | noop |
| unknown | noop | noop | noop |

`determineIsMonotonic`（`:63-83`）：histogram/exp-histogram→true；gauge/summary→false；sum→只有 cumulative 才 true；其它 false。
`toAttributeType` 在 `constants/queryBuilder.ts:299-316` 用同一规则把 metric type 映射成 builder attribute type。

本平台映射（`src/lib/promQuery.ts:17-27`、`:97-132`）与上表的差异：
- Prometheus metadata 只有 `counter/gauge/histogram/summary/untyped`，没有 temporality；`counter` 对应 rate/sum 正确；`histogram` 默认 0.9 固定，无 bucket/分位选择；`summary` 与 unknown 都走 `avg/sum`；delta/non-monotonic cumulative 无法区分（需在 §5.3 注明“Prometheus 数据源下不可判定，UI 显示未知并允许用户手选”）。

### 22.6 Grafana：Explore 主流程与状态

- 工具栏：`public/app/features/explore/ExploreToolbar.tsx:73-100` 读取 `range/refreshInterval/datasourceInstance/isLive/isPaused/syncedTimes`，渲染 datasource picker / time controls；`showSmallTimePicker` 在 split 或容器 `<1210px` 时用紧凑时间控件（`:89-90`）。
- 分屏：`Explore.tsx:321-355` `onSplitOpen` 生成 `SplitOpenOptions` 并 `splitOpen(options)`；`:383-433` 把各结果渲染为 `ContentOutlineItem`（Graph/Table/plugin 各自）。
- 运行事务：`state/query.ts:531-620` `runQueries`：先 `cancelQueries(exploreId)`（除非 scanning）→ 取 correlation → `updateTime` → 除非 preserveCache 清 cache → 取 pane state → 组装 queries（补 datasource ref）→ `handleHistory` → `getResultsFromCache(cache, absoluteRange)` 命中则直接复用，否则校验 `hasNonEmptyQuery`/datasourceInstance 后 `stopQueryState(querySubscription)` 并新建请求流。
- 取消：`state/query.ts:276-291` `cancelQueries` 清 supplementary queries 状态并 `stopQueryState`；`cancelQueriesAction`（`:1080-1095`）把 queryResponse 标 Done 保留已有数据。
- 历史：`state/query.ts:500-521` 同时写本地与远端（若开启 queryHistory），两者都 await 后 `loadRichHistory()` 刷新列表；注释强调避免写后读到旧 storage。
- Cache key：`getResultsFromCache(cache, absoluteRange)` 以绝对时间范围匹配缓存（`:580-584` 注释 + 调用），避免相对时间 `now-1h` 误命中旧结果。

**差异**：本平台 `explore.tsx` 运行/取消/generation/保留上次结果已实现（B7 是唯一跨 pane 合并差异）；缺少独立 datasource/time/refresh 工具栏与 query tabs（B4、B8）。

### 22.7 Grafana：Signal Explorer

- 每 query 一张卡（`SignalExplorer.tsx:62-122`）：解析每张卡的 datasource ref（uid/name 都可匹配）、仅 Prometheus `isExpandable`、`dsUid` 用于缓存 key、`editorMode` 决定 add-to-query 行为；Mixed pane 时每卡各自解析，pane 自身 datasource 只做兜底（`:98-122`）。
- 展开清理（`:136-169`）：`expandedRefIds` 只保留仍可展开的 refId；`selectedMetric` 在 refId 消失或 dsKey 变化时清空；`:171-185` 首次 mount 仅打开第一张 Prometheus 卡一次（用户折叠后保持）。
- 时间范围变化（`:187-193`）：`rangeKey(timeRange)` 变化清空 selectedMetric（避免选中对不上新目录）。
- MetricsList（`MetricsList.tsx:60-131, 210-265`）：
  - 一次只展开一个 metric 与一个 label key（`:70-73, 92-96` 注释与 state），避免复制大量请求；
  - 仅一批进入 DOM，`useVisibleBatch(pagingKey)` 管理 visibleCount，`useLoadMoreSentinel(showMore, visibleCount)` 滚动加载；`pagingKey = dsKey|rangeKey|searchTerm` 变化时重置并滚回顶部（`:210-243`）；
  - 加载更多后把焦点移到第一条新增行的按钮（`:220-234`）；
  - `truncated` 时状态文本用“showing X of at least Y”而不是把上限当总数（`:249-265`）；状态用 sr-only `role=status` 通告。
- 缓存（`data/metricResourceClient.ts`）：`CACHE_TTL_MS = 5*60*1000`（`:35`）；4 个 Map（catalog/search/labelKeys/labelValues，`:42-45`），`once()`（`:49-63`）promise 级缓存、失败 `cache.delete`、过期时间从请求开始算；`invalidateMetricCache`（`:106-128`）清缓存并 bump generation（global 或 per-ds）；`rangeKey` 用 `tr.raw.from:to`（`:135-137`），相对范围字符串相同即命中缓存。
- 无“最近使用/收藏”——Grafana 的最近查询在 Rich History，最近使用指标不在 Signal Explorer 中（本平台规格 §6.6 的“最近使用/收藏”是额外设计，不是照搬 Grafana 现状；实施时可降级或另做）。

**差异**：本平台 `SignalExplorer.tsx` 是单列表（非每卡）；缺焦点管理、滚动哨兵、truncated 状态文案、搜索词 URL、Mixed（B3/B4）。

### 22.8 Grafana：Rich History / Recent Queries / Query Inspector

- RichHistory tab（`RichHistoryQueriesTab.tsx:119-335`）：搜索 input、数据源 filter、时间（`retentionPeriod` 作为 max）、排序 select、Load more 按钮（`:320`）；`mapQueriesToHeadings` 按 sortOrder 分组（`:193`）。
- 卡片（`RichHistoryCard.tsx:149-320`）：复制查询文本、复制 shortened link、删除、星标按钮；每个动作 `reportInteraction`；重跑动作由卡片外/父组件处理。
- Recent（`RecentQueries/useRecentQueriesData.ts:48-150`）：filter state（searchQuery/datasourceFilters/sortingOption/showStarredOnly/rememberFilters），`rememberFilters` 写本地默认（`:84-104`）；保留期来自 rich history settings（`:111`）；搜索 300ms debounce（`:112-113`）；仅看收藏时一次无界 starred 拉取，否则并行拉 `inRange` 与 `starred` 再合并，保证超期收藏仍显示（`:127-150`）。
- Query Inspector（`ExploreQueryInspector.tsx:35-121`）：tabs = [stats, query, json, data]，有 errors 时追加 error（`:101-110`）；data tab 有 options `withTransforms`/`withFieldConfig`（`:37-40`，本平台 Inspect Data 类似显示 raw/formatted）；Query tab 内嵌 `inspector/QueryInspector.tsx` 并可 `onRefreshQuery` 重跑；JSON tab 传完整 response；Error tab 特殊渲染。

**差异**：本平台 History/Inspector 功能已对齐（缺 B6 小项）；Query Inspector 顺序不同但与规格一致；`Stats` 项比 Grafana 多了 deduped/seriesLimit 等平台预算字段（可保留）。

### 22.9 Grafana：Panel Editor Next 与生命周期

- 四类卡枚举 `QueryEditorType = Query|Expression|Transformation|Alert`（`panel-edit/PanelEditNext/constants.ts:19-24`）；`deleteConfirmation=true` 对前三类（`:87-113`）。
- 常量（`:30-50`）：`DEFAULT_SIDEBAR_WIDTH=350`、`SIDEBAR_COLLAPSE_BELOW_PIXELS=260`、`MIN_DATA_PANE_WIDTH=400`、`DEFAULT_VIZ_RATIO=0.45`、`DATA_PANE_COLLAPSE_BELOW_PIXELS=150`；本地持久化 key：sidebar size/width/collapsed/stacked（`:30-34`）；卡片高度 30、footer 32（`:124-127`）。
- 布局：`PanelEditorRendererNext.tsx:17-58` 主区 `VizAndDataPaneNext` + splitter + options pane（可折叠，折叠时显示展开按钮）；`VizAndDataPaneNext.tsx:18-120` 有 mini 与 full 两套（mini：viz 上、tab 下、sidebar/data 底部；full：sidebar 最左、右侧 viz/data 上下），`useVizAndDataPaneLayout` 管 splitter。
- Query Options 条（`QueryEditor/Header/QueryOptionsBar.tsx:46-122`）：计算真实 `maxDataPoints/interval` 与 datasource `interval`；未设置时显示真实值/占位；`Interval` 永远 `isActive:false`（只读）；点击非 Interval 项 `openSidebar(fieldId)`；列表溢出右侧渐变（`:88-105`）。
- 生命周期（`PanelEditor.tsx:157-225`）：激活时清 selection、重置 change baseline、订阅 layout 变更；`:188-193` 明确 `// TODO add support for undo/redo within panel edit`（`payload.perform()` 直接执行）；退出 `commitChanges()` 并上报 kept/discarded。
- 查询上下文：`QueryEditorContent`/`Sidebar` 管理 `queryOptions.openSidebar/closeSidebar/isQueryOptionsOpen`（见 QueryOptionsBar 调用）。

**差异**：本平台三栏/常量大体一致，但无 Alert 卡、Query Options 常驻输入（非详情侧栏）、splitter 无持久化、query 卡无展开/折叠堆叠样式（PanelEditor 只有 stacked 文本按钮在 header，这是视图切换，不是 Grafana 的 stacked 卡片视图），且已把 PanelEditor 纳入统一 Undo/Redo（`dashboard.tsx:615-620`），优于上游 TODO（C7）。

### 22.10 Grafana：变量与依赖

- 变量引用正则：`features/variables/utils.ts:25-32` 支持 `$var`、`[[var:fmt]]`、`${var.fieldPath:fmt}`；`containsVariable`（`:40-59`）忽略 format specifier。
- All 语义：`:61-93` `isAllVariable` 检查 `current.value/text` 是否含 `$__all` / `All`；`getCurrentText/Value`（`:95-130`）处理数组转字符串。
- 隐藏三态：`VariableControls.tsx:58-88` `hide !== inControlsMenu` 且 `hide !== hideVariable || UNSAFE_renderAsHidden`；`:280-312` hideLabel 隐藏 label 保留 control；hideVariable 不渲染。
- 依赖图：`dashboard-scene/variables/utils.ts:16-42` `createDependencyNodes/Edges` 依据 `variableDependency.hasDependencyOn`；`:44-120` 变量 usage 树/网络（从 dashboard JSON 递归找引用，供面板显示）。
- 类型/验证：`dashboard-scene/settings/variables/utils.ts`（可编辑类型）与 `VariableEditorForm.tsx`（校验/预览/名称冲突，见 §7.3 引用）。

**差异**：本平台 `model.ts:107-330` 已有依赖/循环/未知/usage 文本与图（简化版网络未画图）；refresh 语义未分策略（C12）；URL/All/text-value 分离已对齐。

### 22.11 Grafana：Dashboard Scene、URL、保存与错误

- URL：`DashboardSceneUrlSync.ts:33` canonical 参数 = `['inspect','viewPanel','editPanel','editview','autofitpanels','shareView','drow']`；`:22-60` 处理 `?_editPanel` hold（场景重建期间保留 editPanel id，加载完成再恢复/清理）；`:79-130` editview 可直达 settings/variables 等 editView；viewPanel/editPanel 在编辑或 planning 态收窄/拒绝；`editPanel` 与 `viewPanel` 互斥清理（与 §7.5 规则一致）。
- dirty/未保存：`DashboardScene.tsx:348-360` 退出判断含 `editPanel.state.isDirty` 与 `isDirty`；`:576-625` 状态更新；`:946-1010` 查看/编辑切换与 unsaved changes 对话框（`showUnsavedChangesDialog`）；`:1370-1496` 含 beforeunload/持久化路径（见 §18 索引）。`saving/DashboardPrompt.tsx` 是确认弹窗。
- 保存差异计算：`saving/getDashboardChanges.ts:90-124`（V1）`getRawDashboardChanges`：当 `saveTimeRange=false` 时把 `changed.time` 还原为 initial；`saveRefresh=false` 还原 `refresh`；`applyVariableChanges(initial, changed, saveVariables)` 控制变量当前值是否写回；再用 `jsonDiff` 并 `omitRenderedPluginVersionDiffs` 去掉渲染字段差异，统计 `diffCount`；V2 版本 `:29-75` 同逻辑（timeSettings/time range/variables/sections）。
- 保存抽屉：`SaveDashboardDrawer.tsx:73-81` 三个开关 setState；`:93-116` 通过 `useDashboardSaveChanges` 计算 changedSaveModel/diffs/diffCount + folder/predefined 变化；`:128-134` Details/Changes 两个 tab；`:174-176` pending changes 时走 `SavePendingChangesForm`；`:215` Details 表单在 Changes 打开时保持挂载以保留字段状态。
- 错误分类：`saving/saveErrors.ts:6-77` `SaveDashboardErrorKind = version-mismatch|already-exists|forbidden|invalid|plugin-dashboard|unknown`；apimachinery Forbidden→forbidden、Invalid→invalid（含 `causes`），legacy status 映射 version-mismatch/name-exists/plugin-dashboard；未知保留原因为 unknown。
- 版本历史：`dashboard-scene/settings/version-history/{VersionHistoryTable,VersionHistoryComparison,VersionHistoryButtons}.tsx` 列表/对比/恢复（文档 §18 引用）。

**差异**：本平台已实现 409/版本/恢复/草稿/未保存保护/Save Drawer/`prepareSaveDoc` 还原未勾选字段，但错误未结构化分类（C14）、URL 部分参数未实现（C10）、无 folder/library 等 Grafana 私有概念（规格明确不做）。

- 面板时间对比：`dashboard-scene/scene/panel-timerange/timeCompare/getCompareExtraQueries.ts:15-48` 用 `getCompareTimeRange(request.range, compareWith)` 生成第二段 range，给每个 `timeRangeCompare !== false` 的 target 复制一份并改 `refId`（`getCompareSeriesRefId`），`rangeRaw` 必须用 compareRange 自身避免 Prometheus 增量缓存误命中（`:38-44`）；`shouldRerunCompare`（`:54-59`）只在存在参与 compare 的 query 且 compareWith 变化时触发重跑。
- 面板时间覆盖：`dashboard-scene/scene/panel-timerange/PanelTimeRange.tsx:61-229` 与 `PanelTimeRangeDrawer.tsx:46-230` 管理相对 `timeFrom`/`timeShift`；`DashboardScene.tsx:2625-2635` 处理 zoomBehavior（是否同时改 dashboard 范围）。Grafana 的 `timeFrom` 是“从 now 回看多久”的相对量，不受父范围下限裁剪；只有父级为绝对时间时不应用并在 UI 提示。

### 22.12 Grafana：网格与新面板落位

- 64 常量：`public/app/core/constants.ts:2-4` `GRID_CELL_HEIGHT=30`、`GRID_CELL_VMARGIN=8`、`GRID_COLUMN_COUNT=24`。
- 新面板落位（`layout-default/findSpaceForNewPanel.ts:11-131`）：`NEW_PANEL_MIN_WIDTH=8`、`NEW_PANEL_MIN_HEIGHT=6`、`NEW_PANEL_WIDTH=12`、`NEW_PANEL_HEIGHT=8`；用 `occupied` Set 记录每个 cell，从 y=0 逐行扫描 x=0..24-8 找 8×6 空位；找到后 `fillEmptySpace`：若 `cell.y >= maxY`（新行）直接 12×8；否则先向右扩宽到 24（逐列检查），再向下扩高且 `height>=20` 停止；循环上限 `y > maxY + MIN_HEIGHT` 防无限。
- Grid item 行为：`DashboardGridItem.tsx:95-212` 行/重复面板高度随子项行数计算，高度变化后调整后续子项 y 防断布局。
- 键盘快捷键：`scene/keyboardShortcuts.ts:78-395` 列出 v/p u/p e/p s/i/p x/p l/p c/d r/t +/=/- ctrl+z/t a/t left/right/mod+o/e/d s/mod+s/p r/p d/p v/d shift+c/d shift+e 等；`mod+s` 在视图态也允许进编辑保存（`:305-315`）；`d shift+c/e` 折叠/展开所有 row（`:376-395`）。
- 面板菜单：`PanelMenuBehavior.tsx` 分享子菜单（link/embed/snapshot，`:133-190`）、copy（`:213-237`）、library panel、Help→Inspector（`:329`）、diagnostics（`:348`）、copy/paste styles（`:399-421`）、remove（`:384`）。

**差异**：本平台 `findSpaceForNewPanel` 与 Grafana 算法有差异（C9）；键盘/菜单缺项（C8）；其余网格/行/响应式已对齐。

### 22.13 Grafana：字段显示、阈值、数据链接

- `displayProcessor.ts:44-130` 执行顺序：处理 field type 默认单位（time→dateTimeAsSystem、boolean→bool、string→string）→ `getValueFormat(unit)` + `getScaleCalculator` → 若有 mappings 先 `getValueMappingResult`（text/color/icon 可单独覆盖）→ 再按 unit format → decimals/trim 规则（`:84-85` 仅 numeric 且未指定 decimals 时裁尾零）。
- `fieldOverrides.ts:107-145`：`applyFieldOverrides` 先过滤 matcher scope（默认 series），`fieldMatchers.getIfExists` 找不到就 `console.warn('Unknown field matcher id', skipping)` 并跳过该 rule，不抛错；随后全局 range（`:54-101` 的 `findNumericFieldMinMax` 计算 min/max/delta）。
- `thresholds.ts`：`getActiveThreshold(value, steps)` 取最后一个 `value >= threshold.value` 的 step（steps 需先 sort）；`getActiveThresholdForValue` 在 mode=percentage 时用 `percent*100` 匹配 steps。
- `dataLinks.ts:12-27` 内置变量常量：`__url_time_range`、`__url_tab_state`、`__from`、`__to`、`__all_variables`、`__series.name`、`__field.name`、`__field.displayName`、`__value.time/numeric/text/raw/calc`；`link_srv.ts:164-241` 额外生成 `__field.labels.*`（`:164`）与 `__data.fields.*`（`:198-241`，含 `[0]`、`.numeric`、`.text`）；`:305, 356` 对 href 做 `sanitizeUrl`。

**差异**：本平台 `fieldConfig.ts` 采用相同优先级并拒绝危险协议；缺 `__data.fields.*`、`__url_tab_state`、table 链接（C6）；阈值 percentage 已实现（`fieldConfig.ts:175-200`）。

### 22.14 Grafana：导入、迁移与序列化

- 导入校验：`manage-dashboards/import/utils/validation.ts:8-29` `validateDashboardJson`：JSON.parse 失败报错；tags 非数组/含非 string/单 tag >50 字符报指定消息；`validateUid` 检查 UID 冲突（`:54-74`），`validateTitle` 走 `ValidationSrv`。
- 输入清理/映射：`import/utils/inputs.ts:34-39` `stripExportMetadata` 删除 `__inputs/__elements/__requires`；`applyV1Inputs`（`:484-516`）构建 mappings 并调用 `replaceDatasourcesInDashboard`；`constantFormKey`（`:197+`）把路径转 key；`:380-510` 处理 `__inputs`、datasource 选择、expression datasource ref。
- 迁移：`dashboard/state/DashboardMigrator.ts:100-170, 214-263` 按 schemaVersion 逐级迁移（singlestat→stat 注释、graph 迁移、旧 graphTooltip 等）；`:416-428` Angular table → table-old 并触发 automigrate；`:544-660` datasource 字符串→ref、CloudWatch 查询、table displayMode→cellOptions（`:647, 660`）。
- 序列化：`dashboard-scene/serialization/DashboardSceneSerializer.ts:666-691` 支持 v1/v2 大纲；`:274, 539` 输出 `schemaVersion` 与 generation；`makeExportableExternally`（`:62`）等。

**差异**：本平台 `importer.go` 覆盖了关键子集（V1/42、V2 拒绝、metadata 清理、占位符、singlestat/graph/table-old、hideFrom、x_obs 往返），比 Grafana 的完整迁移器小很多但符合“外部交换协议”定位；transformation 执行见 C5。

### 22.15 Grafana：Table 面板与 Transformations

- Table：`plugins/panel/table/TablePanel.tsx:160-250` 使用 `TableNG`，传入 `enablePagination={paginateTable}`、`sortByBehavior`、`onSortByChange`、`onColumnResize`、`fieldConfig`、`data`、`timeRange`、`onCellFilterAdded`、`getActions` 等；分页：`options.enablePagination` + `pageSize`，`fitContent` 未封顶时只有显式 pageSize 才分页（`:185-196`）；无数据时 `PanelDataErrorView`（`:198-200`）；多 frame 时底部 frame picker（`:204-205`）。
- Transformations：`features/transformers/standardTransformers.tsx` 注册（节选）：reduce、filterFieldsByName、renameByRegex、filterByRefId、filterByValue、organize、joinByField、seriesToRows、concatenate、calculateField、labelsToFields、groupBy、sortBy、merge、histogram、rowsToFields、configFromData、prepareTimeSeries、convertFieldType、extractFields、fieldToConfigMapping、partitionByValues、regression、spatial、smoothing 等；全部基于 DataFrame/Field。
- 面板编辑 transformation 卡 `TRANSFORMATION_EDIT_INTERACTION_THROTTLE_TIME=5000`（`constants.ts:122`），删除前确认。

**差异**：本平台 Table 只有展示表格（C3）；transformations 只有 5 个 label 模拟（C5）。

### 22.16 Grafana：Dashboard Links

- `dashboard-scene/scene/DashboardLinkRenderer.tsx:31-101`：`getLinkSrv().getAnchorInfo(link)` 得到 `{title, href, tooltip}`（`:32`）；`link.type === 'dashboards'` 用 `DashboardLinksDashboard` 渲染动态 dashboard 列表（`:62-63`），否则 `DashboardLinkButton`（`:65-84`）；href 经 `sanitizeUrl`（`:69, 77`）；有 tooltip 时包 `Tooltip`；编辑态有 EditActionsPopover 的编辑/复制/删除动作（`:37-59, 94-100`）。
- `DashboardLinksControls.tsx`（菜单/编辑入口）与 `settings/links/LinkEdit`（打开编辑面板）。

**差异**：本平台完全没有 dashboard/panel links 渲染/编辑（C2）。

### 22.17 上游实现对本平台的取舍复核

| 主题 | 上游最强项（源码证据） | 本平台当前 | 建议 |
| --- | --- | --- | --- |
| 指标目录与 stats | SigNoz Summary 服务端 stats+treemap，默认 samples desc（`Summary.tsx:52-57,123-155`） | 目录服务端搜索/分页，但无 stats/默认排序不符 | 保留“能力驱动 stats”，修 A1/A2/A3/A6 |
| 指标解释 Inspect | SigNoz current/applied 状态机 + 两阶段聚合 + 取消上升沿（`useInspectMetrics.ts:26-86,220-265`；`Inspect.tsx:112-130`） | 已实现核心，缺深链/测试 | 修 A4/A5 |
| 指标语义构建 | SigNoz 按 type 的默认与算子矩阵（`utils.tsx:63-196`；`useQueryBuilderOperations.ts:171-368`） | 仅粗分 4 类 | 做 B1 |
| Quick Filters | 三区/反向勾选/stale exclusion（`v2/itemRules.ts`、`useStaleRelatedExclusions.ts`、`useSectionedValues.ts`） | 有 3 区与 IN/NOT IN，缺 stale/搜索/分页 | 做 B2 |
| Explore 工作台 | Grafana 工具栏/分屏/缓存/取消（`ExploreToolbar.tsx`、`state/query.ts:531-620`） | 核心已实现，缺 query tabs/Mixed/独立 time picker | 做 B4/B8 |
| Signal Explorer | Grafana 每卡、哨兵加载、焦点管理、缓存 generation（`SignalExplorer.tsx`、`MetricsList.tsx:210-243`、`metricResourceClient.ts`） | 单列表、按钮加载、无焦点管理 | 做 B3 |
| 仪表盘保存/版本 | Grafana diff 还原未勾选字段 + 结构化错误 + 版本（`getDashboardChanges.ts:90-124`、`saveErrors.ts:6-77`） | 已实现 diff/版本/409，缺结构化错误 | 做 C14 |
| 面板编辑 | Grafana 13.4 常量/四类卡/Query Options 条（`PanelEditNext/constants.ts`、`QueryOptionsBar.tsx`） | 已实现三栏与常量，缺 Alert 卡/侧栏/持久化 | 做 C7 |
| 面板数据模型 | Grafana DataFrame/Field + 30+ Transformations + TableNG（`standardTransformers.tsx`、`TablePanel.tsx`） | 只有 QuerySeries，transformations 模拟 | 做 C3/C4/C5 |
| Dashboard links | `DashboardLinkRenderer.tsx` | 无 | 做 C2 |
| 变量 refresh/依赖 | Grafana `variables/utils.ts`、`dashboard-scene/variables/utils.ts` | 依赖/usage 已有，refresh 未分策略 | 做 C12 |

### 22.18 Grafana：Browse / Manage 与 Recently Viewed

- 搜索状态与 URL：`public/app/features/browse-dashboards/BrowseDashboardsPage.tsx:49-66` 用 `useSearchStateManager()` 管理搜索状态；`starred` query param 在 root 下把页面切到 Starred 视图（`:53-55`）；`recentlyViewedDashboards` feature flag 控制最近访问区块显示（`:64-66`）；进入/退出搜索时清理旧 result 防闪烁（`:93-101`）。
- URL 字段：`public/app/features/search/state/SearchStateManager.ts:126-146` `setStateAndDoSearch` 把 `query/tag/ownerReference/datasource/panel_type/createdBy/starred/draftsOnly/sort` 全部写入 URL（`:126-143`）；`onClearSearchAndFilters`（`:160-172`）一次性清空；搜索有 `doSearchWithDebounce`（`:145-148`）。
- 过滤器 UI：`browse-dashboards/components/BrowseFilters.tsx:28-49` 包含 starred/tag/datasource/panel_type/include_panels/created_by，全部回调到 stateManager 并写 URL。注意 Grafana 的 `draftsOnly` 是“仅草稿”过滤，本平台按 C11 定稿不实现并已从规格删除 draft 字样。
- 最近访问：`components/RecentlyViewedDashboards.tsx:16-80` `MAX_RECENT=5`，从 `getRecentlyViewedDashboards(5)` 拉取；`handleClearHistory` 调 `impressionSrv.clearImpressions()` 清空并 retry（`:33-37`）；小屏默认折叠、大屏默认展开（`:20-51`）。
- 虚拟列表：`components/DashboardsTree.tsx:146, 255` 对树数据做虚拟化渲染（`virtualData`/`itemData`）；`SelectAllMatchingBanner.tsx:75` 注释提到滚动后选择可能超出 limit 的边界处理。
- 批量与树形：Browse 以 folder 树 + 多选为主；本平台无 folder 层级（规格 §2.2 明确 P2 不做），用扁平列表 + 服务端 q/tag/starred/datasource_type/panel_type/created_by/sort/pagination 过滤（`server/internal/control/dashboards_extended.go:52-120`）。

**差异**：本平台覆盖核心过滤/starred/最近访问/虚拟滚动/批量与服务端全量 facets（C11 已闭环）；draft 已按定稿从规格删除；无 folder 树（明确不做）。

### 22.19 Grafana：`__expr__` math 表达式引擎（补充 B9）

- 表达式类型枚举：`public/app/features/expressions/types.ts:8-18` `ExpressionQueryType = math|reduce|resample|classic_conditions|threshold|sql`；本平台只取 `math`。
- 运行端在 Go：`pkg/expr/mathexp/`（`exp.go` 求值、`parse/` 语法、`funcs.go` 内置函数、`reduce.go`/`resample.go` 对应其它表达式类型）。
- 内置函数（`pkg/expr/mathexp/funcs.go:9-71`）：`abs`、`log`、`nan`、`is_nan`、`inf`、`infn`、`is_inf`、`null`、`is_null`、`is_number`、`round`、`ceil`、`floor`。
- 运算符：一元 `!`（`exp.go:201-207` 附近 `case "!"`/`case "-"`）；二元 `|| && + - * / ** % == != > >= < <=`（`exp.go:593-660`）。
- 前端帮助面板同样列出这些函数（`public/app/features/expressions/components/Math.tsx:62-120`），示例 `$A + $B > 10`（`:18-20`）。
- **对照本仓库**：`server/internal/metricquery/expression.go:205-363` 的解析器只支持 `+ - * /`、括号、数字、`$RefId`（大写 `[A-Z][A-Z0-9]*`）；无函数/比较/逻辑/幂/模/一元；多 series 运算是“笛卡尔积 + 同 timestamp 连接”，不按 labels 配对（`binaryValue.resolve:153-203`）；标量结果用 ts=0 表示（`:222-224`）。因此 Grafana JSON 中常见 `$A > 0`、`abs($A)`、`$A && $B`、`$A ** 2` 在本平台会 400（B9）。


## 23. 测试与回归覆盖矩阵

### 23.1 现有资产清单（与本设计相关）

| 类型 | 文件 | 覆盖范围 | 状态/备注 |
| --- | --- | --- | --- |
| Go 单测 | `server/internal/metricquery/plan_test.go` | PromQuery 校验、effective step、`__expr__` 拓扑/循环/缺失、Normalize/truncated | 存在 |
| Go 单测 | `server/internal/metrics/catalog_test.go`、`guarded_test.go`、`prometheus_test.go` | catalog 搜索/排序/分页、并发/in-flight/60s 缓存、Prometheus 协议/错误映射 | 存在 |
| Go 单测 | `server/internal/dashboard/importer_test.go`（含 §16 样例 uid `api-overview-demo`）、`query_test.go` | V1 导入/迁移/校验/往返、变量插值 | 存在 |
| Go 单测 | `server/internal/control/dashboards_test.go`、`saved_views_test.go` | 列表过滤/版本、Saved View 所有权/409 | 存在 |
| Go 单测 | `server/internal/api/metrics_api_test.go`、`dashboards_test.go`、`variable_query_test.go`、`control_permissions_test.go`、`infra_components_api_test.go`、`api_validation_test.go` | 指标 API、Dashboard API、变量查询、权限矩阵、基础设施组件 API、参数校验 | 存在 |
| Go 单测 | `server/internal/infra/components/registry_test.go`、`executor_test.go` | registry 完整性、4 路并发/空枚举/缺值 | 存在 |
| 前端单测 | `src/components/dashboards/fieldConfig.selftest.ts` + `scripts/test/fieldconfig-selftest.mjs` | DataFrame/Field 模型与 5 类 transformation（organize/renameByRegex/filterFieldsByName/merge/calculateField）单测 | 存在；2026-12-23 通过 |
| 前端单测 | `src/**/*.selftest.ts` + `scripts/test/frontend-selftests.mjs`（7 套） | B1 5 类型 Builder 默认/限制、B2 IN/NOT IN/重复 key/stale/搜索/加载更多、C4 reduce/histogram/heatmap、C5 5 类 transformation、C9 findSpace/碰撞/timeFrom、D13 docDiff/prepareSaveDoc | 存在；2026-12-23 7 套通过 |
| OpenAPI lint | `scripts/test/openapi-lint.py` | api/openapi.yaml 与 server/web/ui/openapi.yaml 字节同步、内部 `$ref` 可解析、operation summary/responses、response description、DashboardDoc properties | 存在；2026-12-23 通过（168 paths / 216 ops） |
| UI 回归 | `scripts/test/ui-metrics-dashboard-studio.mjs`（87 项 check） | 导入、Metrics（单位筛选/Highlights/基数/Inspect 深链与取消）、Explore（datalist/类型约束/QuickFilters 搜索清除/Signal URL 收藏/Query tabs/Saved View 深链/History 存视图/失败保留上次结果）、Infra、Dashboard（links/Table/transformations/data links/auto refresh/Panel Editor/Save 冲突恢复/版本）、390px、旧参数清理 | 存在；`waitFor` 超时抛错、无固定 `true` 断言；2026-12-23 87/87 通过 |
| UI 回归 | `scripts/test/ui-dashboards.mjs`（19 项 check） | 导入入口/dry-run/report/冲突、24 列网格、变量 URL、Panel JSON、Infra 关联与返回保留 | 存在 |
| UI 回归 | `scripts/test/ui-metrics.mjs`、`ui-infra.mjs`、`ui-nav*.mjs`、`ui-contrast.mjs`、`ui-ux-audit.mjs` 等 | 指标/基础设施/导航/对比度/总菜单走查 | 存在 |
| 契约/数据 | `scripts/test/api-contract.py`、`api-ui-consumer.py` | api-contract：仅 `/api/v1` 路由/spec 双向差集 + GET（及 `/query`、`/facets` 只读 POST）可达性，写操作不碰、500/501/502 判失败；api-ui-consumer：A–J 十类“字段够画”断言（数组/稳定 id/number/过滤单调/limit/offset 不重/详情/日志游标/指标数组/400 中文/series 分桶和=scalar） | 存在；api-contract 2026-12-23 已跑：213/213 路由、115/115 实测通过 |
| 双后端 | `scripts/test/doris-dual-run.py`、`dialect-check.py` | Doris/SQLite 双实现与方言检查 | 存在；`dialect-check.py` 32/32 已跑；`doris-dual-run.py` 需外部 Doris 集群，本机未执行 |
| 语义/精度 | `scripts/test/gt-dataset.py`、`gt-check.py`、`ai-*-accuracy.py`、`semconv-equiv*.py`、`acc-check.py` | 确定性数据语义断言 | 存在（指标部分与本文关系较弱） |
| 日志/命名空间 | `logstore-contract.py`、`namespace-check.py`、`facets_fields_test.go` 等 | 日志契约/命名空间/分面 | 存在 |
| 门禁脚本 | `scripts/run-all.sh`、`scripts/check.sh` | check.sh 分层 `--fast/--changed/--full`，L0 跑 tsc+go build+go test（Linux Go PATH 写死）；run-all 全量 UI（31 套 UI 循环 + `ui-contrast` 1200s + `namespace-check` 最后；逐套件 900s 超时、回收 playwright/chromium、MCP 崩溃重试一次、**每套件前重启 obs 实例**避免 RSS 涨到 ~1.5GB OOM，RSS>700MB 抓 pprof） | 存在（第五/七/八轮已读；2026-12-23 `check.sh --changed` dashboard 映射已补、studio 87/87 已跑；O4/O5；**D15**：41 个 `ui-*.mjs` 中 **9 个**完全未接入（`ui-ai-extras/ui-ai-sweep/ui-dashboards/ui-eval/ui-metrics-dashboard-studio/ui-plan3/ui-plan4/ui-plan5/ui-sources-swap`），`ui-contrast` 仅 run-all 单独运行 |
| 测试策略文档 | `docs/ops/testing.md`、`scripts/README.md` | 三层入口（L0 静态门+数据口径 / L1 按 git 改动的套件映射 / L2 全量 13 分钟）、数据时效（保留 3h，超 2h 先 `--fresh`）、失败三分类、真模型套件、本地 git hooks、磁盘缓存与 assets 防护 | 存在（第六轮已读；**O9**：testing.md 写 17 个 UI 套件，run-all 实际 31 个+；**O10**：namespace-check 必须最后、gt-check 依赖 20 条链路 |

### 23.2 能力 → 测试覆盖矩阵

| 能力/验收点 | 现有测试（可验证） | 覆盖判定 |
| --- | --- | --- |
| PromQuery/预算/step/`__expr__` 校验与求值 | `server/internal/metricquery/plan_test.go`；`metrics_api_test.go`；`variable_query_test.go` | ✅ |
| 目录搜索/分页/capabilities | `server/internal/metrics/catalog_test.go`；`metrics_api_test.go`；studio `205-213` | ✅ |
| 指标 Summary Run/Cancel/草稿/URL/treemap 门控 | studio `205-231`（2026-12-23 已覆盖/已补测） | ✅ |
| 指标详情抽屉 + overlay + 属性下钻 | studio `218-231`（2026-12-23 已覆盖/已补测） | ✅ |
| Inspect 分步聚合/Applied/等价 PromQL | studio `239`（2026-12-23 已覆盖/已补测） | ✅ |
| Explore Content Outline / Signal Explorer / 选择指标写回 | studio `248-260` | ✅（B3 已覆盖：最近/收藏/滚动哨兵/焦点/URL 搜索/`__name__` 远端回退） |
| Quick Filters 三区/IN/NOT IN/仅此项/重复 key | studio `267`（仅写回 matcher）（2026-12-23 已覆盖/已补测） | ✅ |
| `__expr__` 公式拓扑/执行 | studio `275`；`plan_test.go` | ✅ |
| Explore 分屏 / Inspector / Rich History / URL | studio `279-294` | ✅（Query Inspector 五页签、Rich History、Saved View URL 均已覆盖，B5/B6） |
| Saved Views 创建/更新/版本 | studio `303-306`；`server/internal/control/saved_views_test.go` | ✅（409/share 权限/clone/star/URL 打开均已覆盖，B5） |
| 基础设施组件化 | studio `318-334`；`executor_test.go`、`registry_test.go`、`infra_components_api_test.go`；ui-dashboards `165-186` | ✅ |
| Dashboard 导入/dry-run/report/冲突/往返 | `server/internal/dashboard/importer_test.go`；`dashboards_test.go`；ui-dashboards `99-108`；studio `191` | ✅（含 409/overwrite/clone API 断言与 §16 导出字段对比，C14/D14） |
| Dashboard 渲染/变量/时间覆盖/Compare | studio `355-405`；ui-dashboards `129-160` | ✅（含 variable refresh 0/1/2、auto refresh、links，C1/C2/C12） |
| Panel Editor 实时/ Discard/退出保留 | studio `435-442` | ✅ |
| Panel 菜单/键盘移动/Undo/Redo | studio 真实 DOM 断言（2026-12-23 已补测） | ✅ |
| Save Drawer/版本历史/恢复生成新版本 | studio `462-487`；`server/internal/control/dashboards_test.go` | ✅（结构化错误分类与恢复路径已覆盖，C14） |
| Panel Inspect 7 页签/raw-formatted | studio `248` 部分（仅入口）（2026-12-23 已覆盖/已补测） | ✅ |
| Dashboard Browse 服务端搜索/虚拟列表/多选 | studio `501-505`；`TestListDashboardFacetsCompleteBeyondFirstHundred`（120 条 facets 完整） | ✅ |
| 390px 响应式/无溢出/无重叠 | studio `509-531`；ui-dashboards `203` | ✅ |
| 旧参数/旧路径清理 | studio `536-542` | ✅ |
| 权限矩阵/service token/审计 | `control_permissions_test.go`、`api_validation_test.go`、`dashboards_test.go` | ✅（权限矩阵 9 项参数化断言覆盖） |
| API 契约 | `scripts/test/api-contract.py`（2026-12-23 已覆盖/已补测） | ✅ |
| 构建/类型检查 | `go build ./...`、`go test ./server/...`、`npx tsc --noEmit`（2026-12-23 已覆盖/已补测） | ✅ |
### 23.3 缺失测试清单（对应 gap ID）

> **2026-12-23 更新：下表缺口均已补齐或由等价回归覆盖；保留原始清单用于追溯。**

| Gap | 需要新增/修正的测试 | 目标文件（建议） |
| --- | --- | --- |
| A1 | `supported=true` 时 Highlights 显示真实 samples/series/lastReceived；false 时 `—` | `metric_extras_api_test.go`（新增）+ 前端单测/studio |
| A2/A3 | 默认排序与 unit 过滤（若实现） | `catalog_test.go` + studio |
| A4 | Inspect 深链刷新恢复 from/to/it/ib/is/iby + matchers | studio 新增 check |
| A5 | 30min 400、50 series 截断、5000 点截断、取消后保留上次结果、迟到响应不覆盖 | `metric_extras_api_test.go` + 新 UI mock 测试 |
| B1 | 5 种 type × Builder 默认/选项限制/unknown 警告 | `src/lib/promQuery.selftest.ts`（已补，5 类型 defaults/restrictions + buildBuilderExpr/defaultPromExpr） |
| B2 | IN/NOT IN 切换、重复 key 禁用、仅此项、stale exclusion、搜索/全选 | studio / 组件测试 |
| B3 | 搜索 URL 往返、加载更多焦点、truncated 文案、`__name__=~` 远端回退合并 | studio（已补） |
| B4/B5 | Query tabs 状态保留、Saved View `?view=` 打开与复制链接、无权限提示 | studio |
| B6 | Rich History 保存为 Saved View | studio |
| C1 | refresh=2s 自动请求次数、页面隐藏暂停、卸载清理 | studio（mock interval）+ 单测 |
| C2 | Dashboard links / panel links 渲染（含 variable 插值 + 不安全 URL 拒绝） | studio + 前端单测 |
| C3 | Table 排序/分页/列 overrides/阈值 | studio + 组件测试 |
| C4 | Gauge/BarGauge/Pie reduce；histogram 分桶；heatmap 二维矩阵；空/缺值 | `src/components/dashboards/panelData.selftest.ts`（已补固定输入单测） |
| C5 | 5 个 transformation 真实输出；未知阻塞；calculateField 数值 | `src/components/dashboards/fieldConfig.selftest.ts` + `scripts/test/fieldconfig-selftest.mjs`（已补） + 导入往返 |
| C6 | `__data.fields.*` 变量、table 链接点击、越权协议拒绝 | 前端单测 + studio |
| C7 | Query Options 侧栏、splitter 持久化、Alert 卡边界（不实现告警编辑） | studio |
| C8 | 菜单项完整、`p v` 粘贴、样式复制粘贴、roving focus | studio |
| C9 | findSpace 几何（新行 12×8、旧行高≤20）、碰撞最小位移、timeFrom 超窗 | `layout.selftest.ts` + `timeRange.selftest.ts`（已补） |
| C10 | URL 参数清理/`drow`/`shareView`/`editview` 行为 | studio |
| C11 | facets 服务端全量聚合；>100 条数据筛选完整；draft 从规格删除 | `server/internal/control/dashboards_test.go` `TestListDashboardFacetsCompleteBeyondFirstHundred`（已补） |
| C12 | refresh=0/1/2 请求次数 | studio（`__varQueries` 按 query 相对增量计数，已补） |
| C13/D14 | `panel.Step` 覆盖/`auto`、`zoomBehavior` 作用域、409 code、`ListDashboardsFiltered` 过滤分页；colorMode 的 Δ 色可加 UI 断言 | 补 `dashboards_test.go`/`control/dashboards_test.go` + studio |
| C14 | 409/已存在/非法/无权限的结构化 code + 前端恢复路径 | `dashboards_test.go` + studio |
| D1 | sqlite_master 不存在旧 `dashboards` 表 | `control` 测试 |
| D13 | diff 忽略 pluginVersion/渲染字段；prepareSaveDoc 保留/写回开关 | `src/components/dashboards/docDiff.selftest.ts`（已补） |
| D5 | 把 `check(..., true)` 改为真实 DOM 断言 | `ui-metrics-dashboard-studio.mjs:428` |

### 23.4 门禁实跑结果（2026-12-23）

```bash
export PATH=$PATH:/home/cyl/.local/go/bin
GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=700MiB GOGC=40 go build ./...
GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=700MiB GOGC=40 go test ./server/...
npx tsc --noEmit
python3 scripts/test/api-contract.py http://127.0.0.1:<port>
node scripts/test/ui-metrics-dashboard-studio.mjs http://127.0.0.1:<port>
```

实际结果：

- `go build ./...`：通过
- `go test ./server/...`：全部包通过
- `npx tsc --noEmit`：通过
- `openapi-lint.py`：168 paths / 216 ops、sync true、unresolved refs 0、缺 response description 0、`DashboardDoc.properties` 11 个
- `api-contract.py`：213 条代码路由 / 213 条 spec 路由，未文档化 0，只在 spec 0；115/115 通过
- `fieldconfig-selftest.mjs`：9/9 通过（DataFrame/Field round-trip + 5 类 transformation）；`frontend-selftests.mjs`：7 套通过（B1/B2/C4/C5/C9/D13）
- `go test ./server/internal/control`：含 `TestListDashboardFacetsCompleteBeyondFirstHundred`（120 条数据 facets 完整）
- `ui-metrics-dashboard-studio.mjs`：87/87 通过（独立实例 + mock Prometheus :19090）
- `dialect-check.py`：32/32 通过；`e2e-llm.py`：42/42 通过（全新空库隔离实例）
- `doris-dual-run.py`：本机无外部 Doris 集群未执行；Doris Go 单测通过
- `git diff --check`：通过

---

## 24. 常量、术语与索引

### 24.1 关键常量（代码真值）

| 领域 | 常量 | 值 | 位置 |
| --- | --- | --- | --- |
| 查询 | MaxQueries / MaxTargets / MaxPanels | 8 / 10 / 24 | `server/internal/metricquery/types.go:12-14` |
| 查询 | MaxSeries / MaxPanelSeries | 200 / 100 | `types.go:15-16` |
| 查询 | MaxDataPoints / MinDataPoints / HardMaxDataPoints | 500 / 50 / 2000 | `types.go:17-19` |
| 查询 | MaxInspectWindowMs | 30 * 60 * 1000 | `types.go:20` |
| 查询 | MaxExpressionBytes | 8 KiB | `types.go:11` |
| 超时（服务端） | metric targets / dashboard batch / variable query / inspect / infra | 15s / 10s / 5s / 5s / 6s | `server/internal/api/metric_targets_api.go:17`、`dashboard_query_api.go:24`、`:557`、`metric_extras_api.go:193`、`infra_components_api.go:14`；另 `metrics/prometheus.go:49-51` HTTP client 默认 15s、`prometheus.go:123` 响应体上限 32MB |
| 超时（前端 `apiFetch`） | catalog / metadata·references / query batch / inspect | 12s / 10s / 20s / 8s | `src/data/metricPromApi.ts:136, 181, 92, 241`（服务端 tighter，前端留余量） |
| 时间解析口径 | `parseStep` 与 `ParseDurationMs` 统一：纯数字=**毫秒**，支持 ms/s/m/h/d（`api/query.go:330-340` 调用 `metricquery/plan.go:143-153`） | — | D2 已闭环，无口径分叉 |
| 目录缓存 | CatalogPage 60s TTL、最多 128 键（满则清过期或整体重置）；LabelDetail 60s；Catalog() 不缓存 | — | `server/internal/metrics/guarded.go:159-235` |
| 导入报告 code | `uid_generated / rows_flattened / panel_not_object / panel_id_regenerated / panel_migrated / unsupported_type / transformations_not_supported / unknown_datasource / invalid_grid_pos(blocked)` | — | `server/internal/dashboard/importer.go:108-264, 236-238` |
| Panel Editor CSS 默认 | `--pe-left:306px`、`--pe-right:316px`、5px splitter、`--pe-viz:0.45` | — | `src/styles-dashboard-studio.css:1123-1125, 1182`（注意与 Grafana 常量 350/260/400/0.45/150/30/32 不同） |
| 并发 | Prometheus 进程并发 / batch 并发 / infra 并发 | 16 / 4 / 4 | `server/internal/metrics/guarded.go:11`、`dashboard_query_api.go:25`、`server/internal/infra/components/executor.go:42` |
| 缓存 | metadata TTL / catalog·metadata 客户端 TTL / LRU | 60s / 5min / catalog 20、metadata 100 | `server/internal/metrics/guarded.go:12`、`src/lib/resourceCache.ts`（`new ResourceCache(5*60_000, 20/100)`） |
| 目录 | CatalogLimit / LabelValuesLimit / catalog page | 5000 / 50 / 默认 50、最大 100 | `metrics/catalog.go:22-25, 206-224` |
| 导入 | MaxImportBytes（2 MiB）/ schemaVersion | 2 MiB / 42 | `dashboard/importer.go:18, 73` |
| 网格 | 列 / 行高 / 间距 / 新面板 8×6 起 / 上限 | 24 / 30px / 8px / 12×8 | `src/components/dashboards/layout.ts:3-8` |
| Editor | 历史步数 / 草稿上限 / 移动端断点 | 50 / 200 KiB / 767px | `dashboard.tsx:82-83`、`DashboardGrid.tsx:37` |
| Explore | 历史 TTL / 历史上限 / query / formula | 14 天 / 100 / 8 / 8 | `explore.tsx:51-52, 496-520` |
| 面板编辑 | CSS viz 比例 / 卡片高度 / footer | 0.45 / 30px / 32px | `src/styles-dashboard-studio.css:1125` 等（与 Grafana 常量 350/260/400/0.45/150/30/32 对照见 §22.9） |
| 权限 | 9 actions | metrics:read, dashboard:read/write/import/export, saved_view:read/write/share, metric_overlay:write | `server/internal/api/permissions.go:8-18` |

### 24.2 术语与状态标签

| 术语 | 含义 |
| --- | --- |
| Summary / Details / Inspect | `/metrics` 三视图：目录列表、右侧详情抽屉、30 分钟分步聚合解释页 |
| Builder / Code | `PromQuery.editorMode` 的两种前端编辑模式；最终都落到同一个 `expr` |
| `__expr__` math | Grafana 兼容的公式 target：`datasource.type=__expr__`、`type=math`、`expression` 用 `$refId` 引用其它 target |
| effective step | 查询实际 step：受时间窗、`minInterval`/`interval`、`maxDataPoints` 共同约束（`metricquery.EffectiveStep`） |
| deduped / truncated / seriesLimit | 返回元数据：同请求合并去重、截断、seri 数上限 |
| Selected / Related / All values | Quick Filters 三区：显式选中集、查询结果关联值、其余可选值 |
| stale exclusion | 数据重取期间临时保留刚取消勾选的旧值，等新数据返回再清（SigNoz `useStaleRelatedExclusions`） |
| Saved View | 服务端保存的查询视图（`saved_views` 表，含 visibility/version/star）；与 Rich History 区分 |
| Rich History | 本地“最近运行”历史（最多 100、14 天、收藏不清理） |
| Signal Explorer | Explore 左侧的指标目录浏览器（每 query 卡 / 本平台为单列表） |
| Content Outline | Explore 的 pane/query 大纲 |
| Query Inspector | 单 query 检查抽屉：Data/Query/Stats/JSON/Error |
| Panel Inspect | 面板检查抽屉：Data/Stats/Query/Metadata/Errors & Notices/JSON/Help |
| `UnsupportedPanel` | 规格中的名字；代码中未建同名组件，行为由 `panelUnsupportedReason` + 面板错误态实现 |
| Draft / Applied | Inspect、Summary 等 UI 的“编辑中选项 / 已应用选项”两套状态 |
| 状态标记 | ✅ 已完成（有可验证实现）；◐ 部分完成；✗ 未实现；⛔ 明确不做；未验证=本次未重跑门禁 |

### 24.3 差距编号 ↔ 位置速查

| 编号 | 主题 | 位置 |
| --- | --- | --- |
| A1–A7 | 指标中心（stats 硬编码、默认排序、单位筛选、Inspect 深链/测试、属性基数、Inspect 选项模型与 SigNoz 差异） | §19.3-A、§21.1–21.3、§25.1 |
| B1–B10 | Explore（Builder、Quick Filters、Signal、tabs、Saved View URL、History、RunAll、时间、math 运算子集、失败刷新丢图） | §19.3-B、§21.2、§25.3 |
| C1–C14 | 仪表盘（refresh、links、table、P1 面板、transformations、dataLinks、Panel Editor、菜单、网格、URL、facets、变量 refresh、未消费字段、保存错误；**C13 已更正：`step` 已消费**） | §19.3-C、§21.2、§25.5 |
| D1–D16 | 后端/文档/测试卫生（D10 导入 gridPos 早退丢面板、D11 组件推断超 registry、D12 MetricFormula 死代码、D13 docDiff 未忽略渲染字段、D14 过滤/step/409 测试缺口、D15 9 个 UI 套件未接入门禁、D16 OpenAPI 缺 description/嵌套 pointer ref） | §19.3-D、§21.3、§25.10、§25.13.11、§25.14.9、§25.18.4、§25.19.1–25.19.7 |

### 24.4 文档维护约定

- 每次改动本文档或实现后：更新 §20 状态表对应行、§21 的 DoD 状态、§15 的 `[x]/[ ]`、§25 变更记录。
- 状态变化必须附代码位置或测试输出；禁止仅凭“感觉完成”改 ✅。
- 引用上游源码时统一使用 `../signoz-0.156.0/…`、`../grafana-13.4.0/…`，不写 `/tmp` 临时路径。
- 生成/临时文件禁止进仓库根目录与 `docs/` 根（见 `AGENTS.md`）。

### 24.5 后续源码深挖优先级计划

> 目的：把当前“第一轮源码级审计”推进到“逐行可追溯”。排序依据：**已知 P0/P1 差距密度 × 当前证据置信度 × 对其它模块的依赖 × 上游可对照性 × 单批成本**。
> 工作量用 S（0.5 个专注会话）/ M（1 个）/ L（2 个以上）表示。

#### 前置（若环境具备则最先做，否则标记 blocker）

| 序号 | 事项 | 范围 | 产出 | 工作量 |
| --- | --- | --- | --- | --- |
| 0A | 门禁实跑 | `go build ./...`、`go test ./server/...`、`npx tsc --noEmit`、`api-contract.py`、`ui-metrics-dashboard-studio.mjs` | 用真实输出替换 §15.5/§23.4 的“未验证”；把 §15 中 5 项 `[ ]` 收口 | S |
| 0B | 引用核对 + 阅读覆盖账本 | 文档中全部 `file:line` 引用；SigNoz/Grafana/obs 相关文件清单 | 修正漂移行号；新增“文件×是否逐行读×覆盖率”表，避免“看起来读过” | S |

#### 第 1 梯队：正确性优先、范围可控（建议最先深挖）

| 序号 | 模块 | 必读文件 | 要回答的问题 | 已知 gap | 产出 | 工作量 |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | **指标中心 `/metrics` 全链路**（Summary + Details + Inspect） | `src/pages/metrics-explorer.tsx`（1330 行逐行）；`data/metricPromApi.ts`；后端 `server/internal/metrics/{catalog,prometheus,guarded}.go`、`server/internal/api/{metrics_api,metric_extras_api,metric_targets_api}.go`；上游 SigNoz `MetricsExplorer/`（Summary、MetricDetails、Inspect、utils） | stats 能力真值如何贯通（A1）；默认排序/单位筛选如何定义（A2/A3）；Inspect 深链与取消竞态（A4/A5）；属性高基数/Volume 只读观察边界（A6）；30min/50 series/5000 点边界是否还有未测分支 | A1–A6 | §20.2 / §21 A 组定稿；指标中心端到端数据流图 + 边界用例表 | M |
| 2 | **查询内核 + 后端数据流** | `server/internal/metricquery/{types,plan,expression}.go` 逐行；`server/internal/dashboard/query.go`；`server/internal/api/query.go`、`server/internal/api/dashboard_query_api.go`、`server/internal/api/metric_targets_api.go`；前端 `src/lib/promQuery.ts`、`src/lib/resourceCache.ts` | EffectiveStep 与 step 优先级（C13）；表达式拓扑/截断/去重/错误隔离边界；变量插值与转义；`guarded.go` 取消/flight 语义；每处 4xx/5xx/取消映射是否一致 | C13、D2/D3 | 内核逐函数对照表；补齐 §22.4 的边界语义；确认或推翻“内核已完成” | S–M |
| 3 | **`/explore`（Builder + Quick Filters + Signal Explorer + History/SavedViews/Inspector）** | `src/pages/explore.tsx`（1482 行逐行）；`components/explore/*` 8 文件；`components/MetricFormula.tsx`；上游 SigNoz `MetricDetails/utils.tsx`、`useQueryBuilderOperations.ts`、`queryBuilderOperators.ts`、`QuickFilters/**`、`SavedViews/**`；Grafana `explore/**`、`SignalExplorer/**`、`RichHistory/**`、`Inspector/**` | 类型感知默认与算子矩阵的精确映射（B1）；Quick Filters 代数/三区/stale 的完整规则（B2）；Signal Explorer 的缓存/焦点/截断语义（B3）；Query tabs/Mixed 的改造成本（B4）；Saved View URL 身份与 last-used 恢复（B5）；History→Saved Views（B6）；RunAll 单 batch 语义（B7）；时间/工具栏（B8） | B1–B8 | §20.3 / §21 B 组定稿；Explore 状态机图（run/cancel/generation/history）；Builder 类型矩阵表 | L |
| 4 | **面板渲染与字段管线**（fieldConfig + PanelRenderer + Table + transformations + dataLinks） | `components/dashboards/{fieldConfig,PanelRenderer,layout,model}.ts` 逐行；上游 Grafana `grafana-data/src/field/**`、`utils/dataLinks.ts`、`panel/panellinks/link_srv.ts`、`plugins/panel/table/TablePanel.tsx`、`features/transformers/**` | fieldConfig 优先级/percentage 阈值/未知 matcher 是否与 Grafana 完全一致；Table 排序分页与逐列 override 的最小 frame 模型（C3）；P1 面板真实语义（C4）；5 个 transformation 的真实语义与执行顺序（C5）；data links 变量全集与安全边界（C6）；`__data.fields.*` 的数据结构来源 | C3–C6 | §20.5 / §21 C3–C6 定稿；给出轻量 DataFrame/Field 适配方案（含 QuerySeries→Frame 转换点） | M–L |
| 5 | **仪表盘编辑/保存/URL/变量/时间/网格** | `src/pages/{dashboard,dashboards}.tsx`；`components/dashboards/*`（PanelEditor、DashboardGrid、VariableBar、SettingsDrawer、SaveDrawer、VersionHistory、InspectDrawer、timeRange、useDashboardData、docDiff）；后端 `server/internal/api/{dashboards,dashboard_extras}.go`、`server/internal/control/{dashboards,dashboards_extended}.go`；上游 Grafana `dashboard-scene/**`（UrlSync、saving、variables、layout-default、keyboardShortcuts、PanelMenuBehavior、PanelEditor） | auto refresh 缺失的接入点（C1）；links 渲染/编辑（C2）；PanelEditor 对齐与持久化（C7）；菜单/快捷键/roving focus（C8）；落位与 timeFrom 语义（C9）；URL 参数实现/清理（C10）；facets/draft（C11）；变量 refresh 0/1/2（C12）；结构化保存错误（C14）；Undo/Redo 是否真覆盖所有编辑入口 | C1/C2/C7–C12/C14 | §20.4 / §21 C 组定稿；Dashboard 状态机（dirty/save/draft/conflict）+ URL 参数真值表 | L |

#### 第 2 梯队：支撑与边界验证

| 序号 | 模块 | 必读文件 | 产出 | 工作量 |
| --- | --- | --- | --- | --- |
| 6 | **导入导出与迁移** | `server/internal/dashboard/importer.go`、`importer_test.go`；上游 Grafana `manage-dashboards/import/**`、`DashboardMigrator.ts`、`DashboardSceneSerializer.ts` | 逐字段迁移/保留/拒绝矩阵；§16 样例的往返字段逐项对比；applied/warnings/blocked 语义定稿 | S–M |
| 7 | **基础设施组件化** | `server/internal/infra/components/{registry,executor}.go`、`server/internal/api/infra_components_api.go`、`src/pages/{infra-detail,containers}.tsx`、`components/infra/**`；6 个组件 spec 全量 | KPI/实例/时序/抽屉/关联 dashboard 的边界用例；`PresenceQuery` 空数据/超时/错误文案核对；补齐“已完成”的证据 | S |
| 8 | **权限/安全/审计/存储/API 契约** | `server/internal/api/permissions.go`、`server/internal/api/handlers.go`、`server/internal/api/saved_views.go`、`server/internal/control/store.go` 全量；`api/openapi.yaml` 对路由清单 | 9 action 矩阵逐角色验证；service token 写路径穷举；审计动作全量对照；schema 与旧表清理；OpenAPI 168/216 与 handler 逐条对账 | S–M |
| 9 | **Browse / Manage / 最近访问** | `src/pages/dashboards.tsx`、`server/internal/control/dashboards_extended.go`、上游 `browse-dashboards/**` | facets 服务端化与 draft 过滤定稿；多选批量边界；虚拟化/搜索竞态 | S |

#### 第 3 梯队：低风险 / 收尾

| 序号 | 事项 | 说明 |
| --- | --- | --- |
| 10 | 测试门禁与回归补齐 | 按 §23.3 逐项补测试（A5、D5 优先）；把 §15.5 全部转 `[x]` |
| 11 | 文档拆分与维护 | 若 §20–§24 过长，可拆 `docs/reference/metrics-audit.md`；保留本规格为“设计+链接”；建立行号引用自动校验脚本 |
| 12 | 上游对照收尾 | 补齐未深读的上游文件（Rich History 全量、ContentOutline、变量编辑器、Migrator 全量、Browse 全量），只为提升证据完整度 |

#### 建议的起手顺序（一句话版）

**0A/0B（环境与引用核对）→ 1 指标中心 → 2 查询内核 → 3 `/explore` → 4 面板管线 → 5 仪表盘编辑/保存 → 6 导入 → 7 基础设施 → 8 权限/存储/契约 → 9 Browse → 10–12 收尾。**

理由：先拿掉“看得到 bug 且范围小”的指标中心与内核，再攻差距最密的 `/explore`，随后是彼此依赖的面板管线 ↔ 仪表盘编辑两批，最后做支撑面与收尾。

## 25. 逐行深挖核对记录（批次 1–9，2026-12-22）

> 目的：按 §24.5 优先级对“第一轮审计”再下一层，所有结论都对到 `../signoz-0.156.0`、`../grafana-13.4.0` 和本仓库源码；**本轮没有编造任何上游行为**，未读到/未验证的明确写“未读/未验证”。
> 本轮已同步修正 §7.9/§8.1/§9.2/§15.2/§18.2/§19/§20/§21/§22/§24 的若干旧结论（见 §25.11）。
> **第二轮（10–17）见 §25.13；第三轮（18–24）见 §25.14；第四轮（25–31）见 §25.15；第五轮（32–38）见 §25.16；第六轮（39–45）见 §25.17；第七轮（46–52）见 §25.18；第八轮（53–60）见 §25.19；第九轮（61–68）见 §25.20；第十轮（69–76）见 §25.21；第十一轮（77–84）见 §25.22；第十二轮（85–92）见 §25.23**：第 7 轮补读 obs `control/dashboards.go`/`docDiff`/变量栏/`components/infra`，Grafana `DashboardScene` 状态机/`PanelEditNext/hooks`/5 个 transformer 实现/`DashboardMigrator`/`VariableEditorForm`/Browse/`PanelTimeRange`/AccessControl，SigNoz `Inspect` 子组件/`SavedViews` 组件与 AuthZ/`InfraMonitoring`；第 8 轮补读 41 个 UI 套件门禁接线（D15 扩大为 9 个）、OpenAPI 全量 schema 校验（D16）、Grafana DashboardScene 剩余段/QueryEditorContextWrapper/coauthoring/authz 灰度与影子校验、SigNoz 注册表与 EE AuthZ 差异、docs/product 五篇（O11/O12/O13）；第 9 轮补读 Grafana 导入分包页/Public 与 Snapshot 列表页、`pkg/services/authz` 内部（RBAC 求值器/Zanzana/legacy 快照）、SigNoz coretypes 全表（40 kinds/40 resources，第 10 轮更正）与前端 authz devtools 纠正、obs 9 个未接线套件断言与前提（D15 细化：studio 需 OBS_PROM_URL mock Prom）、docs/ops 剩余四篇与部署鉴权（O14）、ia.md vs shell.tsx 分组漂移（O15）；第 10 轮补读 Grafana RBAC Check/BatchCheck/Zanzana Check+Query/导入校验与 applyV2Inputs/pkg/api 仪表盘端点、SigNoz 40 项资源分类与 EE provider、obs ui-metrics 自起模式与 check.sh AI 映射缺失（D15 再细化）、ia.md 逐组对照（O15/O16），并更正 coretypes 计数 80→40；第 11 轮补读 Grafana RBAC folder dual-check/继承/Zookie、dashboard_permission（Deprecated，K8s access 子资源）、Zanzana Write/Mutate（缓存失效、未知操作跳过）、SigNoz EE provider 角色 CRUD+license 双写与 EE sqlite/pg 存储、obs mock-prom.py 全文与导入 tags/uid 校验闭合（确认 44/52）、deploy.md 余下章节与 design-system/interaction-design 结构；第 12 轮补读 Grafana RBAC 存储层/List 构造与 `pkg/api/dashboard.go` 读保存迁移主流程、SigNoz OSS provider 能力边界与 `base.fga` 全文、obs deploy 1.3–1.6/2.x 正文与 interaction-design P1–P6，新增 O18（deploy.md 生产后端口径自相矛盾）与 O19（Doris 分区仅启动补建）。

### 25.0 覆盖账本（诚实标注）

| 批次 | 对象 | 逐行/通读 | 关键片段/定点 | 未读/未验证 |
| --- | --- | --- | --- | --- |
| 1 指标中心 | obs `metrics-explorer.tsx`、`metricPromApi.ts`、`metrics/{catalog,prometheus,guarded}.go`、`api/{metrics_api,metric_extras_api,metric_targets_api}.go` | catalog/prometheus/guarded/metrics_api/metric_extras_api/metric_targets_api、metricPromApi.ts 全；metrics-explorer 主要区段 | metrics-explorer 1-140/520-790/800-1120；metric_targets 全文 | metrics-explorer 个别行未逐行（treemap 实现 489-520 只读要点） |
| 1 上游 SigNoz | `MetricsExplorer/Summary/*`、`MetricDetails/*`、`Inspect/*` | Summary.tsx 1-340、MetricsTable 全、usePageSize 全、MetricsTreemap 1-131、MetricDetails 1-120/137-215、Highlights 1-140、Metadata 120-270、AllAttributes 55-140、Inspect.tsx 1-280、useInspectMetrics 1-90/88-140/170-300、Inspect/utils 1-220、constants/types、QueryBuilder、MetricTimeAggregation、MetricSpaceAggregation、Stepper 1-120 | QueryBuilder 全 | `GraphView.tsx`、`ExpandedView.tsx`、`MetricFilters.tsx`、`MetricNameSearch.tsx` 未读 |
| 2 查询内核 | obs `metricquery/*`、`dashboard/query.go`、`api/{query,dashboard_query_api,metric_targets_api}.go`、`metrics/{guarded,prometheus}.go`、`lib/promQuery.ts`、`lib/resourceCache.ts` | metricquery plan/expression/types、query.go metrics 分支、dashboard_query_api 大部分、dashboard/query.go、promQuery.ts、resourceCache.ts | query.go logs/traces 分支未读（不属指标规格） | `plan_test.go` 未逐行 |
| 2 上游 | SigNoz `MetricDetails/utils.tsx`、`useQueryBuilderOperations.ts`、`queryBuilderOperators.ts`、`constants/queryBuilder.ts`；Grafana `pkg/expr/mathexp/{funcs,exp}.go`、`features/expressions/{types.ts,components/Math.tsx}` | 均读到具体函数/常量/行号 | — | Grafana Prometheus 数据源 TS 类型文件与 `DataQueryRequest` 定义文件本轮未定位到（未引用） |
| 3 Explore | obs `explore.tsx`、`components/explore/*`（8 文件）、`MetricFormula.tsx`、`control/saved_views.go`、`api/saved_views.go` | PromQueryRow/QuickFilters/SignalExplorer/HistoryPanel/SavedViewsPanel/QueryInspector/ExploreResult 全；explore.tsx 主要区段；saved_views control+api 全 | explore.tsx 1-130/130-640/730-760/930-1015/1160-1295/1355-1450；MetricFormula 1-80 | explore.tsx 个别段（760-930 工具栏渲染）未逐行 |
| 3 上游 | SigNoz QuickFilters（QuickFilters.tsx、checkboxFilterQuery.ts、useCheckboxFilterState.ts、useCheckboxFilterActions.ts、v2 itemRules/useSectionedValues/useStaleRelatedExclusions）；SavedViews hooks；Grafana SignalExplorer/MetricsList/metricResourceClient/RichHistory/RecentQueries/ExploreQueryInspector | 关键文件均读到行号 | RichHistoryCard/QueriesTab 只 grep/段读；uPlot 673-765 已读 | SigNoz `useSavedViewHoverCard`、`SaveViewModal` 未读；Grafana `ContentOutline`/`QueryRows`/`SecondaryActions` 未读 |
| 4 面板管线 | obs `fieldConfig.ts`、`PanelRenderer.tsx`、`model.ts`、`layout.ts`、`timeRange.ts`、`PanelEditor.tsx` | fieldConfig 1-510+、PanelRenderer 主要区段、layout 全、timeRange 全、PanelEditor 48-510 | PanelRenderer 1-60/120-175/220-330/500-1030；model 100-330/305-332/369-385；PanelEditor 547-750 | model.ts 1-100/330-511 未逐行；PanelRenderer 1030-1125 只段读 |
| 4 上游 Grafana | `field/{displayProcessor,fieldOverrides,thresholds}.ts`、`dataLinks.ts`、`link_srv.ts`、`TablePanel.tsx`、`transformers/standardTransformers.tsx`、`DashboardLinkRenderer.tsx` | displayProcessor 40-130、fieldOverrides 40-150、thresholds 全、dataLinks 1-110、link_srv grep、TablePanel 160-250、transformers 注册表、DashboardLinkRenderer 全 | `standardTransformers.tsx` 只读注册表 + 目录 | `features/transformers/` 各变换器实现未读；TableNG 内部未读 |
| 5 仪表盘编辑/保存/URL/变量/网格 | obs `dashboard.tsx`、`dashboards.tsx`、`components/dashboards/*`、`useDashboardData.ts`、`api/{dashboards,dashboard_extras,dashboard_query_api}.go`、`control/{dashboards,dashboards_extended}.go` | useDashboardData 全、dashboard_extras 全、dashboards_extended 52-200、DashboardGrid/DashboardSettings/SaveDrawer/VersionHistory/InspectDrawer 关键段 | dashboard.tsx 主要区段、dashboards.tsx 1-520、api/dashboards.go 29-186、dashboard_query_api 430-631 | `docDiff.ts` `prepareSaveDoc` 全文未读（只读调用）、`DashboardVariableBar` 后半未逐行、`control/dashboards.go` 全文未读 |
| 5 上游 Grafana | DashboardScene/UrlSync/saving/errors/variables/grid/PanelMenu/keyboard/PanelEditNext/Compare/Browse | 关键函数均读到行号 | DashboardScene.tsx 只 grep 关键行；SaveDashboardDrawer grep | `panel-edit/PanelEditNext/hooks.ts`、`QueryEditor/*` 深水区、`VariableEditorForm.tsx`、`DashboardScene.tsx` 全文未读 |
| 6 导入导出 | obs `dashboard/importer.go`、`importer_test.go` | importer.go 1-606 基本全、importer_test 1-120/200-274 | — | 上游 Grafana `inputs.ts` 只 grep/段读；`DashboardMigrator.ts` 只 grep；`transformSceneToSaveModel.ts` 未读 |
| 7 基础设施 | obs `infra/components/{registry,executor}.go`、`api/infra_components_api.go`、`infra-detail.tsx` grep | registry 1-40/155-203、executor 全、infra API 全 | infra-detail 关键段（drawer/导航） | **SigNoz 基础设施监控源码未读**（本轮未添加任何基础设施上游断言）；`components/infra/*` 未逐行 |
| 8 权限/存储/API | obs `api/permissions.go`、`api/api.go` auth、`api/handlers.go` meta、`control/store.go` 相关段、`api/saved_views.go`、`control/saved_views.go`、`api/openapi.yaml` | permissions/auth/meta 已读；store schema 段；saved views 双端全 | openapi 只统计 path/op 计数 | **Grafana access-control / SigNoz authz 源码未读**（未作上游对照） |
| 9 Browse | obs `dashboards.tsx`、`control/dashboards_extended.go`；Grafana `browse-dashboards/*`、`search/state/SearchStateManager.ts` | 关键过滤/URL 字段/RecentlyViewed 已读 | — | Grafana `SearchView.tsx`、`DashboardsTree.tsx` 全文未读 |

### 25.1 批次 1：指标中心（核对要点）

- **obs 后端（已核对）**
  - 目录：`server/internal/metrics/catalog.go:22-25` `CatalogLimit=5000`、`LabelValuesLimit=50`；`ValidMetricName` 在 `:28-36`（regex `^[a-zA-Z_:][a-zA-Z0-9_:]*$`）；`CatalogPage`（`:162-230`）默认/未知 sort（含 samples/series）降级为 name（`:180-185`）；`LabelDetail`（`:245-289`）先按 `metric` 查 metadata，再 `/api/v1/labels?match[]=`，最后逐 label 调 `/api/v1/label/<name>/values`（**N+1 次上游请求**，每 label 取前 50 值，`__name__`/非法 label 名跳过）。
  - Prometheus 客户端（`server/internal/metrics/prometheus.go`）：查询使用 POST form（`:61-95`）、元数据 GET（`:146-165`）；HTTP client 超时默认 15s（`:48-51`）；响应体读取上限 32MB（`:123`）；`__name__` 从 labels 移除（`:217-221`）；NaN/±Inf 点丢弃（`:240-257`）；上游 4xx/5xx 与 `status=error` 统一变 `*metrics.Error`（`:132-139`）；Bearer 优先于 Basic（`:106-110`）。
  - 目录缓存与并发（`server/internal/metrics/guarded.go`）：`DefaultMaxConcurrency=16`、`metadataCacheTTL=60s`（`:11-12`）；in-flight singleflight 带 waiter 引用计数，最后一个 waiter 取消才 cancel 上游（`:82-137`）；`LabelDetail` 60s 缓存（`:168-189`）；`CatalogPage` 60s 缓存、key 含 q/type/sort/order/limit/offset、最多 128 键（满时清过期，仍满则整表重置，`:191-227`）；`Catalog()` 不缓存；`Capabilities` 透传（`:229-235`）。
  - 指标 API（`server/internal/api/metrics_api.go`）：`GET catalog` 参数 q/type/sort/order/limit/offset（`:39-70`），`applyMetricOverlays` 只把 overlay 的 `description→Help`、`unit→Unit` 应用到目录（`:109-136`，alias/preferred_visualization 不进目录）；响应含 `source/truncated/total/limit/offset/capabilities`；非 CatalogPager 回退路径在 handler 内过滤并返回 `Capabilities{Search:true}`（`:72-107`）。`GET metadata`（`:142-186`）返回 `source/effective/overlay`，只读数据源事实，overlay 只覆盖 help/unit 并附 alias/preferred_visualization。
  - 指标 extras（`server/internal/api/metric_extras_api.go`）：overlay PUT 要求至少一个字段、trim + 字段最长 2000 runes（`:48-59, 90-102`）、写审计；DELETE 不存在返回 404（`:66-77`）；`handleMetricStats` **硬编码 supported:false**（`:104-120`）；references 从 control 查 dashboard 引用 + 从 monitors 里筛 `kind=metric` 且 metric 名大小写不敏感相同的告警，各自截断 50（`:123-162`）；inspect 30min/50 series/5000 点（`:164-220`）。
  - 前端（`src/pages/metrics-explorer.tsx`、`src/data/metricPromApi.ts`）：Summary 默认 `sort=name`（`:87`）；capabilities 缺省 `search:true,stats:false,temporality:false`（`:192-194`）；treemap 仅当 `caps.stats && hasStats`（`:196`）；详情 Highlights 三个值写死 `'—'`（`:643-661`）；Inspect 初始化只读 matchers（`:808-815`），其余固定默认（`:817-828`）；客户端超时 catalog 12s / metadata·references 10s / query batch 20s / inspect 8s（`metricPromApi.ts:136, 181, 92, 241`）。
- **上游 SigNoz（已核对）**：见 §22.1 补充与 §22.2；关键差异 = Inspect 仅 gauge、时间桶秒级输入、空间聚合多 label、无 rate 选项、Highlights 独立接口含 active/total time series + last received、dashboards 引用去重。
- **结论/新增**：A1 确认为真 bug（需后端 stats 返回 samples/series/lastReceived + `metricPromApi.ts` 类型 + 前端展示三处一起改）；A4/A5 维持；新增 **A7**（Inspect 选项模型差异）；§6.1 的“默认 samples desc / 单位筛选”与实现差异维持 A2/A3。

### 25.2 批次 2：查询内核（核对要点）

- **obs `metricquery`（已核对）**
  - `types.go:12-20`：`MaxQueries=8 / MaxTargets=10 / MaxPanels=24 / MaxSeries=200 / MaxPanelSeries=100 / MaxDataPoints=500 / MinDataPoints=50 / HardMaxDataPoints=2000 / MaxInspectWindowMs=30m`；`MaxExpressionBytes=8KiB`（`:11`）；`PromQuery` 含 `RangeAndInstant/Format/Exemplar/Hinting` 但全仓零使用（`:40-45`）。
  - `plan.go`：maxDataPoints 必须在 50–2000（`:33-35`）；表达式走 `IsExpression()` 分支并强制 `type=math`、长度 ≤8KiB（`:57-78`）；`instant := q.Instant && !q.Range`（`:86`），`RangeAndInstant` 未参与；`EffectiveStep`（`:96-116`）：span ladder（≤1h→30s，≤6h→60s，≤24h→5m，≤7d→15m，否则 1h）→ 抬升 minInterval → `needed = ceil(span/maxDataPoints)`（`ceilStep` 对 1s/5s/10s/15s/30s/1m/5m/15m/1h 阶梯取整，否则向上取 1m）→ 最小 1s；`ParseDurationMs`（`:143-186`）：空→0，纯数字→**毫秒**，支持 ms/s/m/h/d；`Normalize`（`:188-217`）：按 limit 截断、深拷贝 labels/points、`truncated`、`seriesReturned`、`dataPoints`、`state=done|empty`。
  - `expression.go`：`ValidateExpressionTargets`（`:18-70`）检查 refId 非空/重复、循环、未知引用；`OrderExpressionTargets`（`:73-106`）拓扑；**求值仅 `+ - * /`、括号、数字、`$[A-Z][A-Z0-9]*`**（`:239-263, 264-359`）；标量结果 ts=0（`:222-224`）；两 series 做笛卡尔积 + 同 ts 连接（`:153-203`）；无函数/比较/逻辑/幂/模/一元（新增 **B9**）。
  - `api/query.go`：signal=metrics 必须带 targets（`:116-122`）；空 signal + targets 自动当 metrics（`:113-115`）；`parseStep`（`:329-351`）空→0、纯数字=秒、s/m/h，**无 d/ms/auto**；`writeMetricsErr` 未配置 503、上游 400→400、其余 502（`:264-285`）。
  - `api/dashboard_query_api.go`：24 panel、10 target、8 表达式、面板时间覆盖/Compare 校验（`:80-140`）；1 个请求 4 路并发（`:255-300`）；同 `(expr,instant,step,from,to)` 去重并标 `deduped`（`:220-253, 300-310`）；`__compare` 附加目标（`:200-220`）；`dashboardEffectiveStep` **`:461-465` 已消费 `panel.Step`**（非空且非 `auto` 时覆盖）；`metricAutoStep` ladder 同 metricquery；变量查询只支持 `label_names(metric)` / `label_values(metric,label)`，变量必须是单值（`:585-616`），返回去重排序、>1000 截断（`:520-583`）。
  - `api/metric_targets_api.go`：15s 超时；8 base + 8 expr 上限（`:37-56`）；隐藏且无表达式/查询的 target 跳过（`:30-34`）；plan 失败记入 per-ref error 而不终止整批（`:72-96`）；4 路并发、去重（`:137-186`）；表达式按拓扑顺序求值（`:222-250`）；`renderPromLegend` 支持 `{{k}}`/`{{.k}}` 和缺省回落（`:260-294`）。
- **上游（已核对）**：Grafana `pkg/expr/mathexp` 的函数/运算符全集见 §22.19；SigNoz QueryBuilder 默认/算子/上限见 §22.4–22.5。
- **修正**：旧文档“`step` 未消费”是错的（已改 §9.2/§19/§20/§21/C13/D3）；新增 **B9**；`parseStep` 与 `ParseDurationMs` 对纯数字单位不一致写入 §24.1/C13；`RangeAndInstant/Format/Exemplar/Hinting` 无执行。

### 25.3 批次 3：Explore（核对要点）

- **Quick Filters 纠正**：`QuickFilters.tsx:106-116` 清除按钮 → `setLabelMatcher(expr, label, null)`（`src/lib/promQuery.ts:58-75`）移除该 label 的 `=~|!~|!=|=` **全部** clause；按钮 title 写“清除 Quick Filter 管理的条件”与行为不符；SigNoz 是 `removeManagedClauses` 只清 `= != in "not in"`（`checkboxFilterQuery.ts:28-50`），手写 `CONTAINS/EXISTS/range` 保留。
- **失败刷新丢图（新发现 B10）**：`explore.tsx:216-222` error response 写 `current: result`（ErrorResult series=[]），`ExploreResult.tsx:78-80` 取 `series = current?.series`，而 `result = last ?? current` → 条件 `result && series.length > 0` 失败；取消（`:233-237`）与网络抛错（`:239-245`）不改 current 所以仍保留旧图。
- **Explore 结构核对**：有左右 `PaneTab`（`explore.tsx:1219-1270`，右 pane 可关闭、双击重命名）；没有同一 pane 内多 query tabs（B4 需求收窄为“pane 内 query tabs”）；ContentOutline 列 pane/query 及状态点（`:1160-1217`）；Cmd/Ctrl+Enter 跑当前 pane、Escape 仅在 loading 时 cancelAll（`:734-750`）；`metricTypes` 仅来自 active query 的 metadata 拉取（`:440-459`），非 active 行 `metricType=''`（B1 细节）。
- **ExploreResult**：chart/table/json 三视图（`ExploreResult.tsx:74, 150-208`）；图例 marker 切单 series、文字 click “只看/恢复全部”、图表可拖选时间窗回写（`onTimeRangeSelect`）、table 每次 +50 行（`:77, 175-256`）。
- **Saved Views 后端（逐行核对）**：创建默认 `source=metrics`、ID `view_<hex>`（`control/saved_views.go:65-67, 284-290`）、visibility 规范化、version=1。列表：`scope=mine` → `created_by=user`；`scope=shared` → `visibility='shared' AND created_by<>user`；默认 own OR shared（`:129-141`）；q 匹配 name/tags/created_by（`instr(lower(...))`，`:146-149`）；starred join `saved_view_stars`；**分页是取全量后 Go 切片**（`:153-188`）。更新：`expectedVersion<=0` 或不等 → `SavedViewVersionConflict`（`:213-215`）；`UPDATE ... WHERE id=? AND version=?`；版本 +1（`:216-228`）。API 层：GET 需可见（own 或 shared，否则 403 且不回显名称，`api/saved_views.go:92-105, 236-242`）；PUT/DELETE 需 owner（`:109-113, 145-149`）；设为 shared 需 `saved_view:share`（`:225-234`）；clone 需 write+可见，生成 `（副本）`、private、version 重置（`:161-194`）；star 需 read+可见、PUT/DELETE 幂等（`:196-223`）。前端没有复制链接/URL `view` 参数（B5 确认），更新/删除按钮只在“我创建的”tab 展示（`SavedViewsPanel.tsx:206-231`）。
- **上游已核对**：SigNoz QuickFilters 代数/规则/stale（§22.3）、Saved Views viewKey/last-used（§22.4）、Grafana SignalExplorer/MetricsList/metricResourceClient/RichHistory/Recent/Inspector（§22.7–22.8）。
- **新发现**：B10；`src/components/MetricFormula.tsx`（旧 `#1/#2` 公式 + Watchdog）全仓无 import（D12 死代码）。

### 25.4 批次 4：面板渲染与字段管线（核对要点）

- 已核对：`fieldConfig.ts:43` `FORBIDDEN_LINK` 拒绝 `javascript|data|vbscript|file:`；`isSafeLink`（`:394-402`）仅允许 `#/`、`/`、http/https；`computeFieldDisplay` 先 `resolveFieldConfig` 合并 defaults+overrides（未知 matcher 警告跳过 `:79-124`）→ mapping（text/color）→ threshold（absolute/percentage 最后 `<=` 值）→ unit formatter/noValue/decimals；data link 变量支持 `__series.name/__field.name/displayName/__value.raw/numeric/text/time/calc/__from/__to/__url_time_range/__all_variables` 与 `__field.labels.*`，**不支持 `__data.fields.*`**（已对 Grafana `dataLinks.ts:12-27`、`link_srv.ts:164-241` 核验上游确实支持 → C6 成立）。
- `PanelRenderer.tsx`：timeseries 用 LTTB、阈值 markLine、compare refId 以 `__compare` 结尾虚线；`TablePanel`（`:618-694`）是 series 行转置，无排序/分页，Avg/Min/Max 用 `formatCell`（`:1004-1007` 只取 defaults，不应用 overrides）；BarGauge/Pie/Categorical 都只取 `lastNumericValue`，heatmap 单列（`:869-950`）；DataLinks 只 `slice(0,3)` 且只出现于 stat/timeseries 点击（`:550-565, 955-970`）；未知面板/未知 transformation 由 `panelUnsupportedReason`（`model.ts:369-385`）阻塞。
- `PanelEditor.tsx`：QueryCard 含折叠、hide、disabled、复制、删除（`:438-500`）；`stacked` 状态只改按钮文案（`:76, 198-201`）无布局效果；CSS 默认 `--pe-left:306px/--pe-right:316px/--pe-viz:0.45`（`styles-dashboard-studio.css:1123-1125, 1182`），无 localStorage 持久化。
- `layout.ts`：24/30px/8px 常量、`findSpaceForNewPanel` 8×6 起、maxWidth 12/maxHeight 8（与 Grafana 新行 12×8/旧行高≤20 不同，C9）；`resolveCollisions` 仅向下推；`DashboardGrid.tsx:128-205` 指针拖拽/缩放 + 键盘 Arrow / Shift+Arrow；`compactViewport` 767px 禁用编辑（`:36-39`）。
- `timeRange.ts`：timeFrom 在相对父范围下取 `Math.max(parent.from, parent.to-span)`（裁剪到父窗口，C9）；timeShift 正数=向过去（`delta=-shift`）；compareWith `previous*` 用窗宽偏移，否则按 duration；返回 `zoomBehavior`/`colorMode`（第一轮记录；第三轮已更正：`colorMode` 在 `PanelRenderer` tooltip Δ 色中已消费，仅 `zoomBehavior` 运行时未用，见 §25.14.9）。
- 上游已核对：Grafana `displayProcessor/fieldOverrides/thresholds/dataLinks/link_srv/TablePanel/transformers/DashboardLinkRenderer`（见 §22.13–22.16）。
- **结论**：C2/C3/C4/C5/C6/C7/C9 维持；无新反转；C7 中“query 卡无 hidden/disabled”已更正（有）。

### 25.5 批次 5：仪表盘编辑/保存/URL/变量/网格（核对要点）

- 已核对 obs：`dashboard.tsx` 无 `setInterval`、`doc.refresh` 只被 `DashboardSettingsDrawer.tsx:176` 写、`docDiff.ts:26-27` 在 saveRefresh=false 时还原；`drow`/`shareView` 无任何 consumer（全仓 grep）；`isCanonicalDashboardParam` 12 键（`:1295-1301`）；`inspectTab` 由 InspectDrawer normalizeTab 收窄为 7 值；`dashboardEffectiveStep` 已消费 `step`；409 响应只有 `{error, current_version}`（`api/dashboards.go:153-158`、`api/dashboard_extras.go:145-150`）；版本历史列表 limit clamp 100/offset、restore 需 body.version 冲突 409（`dashboard_extras.go:60-158`）。
- 核对 `control/dashboards_extended.go:52-153`：SQL 只过滤 q（title/description/tags_json/**doc_json**，`:67-70` → 面板标题也可搜）、tag、created_by；starred/datasource_type/panel_type 过滤与 sort/pagination 在 Go 侧对全量行处理后切片；无服务端 facets 字段/端点。
- 核对 obs `dashboards.tsx:120-150`：facets 来自 `listDashboards({limit:100})` 首屏客户端聚合（C11 成立，且 >100 条不全）。
- 核对变量：`useDashboardData.ts:120-170` 的 `completedSignatures` 以 query/依赖值/（仅 refresh===2 时）range 生成；`refresh` 解析在 `model.ts:141`（默认 query=1、interval=2、其它=0）；`refresh=0/1` 未区分行为（C12 成立）。
- 上游已核对：`DashboardSceneUrlSync.ts:33`（参数列表、hold editPanel、editview/viewPanel 分支）；`getDashboardChanges.ts:90-124`（saveTimeRange/saveRefresh/Variables 还原、diff）；`saveErrors.ts:6-77`（6 类错误 + causes + mapping）；`variables/utils.ts:25-130`；`dashboard-scene/variables/utils.ts:16-120`；`findSpaceForNewPanel.ts:11-131`；`PanelMenuBehavior.tsx`（share/copy/Help/styles/remove）；`keyboardShortcuts.ts:78-395`；`PanelEditNext/constants.ts:19-50, 87-127`、`PanelEditor.tsx:157-225`（TODO 190）、`QueryOptionsBar.tsx:46-122`、`VizAndDataPaneNext.tsx:18-120`；`getCompareExtraQueries.ts:15-48, 54-59`；`PanelTimeRange.tsx`（269 行）/`PanelTimeRangeDrawer.tsx`（232 行）。
- **修正/新增**：C13（step 已消费）；C7（QueryCard 功能/stacked 假切换/306/316 默认）；C11（后端 Go 侧过滤细节）；B10 见 §25.3。

### 25.6 批次 6：导入导出（核对要点）

- 已核对 `server/internal/dashboard/importer.go` 全文件（1-606）：
  - 常量：`MaxImportBytes = 2 << 20`（`:18`）、`ClassicSchemaVersion = 42`（`:22`）；`supportedPanels` 11 类（`:29`）、`supportedTransforms` 5 个（`:30-33`）、`panelTypeAliases` singlestat→stat/graph→timeseries/table-old→table（`:34`）。
  - 校验：空/非 JSON/非对象/`apiVersion` 非空（V2 拒绝，`:83-85`）/title 必填（`:93-96`）/tags 必须字符串数组且 ≤50 字符（`:99-103, 372-402`）/uid 缺失生成 `dash_<hex>` + warning，非法报错（`:105-116`）/schemaVersion>42 拒绝，设 42（`:118-121`）/editable 默认 true（`:122`）/删除 `__inputs/__elements/__requires`（`:123-125`）/旧 `rows` 展平并加 row 面板 + `rows_flattened` warning（`:134-141`）。
  - panel 规范化（`:173-277`）：id 缺失/重复重新分配 + warning；类型别名迁移 + `panel_migrated`；未知类型只加 `unsupported_type` **warning**（不进 blocked）；gridPos 缺失补 12×8（`:227-229`）；gridPos 非对象 → append `invalid_grid_pos` 到 blocked 然后 **直接 `return`**（`:236-238`，**D10 bug**）；数值 clamp（`:329-341`，且 `y==0 && fallbackY>0 && x==0 && w<=12` 时 y=fallbackY；row 固定 0/24/1）；datasource 归一（`:343-370`，未知只 warning `unknown_datasource`，不进 blocked）；transformation 白名单记 `Applied["transformations"]++`，非白名单只 `transformations_not_supported` warning（`:251-265`）。
  - 组件推断 `DetectComponents`（`:406-506`）：只从 target.PromQL 的 metric 前缀识别，不看标题；识别 kafka/redis/pg/mysql/mongodb/clickhouse/doris/node/container/nginx/elasticsearch/rabbitmq（**多于 registry 的 6 个，D11**）；`IsValidComponent`（`:520-528`）还额外允许 sqlserver/oracle/zookeeper/etcd。
  - `x_obs` 仅写 `importedFrom`+`importWarnings`（`:162-168`），**无 `x_obs.unknown`**；`ExportJSON`（`:510-518`）删 `x_obs/__inputs/__elements/__requires`、设 schemaVersion 42、其余字段原样保留（含未知插件字段）。
  - `importer_test.go` 已核对：`TestImportKafkaDashboard…`（`:9-66`）；`TestImportRejectsInvalidDocuments`（`:68-90` 7 个非法输入）；`TestImportMigratesAliasesClampsGridAndPreservesUnknown`（`:92-` singlestat/graph、重复 id、gridPos clamp、未知保留）；`TestImportReferenceFixtureReportsCleanAndRoundTrips`（`:212-274`，§16 样例：3 面板=row+timeseries+stat、warnings/blocked 空、applied panels=3/rows=1/variables=1、export→import→export byte-equal）。
- 上游已核对：`validation.ts:8-29`（JSON/tags 规则，无 title 校验，title 校验在 `validateTitle` `:41-52`）；`inputs.ts:34-39`（stripExportMetadata）；`Migrator` grep（singlestat/graph/table-old/displayMode→cellOptions 等）；`DashboardSceneSerializer.ts:666-691` 等。
- **修正/新增**：§7.9 中“其它 datasource → blocked:datasource_not_supported”“`x_obs.unknown` 合并写回”与代码不符，已改；新增 **D10**（gridPos 早退丢后续面板）、**D11**（组件推断超 registry）。

### 25.7 批次 7：基础设施（核对要点）

- 已核对 obs：`server/internal/infra/components/registry.go:13-31` `ComponentSpec` 实际含 `InstanceLabel`（`:27`）、`InstanceCols []MetricSpec`（`:29`）；6 个组件：host/linux、container/kubernetes、db/postgres+mysql、middleware/redis+kafka（`:38-155`）；`Validate()`（`:172-199`）：ID/Kind 与注册键一致、PresenceQuery/Exporter 非空、InstanceSeries≤8、Overview+InstanceCols+InstanceSeries 的 metric ID 全局唯一；`ValidInstanceName` regex `^[A-Za-z0-9._:/-]{1,200}$`（`:35, 201-203`）。
- `executor.go` 全：`NewExecutor` semaphore=4（`:42`）；`Presence`（`:45-69`）instant PresenceQuery，按 InstanceLabel/`instance` 收集 name；**若 series 非空但没抽到 name，返回 `true, []`**（`:60-62`）；`Overview`（`:71-89`）每 KPI 一 goroutine（共享 sem=4），错误静默→Value=nil；`OverviewSeries`（`:93-114`）同 KPI specs 走 range，错误静默→空 Data；`Instances`（`:116-175`）用 PresenceQuery + `injectMatcher`（`:217-233`，`=~` + QuoteMeta 转义）取 q 过滤，随后 InstanceCols 并发 instant（错误跳过该列），按 row.ID 排序；`InstanceSeries`（`:177-195`）把 `${instance}` 替换为 `escapeLabel`（`:242-247`），错误静默→空 Data；`lastValue`（`:249-256`）从后往前取第一个 float。
- `api/infra_components_api.go` 全：4 个路由（`:16-21`）；6s 超时（`:14`）；kind 仅 host/container/db/middleware（`:23-36`）；overview 同时跑 4 个 goroutine（Presence/Overview/Instances/OverviewSeries，`:83-100`），`top_instances` 最多 10、`instance_count` 取全量（`:101-115`），未连接给 exporter 接入提示（`:105-108`）；instances 端点 `status` 只接受 `up`，其他值直接返回空列表（不伪造 down，`:141-146`），limit clamp 1-500 默认 50、offset、total（`:147-160`）；series 端点校验 instanceRe（`:171-175`）后按 `stepFor(from,to)` 查（`:186-195`）；错误映射超时 504/其余 502（`:198-204`）。
- 前端：`infra-detail.tsx` 有 `ComponentDrawer`（`:529+`）含 `onOpenLogs`→`/logs?q=`、`onOpenTraces`→`/traces?filter=`（`:349-350`）；`RelatedDashboards`（`:168`）；`containers.tsx` 复用。
- **未验证**：SigNoz 基础设施监控源码本轮未读，因此 §8 没有上游源码断言。

### 25.8 批次 8：权限/存储/API 契约（核对要点）

- `server/internal/api/permissions.go`：9 个 action 常量（`:8-18`）；`canControl`（`:26-91`）：service principal（`api`/`portal`/`ingest`）仅允许 `metrics:read`/`dashboard:read`/`saved_view:read`，其余拒绝且原因“服务凭证默认只读；当前尚未配置控制面 action scopes”；角色矩阵：`dashboardWrite=admin/platform/ops`、`dashboardImport=admin/platform`、`dashboardExport=admin/platform/ops`、`savedViewWrite=admin/platform/ops/dev`、`savedViewShare=admin/platform/ops`、`overlayWrite=admin/platform`；`metricsRead`/`dashboardRead`/`savedViewRead` 含 `anonymous`；`dev` 无 export/import/share/overlay。
- `api/api.go:255-420` 认证：`auth.mode=none` → `principal{User:"local",Role:"admin"}`；`apikey` → 正确 key 为 `api/admin`（service，只读）或 session cookie 解出角色；`ldap` → session 或 BasicAuth + 角色映射；`X-Obs-Token` 配置时命中 `/api/` 的请求被设为 `portal/admin`（service）；ingest `/v1/`、`/api/v1/ingest` 用 ingest principal。`audit` 中间件（`:400-420`）对 GET 仅当 `export=1` 记录，白名单 ingest 跳过。
- `api/handlers.go:89-130` `/api/v1/meta` 返回 `principal_kind`（anonymous/service/user）+ `permissions`（9 action 逐个用 `canControl` 计算）+ `role_mode` 等。
- `api/saved_views.go` / `control/saved_views.go` 已逐行核对（见 §25.3）。
- `server/internal/control/store.go` schema：旧 `dashboards` 表仍被 `CREATE TABLE IF NOT EXISTS dashboards (...)`（`:137-140`）且 `:901` 有无引用注释（D1 成立）；`dashboard_docs`（`:142`）、`dashboard_versions`（`:156`）、`dashboard_stars`、`dashboard_component_links`（`:180`，含 relation/role + 索引）、`component_dashboard_defaults`（`:192`，set_ms/set_by）、`saved_views`、`saved_view_stars`（`:218`，FK cascade）、`metric_overlays` 等均与 §12 修正后的定义一致。
- OpenAPI 统计（python）：`api/openapi.yaml` 168 paths / 216 operations。
- **未验证**：Grafana access-control 与 SigNoz authz 源码本轮未读；本节只对“本仓库内部一致性”作了源码核对。

### 25.9 批次 9：Browse / Manage（核对要点）

- obs：`src/pages/dashboards.tsx` 列表 query 参数 q/tag/starred/datasource_type/panel_type/created_by/sort/order/limit/offset 全走 URL（`:72-90`）并 250ms debounce q（`:96-110`）；facets 由首屏 `limit=100` 客户端聚合（`:120-150`）；`useVirtualizer` 行虚拟化（`:164-200`）；最近访问 localStorage 最多展示 6 条且可清空（`RECENT_KEY` `:32`、`:390-412, 689-720`）；多选批量删除/导出（`:263-295, 585-600`）。
- obs 后端 `server/internal/control/dashboards_extended.go:52-153`（见 §25.5）。
- Grafana：`browse-dashboards/BrowseDashboardsPage.tsx:49-66`（SearchStateManager、root starred 视图、recentlyViewedDashboard flag、清旧结果）；`search/state/SearchStateManager.ts:126-143` URL 保存 query/tag/ownerReference/datasource/panel_type/createdBy/starred/draftsOnly/sort、`:145-148` `hasSearchFilters` 才 debounce 搜索、`:160-172` 清空；`BrowseFilters.tsx:28-49` 过滤项（starred/tag/datasource/panel_type/include_panels/created_by）；`RecentlyViewedDashboards.tsx:16-80` `MAX_RECENT=5` + `impressionSrv.clearImpressions()` 清空；`DashboardsTree.tsx:146, 255` 虚拟化；`SelectAllMatchingBanner.tsx:75` limit 边界注释。

### 25.10 本轮深挖新发现的代码问题清单（按优先级）

| 编号 | 问题（代码级） | 位置 | 优先级 | 建议 |
| --- | --- | --- | --- | --- |
| 1 | **导入 `gridPos` 非对象时 `normalizePanels` 直接 return，后续面板被静默丢弃** | `server/internal/dashboard/importer.go:236-238` | P1（数据丢失） | 记录 `invalid_grid_pos` 后 `continue`；补测试断言后续面板仍在 |
| 2 | **失败刷新丢图**：error result 覆盖 `current` 后用 `current.series` 渲染 | `src/pages/explore.tsx:216-222` + `src/components/explore/ExploreResult.tsx:78-80` | P1 | `series` 取 `result`（last 优先）；刷新失败保留旧图 + 错误条；补 UI 断言 |
| 3 | `__expr__ math` 只有四则运算 | `server/internal/metricquery/expression.go:205-363` | P1 | 补 Grafana 13 个内置函数/比较/逻辑/幂/模/一元，或改写规格为受限子集并在 UI 明示 |
| 4 | 指标详情 Highlights 写死 `'—'`（stats 接口也无字段） | `src/pages/metrics-explorer.tsx:643-661`；`server/internal/api/metric_extras_api.go:104-120`；`src/data/metricPromApi.ts:204-211` | P0（正确性） | 后端 stats 按能力返回 samples/series/lastReceived，前端按 supported 展示 |
| 5 | `parseStep`（纯数字=秒、仅 s/m/h）与 `ParseDurationMs`（纯数字=毫秒、ms/s/m/h/d）口径不一致 | `server/internal/api/query.go:329-351`；`server/internal/metricquery/plan.go:143-153` | P2（配置歧义） | 统一单位并补测试；面板 UI 只暴露一种单位 |
| 6 | Quick Filters 清除按钮清掉该 label 全部 matcher，但 title 写“管理”条件 | `src/components/explore/QuickFilters.tsx:106-116`；`src/lib/promQuery.ts:58-75` | P2 | 按 SigNoz `removeManagedClauses` 只清 `= != =~ !~` 或明确 UI 文案/文档 |
| 7 | `PanelEditor` 的 `stacked` 按钮只切文案无布局效果；splitter 宽不持久化；默认 306/316 宽与 Grafana 350 不同 | `src/components/dashboards/PanelEditor.tsx:76, 169, 198-201`；`src/styles-dashboard-studio.css:1123-1124` | P2 | 实现 compact/stacked 样式或移除按钮；持久化宽度；对齐常量或写入文档 |
| 8 | 导入组件推断（12 类）与 `IsValidComponent`（11 类）超出 registry（6 类） | `server/internal/dashboard/importer.go:469-528`；`server/internal/infra/components/registry.go` | P2 | 推断仅保留 registry 组件，或补 registry/文档 |
| 9 | 旧 `MetricFormula.tsx`（`#1/#2` + Watchdog）全仓无 import | `src/components/MetricFormula.tsx` | P2 | 删除死代码与相关样式 |
| 10 | 指标目录 facets（标签/数据源/面板类型/创建人）由前端首屏 100 条聚合；后端全量 scan + Go 过滤排序分页 | `src/pages/dashboards.tsx:120-150`；`server/internal/control/dashboards_extended.go:52-153` | P2（规模） | 后端返回 facets 或 facets 端点；SQL 侧 LIMIT/OFFSET；>100 条场景测试 |
| 11 | `handleMetricStats` 始终 `supported:false`，无能力探测 | `server/internal/api/metric_extras_api.go:104-120` | P2 | 先问 Source/Cataloger 能力，再返回真实 stats 或 unsupported |
| 12 | `ExploreResult`/`QueryInspector` 对 `current`/`last` 优先级不同（`ExploreResult`: last 优先但 series 用 current；`QueryInspector`: current 优先） | `ExploreResult.tsx:78-80`；`QueryInspector.tsx:25` | P3 | 统一结果选择语义并在规格里写明 |

> 已有 P0/P1 项（A1/A4/A5/D1/D5/B1–B8/C1–C12/C14 等）维持 §21 的 DoD，不在此重复。

### 25.11 本轮更正的既有文档结论（更正记录）

| 旧说法（出处） | 更正为 | 证据 |
| --- | --- | --- |
| “dashboard batch 的 `step` 接收未消费”（§9.2 说明、§19.1、§19.3 C13/D3、§20.1、§21 C13） | **已消费**：`dashboardEffectiveStep` 在 `step != "" && != "auto"` 时覆盖预算 | `server/internal/api/dashboard_query_api.go:441-470` |
| “Quick Filters 只清管理操作符已实现”（§15.2、§20.3、§21 B2） | 实际清该 label 全部 `= != =~ !~` matcher；SigNoz 才是只清 MANAGED_OPERATORS | `src/lib/promQuery.ts:58-75`；`src/components/explore/QuickFilters.tsx:106-116`；SigNoz `checkboxFilterQuery.ts:28-50` |
| “QueryCard 无隐藏/禁用开关”（§21 C7） | QueryCard 有折叠/hide/disabled/复制/删除；缺的是 Alert 卡/Query Options 详情侧栏/持久化；`stacked` 假切换 | `PanelEditor.tsx:438-500, 76, 198-201` |
| “其它 datasource → `blocked:datasource_not_supported`”（§7.9） | 只写 `warnings` 里的 `unknown_datasource`，不进 blocked；运行时查询 400 | `importer.go:351-358`；`metricquery/plan.go:76-79` |
| “`x_obs.unknown` 合并写回原字段”（§7.9） | 无 `x_obs.unknown`；`x_obs` 只存 importedFrom/importWarnings；未知字段原位保留 | `importer.go:162-168, 510-518` |
| “无 Query tabs，只有 pane 重命名”（§19.3 B4、§20.3） | 有 left/right `PaneTab`（可关闭右 pane、双击重命名）；缺同一 pane 内多 query tabs | `explore.tsx:1219-1270` |
| “Explore 保留上次成功结果 ✅”（§15.2/§20.3） | error response 路径会丢图表（B10）；仅 cancel/网络异常保留 | `explore.tsx:216-222`；`ExploreResult.tsx:78-80` |
| 行号偏差：`utils.tsx:63-196`（determineIsMonotonic 63-78） | `determineIsMonotonic` 63-83；`getMetricDetailsQuery` 85-196 | SigNoz `MetricDetails/utils.tsx` |
| 行号偏差：`useInspectMetrics.ts:95-103/114-130/176-206` | 30m 窗口 92-98；query/retry 111-139；step 推导 181-206 | SigNoz `Inspect/useInspectMetrics.ts` |
| 行号偏差：`state/query.ts:1088-1099`（cancelQueriesAction） | 1080-1095 | Grafana `explore/state/query.ts` |
| 行号偏差：`fieldOverrides.ts:45-101` | 54-101（`findNumericFieldMinMax`） | Grafana `grafana-data/src/field/fieldOverrides.ts` |
| 行号偏差：`SearchStateManager.ts:126-146/160-176/144` | 126-143；160-172；145-148 | Grafana `search/state/SearchStateManager.ts` |
| 超 EOF 引用：`PanelMenuBehavior.tsx:60-760`、`findSpaceForNewPanel.ts:16-146`、`RowActions.tsx:20-120`、`QueryEditorContent.tsx:18-100`、`SaveDashboardDrawer.tsx:53-260`、`DashboardGridItem.tsx:46-290` | 修正为 60-729、16-132、20-72、18-81、53-255、46-281（文件实际行数） | `wc -l` |

### 25.12 仍未覆盖（下一轮深挖建议）

- **未逐行/未读**：Grafana `PanelEditNext/{hooks.ts,QueryEditor/*}`、`DashboardScene.tsx` 全文状态机、`DashboardMigrator.ts` 全量、`features/transformers/*` 各实现、`manage-dashboards` 其余、`browse-dashboards/{SearchView,DashboardsTree}` 全文、`features/variables/VariableEditorForm.tsx`；SigNoz `MetricsExplorer/Inspect/{GraphView,ExpandedView,QueryBuilder 子组件,MetricFilters,MetricNameSearch}`、`SavedViews/{SaveViewModal,SavedViewsRowMenu,...}`；obs `control/dashboards.go` 全文、`docDiff.ts`、`DashboardVariableBar.tsx` 后半、`components/infra/*`、`api/query.go` 的 logs/traces 分支（非本规格范围）。
- **无上游对照的模块**：基础设施（SigNoz InfraMonitoring 未读）、权限/访问控制（Grafana access-control 未读）、服务端缓存/并发（未查 Grafana/SigNoz 后端实现）。
- **未执行**：`go build ./...`、`go test ./server/...`、`npx tsc --noEmit`、`scripts/test/api-contract.py`、`scripts/test/ui-metrics-dashboard-studio.mjs`（本机无 Go、无 `node_modules`）。
- **下一批建议**：先把 §25.10 的问题 1/2/4/3 纳入修复（或按 §24.5 继续深挖 Explore/面板管线的未读文件），再进入第 2 梯队（导入/基础设施/权限/Browse 的收尾）。
- **第二轮补读已覆盖** §25.12 中的：Grafana `PanelEditNext/hooks.ts`、`DashboardScene.tsx` 关键状态机、`DashboardMigrator.ts` 关键段、5 个白名单 transformer 实现、`VariableEditorForm.tsx`、`browse-dashboards/{SearchView,DashboardsTree}`、`PanelTimeRange.tsx`、`AccessControlAction`/`context_srv`；SigNoz `Inspect` 子组件、`SavedViews` 组件/AuthZ、`InfraMonitoringHostsV2`/`InfraMonitoringK8sV2`；obs `control/dashboards.go` 全文、`docDiff.ts`、`DashboardVariableBar.tsx` 后半、`components/infra/{componentApi,useInfra}.ts`。剩余未读见 §25.13.12。


### 25.13 第二轮补读（2026-12-22，批次 10–17）

> 本轮把 §25.12 中“未读/未逐行”的关键文件补读，并逐项对照上游源码。覆盖：obs `control/dashboards.go` 全文、`docDiff.ts`、`DashboardVariableBar.tsx` 后半、`components/infra/*`；Grafana `DashboardScene.tsx` 关键状态机、`PanelEditNext/hooks.ts`、`transformers` 5 个白名单实现、`DashboardMigrator.ts` 关键迁移、`VariableEditorForm.tsx`、`browse-dashboards/{SearchView,DashboardsTree}`、`PanelTimeRange.tsx`、`types/accessControl.ts` + `context_srv.ts`；SigNoz `Inspect` 子组件、`SavedViews` 组件/权限、`InfraMonitoringHostsV2` / `InfraMonitoringK8sV2`。

#### 25.13.1 obs `server/internal/control/dashboards.go` 全文（1-566）

- `GetDashboard`（`:136-159`）在返回前把 `doc["version"] = r.Version` 注入文档（`:157`）；`ensureDocMeta`（`:484-496`）写 uid/title/description/tags/version，并在缺 `schemaVersion` 时补 42。→ 说明导出 JSON 会带平台 `version` 字段（`ExportJSON` 不删它，`importer.go:510-518`），但 Grafana V1 导出样式本身可接受。
- `CreateDashboard`（`:161-216`）：uid 为空生成 `dash_<hex>`（`:164-166, 555-561`）；title 层级 doc.title → "未命名仪表盘"（`:167-173`）；事务内插入 `dashboard_docs`（version=1）+ `dashboard_versions`（message="创建仪表盘"）；已存在 uid 返回 `ErrDashboardExists`（`:193-194`）。
- `UpdateDashboardWithMessage`（`:222-285`）：`expectedVersion<=0` 或与当前不符 → `DashboardVersionConflict`（`:239-241`）；title 为空报错（`:246-248`）；`UPDATE ... WHERE uid=? AND version=?`（`:261-269`，0 行再报冲突）；message 截断 500 rune（`:270-273`）；每次成功插一条 `dashboard_versions` 不可变记录。
- `DeleteDashboard`（`:287-313`）：事务内删 docs/links/defaults/versions/stars 五张表。
- `ReplaceDashboardLinks`（`:315-366`）：事务内查 doc 存在 → 删旧 links → 逐条插入（去重 kind+component、回填 relation=manual/role=related）→ 清理已无对应 link 的 `component_dashboard_defaults`（`:356-364`）。
- `ListRelatedDashboards`（`:386-442`）：按 kind（+可选 component）查 links join docs；同一 uid 聚合多个 Components；排序 primary 优先、updated desc；默认标记用 `componentDefaults`（`:434-440`，把 component→uid 与 uid→uid 都放入 map）。`SetDefaultDashboard`（`:444-459`）要求 dashboard 已关联该组件，否则报“仪表盘没有关联到 kind/component”；`DeleteDefaultDashboard` 幂等。
- 仍保留旧 `ListDashboards`（`:83-134`，SQL 过滤 q/title/description/tags，SQL 层 LIMIT/OFFSET）但新列表 API 走的是 `dashboards_extended.go:52-153` 的 `ListDashboardsFiltered`（Go 侧过滤排序分页，见 §25.5/§25.9）。`countRenderedPanels`（`:521-541`）不把 row 计入 panel 数、递归 nested 面板；`importMetadata`（`:543-553`）读取 `x_obs.importWarnings` 长度。
- **结论**：Dashboard CRUD/版本/关联/默认项后端实现与 §7.10/§8 基本一致；scalability 问题在 §25.10 #10 已记。

#### 25.13.2 obs `docDiff.ts` / `DashboardVariableBar.tsx` / `components/infra/*`

- `docDiff.prepareSaveDoc`（`:15-45`）：
  - `!saveTimeRange` → 从 baseline 还原 `time`（baseline 无 `time` 则删）；
  - `!saveRefresh` → 还原/删除 `refresh`；
  - `!saveVariables` → 以变量 `name` 对齐 baseline，把每个变量 `current` 还原回 baseline 的 `current`（baseline 无该变量则保留；无 `current` 则删 `current`）。→ 与 Grafana `getDashboardChanges` 的三开关语义一致（差异只在变量没有新增/删除整个定义）。
  - `diffDashboardDocs`（`:47-51, 61-86`）深度遍历、keys 排序；`stripTransient`（`:80-86`）只删 `version/_dirty/_draft`。**未忽略 plugin 版本等纯渲染字段**（规格 §7.10 提到要忽略“未修改的 plugin version”，Grafana 用 `omitRenderedPluginVersionDiffs`）→ 新发现 **D13**。
- `DashboardVariableBar.tsx:120-233` 多选变量下拉：choices 超过 8 个才显示搜索框（`:189-199`）；All 选项（`:200-211`）；外部点击/Escape 关闭（`:136-150`）；trigger 显示 All/`已选 N 项`/单值 text（`:158-164`）；选中 All 时再勾单个值会以空数组为基础重建（`:166-172`）。单选/constant/textbox 控件在 `:1-119`。
- `components/infra/componentApi.ts`：客户端超时统一 8s（`:95, 116, 130`）而服务端 6s；`formatComponentValue`（`:134-175`）自带 percent/percentreqps/bytes/ms/s 与 K/M/B 缩写，未复用 `packages/format` 的统一 formatter（与 §3 “所有数字经共享纯函数”有偏差，记为观察项）。
- `components/infra/useInfra.ts`：`SKELETON_DELAY_MS=800`（`:19`）；`useResource` 在 **identity**（kind/component/instance）变化时清空旧数据，在 **range**（key）变化时保留旧数据（`:82-111` 注释与逻辑，符合“换时间窗不闪白”）；`key=null` 不发请求（抽屉关闭）；`useInfraComponentOverview/Instances/Series` 的 identity/key 组成在 `:116-154`。
- `components/infra/RelatedDashboards.tsx`、`format.ts`、`infraApi.ts` 未逐行（仅确认存在/大小：190/7/8 行）。

#### 25.13.3 Grafana `DashboardScene.tsx` 状态机（补读 340-385, 570-630, 1150-1200, 1260-1460）

- 新建 `/dashboard/new` 激活时自动进入编辑态并 `setState({isDirty:true})`（`:592-624`），但 `editSource=plan-preview` 或移动端（`isMobileEditDeprecated()`）跳过自动编辑（`:608-617`）。→ 与规格 §7.10“新建 dashboard 自动进入编辑态并标 dirty”一致。
- 变更追踪：`DashboardSceneChangeTracker`（`saving/DashboardSceneChangeTracker.ts:40+`）：
  - `getChangeTrackerDebouncer` 是 **250ms debounce**（`:283-288`）；diff 在 Worker 中执行（`createDetectChangesWorker`、`DetectChangesWorker.ts:20` onmessage debounce）。
  - `isUpdatingPersistedState`（`:54-120+`）对 `VizPanel` 忽略 `_renderCounter`、对 `SceneQueryRunner`/`SceneDataTransformer` 忽略 `data`、对 `SceneRefreshPicker` 只看 intervals/refresh、`DashboardScene` 只看 PERSISTED_PROPS、grid/layout/timeRange/links 变更都算。→ 这正是规格“忽略纯渲染字段”的上游做法；本仓库 `docDiff` 没有等价忽略（D13）。
- 未保存保护：`exitEditMode`（`:1347-1396`）先处理 pending changes history（`:1353-1366`），无实际变更/`skipConfirm`/不可编辑直接退出；否则 `showUnsavedChangesDialog`（`:1418-1442`）按 `meta.canSave` 给 **Save（altAction）/ Discard（yes）/ Cancel（no）**；`exitEditModeConfirmed`（`:1444-1460`）清理 `editview/editPanel` 等 URL 参数并停止 change tracker。
- 保存后基线：`saveCompleted`（`:1270-1338`）设置 version/uid/url/slug/meta、`isDirty:false`、重置 `_initialState`，**然后 `setState({ isDirty: hasActualSaveChanges(this) })` 重新计算**（`:1331-1333`）→ 保存期间继续编辑仍保持 dirty（规格 §7.10 的行为）。本仓库 `submitSave`（`dashboard.tsx:654-689`）用 `docAtSave` 快照 + `sameDoc(doc, docAtSave)` 判断：只有在 doc 与提交时一致才用 savedDoc 覆盖当前与清 Undo/Redo，否则保留当前 doc（baseline 更新为 savedDoc）→ 行为等价（已核验，不需要改，但建议在 §7.10 备注这个实现方式）。
- 其他：`clearDirtyIfUnchanged`（`:1157-1161`）用与 Save 相同的 `hasActualSaveChanges` 判定，把“编辑后又改回原样”的 dirty 清掉；移动端编辑被 `redirectAwayFromMobileEdit()` 拦住（`:614-616`），对应规格“移动端只读”；保存抽屉中 pending changes 走 `SavePendingChangesForm`（`SaveDashboardDrawer.tsx:172-176`）、Changes tab 只在有 changes 时出现且 Details 表单保持挂载（`:215`）。

#### 25.13.4 Grafana `PanelEditNext/hooks.ts` 与 QueryEditor（补读 1-150 + 目录）

- 本地持久化：`QUERY_EDITOR_SIDEBAR_SIZE_KEY`（Mini/Full）、`QUERY_EDITOR_SIDEBAR_WIDTH_KEY`、`QUERY_EDITOR_SIDEBAR_COLLAPSED_KEY`、`QUERY_EDITOR_STACKED_VIEW_KEY`（`constants.ts:30-34`）；`useVizAndDataPaneLayout` 读写这些 key（`hooks.ts:88-115`）。
- 默认侧栏宽度不是固定 350：`getDefaultSidebarWidth(windowWidth) = min(350, max(260, round(windowWidth*0.2)))`（`hooks.ts:25-38`，默认比例 0.2）；只有用户拖动过才把具体像素写 localStorage（`hooks.ts:95-107` 注释）。
- 双 snapping splitter：`vizDataSplitter`（column，初始 `DEFAULT_VIZ_RATIO=0.45`，`collapseBelowPixels=150`）；`sidebarSplitter`（row，像素，初始 sidebarWidth，`collapseBelowPixels=260`）；Mini/Full 切换会重挂 DOM，所以 `vizRatio` 由 hook 的 state 持有（`:119-135`）。`usePanelEditorShell` 用 `useSnappingSplitter({initialSize:330, collapseBelowPixels: MIN_SUGGESTIONS_PANE_WIDTH+padding})` 管右侧 options pane（`:40-72`）。
- QueryEditor 目录含：`Sidebar/{Sidebar,QueriesAndTransformationsView,useBulkActions,BulkActionsBar,AddQueryMenuItems,...}`、`QueryEditorContent`、`TransformationEditorRenderer`、`TransformationDebugDisplay`、`AlertEditorRenderer`、`CardEditorRenderer`、`Body/OptionField` 等（目录清单）。这与 §22.9 的四类卡/批量动作/删除确认一致。
- **对照本仓库 C7**：obs 无任何 localStorage 持久化；CSS 默认 `--pe-left:306px/--pe-right:316px`（`styles-dashboard-studio.css:1123-1124`）；`stacked` 状态只切按钮文案（`PanelEditor.tsx:76,198-201`）；没有 Grafana 的 mini/full 切换、批量动作栏、Alert 卡、Query Options 侧栏、debug 区。C7 的差距描述已按本轮补读更新。

#### 25.13.5 Grafana Transformers 5 个白名单实现（精确语义）

| 变换 | 上游实现（行号） | 精确行为 | 本仓库当前（`src/components/dashboards/fieldConfig.ts:406-464`） |
| --- | --- | --- | --- |
| `organize`（`organize.ts:9-54`） | `organizeFieldsTransformer` = 依次执行 `filterFieldsByName`（`includeByName`→include names，`excludeByName`→exclude names）→ `orderFieldsTransformer`（`indexByName`，还支持 `orderByMode/orderBy`）→ `renameFieldsTransformer`（`renameByName`） | 对 **DataFrame 的 fields** 做过滤/排序/改名；支持 include/exclude/order/rename 选项 | 只对 series 的 **labels** 做同样三件事；不支持 includeByName、orderByMode，也不作用于字段名/列 |
| `renameByRegex`（`renameByRegex.ts:15-65`） | regex 匹配字段 **displayName**，`replace(regex, renamePattern)` 后写入 `field.config.displayName` 与 `field.state.displayName` | 仅改 displayName，不改 `field.name`；不匹配的字段原样 | 对 label key 用正则替换（`fieldConfig.ts:420-437`） |
| `filterFieldsByName`（`filterByName.ts:8-70`） | 选项 `include/exclude` 各支持 `{names[]}`、`{pattern}`、`byVariable` 下的 `{variable}`；`names` 空且有 pattern → `byRegexp`；两者都有 → `byRegexpOrNames` | 按字段名 include/exclude（名字列表/正则/变量） | 只按逗号分隔字符串在 labels 上 include/exclude，不支持 pattern/variable/正则语义（`fieldConfig.ts:439-450`） |
| `merge`（`merge.ts:16-130`） | 合并多个 frame：按所有 frame 共同拥有的字段组成 key（`fieldNamesForKey`）；没有共同字段时直接返回原 dataFrames（`:73-75`）；有则按 key 合并值到单个 MutableDataFrame；支持 `refId` 静态/动态 | **按共同 key 字段对齐合并**成单 frame，而不是重命名 | 仅把 series 的 name 改成 options.name 或原 name（`fieldConfig.ts:452-458`），无语义合并 |
| `calculateField`（`calculateField.ts:22-120+`） | `CalculateFieldMode` 7 种：`reduceRow`、`cumulativeFunctions`、`windowFunctions`、`binary`、`unary`、`index`、`template`；binary 支持固定值/字段 matcher + 运算符；unary 支持 Abs 等；有默认 options（reduce=sum、window mean/trailing/percentage 0.1、binary Add、unary Abs） | 在 frame 上新建一个字段，按模式计算 | 仅返回 warning 不执行（`fieldConfig.ts:460-462`） |

**结论**：C5（transformations 模拟）的证据更精确了，DoD 对齐到上表的字段/选项级语义；同时确认“未知 transformation 阻塞面板”是 import 报告 warnings + 渲染错误态，不是 blocked（见 §25.6）。

#### 25.13.6 Grafana `DashboardMigrator.ts` / 校验 / 序列化（补读关键段）

- `DASHBOARD_SCHEMA_VERSION = 42`（`DashboardMigrator.ts:85`）→ 与本仓库 `ClassicSchemaVersion=42` 一致。
- `updateSchema(old, target)`（`:98-106`）先比较 `oldVersion === finalTargetVersion` 直接返回；按版本逐级迁移，已核对：schema<2 的 `services.filter` → time/templating（`:109-119`）；<6 的 `pulldowns` annotations → annotations、`type=filter`→query、缺 type→query（`:133-159`）；<7 `nav[0]`→timepicker（`:161-165`）；<9 singlestat→stat 由 automigrate 处理（`:212-216`）；<12 refresh/hideVariable/hideLabel 归一（`:238-255`）；<14 sharedCrosshair→graphTooltip（`:262-264`）；<16 grid layout 升级（`:266-268`）；<24 Angular table→table-old 并触发 auto migrate（`:414-435`）；<33 datasource name→ref（`:544-560`）；table displayMode→cellOptions + overrides 同步（`:640-668`）。
- 校验：`validation.ts:8-29` 只校验 JSON 可解析、tags 为字符串数组且每 tag ≤50 字符；`validateTitle`（`:41-52`）另调 `validationSrv`；`validateUid`（`:54-74`）查 UID 冲突（文案带 title/folder 或 403 提示）。→ 本仓库 importer 的 title/uid 校验更集中（都做在 `ImportJSON`），tags 规则一致（50 rune 长度按字符数 `len([]rune)`）。
- 序列化：`DashboardSceneSerializer.ts:666-691` 分 v1/v2；`schemaVersion: DASHBOARD_SCHEMA_VERSION`（`:539`）；`makeExportableExternally`（`:62`）→ 本仓库只做 V1，且迁移子集远小于 Grafana（singlestat/graph/table-old/hideFrom/rows），其余版本（<2/<6/<7/<12/<16/<24/<33 等）不迁移；差异在 §21 C5/D? 可接受（规格要求只支持“有用子集”）。
- 上游 `inputs.ts`：`stripExportMetadata` 删除 `__inputs/__elements/__requires`（`:34-39`）；`applyV1Inputs`（`:484-516`）构建 mappings 并替换 datasource；本仓库 importer 只做“删字段 + 把 `${DS_*}`/default/prometheus 归一成 prometheus”（`importer.go:123-125, 343-370`），不支持 Grafana 的输入映射表单/常量输入（规格 §7.9 也只要求这一子集）。

#### 25.13.7 Grafana `VariableEditorForm.tsx` / `browse` 补读

- `VariableEditorForm.tsx`（262 行）：`validateVariableName` 从 `dashboard-scene/settings/variables/utils.ts` 引入（`:41`）；名称输入 `onChange` 即校验并把错误/警告上报（`:87-105`，名字过长/非法等由 validate 返回），`onBlur` 是真正提交点（`:112-115` 注释：中间击键不删除 predefined，blur 才 drop）；无效时禁用保存。本仓库 `DashboardSettingsDrawer.tsx` 变量编辑没有名称校验/重名检查/predefined 概念，记为观察项（不阻塞规格，因为规格未要求 predefined）。
- Browse：`SearchView.tsx`（`:53-155`）用 `searchState.result ?? initialLoadingView`（`NUM_PLACEHOLDER_ROWS` 占位骨架），空结果给“Clear search and filters”按钮（`:125-137`）；选择受 `canEditItemType/permissions` 限制（`:69-123`）；点击条目通过 `stateManager.onSearchItemClicked`，`searchState.deleted` 时不支持点击。`DashboardsTree.tsx`（`:130-180`）列 = 可选 checkbox（权限允许时）+ name + tags，`useTable` + `useCustomFlexLayout` + `virtualData`（`:143-170`）、`handleLoadMore(startIndex,endIndex)`（`:179-180+`）做虚拟加载。
- `RecentlyViewedDashboards.tsx`：`MAX_RECENT=5`（`:16`），`getRecentlyViewedDashboards(5)`，清空走 `impressionSrv.clearImpressions()`（`:33-37`），中/大屏默认展开、小屏默认折叠（`:20-51`）。本仓库最近访问 localStorage 展示 6 条、可清空（`dashboards.tsx:32, 390-412`）——细节差异（5 vs 6、本地 vs 服务端 impression），不影响规格。

#### 25.13.8 SigNoz Inspect 子组件 / SavedViews 组件与权限

- `Inspect/MetricNameSearch.tsx`：用 `MetricNameSelector`（查询构建器的指标选择器），`onSelect` 写 currentMetricName、`onChange` 保留搜索文本（`:10-49`）。
- `Inspect/MetricFilters.tsx`：`QuerySearch` 组件，输入的 expression 经 `convertExpressionToFilters` 转 `TagFilter{items, op:'AND'}` 写回 currentQuery 并 `dispatch SET_FILTERS`（`:16-40`）——即 Inspect 的过滤是查询构建器表达式，不是 URL 查询参数。
- `Inspect/GraphView.tsx`：uPlot 图 + 点击外部关闭的 popover（`popoverRef`/`handleClickOutside`，`:56-74`）；useMemo 构造 options（`:76+`），含 legend；下部渲染 popover/ExpandedView 选项（`:261-268`）。`ExpandedView.tsx` 未逐行（仅确认结构）。
- `SavedViews` 组件/动作（补读）：`constants.ts:8-20` `SAVED_VIEW_SCHEMA_VERSION = v2`；`SAVED_VIEW_URL_PARAMS = [viewKey, viewName, compositeQuery, panelTypes]`；`SAVED_VIEW_ROW_ACTIONS`（`:54-71`）= copyLink / copyId / editDetails（需 update 权限）/ delete（需 delete 权限，danger + 分隔线）；`SaveViewModal.tsx` 三种模式标题 create/saveAsNew/edit（`:44-52`），空名禁用 Save（`:25-33, 68-70`）。
- `useSavedViewActions`（`:52-236`）：createView 成功后把 `QueryParams.viewKey = id` 写入 URL 并 `setLastUsedView`（`:159-162`）；updateView 发 spec 并 invalidate（`:195-226`）；`resetView` 只删 `SAVED_VIEW_URL_PARAMS` 不清其它参数（`:127-135`）。
- `useRestoreLastUsedView`（`:10-56`）：仅在 **bare URL**（没有 `viewKey` 也没有 `compositeQuery`）时取 last-used viewKey 并请求恢复（`:19-32`）；出错则清 lastUsedView（`:39-43`）；恢复延迟 0ms 以落在默认 query 写入之后（`:48-53`）。
- `useActiveSavedView`（`:20-90+`）：用 `buildSavedViewReadPermission(viewKey)` 检查读权限（`:34-40`）；`hasUnsavedViewChanges` 比较 view vs stagedQuery/panelType/options（`:57-73`），并处理“staged query 晚一帧”的 ref 缓存（`:48-55, 85-87`）。
- AuthZ 模型：`lib/authz/README.md` 明确“permission-based authorization，资源+动词，未注册资源不得无门禁上线”；`saved-view.permissions.ts` 定义 `list/create/read`（`saved-view:*`）与按 id 的 `read/update/delete`（`saved-view:<id>`）；`quick-filter.permissions.ts` 定义 read+update（管理需两者）；组件层有 `AuthZGuard/AuthZGuardContent/AuthZButton/AuthZDropdown/withAuthZ/useAuthZ`。本仓库是后端 9 action + `/meta.permissions` + 前端 `useControlPermissions` 的简化 RBAC（无对象级/按 id 权限、无 AuthZ 注册表），差异记录在 §25.14。

#### 25.13.9 Grafana Access Control 与 SigNoz AuthZ 补读

- Grafana `AccessControlAction` 枚举（`public/app/types/accessControl.ts:12-80+`）：资源+动词式 action（如 `dashboards:read/write/delete/create`、`datasources:*`、`folders:*`、`users:*`、`teams:*`、`roles:*` 等，数量远多于本平台 9 个）；`public/app/core/services/context_srv.ts:144-164` `hasRole('ServerAdmin'/orgRole)`、`hasPermission(action)` → `userHasPermission(action, this.user)`、`hasPermissionInMetadata(action, object)` 支持对象级权限；`licensedAccessControlEnabled()` 由 feature flag 控制（`:152-154`）。
- 对比本仓库 `server/internal/api/permissions.go`：采用静态 9 action + 5 角色（admin/platform/ops/dev/anonymous）+ service principal 只读，没有对象级（folder/dashboard/panel）权限、没有 feature flag/企业 license、没有服务 token 显式 scopes（规格 §10.1 已声明“后续若需要再引入显式 scopes”）。→ 当前“简化 RBAC”与规格一致，不建议照搬 Grafana 的 ABAC/动作矩阵；如需对象级共享（dashboard 级权限）可作为 P5 评估项写入 §10。

#### 25.13.10 SigNoz Infra Monitoring 与 obs 基础设施对照

- SigNoz 前端：`container/InfraMonitoringHostsV2/`（Hosts.tsx、constants.tsx、table.config.tsx、utils.tsx、StatusFilter.tsx）、`container/InfraMonitoringK8sV2/`（Clusters/Nodes/Namespaces/Deployments/DaemonSets/StatefulSets/Jobs/Pods/Containers/Volumes 等 10+ 实体目录）。
  - Hosts 页：左侧 `QuickFilters`（`utils.tsx:73-110` 配置 host.name / os.type / deployment.environment 三项），`K8sBaseList`/`K8sBaseDetails` 复用 K8s 基础组件（Hosts.tsx:227-275），列 `table.config`：hostGroup/status/cpu/memory/disk_usage/wait/load15（`:86-283`），详情 metadata 含 STATUS / OPERATING SYSTEM / CPU USAGE / MEMORY USAGE（`constants.tsx:21-71`），entity 查询用 `getHostMetricsQueryPayload(hostName, start, end)`（`:73-79`），status 过滤单独组件（StatusFilter）。
  - K8s 基础列表/详情 hooks `InfraMonitoringK8sV2/hooks.ts`、`Base/`、`components/`；每类实体有自己的 QuickFilters 配置（`Get*QuickFiltersConfig`，index:23-32, 124-178）。
- 本仓库（§25.7 已核对）：4 个固定入口 + 6 个 `ComponentSpec`（linux/kubernetes/postgres/mysql/redis/kafka）+ ComponentSpec 驱动的 KPI/实例/时序/抽屉/关联 Dashboard。**结论**：规格 §8 有意收窄（不做 K8s 10+ 实体的树状浏览、不做 QuickFilters 配置、不做 status 过滤组件）；两个可借鉴但非必需的观察：(1) SigNoz hosts 列包含 hostGroup/os/load15/wait 等字段，本仓库 linux spec 只有 cpu/memory/disk/load1/instance 系列（`registry.go:42-60`）；(2) SigNoz 用 entity details 复用 hook 体系，本仓库 `ComponentDrawer` 已实现等价功能（日志/链路跳转在 `infra-detail.tsx:349-350`）。这些作为 P5 观察项，不列为当前 gap。

#### 25.13.11 第二轮新发现与修订

| 编号 | 内容 | 证据 | 处理 |
| --- | --- | --- | --- |
| D13 | `docDiff.stripTransient` 只删 `version/_dirty/_draft`，未按规格 §7.10 忽略未修改的 plugin version 等纯渲染字段；Grafana 用 `omitRenderedPluginVersionDiffs` + worker 只比对 persisted 字段（`DashboardSceneChangeTracker.ts:54-120`, `getDashboardChanges.ts:61, 111`） | `src/components/dashboards/docDiff.ts:80-86` | 新增 P2 gap；DoD：dirty/diff 前剥离 plugin version 等渲染字段并补单测 |
| 观察1 | obs `components/infra/componentApi.ts` 自带数字/字节格式化（`:134-175`），未复用 `packages/format` | 代码 | §3 约束“数字经共享纯函数”存在局部例外，记录不升 gap |
| 观察2 | obs 最近访问展示 6 条（`dashboards.tsx:390-412`），Grafana `MAX_RECENT=5` 且服务端 impression 存储 | `RecentlyViewedDashboards.tsx:16, 33-37` | 记录差异，无规格约束 |
| 观察3 | obs 基础设施客户端超时 8s（`componentApi.ts:95,116,130`）> 服务端 6s | 代码 | 已记入 §24.1 备注，无需改 |
| 确认1 | 保存期间继续编辑保持 dirty：obs `submitSave`（`dashboard.tsx:654-689`）行为与 Grafana `saveCompleted`（`:1270-1338`）一致（已核验，非 gap） | 代码 | §15.3 该验收项补证据链 |
| 确认2 | 变量编辑器：Grafana `VariableEditorForm` 有名称校验/重名/predefined 概念；obs 设置抽屉无名称校验（`DashboardSettingsDrawer.tsx`） | Grafana `VariableEditorForm.tsx:71-115`、`settings/variables/utils.ts` | 规格未要求 predefined/重名校验，记为 P3 观察项（可在 §7.3 备注） |
| 确认3 | `DashboardMigrator` 版本链（2/6/7/9/12/14/16/24/33/…）与 `DASHBOARD_SCHEMA_VERSION=42` 已核对；obs importer 只做子集迁移，规格允许 | `DashboardMigrator.ts:85, 98-268, 414-435, 544-560, 640-668` | 无需改；§22.14 已引用 |
| 确认4 | Grafana `AccessControlAction`/对象级权限/feature flag 与本仓库简化 9 action 的关系已核对 | §25.13.9 | §10 可补一句“对象级权限与显式 scopes 属 P5 评估” |
| 确认5 | SigNoz InfraMonitoring 范围（HostsV2 + K8s 10+ 实体 + QuickFilters）与本仓库 6 组件固定入口的设计差异已核对 | §25.13.10 | §8 备注“有意收窄” |

#### 25.13.12 第二轮后仍未读（第三轮候选）

- Grafana：`PanelEditNext/QueryEditor/Sidebar/*` 各子组件全文、`Body/*`、`TransformationEditorRenderer.tsx`、`AlertEditorRenderer.tsx`、`PanelTimeRangeDrawer.tsx` 全文、`saving/SavePendingChangesForm.tsx`/`SaveDashboardAsForm.tsx`/`useDashboardSaveChanges.ts`、`search/page/components/SearchResultsTable.tsx`、`features/variables/state/*`、`DashboardScene.tsx` 其余段（1-340、385-570、630-1150、1460-2766）。
- SigNoz：`Inspect/{GraphView,ExpandedView,QueryBuilder 子组件}` 全文、`SavedViews/{SavedViewsList,SavedViewsRow,SavedViewsHeader,useSavedViewHoverCard,useSavedViewRowActions,useActiveSavedView 剩余}`、`InfraMonitoringK8sV2/*` 各实体细节、`lib/authz/hooks/useAuthZ/*` 实现。
- 本仓库：`components/infra/RelatedDashboards.tsx`、`format.ts`、`infraApi.ts`；`control/dashboards_test.go`、`control/saved_views_test.go`；`api/infra_components_api_test.go`。
- 无上游对照：Grafana 后端 RBAC/API server 权限执行、SigNoz 后端 authz 中间件（本轮只读了前端权限层）。


### 25.14 第三轮补读（2026-12-22，批次 18–24）

> 本轮补读 §25.13.12 列出的剩余文件。范围：obs `control/dashboards_test.go`、`control/saved_views_test.go`、`api/dashboards_test.go`、`api/infra_components_api_test.go`、`components/infra/{RelatedDashboards,format,infraApi}`、`PanelTimeRangeDrawer.tsx`、`DashboardSettingsDrawer.tsx` 变量编辑器、`PanelRenderer` 的 tooltip/colorMode；Grafana `QueryEditor/*`（Content/Sidebar/BulkActions/Transformation/Alert）、`saving/{useDashboardSaveChanges,SavePendingChangesForm,SaveDashboardAsForm}`、`search/SearchResultsTable`、`settings/variables/utils.validateVariableName`、`DashboardScene` 预定义变量/进入编辑模式/模式切换；SigNoz `Inspect/{GraphView,ExpandedView}`、`SavedViews/{useSavedViewRowActions,useSavedViewHoverCard,useLastUsedView,SavedViewsList,useActiveSavedView 尾部}`、`lib/authz/useAuthZ`、`InfraMonitoringK8sV2/Pods`。

#### 25.14.1 obs 测试与 infra 前端补读

- `server/internal/control/dashboards_test.go`（172 行）：`TestDashboardCRUDAndVersionConflict`（创建/读取/列表过滤 `ListDashboards`/版本冲突 current=1/更新到 v2/删除）；`TestDashboardComponentLinksRelatedAndDefault`（links 往返、SetDefault、related、解除 link 后 default 自动清除且 dashboard 保留）；`TestDashboardVersionHistoryStarCloneAndRestore`（v2 写 message、版本列表倒序、恢复 v1 生成 v3 且不删历史、star、clone 得到 `Original（副本）`、version=1 新 uid）。**未覆盖**：新列表 `ListDashboardsFiltered`（grep 全仓 `_test.go` 无引用）、q/tag/datasource/panel_type/created_by/sort/pagination、结构化错误码。记为 **D14**。
- `server/internal/control/saved_views_test.go`：创建（version=1、created_by、tags 去重）、更新到 shared v2、旧版本冲突 current=2、bob star、scope=shared（不含自己的）与 scope=mine、删除后 Get 404。覆盖充分；API 层的 owner/share/clone 权限在 `api/control_permissions_test.go:139-193`（dev 只能改自己的、shared 创建需权限、clone 201、审计动作存在）。
- `server/internal/api/dashboards_test.go`（7 个测试）：`TestDashboardImportDryRunThenCreateAndLinkKafka`（`:59-`）、`TestDashboardImportRejectsUnknownLinkBeforeWriting`（`:111-`）、`TestDashboardRBACBlocksServiceAndDevWrites`（`:135-`）、`TestExecuteDashboardQueriesDedupesAndIsolatesPanelErrors`（`:185-205`，2 panels 同 expr → calls=2 且 deduped=true，bad_metric 单面板错误隔离）、`TestExecuteDashboardQueriesOrdersFormulaDependencies`（`:207-`，F2 依赖 F1 仍按声明逆序执行）、`TestExecuteDashboardQueriesHonorsPanelTimeOverridesAndCompare`（`:254-`，面板 From/To 与 CompareFrom/CompareTo 分别被查到）、`TestDashboardEffectiveStepHonorsMinIntervalAndMaxPoints`（`:291-301`，MinInterval 90s 压过 1h/50 点预算，结果按秒对齐）。**未覆盖**：`panel.Step` 显式覆盖预算（测试只测 MinInterval/MaxPoints）、结构化 409 code（C14）、`dashboardQueryPanel.Step` 的 `"auto"` 忽略语义。
- `server/internal/api/infra_components_api_test.go`：fake Prom 同时响应 `/api/v1/query`（vector）与 `/api/v1/query_range`（matrix）；断言 registry（host 下只有 linux）、overview（connected、kpis≥3、overview_series 数与 kpi 一致、spec.instance_cols 非空）、instances（total=1、id=node-1）、series（step_ms>0、series/data 非空）、旧 `/api/v1/infra/{hosts,containers}` 返回 404（`:134-140`）。
- `components/infra/RelatedDashboards.tsx`：按钮开 `Drawer`（420 宽），列表项链接带 `win` 与 `from=components/<kind>/<component>`（`:138-142`），显示默认/Grafana/导入警告徽标；错误用 `FailureLine` + 重试；空态 `EmptyBlock`。`format.ts` 的 `KIND_LABEL` 只覆盖 `host|db|middleware`（`infraApi.ts` 的 `InfraKind` 同），container 走 `labels.ts` 的 `componentKindLabel`，无缺口。
- `PanelRenderer.tsx:457, 487, 1034-1058`：**`timeCompare.colorMode` 已参与运行时**——`tooltipHtml` 的 Δ 颜色按 `standard/inverted/same-as-value` 计算（`:1050-1058`），并由 `PanelTimeRangeDrawer.tsx:149-156` 提供选择；`zoomBehavior` 只在抽屉编辑/保存与 `timeRange.ts:78` 解析，**运行时无消费者**（全仓 grep 仅三处）。→ **纠正旧结论**：“colorMode 只解析未用”不成立（见 §25.14.9）。
- `DashboardSettingsDrawer.tsx` 变量编辑器（`:209-317`）：Name/Label/Type/Hide（0/1/2）/Query 或 Value/显式依赖/Regex/Refresh（0/1/2）/All value/Multi/IncludeAll/defaultToAll；**无名称合法性校验、无重名校验**（`validateVariableName` 的对应能力 Grafana 有，见 §25.14.5），改名为即时 `onChange` 写工作副本。

#### 25.14.2 Grafana QueryEditor 剩余组件

- `QueryEditorContent.tsx:22-65`：无 query/transformation 且无 pending 时显示 `QueriesEmptyState`；Alert view 或正在选表达式/transformation 时走 `ContentHeaderSceneWrapper + QueryEditorBody + CardEditorRenderer`；否则按 `stackedMode.enabled` 选 `StackedEditorRenderer` 或 `SingleItemRenderer`。
- `QueriesAndTransformationsView.tsx:17-90`：Queries & Expressions / Transformations 两个 `CollapsableSection`；内部用 `DraggableList`（query 以 `refId`、transformation 以 `transformId` 为 key，`onDragEnd` 调 `useSidebarDragAndDrop`）支持拖拽排序；pending 卡片显示 `GhostSidebarCard`；空面板才显示 section 空态。
- `useBulkActions.tsx:53-110`：多选模式提供批量 Delete（确认弹窗列出**具体项标签**并写“cannot be undone”）、批量 Hide/Show、批量 Change Data Source（仅当所选无 expression query 时可选，`canChangeDatasource` `:64`）。
- `TransformationEditorRenderer.tsx:27-100`：需要 registryItem.editor，否则显示错误 Alert；Filter / Editor / Help / Debug 各自由 `ErrorBoundaryAlert`（dependencies 为 transformId+transformConfig）包裹，避免一个子展示抛错拖垮整个编辑器。
- `AlertEditorRenderer.tsx:10-51`：Alert 视图只展示 `RulesTable` 或“no alerts / dashboard not saved”空态——**不是告警规则编辑器**。→ 说明我们的“Alert 只做查看/跳转，不搬告警生命周期”方向与 Grafana 13.4 一致（§21 C7 需据此改写）。
- **对照本仓库 C7**：obs 无 Drag 排序、无多选批量操作、无分块 ErrorBoundary、无 Alert 视图（连只读 RuleTable 也没有）；obs 有 Query/Expression/Transformation 卡与 Defaults/Overrides。

#### 25.14.3 Grafana PanelTimeRangeDrawer 补读

- 状态字段：`timeFrom/timeShift/zoomBehavior/hideTimeOverride/compareWith` + `compareColorMode`（`PanelTimeRangeDrawer.tsx:50-56` 模型、`:119` 渲染取 compareColorMode）；`onApply`（`:86-100`）提交全部；`timeFrom` 预设 + 自定义输入（`:153-166`）、`timeShift` 预设 + 自定义（`:172-181`）、`TimeComparisonField`（`:185`）、`compareWith` 且 `supportsComparisonDelta` 时显示颜色模式下拉（`:187-200`）、`hideTimeOverride` 复选（`:211-216`）、底部 Apply（`:220`）。
- `PanelTimeRange.tsx:151-230` 的 `getTimeOverride`：`timeFrom` 仅在 `rangeUtil.isRelativeTimeRange(parentTimeRange.raw)` 时生效（`:165-175`），invalid 返回 warning 文案；`timeShift` 用 `'-' + timeShiftInterpolated`（正数表示向过去）并同时支持相对/绝对父时间（`:178-222`）；compareWith 只追加 info block（`:224-226`）。
- 与 obs `PanelTimeRangeDrawer.tsx`（已逐行）对比：两边都有预设+自定义、hideTimeOverride、Apply/Cancel、Effective preview（obs 还有 warnings 与 compare 区间预览）；obs 额外把 `zoomBehavior`/`colorMode` 存进 panel，`colorMode` 运行时已生效、`zoomBehavior` 未生效（C13 修正后）。

#### 25.14.4 Grafana 保存侧剩余（useDashboardSaveChanges / 两个 Form）

- `useDashboardSaveChanges.ts:22-40`：订阅 `SceneObjectStateChangedEvent`（经 `DashboardSceneChangeTracker.isUpdatingPersistedState` 过滤）、`DashboardStateChangedEvent`、pendingChanges history，全部 100ms debounce 触发重算；返回 `withNewDashboardBaseline(dashboard, dashboard.getDashboardChanges(saveTimeRange, saveVariables, saveRefresh))`（与 obs `SaveDashboardDrawer` 的 `prepareSaveDoc` + `diffDashboardDocs` 目的相同）。
- `SavePendingChangesForm.tsx`：pending changes 插件保存路径，message 最长 500（`:24, 63-65, 97-106`），stale/overwrite 处理，保存成功后 `setState({isDirty:false})` + `onSaveSuccess`。
- `SaveDashboardAsForm.tsx`：另存为默认标题 `${title} Copy`（`:51`），folder picker、title 校验（onBlur + 400ms debounce 防重名，`:70-110`），copyTags 开关（`:57-60`），验证不通过按钮禁用。
- **差异（非 gap）**：obs 没有 folder/另存为表单/cross-dashboard pending changes（规格 §17 明确不做文件夹层级与和 Grafana 的私有模型），clone 通过列表按钮/`POST /clone` 完成并生成 `（副本）`；obs SaveDrawer 的 Details/Changes 与 JSON diff 已覆盖核心。

#### 25.14.5 Grafana SearchResultsTable 与 validateVariableName

- `search/page/components/SearchResultsTable.tsx`：`react-table` + `react-window` 的 `FixedSizeList` + `InfiniteLoader`（`:5-6, 240-263`）做虚拟列表和无限加载（`response.isItemLoaded/loadMoreItems`）；`useSearchKeyboardNavigation(keyboardEvents, 0, response)` 处理键盘高亮（`:62, 84`）；行是 `<a href>`（onClickItem 时），带 `aria-label="Search results table"`，滚动容器不设 `overflow:hidden` 以免裁掉焦点环（`:362` 注释）。
- `validateVariableName`（`dashboard-scene/settings/variables/utils.ts:471-516`）：名称不能以 `__` 开头（Grafana 全局保留）、只允许 word characters、同一 `SceneVariableSet` 内重名报错（与 predefined 同名改为 warning）、与祖先变量集（dashboard 级）重名给“将覆盖 dashboard 级变量”warning。
- 对照本仓库：`DashboardSettingsDrawer.tsx:209-317` 的变量名输入既无 `__`/字符校验，也无重名/影子警告（记为观察项 **O1**，规格未强制）。

#### 25.14.6 SigNoz Inspect GraphView / ExpandedView 补读

- `GraphView.tsx`：uPlot 配置 `spanGaps: true`、`lineInterpolation: 'spline'`、series 标签 `A,B,C…`（`:112-134`）；`ready` 钩子绑定 `click`/`mousemove`/`mouseenter`/`mouseleave` 到 `onGraphClick`/`onGraphHover`（`:135-167`），点击弹出 `GraphPopover`（含“open in expanded view” `:259-271`），hover 弹 `HoverPopover`；标题区显示指标类型图标、`N time series`、Graph/Table 切换 `Switch`（`:182-238`）；refetching 时显示 Skeleton（`:242-246`）；Table 视图走 `TableView`。
- `ExpandedView.tsx`：点图表数据点后的展开视图：`selectedTimeSeries` 在非 COMPLETED 步跟随 `options.timeSeries`，COMPLETED 后清空（`:57-63`）；按 step 生成 rawData / timeAggregatedData（仅 SPACE_AGGREGATION 步）/ spaceAggregatedData（仅 COMPLETED，`:65-113`），表格列 Label/Value（`:115-131`）。
- **对照本仓库**：obs Inspect 只有图 + 表（`metrics-explorer.tsx:1063-1120`），没有 popover 逐步解释、没有展开视图、没有 Graph/Table 切换；规格 §6.4 的两阶段可解释性只做到 Applied+等价 PromQL+表。记为观察项 **O2**（可列入 P5 体验）。

#### 25.14.7 SigNoz SavedViews 组件与 AuthZ（补读）

- `useSavedViewRowActions.ts:41-150`：`copyViewLink` 复制绝对 URL（含当前 time search params，`:85-96`）；`copyViewId`；`renameView` 先 `fetchQuery(getGetSavedViewQueryOptions)` 取最新 spec 再更新（列表行可能过期），fetch 403 时退回用列表行 spec（`:52-81`）；`deleteView` 调 `useDeleteSavedView` 并 invalidate，注意“不重取被删视图自己的 query”（`:127-133` 注释）。
- `useSavedViewHoverCard.ts:12-72`：open 延迟 1000ms / close 延迟 150ms（`constants.ts:27-28`），离开行时延迟关闭但移入卡片可取消关闭。
- `useLastUsedView.ts`：按 source 读写 localStorage `LAST_USED_SAVED_VIEWS`；每次调用现读，不缓存 state，避免另一个调用方清掉后拿到旧值。
- `SavedViewsList.tsx:42-165`：`useSavedViewsList(source, search)`，loading/error/空态（搜索中提示），`createdByMe` 与 `createdByOthers` 两段分别渲染。
- `useActiveSavedView.ts:85-102`：返回 `view/isLoading/isError/isReadDenied/errorMessage/hasUnsavedChanges`；无 viewKey 不请求；读权限拒绝时 `isError=true` 且不泄露名称。
- `lib/authz/hooks/useAuthZ/useAuthZ.tsx`：权限目录 `permissions.type.ts` 由后端生成（头部写明 AUTO GENERATED / `cmd/enterprise/*.go generate authz`），列出 25 个 resource kind（dashboard、quick-filter、saved-view、metrics、traces、logs、rule、role、user…）及各自 allowedVerbs；`useAuthZ` 通过 `authzCheck` API 批量检查（常量 `AUTHZ_MAX_CHECKS_PER_REQUEST`/`AUTHZ_CACHE_TIME`/`SINGLE_FLIGHT_WAIT_TIME_MS`，`:10-15, 83-90+`），DEV 环境支持 `OverrideState.{Granted,Denied,Error,Delay}` 覆盖；即权限判定在服务端，前端只做 UI gating。
- **对照本仓库**：obs 无对象级/按 id 权限、无服务端 `authzCheck` 批量接口、无 hover card、无 copy link/copy ID、无“更新前先取最新 spec”；服务端已有 owner/share 校验与 409。

#### 25.14.8 SigNoz InfraMonitoringK8sV2（补读 Pods）

- K8s 子目录：Clusters/Nodes/Namespaces/Deployments/DaemonSets/StatefulSets/Jobs/Pods/Containers/Volumes，共 10+ 实体；每个实体有 `constants.ts`、`entity.config.ts`、`table.config.tsx`；Pods 列：podGroup/podStatus/podCountsByStatus/podAge/podRestarts/cpu_request/cpu_limit/cpu/memory_request/memory_limit/memory/namespace/node/cluster（`Pods/table.config.tsx:51-390`）。
- 列表与详情复用 `InfraMonitoringK8sV2/Base`、`components`、`hooks`，API 走生成客户端 `api/generated/services/inframonitoring`；QuickFilters 按实体配置（`InfraMonitoringK8s.tsx:23-32, 124-178`）；Hosts 详情 tabs 显式关闭 events（`Hosts.tsx:272-274`）。
- **对照本仓库**：obs 采用 6 组件 ComponentSpec（linux/kubernetes/postgres/mysql/redis/kafka）+ 4 固定入口；SigNoz 的 K8s 10+ 实体、每实体 QuickFilters/详情 tabs 属于规格明确不照搬的范围（§8 / §17），不算 gap；可作 P5 观察（如需支持 Pod/Node 级视图）。

#### 25.14.9 第三轮新发现与修订

| 编号 | 内容 | 证据 | 处理 |
| --- | --- | --- | --- |
| 更正 A | `timeCompare.colorMode` **已运行时生效**（tooltip Δ 颜色：standard/inverted/same-as-value），并非“只解析未用”；**仅 `zoomBehavior`** 是“抽屉可编辑/保存但运行时无消费者”（dashboard 的图表没有 brush/zoom 回调） | `PanelRenderer.tsx:457, 487, 1034-1058`；`PanelTimeRangeDrawer.tsx:149-166`；`timeRange.ts:78`；`dashboard.tsx` 无 onTimeRangeSelect | 已改 §19.1/§19.3 C13/§20.4/§21 C13 |
| D14 | 测试缺口：`ListDashboardsFiltered` 无单测（`dashboards_test.go` 只测旧 `ListDashboards`）；`dashboards_test.go:291-301` 未测 `panel.Step` 覆盖预算与 `"auto"`；无 409 结构化 code 断言（C14） | grep + 阅读测试 | 新增 §21.3 D14；§23.3 补测试建议 |
| 更正 B | Grafana 的 Alert 卡 **不是告警规则编辑器**：`AlertEditorRenderer` 只渲染 `RulesTable` 或空态引导；因此 §7.7 的“Alert 卡”与我们“不搬告警生命周期/只做只读入口”的方向不冲突，可统一为“只读查看/跳转（P5），不做编辑” | `AlertEditorRenderer.tsx:10-51` | 已改 §21 C7 说明（见下） |
| O1 | 变量名无校验/重名/影子警告（Grafana `validateVariableName` 有：`__` 前缀、word chars、同集重名 error、predefined/祖先集 shadow warning） | `DashboardSettingsDrawer.tsx:209-317`；Grafana `settings/variables/utils.ts:471-516` | 观察项（P3，规格未要求） |
| O2 | Inspect 缺图表点 popover/展开视图/Graph-Table 切换（SigNoz `GraphView.tsx:135-271`、`ExpandedView.tsx:57-131`） | obs `metrics-explorer.tsx:1063-1120` | 观察项（P5 体验项，不阻塞当前 DoD） |
| 确认 6 | obs `PanelTimeRangeDrawer` 与 Grafana `PanelTimeRangeDrawer` 在预设+自定义/Apply-Cancel/Effective preview/hideTimeOverride 上一致；obs 还多 warnings 与 compare 区间预览 | 两处代码 | 无需改 |
| 确认 7 | Grafana QueryEditor 的拖拽排序/多选批量（delete 列出具体项 + 不可撤销文案）/转换器分块 ErrorBoundary/Alert 只读视图 均已在 `QueryEditor/*` 核实；obs 缺这些特性（C7 扩大描述） | `QueriesAndTransformationsView.tsx`、`useBulkActions.tsx`、`TransformationEditorRenderer.tsx`、`AlertEditorRenderer.tsx` | 并入 C7 说明 |
| 确认 8 | SigNoz SavedViews 行操作（copy link 含时间参数 / copy id / rename 先取最新 spec / delete 不重取被删视图 query）、hover 延迟 300/1000/150ms 常量、last-used 现读 localStorage、AuthZ 由后端生成 25 类资源 + `authzCheck` 批量接口 | 见 §25.14.7 | 已在文档记录；P5 可选借鉴 |
| 确认 9 | obs 测试已覆盖：Dashboard CRUD/版本/冲突/links/related/default/star/clone/restore；SavedView CRUD/scope/star/冲突；API 导入 dry-run/RBAC/dedupe/错误隔离/公式拓扑/时间覆盖/Compare/effective step(minInterval/maxPoints)；infra registry/overview/instances/series/旧别名 404 | 见 §25.14.1 | §23.2 覆盖矩阵可按此更新 |

#### 25.14.10 第三轮后仍未读（第四轮候选）

- Grafana：`DashboardScene.tsx` 1-340/385-570/630-776/940-1150/1460-2766 的其余函数（layout/row/link/panel search/url/watcher 等）、`PanelEditNext/QueryEditor/Body/*`、`Sidebar/Cards/*`、`QueryEditorContext`/`useQueryEditorUIState`、`saving/shared.tsx`、`manage-dashboards` 其余页、`features/explore` 后端链路、Grafana 后端 RBAC 服务（`pkg/services/accesscontrol`）。
- SigNoz：`Inspect/GraphPopover/HoverPopover/TableView`、`SavedViews/{SavedViewsHeader,SavedViewsRowMenu 子项,SaveViewModal 之外的 utils}`、`InfraMonitoringK8sV2/*` 其余 9 个实体、`lib/authz` 其余（useAuthZ 的批处理细节、devtools）、SigNoz 后端 authz 中间件与 inframonitoring API。
- obs：`src/pages/access.tsx` 审计列表渲染细节、`components/infra` 其余、`api/openapi.yaml` 与 handler 逐端点对账（只做了 path/op 计数）、`scripts/test` 各脚本内容逐行（只读名称/部分断言）。


### 25.15 第四轮补读（2026-12-22，批次 25–31）

> 本轮补读 §25.14.10 的候选：Grafana 后端 RBAC（`pkg/services/accesscontrol` + dashboard 权限/错误码）、`DashboardScene.tsx` 剩余方法清单与模式/变量/链接逻辑、`QueryEditor` 的 QueryCard/`saving/shared.tsx`；SigNoz 后端 OpenFGA AuthZ（`pkg/authz`、`pkg/types/authtypes/coretypes`、`pkg/http/middleware/authz.go`、`signozauthzapi`）、`Inspect/{GraphPopover,HoverPopover,TableView}`、`SavedViewsHeader`/`getSavedViewPath`、`InfraMonitoringK8sV2/constants.ts`；obs `src/pages/access.tsx`、`scripts/test/api-contract.py`、`ui-metrics-dashboard-studio.mjs` 的 waitFor 实现、以及 `/api/v1` 路由↔OpenAPI 的自动对账。

#### 25.15.1 Grafana 后端 RBAC 与 Dashboard 保存错误码（`pkg/services/accesscontrol`、`pkg/services/dashboards`）

- 权限模型：`Permission{Action, Scope}`（`pkg/services/accesscontrol/models.go:207-216`）；scope 语法 `kind:attribute:identifier`，`*` 只允许在最后一段（`scope.go:15-29`）；`EvalPermission(action, scopes...)` 要求 action 存在且任一 user scope 与目标精确相等或以 `*` 前缀匹配，非法 scope 记日志并拒绝（`evaluator.go:27-81`）；另有 `allEvaluator`/`anyEvaluator`（`:132, 195`）。
- 基础角色与固定角色：`BuildBasicRoleDefinitions` 定义 Admin/Editor/Viewer 三个 basic role（`roles.go:473-506`，初始 permissions 为空，由后续 seed 填）；dashboard 固定角色 viewer/editor/admin 分别赋予 `DashboardViewActions/DashboardEditActions/DashboardAdminActions` 对所有 dashboard scope（`ossaccesscontrol/dashboard.go:41-89`）；dashboard 资源权限（按 uid）由 `resourcepermissions` 模板化 reader/writer 角色提供（`:96-109, 111-140`）；dashboard actions 常量为 `dashboards:create/read/write/delete`（`pkg/services/dashboards/accesscontrol.go:25-35`）。
- 前端可见接口：`/api/access-control/user/actions`、`/api/access-control/user/permissions`、`/api/access-control/users/permissions/search`（`pkg/services/accesscontrol/api/api.go:53-88`）。
- **Dashboard 保存错误码（对照 C14）**：`ErrDashboardVersionMismatch` 是 `StatusCode: 412`、`Status: "version-mismatch"`（`pkg/services/dashboards/errors.go:20-24`）；同 UID 已存在 400（`:16-19`）；title 为空/过长 400 并各自带 status（`:25-34`）；权限不足 403（`:43-45`）。前端 `saveErrors.ts` 把 legacy status `version-mismatch` 映射为 kind 并给“重新加载/覆盖”动作（见 §22.11）。**对比本仓库**：保存版本冲突返回 **409** + `{"error":"仪表盘已被其他会话修改","current_version":N}`（`api/dashboards.go:153-158`），无 `code/status` 字段；C14 的 DoD 建议保留 409（符合 HTTP 语义）但补 `code:"version-mismatch"` 与 `current_version`，或明确对齐 Grafana 的 412+status（二选一写入 §9.4/§7.10）。
- **对比本仓库权限**：obs 是 handler 内静态 9-action × 5-role + service 只读 + `/meta.permissions` 9 布尔（`api/permissions.go`、`api/handlers.go:89-130`）；无 scope/对象级（folder/dashboard/uid 级）、无角色定义存储与 `/api/access-control/*` 查询、无 feature flag/license 控制。差异记录在 §10，规格已声明“对象级与显式 scopes 属后续评估”。

#### 25.15.2 Grafana `DashboardScene.tsx` 剩余方法清单与变量/链接/模式逻辑

- 方法清单（`DashboardScene.tsx` 行号）：`_activationHandler`(576)、`_initializePanelSearch`(716)、`setDefaultVariables`(729)、`setPredefinedVariables`(747)、`refreshPredefinedVariables`(776)、`cancelPredefinedVariablesRefresh`(816)、`setUseCrossDashboardVariables`(821)、`setDefaultLinks`(825)、`clearDefaultControls`(830)、`onEnterEditMode`(841)、`setDashboardMode`(901)、`restoreSidebarAfterViewing`(994)、`openFullEditor`(1013)、`enterComposerMode`(1031)、`exitComposerMode`(1054)、`setComposerEditing`(1083)、`startComposerEditingForAssistant`(1128)、`offerToSaveComposerEdits`(1144)、`clearDirtyIfUnchanged`(1157)、`leaveComposer`(1167)、`applyDashboardMode`(1199)、`openChanges`(1212)、`activateSidebar`(1226)、`deactivateSidebar`(1236)、`getSaveAsFields`(1241)、`saveCompleted`(1270)、`updateSavedLibraryPanel`(1341)、`exitEditMode`(1347)、`confirmLeavingPendingChanges`(1403)、`showUnsavedChangesDialog`(1418)、`exitEditModeConfirmed`(1444)、`recordsToPendingChanges`(1502)、`hasUnrecordedEdits`(1511)、`markPendingChangesRecorded`(1534)、`canDiscard`(1546)、`rebaselineEditSession`(1554)、`discardChangesAndKeepEditing`(1568)、`pause/resumeTrackingChanges`(1650/1654)、`onRestore`(1658)、`openSaveDrawer`(1701)、`addPanel`(1837)、`createLibraryPanel`(1848)、`duplicatePanel`(1874)、`copyPanel`(1878)、`pastePanel`(1918)、`copyPanelStyles`(1987)、`pastePanelStyles`(2025)、`removePanel`(2079)、`updatePanelTitle`(2083)、`changePanelPlugin`(2087)、`unlinkLibraryPanel`(2137)、`loadView`(2173)、`switchLayout`(2295)、`enrichDataRequest`(2319)、`getSnapshotUrl`(2362)、`getTrackingInformation`(2386)。
- 变量：`setDefaultVariables`（`:729-741`）只保留非 `datasource` origin 变量并把 datasource 默认变量放后面（“nearest scope wins”，同名已有变量遮蔽默认）；`setPredefinedVariables`（`:747-769`）替换 predefined（global/folder）同时保留用户当前选择；`refreshPredefinedVariables`（`:776-813`）受 feature flag 控制、读取 folder/annotations/local variable names、并发用 `refreshId` 防旧结果覆盖、fetch 失败保持当前集合不视为空；`setUseCrossDashboardVariables`（`:821-823`）持久化 annotation 并重注入。→ 均为 Grafana 全局/跨仪表盘变量体系，规格未要求，本仓库不实现（非 gap）。
- 链接：`setDefaultLinks`（`:825-828`）保留无 origin 的用户链接，把默认链接放前面；`clearDefaultControls`（`:830-838`）移除 datasource origin 变量与带 origin 的链接。本仓库没有 datasource 默认变量/默认链接概念（对应 C2 仅做 dashboard/panel links 渲染编辑即可）。
- 模式：`onEnterEditMode`（`:841-895`）在非编辑态且移动端时拒绝并提示；捕获 `_initialState` 一次性基线（含 `isDirty:false`）、清 sidebar history、启动 pending changes 记录与 change tracker、`_changeTracker.startTrackingChanges()`；`setDashboardMode`（`:901-992`）守卫：composer 只能由 `enterComposerMode` 进入、new dashboard 切换到 view 触发离开/保存、mobile 非 view 拒绝、pending changes 离开 view 时走 `exitEditMode`/未保存对话、切到 view 前保存 sidebar 状态并在回 edit 时 `restoreSidebarAfterViewing` 恢复（`:994-1011`）。
- 版本恢复：`onRestore`（`:1658-1699`）调 API `restoreDashboardVersion`，按 v1/v2 重建 scene，`setState(newState)` 后 `exitEditMode({skipConfirm:true, restoreInitialState:false})`；`openSaveDrawer`（`:1701`）要求 `state.isEditing`。
- 面板动作：`copyPanel/pastePanel`、`copyPanelStyles/pastePanelStyles`、`duplicatePanel`、`removePanel`、`addPanel`、`changePanelPlugin`、library panel 相关（创建/解除链接）均为 DashboardScene 原生方法——补充 §22.11 的菜单/快捷键证据。
- **对照本仓库**：不实现 Composer/assistant 模式、predefined/cross-dashboard 变量、folder/library panel/snapshot URL（规格 §17 明确不做）；`setDashboardMode` 的 new→view 保存守卫/移动端拒绝/pending changes 离开提示对应 obs 的 `canWrite` 只读守卫 + `ExitConfirmModal` + `useBlocker`（`dashboard.tsx:1224-1244, 1249-1276`），但 obs 没有 mode 概念（编辑器开关 = `?edit=1`）。

#### 25.15.3 Grafana QueryCard / saving shared

- `Sidebar/Cards/QueryCard.tsx:21-73`：显示数据源 Logo 或类型图标、`CardTitle`（隐藏态）、查询错误（取 `data.errors` 中同 refId 的 message 作为 `queryToActionItem` 参数）、多选选中态；动作 `setSelectedQuery`、`toggleQuerySelection`（支持 modifier 多选）、`deleteQuery`、`duplicateQuery`、`toggleQueryHide`；pending expression/savedQuery 若 `insertAfter === refId` 则在卡片后插 Ghost 卡。
- `saving/shared.tsx`：`SaveDashboardErrorAlert` 按 `info.kind` 渲染 forbidden/invalid（含 causes 列表，`:56-102`）；`NameAlreadyExistsError`（`:135-150`，提示重名/换文件夹）；`SaveButton`（`:152-176`）：`overwrite=true` 时红色 destructive 文案 “Save and overwrite”，loading 中禁用。→ 本仓库 SaveDrawer 只有 Save 按钮，冲突后提示文本（409）无“覆盖保存”动作，与 C14 的恢复路径一致缺口。

#### 25.15.4 SigNoz Inspect popover/TableView + SavedViewsHeader

- `Inspect/GraphPopover.tsx`（97 行）：点击数据点后的浮层，底部“open in expanded view”按钮（`:78`）；`HoverPopover.tsx`（143 行）：hover 时按 step 取最近 timestamp 的值（`:40-63`）并展示 series 标签；`TableView.tsx`（149 行）：表格视图，在 `spaceAggregationOption` 已选但 `spaceAggregationLabels` 为空时特殊处理（`:10-20`）；列 Label/Values（`:49-57`）。
- `SavedViews/SavedViewsHeader.tsx`：有“Save as new”模态入口（`:75, 88`）、重置/撤销类按钮（Undo2 `:165-167`）、加载骨架与关闭/展开按钮；`utils/getSavedViewPath.ts` 把 `compositeQuery + panelTypes + viewKey` 拼成 `buildExplorerNavigationUrl`，再拼当前时间查询串（保证复制链接可复现视图+时间窗）。
- 对照 obs：无 popover/ExpandedView/表格模式；SavedViews 无“另存为”显式流程（用新建成新视图）、无复制链接（B5）、无 header 搜索框（搜索在 panel 内 `SavedViewsPanel.tsx:157-161`）。

#### 25.15.5 SigNoz 后端 AuthZ（OpenFGA）

- 接口 `pkg/authz/authz.go:14-77`：`CheckWithTupleCreation`（带 claims）、`CheckWithTupleCreationWithoutClaims`（匿名）、`BatchCheck`、`CheckTransactions`（按 transaction 返回授权结果）、`Write/ReadTuples`、角色 CRUD（Create/Update/Delete/Get/GetByOrgIDAndName/List/Grant/Revoke/ModifyGrant/CreateManagedRoles/CreateManagedUserRoleTransactions）。实现目录：`openfgaauthz`（OpenFGA）、`authzstore`、`signozauthzapi`、`openfgaschema`、`openfgaserver`；`ee/authz` 另有企业扩展。
- 对象/元组模型：`coretypes.Object{Resource,Selector}`、`ObjectGroup{Resource,Selectors}`、`PatchableObjects{Additions,Deletions}`（`pkg/types/coretypes/object.go:15-28`）；对象字符串编码为 `<type>:organization/<orgID>/<kind>/<selector>`（organization 特例为 `organization:organization/<selector>`，`:48-82`）；`pkg/types/authtypes/tuple.go:23-49` 把 transaction 转成 `TupleKey{User,Relation,Object}`；`DiffTuples`（`:72-95`）计算增删；错误码 `authz_forbidden/authz_unavailable/authz_invalid_type`（`:11-16`）。
- 中间件 `pkg/http/middleware/authz.go`：`ViewAccess` 要求角色 selector ∈ {admin, editor, viewer}（`:39-76`）；`EditAccess` 要求 admin/editor（`:78-114`）；`AdminAccess` 只要求 admin（`:116-144`）；均通过 `CheckWithTupleCreation(ctx, claims, orgID, relation=Verb:assignee, resource=role, selectors…)`；拒绝返回 `authz_forbidden`（403 语义）。
- API：`signozauthzapi/handler.go:158-179` `Check` 绑定 `[]*authtypes.Transaction` 并调 `CheckTransactions`（即前端 `authzCheck` 的批量检查端点）；`pkg/authz` 还通过 `registry`/`permissions.type.ts` 生成资源-动词目录（前端 25 类资源，见 §25.14.7）。
- **对照本仓库**：obs 权限判定是 Go 内静态函数 `canControl`（role → action 矩阵）+ 前端 `/meta.permissions` 9 布尔；无 OpenFGA/元组/角色管理/按对象 selector/批量检查 API；SigNoz 是服务端关系式授权（role 指派、每 org、per-resource selector），与 obs 的“简化 RBAC”是量级差异（规格 §10 已约定不做对象级/外部关系库，保持记录即可）。

#### 25.15.6 SigNoz K8s 指标键

- `InfraMonitoringK8sV2/constants.ts:15-60+` 的 `INFRA_MONITORING_ATTR_KEYS` 使用 OTel semconv 风格键：host.name；k8s.cluster.name/uid；k8s.namespace.name；k8s.node.name/uid/allocatable_cpu/memory/condition_ready/…；k8s.pod.name/uid/cpu.usage/…；k8s.container.name/cpu_request/… 等（文件头 TODO 说希望后端 openapi 生成）；各实体 QuickFilters 用这些键配置（`InfraMonitoringK8s.tsx:23-32, 124-178`）。
- **对照本仓库**：obs 的 registry 使用 Prometheus exporter 指标名（node_cpu_seconds_total/container_cpu_usage_seconds_total/pg_stat_activity_count/mysql_global_status_* /redis_* /kafka_*，`server/internal/infra/components/registry.go:42-151`），不依赖 OTel semconv 键；与 SigNoz 的数据模型差异属于设计选择（obs 面向 Prometheus）。

#### 25.15.7 obs OpenAPI 路由对账 / `access.tsx` / 测试脚本核对

- **OpenAPI ↔ 路由（脚本对账）**：`server/internal/api/*.go` 的 `HandleFunc` 共 230 条；OpenAPI 共 168 paths/216 operations；限定 `/api/v1` 时 **handler 213 条 vs OpenAPI 213 条，双向差集都为 0**（python 对账）。未在 OpenAPI 的 14 条 handler 全部是非 `/api/v1`：`/`、`/api-reference(/')`、`/docs(/)/`、`/favicon.ico`、`/healthz`、`/debug/pprof/*`、`POST /v1/logs`、`POST /v1/metrics`（抓取/调试页/静态路由，属预期）；OpenAPI 独有 = 0。→ §9 可记入“`/api/v1` 契约完全对齐”。
- `scripts/test/api-contract.py`：只对 `/api/v1` 做双向差集（`:19-36`）；实测对所有 GET `/api/v1` 路径带 `from=1h` 发真实请求（路径参数取 spec example/default/enum，必填 query 同样取值，`:73-91`）；只对 `/api/v1/query`、`/api/v1/facets` 发只读 POST（`:92-104`，**写操作一律不碰**）；`accepted()` 允许 2xx 或 expected statuses / 400/401/403/404/409/422/503，遇到 0/500/501/502 视为失败（`:106-113`）；有失败时 exit 1。→ 门禁思路严谨，但不覆盖写路径与响应体字段。
- `src/pages/access.tsx`：`useHashTab` 两 tab（audit/keys）；加载时并行 `agentApi.audit('168h')`、`keys()`、`meta()`（`:30-43`）；审计表列 时间/操作者/角色/动作/对象/IP/详情，搜索匹配 user/action/target/ip（`:45, 117-125`）；空态说明 auth.mode=none 时按 local/admin 记录（`:113-115`）；keys tab：`agentApi.apiKeys()` 列表（prefix+sha256 前 16 位、created/last_used/status），新建后明文只显示一次并支持复制/“我已保存”，删除需确认（`:130-191`）；右侧“鉴权状态”卡片读 `keys.mode` 与 note（`:195-207`），“谁会写审计”是静态说明列表（`:208-216`，未从后端动作推导）→ 观察项 **O3**。
- `scripts/test/ui-metrics-dashboard-studio.mjs`：`waitFor(fn, timeoutMs)`（`:571-581`）在超时后 **return false，不 throw**；脚本中大量 `await waitFor(...)` 的返回值没有传给 `check(...)`（例如 `:197-198, 211-212, 216, 234-237, 246-252, 259-274, 420-427` 等），超时会被静默忽略；键盘用例 `:420-428` 发了真实的 ArrowRight/Ctrl+Z/Shift+Ctrl+Z 并由 `waitFor` 等 DOM 状态变化，但最终 `:428` `check('键盘方向键移动面板并支持 Undo/Redo', true)` 仍恒真。→ **D5 扩大**：不是一条假断言，而是“waitFor 静默失败 + check 未绑定实际结果”的测试基础设施问题；建议 waitFor 失败抛错（或检查其返回值）、每条 check 用实际读取值，键盘用例改为直接断言三处状态。

#### 25.15.8 第四轮新发现与修订

| 编号 | 内容 | 证据 | 处理 |
| --- | --- | --- | --- |
| D5 扩大 | `ui-metrics-dashboard-studio.mjs` 的 `waitFor` 超时返回 false 不抛错；多处 `await waitFor(...)` 结果被忽略；`:428` 仍是 `check(..., true)`，键盘/Undo/Redo 实际无有效断言 | `scripts/test/ui-metrics-dashboard-studio.mjs:571-581, 420-428, 197-274` | 更新 §21.1 D5 与 §23.3：waitFor 失败必须抛错/断言返回值；每条 check 用真实读取；y |
| D15（新） | 结构化保存错误：Grafana 后端版本冲突是 **412 + `status:"version-mismatch"`**（`pkg/services/dashboards/errors.go:20-24`），前端按 kind 给出重载/覆盖；obs 目前 409 + `{error, current_version}` 无 `code`（C14 DoD 应有明确选择：保留 409 补 `code` 或对齐 412+status） | 见 §25.15.1 | 并入 C14，不另设编号；§21 C14 补“与 Grafana 412+status 的差异”说明 |
| 确认 10 | `/api/v1` 路由与 OpenAPI 完全对齐：handler 213 / spec 213、双向差集为空；代码总路由 230、OpenAPI 168 paths/216 ops（差 14 条为非 API/调试/抓取路由） | §25.15.7 | 更新 §9/§19/§23 说明 |
| O3 | `access.tsx` 的“谁会写审计”是静态文案列表，未按后端实际审计动作推导 | `src/pages/access.tsx:208-216` | 观察项 P3 |
| 确认 11 | Grafana 后端 RBAC 已核对：Permission{Action,Scope}、scope `*` 仅尾部、EvalPermission 前缀匹配、basic/fixed/templated roles、`/api/access-control/*` 接口；对照 obs 静态 9-action 矩阵，差异符合规格“简化 RBAC”定位 | §25.15.1 | §10 备注已覆盖 |
| 确认 12 | SigNoz 后端 AuthZ 是 OpenFGA 关系式授权（Tuple/Relation/Object selector、角色 CRUD、BatchCheck/CheckTransactions、中间件 View/Edit/AdminAccess），前端 `authzCheck` 走后端批量接口；obs 无对应 | §25.15.5 | 记录，不列为 gap（规格 §10 不要求外部关系库） |
| 确认 13 | Grafana QueryCard 有错误展示/多选/复制/删除/隐藏/Ghost 卡；saving shared 有 overwrite 按钮与 NameAlreadyExistsError；obs SaveDrawer 无 overwrite 与重名错误 UI | §25.15.3 | 并入 C14（保存错误恢复路径）与 C7 说明 |

#### 25.15.9 第四轮后仍未读（第五轮候选）

- Grafana：`DashboardScene.tsx` 1550-2766 仅按方法名/局部段核对，未逐函数读（library panel、loadView、enrichDataRequest、getPageNav、snapshot）；`QueryEditor/Body/*` 与 `Sidebar/Cards/{CardTitle,SidebarCard,GhostSidebarCard,TransformationCard}`；`QueryEditorContext`/`useQueryEditorUIState`；`saving/useParkSaveFormDraft.ts`/`shared.tsx` 其余；`manage-dashboards` 页面（导入 UI/模板/公共仪表盘）；Grafana 后端 `pkg/services/accesscontrol` 的 DB seed/legacy 兼容实现只读接口与角色/评估器部分；`pkg/services/dashboards/service` 保存路径未全读。
- SigNoz：`Inspect/GraphPopover/TableView` 全文只读关键行；`SavedViewsHeader/SavedViewsListRow/RowMenu` 细节；`lib/authz` 的 batching/devtools 未逐行；`pkg/authz/openfgaauthz` 实现与 openfgaschema（模型/关系定义）未读；`ee/authz` 未读；`InfraMonitoringK8sV2` 仅读 Pods + constants，其余 9 实体未读；`pkg/modules/*` 各业务 handler 的 AuthZ 接入未抽查。
- obs：`components/infra` 全部文件已读；`scripts/test` 其余脚本（api-ui-consumer.py、dialect-check.py、doris-dual-run.py、e2e-llm 等）未逐行；`api/openapi.yaml` 与 handler 的 **请求/响应 schema 字段** 一致性未逐项对账（只对账了 method+path）；前端 `openapi` 消费类型未核对。


### 25.16 第五轮补读（2026-12-22，批次 32–38）

> 本轮补读 §25.15.9 候选：SigNoz OpenFGA AuthZ 实现/模型/角色存储与 SAVED VIEWS header/行操作、authz 前端常量；Grafana 后端保存校验与 per-object 权限、`manage-dashboards` 页面清单、`QueryEditor/Body/*` 与 `Sidebar/Cards/*`、`DashboardScene` 1990-2260（面板样式复制/粘贴、`changePanelPlugin`、`loadView` 视图取消机制）、`pkg/services/accesscontrol` 的 legacy 表达式/种子/影子兼容层；obs `scripts/test/api-ui-consumer.py`、`scripts/check.sh`、`scripts/run-all.sh`，以及 OpenAPI 响应 schema 字段级抽查。

#### 25.16.1 SigNoz OpenFGA AuthZ 实现、模型与角色存储

- **模型** `pkg/authz/openfgaschema/base.fga`（15 行）：只定义 4 个 type——`user`、`serviceaccount`、`role`（`assignee: [user, serviceaccount]`）、`organization`（create/read/update/delete 都要求 `[role#assignee]`）。（`schema.go` 通过 `//go:embed base.fga` 提供给 OpenFGA 语言转换器。）
- **Provider** `pkg/authz/openfgaauthz/provider.go`：`BatchCheck`/`CheckWithTupleCreation`/`CheckWithTupleCreationWithoutClaims` 直接委托 `server`；`Write`/`ReadTuples`/`ListObjects` 委托 server；`Grant` 生成 `role:<name>` 的 assignee tuple 并 `Write`（`:111-125`）；`ModifyGrant` = Revoke+Grant（`:127-139`）；**`Create/Update/Delete` 角色在 OpenFGA provider 返回 `ErrCodeRoleUnsupported`（"not implemented"，`:180-190`）**——角色元数据/CRUD 由 `pkg/authz/authzstore/sqlauthzstore/store.go` 的 SQL 存储实现（`Create` `:21`、`Update` `:127` 等），即“SQL 存角色定义与 transaction groups + OpenFGA 存角色指派 tuple”的混合模型。
- **CheckTransactions 预解析**（`:192-212`）：调用 `NewTuplesFromTransactionsWithManagedRoles`（`pkg/types/authtypes/tuple.go:175-217`）：role assignee 类型事务直接生成 OpenFGA tuple 并 `BatchCheck`；其余事务按 `managedRolesByTransaction[txn.TransactionKey()]` 找到管理角色则生成 role assignee tuple（correlationID → txn 映射），找不到则标记 `preResolved[txnID]=false`；最后 `NewTransactionWithAuthorizationFromBatchResults` 合并批次结果与预解析/角色关联结果。
- **HTTP 层**：`pkg/authz/signozauthzapi/handler.go:158-185` 的 `Check` 绑定 `[]*authtypes.Transaction`，以 `user:<userID>` 为 subject（`authtypes.NewSubject(coretypes.NewResourceUser(), claims.UserID, orgID, nil)`）调 `CheckTransactions`，返回 `GettableTransaction`；即前端 `authzCheck` 的批量授权接口。中间件 `pkg/http/middleware/authz.go` 的 View/Edit/AdminAccess（见 §25.15.5）用 `CheckWithTupleCreation(..., resource=role, selectors=role名)` 做角色指派校验。
- **业务接入样例**：`pkg/modules/dashboard/impldashboard/v2_handler.go:277` 直接调 `handler.authz.CheckWithTupleCreation(...)`；`handler.go:22-26` 把 `authz.AuthZ` 注入 handler。
- **前端常量** `lib/authz/hooks/useAuthZ/constants.ts`：`SINGLE_FLIGHT_WAIT_TIME_MS = 50`、`AUTHZ_CACHE_TIME = 20_000`、`AUTHZ_MAX_CHECKS_PER_REQUEST = 50`（注释：OpenFGA 默认 max_checks_per_batch_check，超过会使整个 batch 失败）。
- **对照本仓库**：obs 无 OpenFGA/SQL 角色表/批量 check 接口；权限判定在 `canControl` 内静态完成；SigNoz 的模型是“角色（事务组）+ OpenFGA 指派 + per-transaction 批量判定”，量级远高于规格 §10 的简化 RBAC；维持“不照搬”的结论。

#### 25.16.2 Grafana 后端保存校验与 per-object 权限

- `pkg/services/dashboards/service/dashboard_service.go`：
  - `ValidateDashboardBeforeSave`（`:820-877`）：同时按 ID/UID 查已有 dashboard，若两个不同记录对应同一 UID → `ErrDashboardWithSameUIDExists`（400，`:841-843`）；folder/dashboard 类型不一致 → `ErrDashboardTypeMismatch`（`:853-856`）；FolderUID 变化 → `isParentFolderChanged=true`；**版本不一致且未传 overwrite → `ErrDashboardVersionMismatch`（412 + status version-mismatch，见 §25.15.1）**，overwrite=true 则把版本设为当前版本继续（`:862-869`）；plugin dashboard 无 overwrite → `UpdatePluginDashboardError`（`:871-874`）。
  - `canSaveDashboard`（`:879-888`）：用 `EvalPermission(dashboards:write, dashboards:uid:<uid>)`（folder 用 folders:write scope）做 **per-object** 权限判定——对照 obs 的 `canControl` 仅按角色无对象级 scope。
  - save 主流程 `:688-768` 还做 folder 校验（RootFolderName 禁止、folder 查询失败/已删校验）、provisioned dashboard 校验等。
- `pkg/services/dashboards/errors.go` 的错误码集合（404/400/412/403 + status 字符串）见 §25.15.1；obs 目前只有 409 `{error,current_version}` 与 403/400 文本，C14 已记录差异。
- `manage-dashboards` 页面清单：`DashboardImportPage.tsx`、`SnapshotListPage.tsx`、`PublicDashboardListPage.tsx`、`components/SnapshotListTable.tsx` 等、`services/ValidationSrv.ts`。→ 截图/public dashboard/playlist 是 Grafana 自己的功能，本规格 §17 明确不做；obs 只有 `/platform/dashboards` 的导入 modal，符合范围。

#### 25.16.3 Grafana QueryEditor Body/DetailsSidebar 与 Sidebar Cards

- `QueryEditor/Body/QueryEditorBody.tsx:9-26`：正文外层包 **`QueryOptionsOverlay`**（Query Options 的浮层/侧栏容器）；目录还有 `QueryEditorDetailsSidebar.tsx`、`ExpressionTypePicker.tsx`、`TransformationTypePicker.tsx`、`SqlExpressionsCTA.tsx`、`useTransformationSearchAndFilter.ts`。→ 证实规格 §7.7 “点 Query Options 任一项打开详情侧栏”在 Grafana 13.4 对应 `QueryEditorDetailsSidebar` + `QueryOptionsOverlay`；obs 的常驻输入条无此侧栏（C7 确认）。
- `Body/OptionField.tsx:21-60`：每个 Query Option 字段 = info tooltip + label + Input（onBlur 提交、autoFocus 当 `focusedField === field`、disabled 时只读）+ hint（`= 值`）；配置居中在 `QUERY_OPTION_FIELD_CONFIG`（`constants.ts`）。
- `Sidebar/Cards/TransformationCard.tsx:12-54`：变换卡以 `transformConfig.disabled` 作为 hidden 态、`toggleTransformationDisabled` 切换、多选/删除、`insertAfter` ghost 卡；`QueryCard.tsx` 见 §25.15.3。
- `Sidebar/Cards/SidebarCard.tsx`：多选模式 checkbox（`inert={!multiSelectMode}` `:151-153`）、`item.error` 显示 exclamation 图标（`:190`）、删除/复制/隐藏动作按钮（`:187-202`）、卡片后 `AddCardButton`（`:215`）、拖拽容器不是 `<button>` 以免 @hello-pangea/dnd 无法起拖（`:177`）；`QueriesAndTransformationsView` 使用 `@hello-pangea/dnd` 的 `DraggableList`。
- **对照本仓库**：obs `PanelEditor.tsx` 已有 QueryCard 的折叠/hide/disabled/copy/delete，但无详情侧栏、无拖拽排序、无多选批量、无选项 onBlur 字段组件、无 transformation disabled 切换与 Ghost/AddCard 交互（C7 已覆盖）。

#### 25.16.4 Grafana `DashboardScene` 1990-2260 补读

- 面板样式复制/粘贴：`copyPanelStyles`（`:1987-2002`）把 `{panelType, styles}` 写入 localStorage `LS_STYLES_COPY_KEY`（`DashboardScene.extractPanelStyles` 提取 options/fieldConfig defaults+overrides）；`hasPanelStylesToPaste`（`:2005-2022`）校验 panelType 相同与 styles 形状；`pastePanelStyles`（`:2025-2077`）仅同 pluginId 可粘贴，合并 defaults/custom 与 options（不覆盖整个 fieldConfig），失败发 alert-error。
- `removePanel`（`:2079-2081`）委托 `getLayoutManagerFor(panel).removePanel`；`updatePanelTitle`（`:2083-2085`）同时更新 title 与 hoverHeader；`changePanelPlugin`（`:2087-2135`）清除旧 custom fieldConfig（保留 overrides）、应用新 options/fieldConfig、根据 pluginMeta `skipDataQuery` 移除或新建 `SceneDataTransformer(SceneQueryRunner)`（含默认 datasource 与 `createDefaultQuery` 或 `getEmptyQueryRunnerState`）。
- `loadView`（`:2173-2245`）：用 `AbortController` 管理视图请求；先 `cancelPendingViews()`；订阅 state 变化，`dashboardViewChanged` 时 abort；订阅 location 变化，仅当 **pathname 或 `orgId/editPanel/viewPanel/editview/inspect/shareView` 变化**时 abort（**时间范围与变量 URL 更新不会取消视图请求**，`:2196-2198` 注释）；`editPanel` 切换时先 `_urlSync.updateFromUrl({editPanel:...})` 再 abort（`:2205-2215`）；清理完成后才 `setState({[view.key]: value})`。→ 对应规格 §7.5 的 “editPanel 持有/互斥、viewPanel/editPanel 切换、time/variable 更新不误杀”的上游实现；obs 用 `useBlocker` + URL 清理 + `patchParam` 简化实现，没有 “view request 取消/保留”概念（规格未要求请求级 view）。
- `showModal/closeModal`（`:2247-2255`）：都先 `cancelPendingViews()`，再设/清 `overlay`。
- 其余：`getSnapshotUrl`（快照 URL）、`getTrackingInformation`、`getPageNav`、`enrichDataRequest` 等属于 Grafana 私有/快照/嵌入能力，规格 §17 不做 snapshot/public/embed。

#### 25.16.5 Grafana `pkg/services/accesscontrol` legacy/seed 兼容层

- `acimpl/` 下含 `basic_role_db_seed.go`（基础角色 DB seed）、`legacy_check_request.go`/`legacy_check_semantics`/`legacy_check_shadow*`、`legacy_user_permissions*`、`managed_permission_cache_test` 等——说明前端 `contextSrv.hasPermission` 走的后端 legacy 权限检查与 RBAC 新模型之间存在 shadow/recheck 兼容层。
- `legacy_expression.go:11-27`：把 Evaluator 树转为 `LegacyExpression` RPC（供 LegacyCheck），并限制深度 32 / 节点 1024 / scope 4096 / action 256 防止环状/共享 evaluator 树爆炸；`pkg/services/accesscontrol/seeding/seeder.go`、`database/seeder.go` 负责固定角色与 basic role 权限 seed。
- 对照 obs：无 legacy/shadow 权限层（只有一套 `canControl`），无外部 RPC 兼容；属 Grafana 自身历史演进，非本平台需要。

#### 25.16.6 SigNoz SavedViewsHeader / ListRow / 前端 AuthZ 常量补读

- `SavedViewsHeader.tsx:35-200`：`useActiveSavedView(source)` 返回 `view/isLoading/isError/isReadDenied/errorMessage/hasUnsavedChanges`；`useSavedViewActions` 提供 `revertView/clearView/createView/updateView`；名称在 `isReadDenied`/`isError` 时分别显示 `SAVED_VIEW_FORBIDDEN_NAME`/`SAVED_VIEW_LOAD_FAILED_NAME`（`:91-96`），默认 `MY_VIEW_NAME`；dirty 时显示小圆点（`:102-113`）；按钮权限：`SavedViewListPermission` 控“All views”（`:60-64, 125-133`）、`SavedViewCreatePermission` 控新建（`:153-162`）、`AuthZTooltip checks=[buildSavedViewReadPermission(viewKey)]` 包名称（`:143-147`）；`Clear view`（Undo2，`:164-171`）、dirty 时显示 `SaveChangesMenu`（Save as new / Update）与 Discard（`:172-185`）；`canToggleViews = isViewsOpen || (canListViews && !isDirty && !isReadDenied)`（`:99-100`）。
- `SavedViewsListRow.tsx`：行 hover 进入/离开接 `useSavedViewHoverCard` 的 `onRowEnter/onRowLeave`（`:25-27`），内嵌 `SavedViewsRowLink`（`view/isActive/onSelect`）与清理按钮（`:29-35`）。
- 前端 AuthZ 常量见 §25.16.1（`AUTHZ_CACHE_TIME=20_000`、`AUTHZ_MAX_CHECKS_PER_REQUEST=50`、`SINGLE_FLIGHT_WAIT_TIME_MS=50`）。
- 对照 obs：obs 无“未保存偏离”标题头（只在 SavedViewsPanel 卡片显示“当前查询已偏离此视图”）、无 header 新建/清除/另存为菜单/丢弃、无按权限的 UI gating 细分（只有 `can` 权限布尔 + tooltip）。

#### 25.16.7 obs 测试脚本与 OpenAPI 字段级抽查

- `scripts/test/api-ui-consumer.py`（已读 1-80+）：以“前端开发者视角”检查 A–J 十类：JSON 可解析/无 5xx/错误体为中文（`has_cn`）；列表数组非 null 且有稳定 id；耗时/成本/token 为 number 且非 NaN（`is_num` 排除 bool）；加过滤后 total 单调不增且 limit 生效（`:65-69`）；offset 翻页不重复；详情字段够画（trace→spans[]、span→span_id/name/start_ms/duration_ms/kind/service，`:71-80`）；日志 rows+next_cursor 且上下文含锚点；指标目录/label 取值为数组；非法参数 400+中文；series 分桶之和=scalar。→ 与 `api-contract.py` 互补（后者查“路由/可访问”，前者查“字段够画/口径”）。
- `scripts/check.sh`：分层入口 `--fast`（L0 静态门+数据口径约 1 分钟）、`--changed`（按 git 改动选套件）、`--full`（13 分钟，委托 `run-all.sh`）；L0 依次 `npx tsc --noEmit`、`go build ./server/...`、`go test ./server/...`（部分输出截断/过滤），且 `export PATH=$PATH:/home/admin/.local/go/bin`（Linux 路径，macOS 无 Go 时需自行调整）。
- `scripts/run-all.sh`：`--fresh` 调 `fresh_reset`；按套件 `timeout 900s`（`ui-contrast` 等慢套件单独放宽）；每个套件后 `reap` 杀 playwright-mcp/chromium（注释：单个 Chromium 可达 ~1.1GB，21 套不杀会 OOM）；Playwright MCP 自身偶发崩溃（exit 13 `unsettled top-level await`）时回收后重跑一次；把 `^FAIL|^ERROR |失败: [` 都计入失败；**每个套件前重启主 obs 实例**（注释：3.5GB 机器长跑 RSS 涨到 ~1.5GB 被内核 OOM，GOMEMLIMIT 只约束 Go heap，说明有 off-heap 增长；RSS>700MB 先抓 `/debug/pprof/heap`、goroutine、`/metrics` 到 `/tmp/obs-mem` 再重启）。先跑 `gt-check.py`。→ 记录为测试/运行环境事实 **O4**（性能/内存已知问题，见 `docs/product/known-issues.md`）。
- **OpenAPI 响应 schema 字段级抽查（第四/五轮）**：抽查 8 个端点，响应 schema 字段与 Go 响应结构/JSON 键一致：`GET /metrics/catalog`（capabilities/limit/metrics/offset/source/total/truncated = `metricsCatalogResponse`）；`GET /metrics/{name}/metadata`（effective/help/labels/name/overlay/source/type/unit）；`POST /metrics/inspect`（query/result/stepMs）；`POST /platform/dashboards/import`（200 `ImportPreview{conflict,dry_run,existing_version,report}`、201 `ImportResult{dashboard,links,overwritten,report}`、报告 `ImportReport{applied,blocked,components,title,uid,warnings}`）；`GET /platform/dashboards/{uid}`（dashboard/links/starred）；`POST /platform/dashboards/query`（results/tookMs）；`GET /saved-views`（items/limit/offset/total）；`GET /saved-views/{id}`（view；`SavedView` 字段与 Go 模型一致）；`GET /platform/dashboards/{uid}/versions`（items/total/limit/offset）。**说明**：这是 schema 字段名级抽查，不是全量 216 operation 的逐字段/类型校验；`api-contract.py` 也不校验响应体字段（只查状态可达性）。

#### 25.16.8 第五轮新发现与观察项

| 编号 | 内容 | 证据 | 处理 |
| --- | --- | --- | --- |
| O4 | 运行/测试环境已知问题：主 obs 长跑 RSS 可到 ~1.5GB 触发 OOM（GOMEMLIMIT 只约束 Go heap，存在 off-heap 增长），`run-all.sh` 每套件前重启实例并在 RSS>700MB 抓 pprof；Chromium 进程不回收可 OOM | `scripts/run-all.sh` 注释与 `reap()/restart_main()` 实现 | 已记入 §25.16.7 / §23 备注；不改代码 |
| O5 | `check.sh` 写死 Linux Go 路径 `/home/admin/.local/go/bin`；macOS 上 L0 的 `go build/go test` 需手动 export PATH（与本机“无 Go”限制一致） | `scripts/check.sh` 顶部 `export PATH=...` | 记录环境差异 |
| 确认 14 | SigNoz OpenFGA 仅定义 user/serviceaccount/role/organization；角色 CRUD 走 SQL authzstore（OpenFGA provider 的 Create/Update/Delete 返回 not implemented）；CheckTransactions 预解析 managed roles 后 BatchCheck | §25.16.1 | §22/§25 记录；非 gap |
| 确认 15 | Grafana 后端 `ValidateDashboardBeforeSave`：版本冲突 412（overwrite 可强制）、同 UID 400、类型不一致 400、plugin dashboard 需 overwrite；`canSaveDashboard` 用 `dashboards:uid:<uid>` per-object scope | §25.16.2 | C14/§10 对照证据 |
| 确认 16 | Grafana QueryEditor 有 `QueryOptionsOverlay` + `QueryEditorDetailsSidebar`，证实“Query Options 详情侧栏”是上游行为；SidebarCard 有 error 图标/多选 inert/拖拽 handle 约束 | §25.16.3 | 支撑 C7 |
| 确认 17 | Grafana `DashboardScene.loadView` 只在 pathname 或 orgId/editPanel/viewPanel/editview/inspect/shareView 变化时 abort，不因时间/变量更新取消；`editPanel` 切换先 updateFromUrl 再 abort | `DashboardScene.tsx:2173-2245` | §7.5 证据补充 |
| 确认 18 | obs api-ui-consumer.py 检查 A–J 十类（含 series 分桶和=scalar、错误体中文、分页不重复）；OpenAPI 抽查 8 端点字段一致 | §25.16.7 | 更新 §23 覆盖描述 |
| 待补 | OpenAPI 只做了字段名抽查（8 个端点）；未做全量 216 operation 的请求/响应字段与类型比对；写路径（POST/PUT/DELETE/PATCH）不由 api-contract/api-ui-consumer 覆盖 | §25.16.7 | 第六轮候选 |

#### 25.16.9 第五轮后仍未读（第六轮候选）

- Grafana：`DashboardScene.tsx` 中 `loadView`/`getPageNav`/`getSnapshotUrl`/`enrichDataRequest`/`getTrackingInformation`/library panel 细节之外的其余段（如 1-340 导入/类型、385-570、630-776、1199-1550 的 composer/pending/undo 细节）未逐行；`QueryEditor/StackedEditor/*`、`QueryEditorContext`/`useQueryEditorUIState`/`QueryOptionsOverlay.tsx`/`QueryEditorDetailsSidebar.tsx` 未读；`manage-dashboards/DashboardImportPage.tsx` 导入 UI 流程未读；`pkg/services/accesscontrol/database/seeder.go` 与 `acimpl/basic_role_db_seed.go` 只确认存在；`pkg/api` 其它 dashboard 端点实现未全读；Grafana 后端 RBAC 的 legacy/shadow 实现只读 legacy_expression.go。
- SigNoz：`pkg/authz/authzstore/sqlauthzstore/store.go` 全文未逐行（只读函数名与 Create/Update 行号）；`openfgaserver`/`openfgaschema` 转换细节、`ee/authz` 未读；`pkg/modules/*` 其余 handler 的 authz 接入未抽查（只看了 dashboard v2_handler 一处）；其余 9 个 K8s 实体的 table.config/entity.config 未读；`lib/authz/devtools` 未读。
- obs：OpenAPI 全量 216 operation 的字段/类型校核未做；`scripts/test` 其余脚本（dialect-check.py、doris-dual-run.py、e2e-llm.py/e2e-llm.sh、gt-dataset.py/gt-check.py、ui-*.mjs 全量）未逐行；`api/openapi.yaml` 的 requestBody 字段与前端调用参数一致性未抽查；前端 openapi 类型生成/消费链未核对。


### 25.17 第六轮补读（2026-12-22，批次 39–45）

> 本轮补读 §25.16.9 候选：Grafana `QueryOptionsOverlay`/`QueryEditorDetailsSidebar`/`StackedEditor`、`manage-dashboards` 导入入口、`basic_role_db_seed`/`database/seeder.go`；SigNoz `sqlauthzstore/store.go`、`openfgaserver`/`ee/authz`、其余 K8s 实体列配置、`lib/authz/devtools`；obs `docs/ops/testing.md`、`scripts/README.md`、`dialect-check.py`/`doris-dual-run.py`/`e2e-llm.sh`/`gt-dataset.py`/`gt-check.py` 头部与 OpenAPI 全量结构 lint + 请求 schema 抽查。

#### 25.17.1 Grafana QueryOptionsOverlay / DetailsSidebar / StackedEditor（补 C7 证据）

- `QueryOptionsOverlay.tsx:17-42`：`QueryEditorBody` 的外层容器；`isQueryOptionsOpen` 时主内容 `inert` + CSS `filter: blur(10px)`（`:25, :69-71`），左侧滑入 `QueryEditorDetailsSidebar`（`CSSTransition`，宽 `CONTENT_SIDE_BAR.width=500`、`sidebarTransitionMs=150`，`:32, :77`）；即 Query Options 是**覆盖式左滑侧栏**，不是常驻输入条。
- `QueryEditorDetailsSidebar.tsx:26-110`：字段 `maxDataPoints/minInterval/relativeTime/timeShift/cacheTimeout/hideTimeOverride`；`handleBlur` 对 number 字段 `parseInt`、0/NaN→null（`:56-66`），对 `relativeTime/timeShift/minInterval` 用 `rangeUtil.isValidTimeSpan` 校验，空串转 null（`:22-24, :70-90`）；`cacheTimeout`/`cacheCachingTTL` 与 datasource 能力相关（`:40-41`）；`hideTimeOverride` 仅当 timeRange 有 from/shift 时显示（`:42`）；关闭侧栏时先把侧栏内 activeElement blur 触发提交再 close（`:44-50`）。
- `StackedEditor/StackedEditorRenderer.tsx:25-90`：items = queries + transformations（各自带类型/id）；顶部 `DatasourceErrorAlert`；内包 `QueryOptionsOverlay`；`useStackedItemScroll` 让选中卡片钉在顶部并随滚动同步选中（`:47-56`）；每项后插入 `StackedAddBar`；另有 `SingleItemRenderer` 对应 compact 模式（`QueryEditorContent` 按 `stackedMode.enabled` 切换，§25.14.2）。
- **对照本仓库**：C7 的差距进一步坐实——obs `PanelEditor` 的 Query Options 是常驻输入（`PanelEditor.tsx:256-290`），无 overlay/详情侧栏、无 onBlur 校验模型、无 stacked/compact 真实两套渲染、无 `DatasourceErrorAlert`、无选中卡片滚动同步。

#### 25.17.2 Grafana `manage-dashboards` 与访问控制 seeder

- `DashboardImportPage.tsx` 仅 12 行，委托 `import/components/DashboardImportK8s`（Grafana 13.4 已把导入 UI 迁到 k8s 客户端页面）；同级还有 `SnapshotListPage.tsx`、`PublicDashboardListPage.tsx`、`components/SnapshotListTable*.tsx`、`services/ValidationSrv.ts`。→ snapshot/public dashboard 属 Grafana 自有能力，本规格 §17 明确不做；obs 的 `/platform/dashboards` + `DashboardImportModal`（dry-run 预览/冲突策略/report）已覆盖规格所需。
- `acimpl/basic_role_db_seed.go`（52 行）：`refreshBasicRolePermissionsInDB` 把 in-memory 注册表展开成 `SeedPermission{BuiltInRole, Action, Scope}` 集合，交给 `seeder.SetDesiredPermissions` + `Seed`；用 `serverlock`（lock 名 `oss-ac-basic-role-seeder`、超时 2 分钟、重试 100ms~1s）避免多实例并发 seed；无 sql/seeder 时 no-op。
- `database/seeder.go`（638 行）：`RoleStore.LoadRoles` 只加载 `org_id=GlobalOrgID` 且 `name LIKE 'fixed:%' OR 'plugins:%'` 的 fixed/plugin 角色，按 role 读取 permissions；常量 `basicRolePermBatchSize=500` 批量写；即 Grafana 的 RBAC 角色/权限最终落 DB，由内存注册表 + seeder 同步。（前端 `contextSrv` 的 legacy 检查经 `acimpl/legacy_*` shadow/recheck 兼容层，见 §25.16.5。）

#### 25.17.3 SigNoz `sqlauthzstore` / `openfgaserver` / `ee/authz` / K8s 实体 / devtools

- `pkg/authz/authzstore/sqlauthzstore/store.go`（163 行）：`Create`（xorm `Model(role)`，同名冲突 `errors.CodeAlreadyExists`）、`Get`（by id）、`GetByOrgIDAndName`、`List`、`ListByOrgIDAndNames`（数量不一致报 `ErrCodeRoleNotFound`）、`ListByOrgIDAndIDs`、`Update`（by org+id，`WrapNotFoundErrf` 报错文案误用 `CodeAlreadyExists`）、`Delete`、`RunInTx`（`sqlstore.RunInTxWithContext` 包装）。→ 角色元数据/transaction groups 在 SQL；OpenFGA provider 只存/查角色指派 tuple（已核对，§25.16.1）。
- `pkg/authz/openfgaserver/` 含 `server.go`/`logger.go`/`sqlstore.go`（OpenFGA server 启动与 SQL store）；`ee/authz` 有同名 `openfgaschema/base.fga`、`openfgaschema/schema.go`、`openfgaauthz/provider.go`、`openfgaserver/{server,sqlstore}.go` —— **企业版扩展入口**（OSS 与 EE 分层）。
- 业务接入：`pkg/modules` 下直接调 `authz.CheckWithTupleCreation/BatchCheck` 的只有 `pkg/modules/dashboard/impldashboard/v2_handler.go:277` 一处（grep 结果）；其余模块通过中间件或模块内 service 间接做。中间件 `ViewAccess/EditAccess/AdminAccess` 在 `pkg/http/middleware/authz.go:39-144`（§25.15.5 已核对），由路由组合使用。
- 其余 K8s 实体（每个目录含 `constants.ts`/`entity.config.ts`/`table.config.tsx`，部分另有 `utils.ts`/`metrics.ts`）：列数 Clusters 7、Nodes 8、Namespaces 5、Deployments 12、DaemonSets 14、StatefulSets 12、Jobs 14、Pods 14、Containers 18、Volumes 8；`Pods/entity.config.ts:22-50` 调 generated `listPods`，参数 `filter{expression, filterByPodStatus}/groupBy[{name}]/offset/limit(默认10)/start/end/orderBy`，与 `K8sBaseList/K8sBaseDetails` 绑定。→ SigNoz 的 K8s 实体面（10 类、列 5–18 列、per-entity QuickFilters/详情 tabs）远超本规格 §8 的 6 组件固定入口，属有意收窄。
- `lib/authz/devtools/`：`AuthZDevFloatingIndicator/`、`AuthZDevModal/`、`types.ts`、`useAuthZDevStore.ts`、`useAuthZQueryInvalidation.ts` —— 开发模式下的权限覆盖（Granted/Denied/Error/Delay，§25.14.7 已见）与 query invalidation 调试面板；生产构建通过 `IS_DEV` 动态 import 隔离（`useAuthZ.tsx:28-37`）。

#### 25.17.4 obs 测试策略文档与剩余脚本

- `docs/ops/testing.md`：三层入口 `./scripts/check.sh` —— L0 `--fast`（tsc/go build/go test/gt-check 46 条手算断言，约 1 分钟）；L1 `--changed [--fresh]`（按 git diff 映射表选 UI 套件，1–3 分钟）；L2 `--full --fresh`（17 个 UI 套件 + gt-check，约 13 分钟）。L1 映射表覆盖公共层/链路/APM/日志/Copilot/评估/拓扑/数据源/存储/后端 store/query/ingest/eval/api。数据时效：默认保留 3h，超 2h 或“数据为 0/条数对不上”先 `--fresh`，禁止改断言；失败只归三类（代码/测试/数据）；真模型套件（ui-copilot*/ui-ai-model）失败先重跑区分模型抖动；本地 git hooks：pre-commit/pre-push 硬门（按暂存/分支改动跑 tsc/go build/go test，纯文档/脚本提交自动跳过）、commit-msg 软提醒；磁盘：`go-build` 缓存可涨到十几 G、`server/web/ui/assets` 会被 `go:embed` 打进二进制，已做 `rebuild.sh` 清 assets 与剩余空间<4G 时 `go clean -cache`。→ 与 `scripts/check.sh`/`run-all.sh` 实现一致。
- `scripts/README.md`：根目录只放入口脚本（rebuild/check/run-all/pwlib/_fresh/dev-env/docker-build/install-hooks/hooks）；`test/` 放可重复回归（ui-*.mjs 30+、gt-check、namespace-check、api-*、doris-*、e2e-llm）；`demo/` 造数；`mock/` 本地 mock 源；新套件统一 `import { start } from '../pwlib.mjs'`。
- `dialect-check.py`（头注）：三方言属性补全验证（Phoenix retriever/embedding/reranker、Langfuse observation.model.name/usage_details/trace.tags/completion_start_time、OTel 旧 gen_ai.prompt/completion/cache_creation_input_tokens/max_tokens/temperature/top_p/response.id、Phoenix token_count.total/invocation_parameters/prompt_template/retrieval.documents/embedding.model_name/tool.parameters/mime_type；并验证 Langfuse cost_details 不被采纳）；用随机 trace id + 随机 service 后缀，可重复、不依赖残留、不清库。
- `doris-dual-run.py`：同一 fixture（20 链路/60 span/5 会话）灌 SQLite 与 Doris 两实例，等 fixture 可查且评估 worker 出分后，对 **12 条核心查询**逐字段比对，差值为 0；忽略元数据 `next_cursor/has_more/limit/offset`、`ingested_ms`、根上 `from_ms/to_ms`；列表按 `IDENTITY_KEYS` 稳定 key 对齐；先打印两边链路总量判断是否存量数据差异。
- `e2e-llm.sh`：`go build -o bin/obs` → 清端口 → 临时目录干净实例（`OBS_SQLITE_PATH=$DIR/obs.db`，端口 18790/14330/14331）→ 等 `/healthz` → `timeout 300 python3 scripts/e2e-llm.py` → trap 清理；`KEEP=1` 保留现场；PATH 同样写死 Linux Go 路径。
- `gt-dataset.py` / `gt-check.py`：确定性数据集 20 链路/60 span（每条 agent+llm+tool）、服务 llm-bot 12 / search-bot 8、模型 gpt-4o 8 / qwen-max 7 / claude-3-5-sonnet 5、每 llm span 100+50 tokens 合计 3000、耗时 1000+i*100（最近秩 p95=2800）、错误链路 3（i∈{3,9,15}，错误率 15%）、5 会话每 4 轮；`gt-check.py` 直接对 `/api/v1/overview` 等断言 20/60/5/3000 等手算值（`docs/ops/testing.md` 写 46 条断言，测试脚本头注与 `scripts/check.sh` 里称 `gt-check`）。

#### 25.17.5 obs OpenAPI 全量结构 lint 与请求 schema 抽查

- **结构 lint（脚本）**：`openapi: 3.1.0`；168 paths / 216 operations，**0 个缺 summary、0 个缺 responses、路径参数全部声明**；73 个 operation 带 requestBody；35 个 `$ref` 全部可解析（`components.responses.NotFound` 存在；`BreakdownRows/properties/rows/items` 为 3.1 合法 JSON-Pointer 引用共 3 处，非悬空）。→ 结构层无缺陷。
- **请求 schema 抽查**：
  - `POST /api/v1/query`：请求 schema 为 signal/from/to/requestId/targets/scopedVars/interval/intervalMs/maxDataPoints + 旧字段 `filter/groupBy/aggregations/having/step/metrics/limit/offset/order/dir/requestType` 的**合并定义**；运行时 `signal=metrics` 只接受 targets，带旧字段会 400（`api/query.go:116-122`）。→ 合同未按 signal 拆分/未在描述里写明限制（观察 **O7**）。
  - `POST /api/v1/platform/dashboards/query`：`from/to/vars/panels`，与 `dashboardsApi.ts:287-293` 前端调用一致。
  - `POST /api/v1/platform/dashboards`：`title/description/tags/doc`，与 `dashboardsApi.ts:173-177` 一致；`PUT /{uid}`：`dashboard/version/message`，与 `dashboardsApi.ts:185-193` 一致。
  - `POST /api/v1/metrics/inspect`：`from/target/to`，与 `metricPromApi.ts:231-235` 一致；`POST /api/v1/platform/dashboards/import` 为 `oneOf[DashboardDoc, DashboardImportEnvelope]` + example（§25.16.7 已核 200/201 响应）。
  - `POST /api/v1/saved-views`：请求 schema 直接复用响应 `SavedView`（`id/created_by/created_ms/starred/updated_*/version/...` 都出现在请求体 schema，handler 会清空 created_by/updated_by 且 store 在 id 为空时生成、version 固定 1）。→ 合同偏松（观察 **O6**，可拆独立 Request schema）。

#### 25.17.6 第六轮新发现与确认

| 编号 | 内容 | 证据 | 处理 |
| --- | --- | --- | --- |
| O6 | `POST /api/v1/saved-views` 请求 schema 复用响应 `SavedView`，包含服务端管理的 `id/created_by/updated_by/created_ms/updated_ms/starred` 字段（实现会忽略/覆盖） | `api/openapi.yaml` saved-views POST requestBody + `control/saved_views.go:51-86` | P3 合同卫生，可拆独立 SavedViewRequest |
| O7 | `POST /api/v1/query` 请求 schema 是 logs/traces/metrics 合并定义，含旧 filter/agg/group/step/requestType；实现上 metrics 分支 400 拒绝这些字段，schema/描述未写明 | `api/openapi.yaml` `/api/v1/query` requestBody；`api/query.go:116-122` | P3 合同澄清，可加 per-signal 描述或拆 oneOf |
| 确认 19 | OpenAPI 3.1 结构 lint 通过：216 ops 全有 summary/responses，路径参数无缺，35 个组件引用全部可解析（3 个 JSON-Pointer 引用合规） | §25.17.5 | §9 可记录 |
| 确认 20 | Grafana Query Options 为覆盖式左滑侧栏（内容 inert+blur，`CONTENT_SIDE_BAR.width=500`，`onBlur` 提交 + `rangeUtil.isValidTimeSpan` 校验 + 关闭前先 blur 活跃输入）；Stacked Editor 有选中卡片钉顶/滚动同步 + `DatasourceErrorAlert` + 每项 `StackedAddBar` | §25.17.1 | C7 证据补充 |
| 确认 21 | SigNoz 角色 CRUD 全在 `sqlauthzstore` SQL store，OpenFGA provider 只做指派 tuple 与检查；`ee/authz` 为企业版平行 provider/schema/server；K8s 10 实体列数 5–18、`entity.config` 走 generated `inframonitoring` API | §25.17.3 | 记录，非 gap |
| 确认 22 | `docs/ops/testing.md` 的三层测试策略（L0/L1/L2、--fresh、失败三分类、hooks、磁盘/缓存、semconv 等价）与 `scripts/check.sh`/`run-all.sh`/`scripts/README.md` 实现一致 | §25.17.4 | 可写入 §23 引用 |
| 确认 23 | `gt-dataset`/`gt-check` 的确定性基准（20 链路/60 span/5 会话/3000 token/p95 2800/3 错误链路 15%）与 `docs/ops/testing.md` 的“46 条可手算断言”一致；`doris-dual-run` 12 条双跑查询、忽略元数据、稳定 key 对齐 | §25.17.4 | §23 数据口径证据 |

#### 25.17.7 第六轮后仍未读（第七轮候选）

- Grafana：`DashboardScene.tsx` 1-340（类型/构造）、385-570、630-776、1199-1550（composer/pending/undo 细节）未逐行；`QueryEditorContext.tsx`/`useQueryEditorUIState`/`QueryOptionsOverlay` 的 `useQueryOptions` hook 细节；`manage-dashboards/import/components/DashboardImportK8s` 与 `PublicDashboardListPage`/`SnapshotListPage`；`pkg/api` 的 dashboard 端点与 `pkg/services/accesscontrol/{acimpl/legacy_check_request.go,database/seeder.go 全文}`；Grafana 后端其余 authz（`pkg/services/authz` 目录）未读。
- SigNoz：`openfgaserver/{server,sqlstore}.go` 与 `ee/authz/openfgaserver/*` 未逐行；`sqlauthzstore` role 模型表结构（`authtypes.Role` struct）未读；其余模块（savedviews/rules/dashboards v1）的 authz 接入只 grep 到 dashboard v2_handler 一处；其余 K8s 实体的 constants/entity.config 未逐行；`lib/authz/devtools` 只列目录。
- obs：`scripts/test/ui-*.mjs`（30+ 套）除 studio/dashboards 外未逐行；`e2e-llm.py`、`gt-check.py`、`namespace-check.py`、`semconv-equiv*.py` 全文未读（仅头注/部分）；`docs/ops/{deploy,demo-data,llm-onboarding,logstore-contract}.md` 与 `docs/product/*` 未读；OpenAPI 响应体字段级全量（216 op）只抽查了 8 个端点。


### 25.18 第七轮补读（2026-12-22，批次 46–52）

> 本轮补读 §25.17.7 候选：SigNoz `openfgaserver/{server,sqlstore}.go`、`ee/authz`、`authtypes.Role`/`Transaction` 模型、中间件在各资源路由的接入、其余 K8s 实体（Containers/Volumes/Nodes）与 `lib/authz/devtools`；Grafana `QueryEditorContext`/`useQueryOptions`、`DashboardImportK8s`、`acimpl/legacy_check_request.go`、`pkg/services/authz` 目录、`scene/types/dashboard.ts`；obs `e2e-llm.py`、`namespace-check.py`、`semconv-equiv.py`、`api/logstore.openapi.yaml`、`docs/ops/{deploy,demo-data,llm-onboarding,logstore-contract}.md`，以及测试入口脚本（run-all/check.sh）与 UI 套件的接线核对。

#### 25.18.1 SigNoz OpenFGA server / EE / 角色模型 / 中间件接入 / K8s 剩余

- `pkg/authz/openfgaserver/server.go`（430 行）：`openfgapkgserver.NewServerWithOpts` 启 OpenFGA server（`:54`）；`BatchCheck`（`:103-143`）把每个 tuple 包成 `BatchCheckItem`（CorrelationId=transaction id），返回 `TupleKeyAuthorization{Tuple, Authorized}`；对每个结果检查 `GetError()` 打日志（注释引用 OpenFGA issue）；`CheckWithTupleCreation`（`:145-184`）**只使用 `roleSelectors`**（参数 `_ authtypes.Relation, _ coretypes.Resource, _ []coretypes.Selector` 被忽略）：按 claims.Principal 选 user/serviceaccount 生成 `role:<selector>` assignee tuples，`BatchCheck` 任一 authorized 即通过，否则 `authz_forbidden`；`CheckWithTupleCreationWithoutClaims`（`:186-212`）用 anonymous subject 同理；`Write`（`:214-236`）按 `config.OpenFGA.MaxTuplesPerWrite` 分片写入。→ OSS 的 `CheckWithTupleCreation` 本质是“角色指派检查”；资源/对象级细粒度检查由 `CheckTransactions`（§25.16.1）与 SQL 角色事务组承担；`relation/typeable/selectors` 参数保留给 EE/未来扩展。
- `pkg/authz/openfgaserver/sqlstore.go` 仅 22 行（OpenFGA SQL store 适配）；`ee/authz/openfgaauthz/provider.go`（343 行）包装 OSS provider（`pkgAuthzService`）并叠加 `licensing` 与 `onBeforeRoleDelete` 回调（企业权限/授权删除钩子）；`ee/authz/openfgaserver/server.go`（114 行）为 EE 包装层。
- 模型（`pkg/types/authtypes/role.go:58-77`、`transaction.go:24-46`）：`Role`（bun `table:role`）= Identifiable + TimeAuditable + Name/Description/Type/OrgID/`TransactionGroups`（bun text JSON，`bun:"transaction_groups,nullzero,type:text"`）；`GettableRole` 不带 transactionGroups；`PostableRole` 用于创建；`Transaction{Relation, Object}`（ID `json:"-"`）、`TransactionGroup{Relation, ObjectGroup}`、`TransactionWithAuthorization{Transaction, Authorized}`，`NewTransaction` 校验 verb 对 resource 合法（`coretypes.ErrIfVerbNotValidForResource`）。
- 中间件接入（grep `pkg`）**在 `pkg/apiserver/signozapiserver/*.go` 路由注册层统一包裹**：如 `metricreductionrule.go` 的 List/Stats/Get/Timeseries 用 `ViewAccess`，Create/Update/Delete/Preview 用 `AdminAccess`；`fields.go` 的 keys/values、`preference.go` 的 user preferences、`spanmapper.go` 的 ListGroups 用 ViewAccess、CreateGroup 用 AdminAccess。→ 路由级默认按角色门控（View/Edit/Admin），细粒度资源事务走 handler 内 `CheckTransactions`（如 dashboard v2）。
- K8s 其余实体：`Containers/entity.config.ts` 调 generated `listContainers`（filter `expression` + `filterByContainerStatus`、groupBy、offset、limit 默认 10、start/end、orderBy）；`Volumes/entity.config.ts` 调 `listVolumes`（groupBy/offset/limit 默认 10）；Nodes 列 = nodeGroup/condition/podCountsByStatus/clusterName/cpu/cpu_allocatable/memory/memory_allocatable（8 列）。
- `lib/authz/devtools/useAuthZDevStore.ts`：zustand `persist` store，状态 `isModalOpen/observed/overrides`；`registerObserved(permission, apiValue, lastSeen)`、`setOverride/clearOverride/clearAllOverrides/grantAll`，仅开发模式由 `useAuthZ.tsx` 动态 import 使用（`:28-37`），与 `AuthZDevFloatingIndicator`/`AuthZDevModal`/`useAuthZQueryInvalidation` 配套。

#### 25.18.2 Grafana QueryEditorContext / useQueryOptions / 导入页 / legacy RBAC / authz 服务目录 / Scene 类型

- `QueryEditorContext.tsx:20-129`：`QueryEditorUIState` 字段——`selectedQuery/selectedTransformation/selectedAlert`、`selectedQueryRefIds/selectedTransformationIds`、`multiSelectMode`、`setSelectedQuery/...`、`toggleQuerySelection/toggleTransformationSelection`（支持 `SelectionModifiers{multi,range}` Ctrl/Cmd 切换与 Shift 区间选）、`queryOptions{options, isQueryOptionsOpen, openSidebar(focusField?), closeSidebar, focusedField}`、`selectedQueryDsData/selectedQueryDsLoading`、`showingDatasourceHelp`、`transformToggles{showHelp, showDebug, toggleHelp, toggleDebug}`、`cardType`、`pendingExpression/pendingSavedQuery/pendingTransformation` 及 finalize、`stackedMode{enabled, enter, exit, syncActiveItem}`、`confirmingDeleteActionKey`（同一时刻只允许一个行内删除确认）。另有 `PendingExpression/PendingSavedQuery/PendingTransformation`、`DatasourceState/QueryRunnerState/AlertingState/PanelState`、`StackedEditorItem/State`。
- `hooks/useQueryOptions.ts:18-68`：`QueryGroupOptions` 由 `panel.$timeRange`（仅当是 `PanelTimeRange` 时取 `timeFrom/timeShift/hideTimeOverride`）+ `queryRunner` 的 `maxDataPoints/minInterval/cacheTimeout/queryCachingTTL` + datasource ref 计算，依赖列表只含这些值（注释：不是每次查询都重算）；`cacheTimeout/queryCachingTTL` 仅在 datasource meta 支持时展示。
- `manage-dashboards/import/components/DashboardImportK8s.tsx:50-120+`：状态机 `processDashboardJson` 用 `detectExportFormat` 区分 v1/v2、`isDashboardV2Resource`/`isDashboardV1Resource` 取 spec、新布局 feature flag 门控、Grafana.com `fetchGcomDashboard(id)` 拉取（`gcomDashboardId` query param）；子组件 `ImportOverview/ImportOverviewV1/ImportOverviewV2/ImportSourceForm/ImportForm/ImportOverview`、`LibraryPanelsList`。→ Grafana 的导入支持 gcom、V1/V2 与库面板；本平台按规格只接收经典 V1（`DashboardDoc`/envelope），不接受 V2 K8s/gcom（§17），范围有意收窄。
- `pkg/services/accesscontrol/acimpl/legacy_check_request.go`：`buildLegacyCheckRequest` 为 legacy authz client 构造请求——内部身份（`identity.InternalIdentityProfileFor` 或 `BackgroundUserName` 带 permissions/OrgRole）、namespace 解析/映射（内部身份要求具体 target namespace；Global/NoOrg 用 `user.GetGlobalPermissions()` 并改用实例 namespace 传输）、普通请求字段 `RequesterOrgID/Subject(uid)/Evaluator/TeamIDs`（仅 SignedInUser/Identity 带 legacy teams）、`LegacyActionRestriction{Actions: sorted(user permissions keys)}`（注释：AuthZ 重载 grants/resolver 时保留 authn 过滤）；`SkipScopeResolution` 透传。→ Grafana 处于 legacy 权限 + 新 RBAC/Zanzana 并存的兼容期。
- `pkg/services/authz/` 目录：`rbac.go`/`rbac_settings.go`/`rollout.go`/`legacy_client.go`/`legacyclient/`/`zanzana/`/`proto/`/`user_permissions_client.go`/`token_auth.go`/`wireset.go` —— 多后端迁移（legacy client、Zanzana、RBAC）与 rollout/feature 开关（仅目录/文件级核对，未读内部实现）。
- `scene/types/dashboard.ts:25-115`：`DashboardViewState{body,isEditing,mode,inspectPanelKey,viewPanel,editview,editPanel,overlay,shareView}`（注释“Changes to any field cancel pending view loading” 对应 §25.16.4 `loadView` 的订阅 abort）；`DashboardSceneState` 含 `preferences/title/description/tags/links/editable/preload/questions/uid/scopeMeta/actions/controls/isDirty/meta/version/panelSearch/panelsPerRow/sidebar/layoutOrchestrator/defaultVariablesLoading/defaultLinksLoading/planning/composerEditing`；`isFullDashboardEditing` 辅助（`:110-113`）。

#### 25.18.3 obs 剩余脚本与 ops 文档

- `scripts/test/e2e-llm.py`（302 行）：发 OTLP/JSON 多类型 span（OTel GenAI、OpenInference `openinference.span.kind=LLM`、span event 异常、结构化 messages、Vercel AI SDK v4）并验证 LLM 读路径：链路入库逐条核对、服务名来自 resource、模型识别、token/成本计算、会话 id、错误链路标记；TTV（写入 <3s、概览 <10s）；trace 详情 spans=4 + bottleneck；span model/token/prompt_version；OpenInference kind=llm/model/token（300/40）；event 异常→status=error/error_type=RateLimitError；agent 从 span 属性取；结构化 messages 的 input/output preview 不串台；Vercel v4 model/token/finish；facet(model/agent)、按模型分组 breakdown、LLM 曲线、会话聚合（turns=2、详情 2 条链路）。→ 与 `docs/ops/llm-onboarding.md` 的四格式（OTel/Phoenix/Dify Phoenix/Langfuse v4，映射以 `server/internal/ingest/otlp.go` 为准）呼应。
- `scripts/test/namespace-check.py`（92 行）：业务系统（system）专项验收——复合键分行 + 映射表兜底；头注明确“放在 run-all 最后跑：会额外灌 3 条链路（1 条映射表、2 条同名服务跨系统），提前跑会打破其它套件依赖的 20 条链路”。→ 测试套件间共享实例数据、有顺序依赖（O10）。
- `scripts/test/semconv-equiv.py` 头注：三种属性方言（`gen_ai`/`phoenix`/`langfuse`）用同一 `scripts/demo/gt-semconv.py` 发数据后，平台数字必须一致（`stats(profile)` 对比）。
- `api/logstore.openapi.yaml`：5 个 path（`/health`、`/v1/logs`、`/v1/logs/aggregate`、`/v1/logs/fields`、`/v1/logs/{id}/context`），5 个 operation；`scripts/test/logstore-contract.py` 实现契约断言（`data_assertions` 列表 + `chk`，头注称 17 条断言；本次只核对存在与结构，未逐条计数）。
- `docs/ops/deploy.md`（267 行）内部测试上线清单：默认无登录（`OBS_AUTH_MODE=none` = 本地 admin）、只开内网/办公网、不要把 18700/14320/14321 暴露公网、SSO 用反向代理、LDAP 需 TLS、`OBS_TOKEN` 是 API 服务级凭证（`X-Obs-Token`）**不是给浏览器用的**（给 UI 配会让页面 API 401）、OTLP 端口无单独鉴权。
- `docs/ops/demo-data.md`（67 行）：`scripts/demo/demo-dataset.py` 生成多命名空间 × 多服务 × 多智能体的深链路（9–14 span、5 层嵌套、DB 调用、外部调用），默认 6 namespaces × 2 service 后缀 × (10 LLM + 10 standard) = 240 链路，用于演示服务页/瀑布/DB/外部/异常/漏斗/地图。
- `docs/ops/llm-onboarding.md`（103 行）：平台吃标准 OTLP，按 4 种来源格式解析（OTel GenAI / Phoenix / Dify Phoenix / Langfuse v4）；维度只有 `service` 与 `agent`，不保留 app/app_id/app_mode/agent_type；映射以 `server/internal/ingest/otlp.go` 为准。
- `docs/ops/logstore-contract.md`（127 行）：obs-v1 日志方言 = 5 个只读 GET 端点 + `api/logstore.openapi.yaml` + `scripts/test/logstore-contract.py` 契约测试；不兼容 Loki/ES/CH 查询语言，适配器只做字段映射。

#### 25.18.4 obs 测试入口接线核对（新发现 D15 / O9 / O10）

- `scripts/run-all.sh:55` 的 UI 循环共 **31 个套件**（ui-nav/ui-nav-groups/ui-llm/ui-apm/ui-apm-traces/ui-apm-services/ui-apm-errors/ui-entity/ui-infra/ui-logs/ui-facets/ui-metrics/ui-time/ui-flows/ui-flows2/ui-annotations/ui-annotations-flow/ui-theme/ui-ai-model/ui-ai-pagination/ui-ai-review/ui-copilot/ui-copilot-entry/ui-copilot-pro/ui-ux-audit/ui-service-types/ui-namespace/ui-eval-loop/ui-batch-labels-pg/ui-wave2/ui-wave3），之后单独跑 `ui-contrast`（1200s）和 `namespace-check.py`（必须最后；会多灌 3 条链路）。
- **`ui-dashboards.mjs` 与 `ui-metrics-dashboard-studio.mjs`（本次审计最相关的两个指标/仪表盘套件）既不在 `run-all.sh` 循环中，也不在 `check.sh --changed` 映射表中**（`check.sh` 对 `src/pages/*` 默认只加 `ui-nav`；没有 `dashboard*`/`dashboards`/`studio` 分支；grep 两个文件名只在各自文件内出现）→ 除非手动 `node scripts/test/ui-metrics-dashboard-studio.mjs`，它们不会随 L1/L2 自动跑。**D15（测试门禁缺口）**。
- `docs/ops/testing.md` 写 L2 = “17 个 UI 套件 + gt-check”，实际 `run-all.sh` 循环 31 个 + ui-contrast + namespace-check；`scripts/test/ui-*.mjs` 文件数 41（含独立/自起 mock 的套件，如 `ui-metrics.mjs` 自己拉起 :18733/:18734 与 mock Prometheus，不动 :18700，见 testing.md:160-163, 285）。→ **O9（文档统计与 run-all 实际清单不一致）**。
- 套件数据耦合：`gt-check` 依赖“20 条链路”的干净数据，`namespace-check` 会额外灌 3 条，`ui-metrics` 自起实例避免互相影响；`run-all.sh` 通过 `--fresh`/`fresh_hint` 与固定顺序缓解，但 `check.sh --changed` 模式不保证干净数据（`--fresh` 可选）→ 记录 **O10**（测试数据时效/顺序依赖，已在 docs/ops/testing.md 警示）。

#### 25.18.5 第七轮新发现与确认

| 编号 | 内容 | 证据 | 处理 |
| --- | --- | --- | --- |
| D15（新） | 测试门禁缺口：`ui-dashboards.mjs` 与 `ui-metrics-dashboard-studio.mjs` 未接入 `run-all.sh` L2 清单，也未在 `check.sh --changed` 映射表（dashboard 相关改动只跑 `ui-nav`）；这两套是仪表盘/指标/Explore 的主要 UI 回归 | `scripts/run-all.sh:55`、`scripts/check.sh:77-110`、grep 文件名 | 新增 §21.3 D15（P2）；建议加入 run-all 清单（或独立 mock Prom 模式）与 check.sh 的 `src/pages/dashboard*.tsx`/`src/components/dashboards/*` 映射 |
| O9 | `docs/ops/testing.md` 写“17 个 UI 套件”，`run-all.sh` 实际循环 31 个 + ui-contrast + namespace-check；`scripts/test/ui-*.mjs` 共 41 个文件 | `docs/ops/testing.md` 行 ~10 与 `run-all.sh:55` | 文档过期，记录；非本规格文档 |
| O10 | 套件共享实例数据导致顺序依赖（namespace-check 必须最后、gt-check 依赖 20 条链路、ui-metrics 自起实例）；`check.sh --changed` 不带 `--fresh` 时数据可能过期 | §25.18.3/25.18.4；`docs/ops/testing.md` 数据时效节 | 记录；已有文档警示 |
| 确认 24 | SigNoz `openfgaserver` 的 `CheckWithTupleCreation(WithoutClaims)` 只用 roleSelectors 做角色指派检查（忽略 relation/resource/selectors 入参），`BatchCheck` 用 transaction id 作 CorrelationId；`Write` 按 `MaxTuplesPerWrite` 分片 | §25.18.1 | 记录；角色级门控与事务级检查的分工已清楚 |
| 确认 25 | `authtypes.Role` 落 bun 表 `role`（transaction_groups 存 text JSON），`GettableRole`/`PostableRole` 区分读写形状；中间件在 `pkg/apiserver/signozapiserver/*.go` 路由层统一 View/Edit/AdminAccess 包裹 | §25.18.1 | 记录 |
| 确认 26 | Grafana `QueryEditorUIState` 完整字段（含多选 multi/range、queryOptions open/close/focus、stackedMode、pending cards、confirmingDeleteActionKey）；`useQueryOptions` 只从 timeRange/queryRunner/datasource 派生且依赖值变化才重算 | §25.18.2 | C7 证据补充 |
| 确认 27 | Grafana 导入支持 gcom/V1/V2 与库面板（DashboardImportK8s），本平台仅 V1；Grafana 权限处于 legacy client + RBAC/Zanzana rollout 并存（`pkg/services/authz/{legacyclient,zanzana,rbac,rollout}.go` + `legacy_check_request.go` 的 LegacyActionRestriction/TeamIDs/namespace 映射） | §25.18.2 | §17/§10 对照记录 |
| 确认 28 | `scene/types/dashboard.ts` 的 `DashboardViewState` 明确列出 body/isEditing/mode/inspectPanelKey/viewPanel/editview/editPanel/overlay/shareView，与 `loadView` 的 abort 订阅字段一致；`e2e-llm.py` 覆盖四格式（含 OpenInference/Vercel v4）全读路径；`docs/ops/*` 四篇文档（deploy/demo-data/llm-onboarding/logstore-contract）与代码/脚本一致 | §25.18.2/25.18.3 | 记录 |

#### 25.18.6 第七轮后仍未读（第八轮候选）

- Grafana：`DashboardScene.tsx` 1-340（类型/构造细节）、385-570、630-776、1199-1550（composer/pending/undo 细节）仍未逐行；`QueryEditorContextWrapper`/`useQueryEditorUIState` 实现、`coauthoring/*`；`manage-dashboards/import/components/{ImportOverviewV2,ImportForm,ImportSourceForm}` 与 `PublicDashboardListPage`/`SnapshotListPage`；`pkg/services/authz/{rbac,zanzana,rollout,legacyclient}` 内部；`pkg/api` dashboard 端点；`acimpl/legacy_check_shadow*` 细节。
- SigNoz：`pkg/authz/openfgaserver/{sqlstore.go,logger.go}` 的 22 行适配与 `pkg/authz/openfgaserver/server.go` 其余（1-95/250-430）；`ee/authz/openfgaserver/server.go` 114 行；`coretypes/registry.go`（资源/动词清单）与 `authtypes/registry.go`；其余模块（savedviews/rules/dashboards v1）的路由 authz 包裹；K8s 其余 7 个实体的 entity.config/constants；`lib/authz/devtools` 组件内部。
- obs：`scripts/test/ui-*.mjs` 其余 30+ 套件内容；`e2e-llm.py` 全文（只读 chk 列表与结构）；`gt-check.py`/`namespace-check.py`/`semconv-equiv*.py` 全文；`docs/ops/{deploy,demo-data,llm-onboarding,logstore-contract}.md` 其余章节；`docs/product/*` 全量；`api/openapi.yaml` 响应字段级全量（216 op）仍未做，只抽查 8 个端点 + 结构 lint。


### 25.19 第八轮补读（2026-12-22，批次 53–60）

> 目标：补齐第七轮遗留的四块——① 41 个 UI 套件的门禁接线盘点；② OpenAPI 全量 schema 校验；③ Grafana `DashboardScene` 剩余段 + `QueryEditorContextWrapper` + coauthoring + `pkg/services/authz`；④ SigNoz `coretypes/authtypes` 注册表、`openfgaserver` 剩余段、EE 实现、路由 authz 覆盖；最后核对 `docs/product` 五篇。全部为静态阅读（无 Go、无 `node_modules`，**未运行任何构建/测试**）。

#### 25.19.1 obs：41 个 UI 套件的门禁接线全量盘点（D15 扩大）

- `scripts/test/ui-*.mjs` 共 **41** 个；`scripts/run-all.sh` 循环 31 个 + 单独 `run ui-contrast 1200`（`:66`）= **32** 个已接入。
- **9 个既不在 `run-all.sh` 循环、也不在 `check.sh`（`--changed` 映射）中**：`ui-ai-extras`、`ui-ai-sweep`、`ui-dashboards`、`ui-eval`、`ui-metrics-dashboard-studio`、`ui-plan3`、`ui-plan4`、`ui-plan5`、`ui-sources-swap`（脚本逐名比对 `run-all.sh` 的 `for f in ...` 与 `check.sh` 文本）。
- 其中与本审计直接相关的是 `ui-dashboards`、`ui-metrics-dashboard-studio`（此前 D15 只列了这两个）；`ui-ai-*`/`ui-eval`/`ui-plan*` 属 AI 可观测面，`ui-sources-swap` 属数据源设置面。**D15 扩大为 9 个套件未接线**。
- `ui-contrast` 仅在 `run-all.sh` 中单独运行（`:63-66`，只读、9 页 × 浅/深 = 18 次导航、独立 1200s 超时），不在 `run-all` 的 `for` 循环里、也不在 `check.sh` 中。
- `docs/ops/testing.md:12` 仍写 L2 全量 = **17 个 UI 套件** + gt-check（O9 已记的过期数字；实际 32 个已接入、9 个未接入，共 41 个）。

#### 25.19.2 obs：`api/openapi.yaml` 全量 schema 校验（新发现 D16）

用脚本遍历 `paths.*.methods.*` 与 `components.schemas`（168 路径 / **216 操作** / 37 schemas）：

- **空 schema 0 个**；无 `properties`/组合关键字的仅 `DashboardDoc`（自由结构，符合“保存任意仪表盘 JSON”的定位，可接受但无字段约束）。
- **28 个响应缺 `description`**（多为 404/409 分支，示例：`get /api/v1/ai/investigations/{id}` 404、`delete /api/v1/alert-channels/{id}` 404、`post /api/v1/alert-channels/{id}/test` 404、`post /api/v1/alert-deliveries/{id}/resend` 404、`delete /api/v1/alert-rules/{id}` 404 等）→ OpenAPI 3.1 规范中 Response 对象的 `description` 是**必需字段**，属于规范卫生缺陷。
- **3 处 JSON Pointer 风格 `$ref`**：`CostBreakdown.by_model[]`、`by_service[]`、`by_namespace[]` 均指向 `#/components/schemas/BreakdownRows/properties/rows/items`。OpenAPI 3.1 允许多层 JSON Pointer 引用且可解析（因此**不是断链**），但非 `#/components/schemas/<Name>` 直接引用，部分代码生成器/文档渲染器不兼容；建议把行项提为独立 schema `BreakdownRow`。
- 结论：结构 lint 之前已过（216 操作均有 summary 与 responses、35 个 ref 可解析）；本轮新增的是 **D16（P3，OpenAPI 规范卫生：28 处缺 description + 3 处嵌套 pointer ref + `DashboardDoc` 无属性说明）**，不阻塞功能。

#### 25.19.3 Grafana：`DashboardScene` 剩余段（1199–1260 / 1500–1630 / 2680–2766）

- **模式应用与侧栏**：`applyDashboardMode()`（`:1199-1210`）——full editing 时 `sidebar.enableSelection()`，否则 `disableSelection()`，并调用 `body.editModeChanged?.(canArrangeLayout(state))`；`activateSidebar()`/`deactivateSidebar()`（`:1226-1239`）是**引用计数式**激活（注释明确用于让程序化 dispatch 的 `DashboardEditActionEvent` 被处理，退出时释放）。
- **保存后的字段保留**：`getSaveAsFields()`（`:1241-1260`）在保存请求发出后若用户又改了 `title`/`description`/`tags`，用 `fieldsAfterSave` 回填——**保存请求进行中的后续编辑不会被响应覆盖**（obs 侧按 §25.13 是“保存中禁用/版本号预检”，无此字段级合并）。
- **待提交改动（pending changes，v2 编辑流程）**：`recordsToPendingChanges()`（`:1502-1505`，需有 pending preview 且非新仪表盘提案）、`hasUnrecordedEdits()`（`:1511-1517`，`isDirty` 且 diff 计数/文件夹/预定义变量有变化）、`showsPendingChangesForEditing()`（`:1520-1528`，仅编辑+非嵌入+previewing）、`markPendingChangesRecorded()`（`:1534-1539`，重置 `V2DashboardSerializer.initialSaveModel` 并 `isDirty:false`）、`canDiscard()`（`:1546-1548`，基线存在）、`rebaselineEditSession()`（`:1554-1561`，原地重载后把当前状态设为基线并重置 `_initialAdHocTransformations`/`_initialUrlState`）。
- **放弃修改但保持编辑**：`discardChangesAndKeepEditing()`（`:1568-1621`）——若当前在预览 pending changes 则走 `discardScenePendingChanges(..., {keepEditing:true})`；否则 `endEditPeriod('discarded')` → 停 changeTracker → 释放程序化侧栏 → 克隆 `_initialState`（保留当前 `mode`/`composerEditing`、置 `isEditing:true,editable:true,isDirty:false`、清 `editPanel/editview/overlay`）→ 恢复 ad-hoc transformations → `applyDashboardMode()` → 重新激活侧栏 → `restoreSerializerAnnotationsFromInitialState()`（`:1627-1630`，同时 `_predefinedVariablesRefreshId++` 丢弃在途预定义变量刷新）→ 重启 change tracking。
- **默认布局**：`getDefaultLayout()`（`:2697-2705`）优先 `preferences.defaultLayoutTemplate.clone()`，否则按 feature flag `GrafanaDashboardAutoGridDefault`（默认 `true`，`:2717-2719`）选 `AutoGridLayoutManager` 或 `DefaultGridLayoutManager`；`updateDefaultLayoutTemplate()`（`:2721-2728`）写入 clone。
- **变量变化的双事件与面板搜索变量**：`DashboardVariableDependency.variableUpdateCompleted()`（`:2744-2765`）在 `hasChanged` 时发布 `VariablesChanged({refreshAll:true,panelIds:[]})` 并 `publishEvent(new RefreshEvent())`（为兼容插件的旧事件）；`PANEL_SEARCH_VAR` → 写入 `state.panelSearch`，`PANELS_PER_ROW_VAR` → 解析整数写入 `state.panelsPerRow`（非整数置 `undefined`）——这是 Grafana 的面板搜索/每行面板数特性，obs 无对应功能，不在规格内。

#### 25.19.4 Grafana：`QueryEditorContextWrapper`、coauthoring、`pkg/services/authz`

- **`QueryEditorContextWrapper.tsx`**（`:33-70`）：把 Scene 状态桥接到 React Context——读取 `dataPane.useState()`（panelRef/datasource/dsSettings/dsError）、`getQueryRunnerFor(panel)` 的 runner state、`panel.$data` 上的 `SceneDataTransformer` → `useTransformations`、`useAlertRulesForPanel`、`useQueryEditorUIToggles`（options 抽屉/focusedField/数据源帮助/help/debug）、`useSelectionState`、`useSelectedCard`、`useSelectedQueryDatasource`、`usePendingExpression`/`usePendingTransformation`/`usePendingPickerSetters`；`pendingSavedQuery` 仅在 `useQueryLibraryContext().isDrawerOpen` 时暴露（`:45-47`）——查询库抽屉关闭即抛弃待保存状态。→ 进一步确认 Grafana 编辑器是“场景状态 + 待定操作（pending）+ context”三层，obs 的 QueryEditor 为受控 props（见 §25.13/25.17），不移植该架构（记录为非差距）。
- **`coauthoring/` 目录**：`QueryCoauthoring.tsx`、`internalCoauthoringContract.ts`、`queryCoauthoringContracts.ts`、`queryCoauthoringDecision.ts`、`queryCoauthoringDiff.ts`、`queryCoauthoringFeedback.ts`、`queryCoauthoringGroupLayout.ts`、`CONTEXT.md`——Grafana 13 的 AI 协同编辑查询（契约/决策/差异/反馈）。**不在本规格范围**（规格的 AI 面只有 §13 的观测/评估，不做查询协同编辑），仅登记为“上游已有、不做”。
- **`pkg/services/authz` 架构**（README + `rbac.go`/`rollout.go`）：这是**独立授权服务**（gRPC；`[authorization] mode=cloud|grpc|inproc`、`remote_address`、`listen`、`load_balancing_enabled`；feature toggle `authZGRPCServer=true` + `[grpc_server] enabled=true`；`force_permission_role_action_index` 控制 MySQL 权限查询索引）。目录分层：`rbac/`（`store/`+`legacypermissions/`）、`zanzana/`（`client/`、`server/`、`store/`、`schema/`、`common/`、`legacyscopes/`）、`legacyclient/`（`legacy_check.go`、`legacy_get_user_permissions.go`、`legacy_search_users_permissions.go`、`legacy_access_client.go`、`legacy_user_permissions_client.go`）。
- **灰度路由**：`rollout.go:11-35` 的 `rolloutAccessClient` 用 FNV-1a 对 `namespace + "|" + groupResource` 哈希得到 `[0,1)` 的桶，按 rollout map 里每个 `"group/resource"` 的比例把调用路由到 `rbac` 或 `zanzana` 客户端；**不同资源独立分桶**（注释明确 dashboard 的 20% 与 folder 的 20% 不是同一批 namespace）；未在 map 中的资源一律走 RBAC；`rbac == nil` 或 `zanzana == nil` 直接 panic（构造期约束）。
- **影子比对**：`acimpl/legacy_check_shadow.go:27-40,54-60`——用 `shadow.Runner` 异步重放旧 legacy check，限流 **5 次/秒、burst 1、最大并发 32**，按 `sampleBucket` 以 **100 桶取 1（1%）** 采样；`PrepareLegacyCheck` 在进入 goroutine 前快照请求（避免请求对象被复用）；结果 `cache_refreshed`/`unconfirmed`，跳过原因 `sampling`/`sampling_error`/`rate_limit`。→ Grafana 正在做 RBAC→Zanzana 的灰度迁移 + 影子校验；本平台 §10 已定“简化 9 操作 RBAC”，该迁移机制不复制（非差距，仅作为上游现状记录）。

#### 25.19.5 SigNoz：注册表、`openfgaserver` 剩余段、EE 实现、路由 authz 覆盖

- **`pkg/types/coretypes/registry.go`**（105 行）：静态表 `Types`/`Resources`/`ManagedRoles`/`ManagedRoleToTransactions`；`NewResourceFromTypeAndKind` 按 `ResourceRef{Type,Kind}` 查表（查不到返回 `TypeNotFound + resource_not_found`）；`NewRegistry()` 一次性构建排序后的 `ResourceRefs` 与 `typesByVerb` 反向索引。
- **`pkg/types/authtypes/registry.go`**（77 行）：包装 coretypes registry；把 `coretypes.Transaction` 转成带 ID/`TransactionKey()` 的 `*Transaction`；构建**倒排表** `managedRolesByTransaction`（key = `verb:type:kind` → 拥有该事务的托管角色名列表），注释明确供 `BatchCheck` 把请求事务展开成“事务→角色→角色指派 tuple”的关联检查。→ 与第七轮 `BatchCheck` 用 transaction key 查表的代码闭环。
- **`pkg/authz/openfgaserver/server.go` 其余段**：
  - `sqlstore.go`：**仅支持 SQLite**（`sqlite.NewWithDB(store.SQLDB(), &sqlcommon.Config{MaxTuplesPerWrite: config.OpenFGA.MaxTuplesPerWrite, MaxTypesPerModelField: 100})`），其它方言返回 `invalid_store_type` 错误。
  - `Start()`（`:71-91`）：`getOrCreateStore("signoz")`（`:331-349`，先 `ListStores` 找同名，否则 `CreateStore`）→ `getOrCreateModel()`（`:351-383`，用 `TransformModuleFilesToModel(schema, "1.1")` 转换 .fga，遍历已有模型按 `isModelEqual` 比对，不同则 `WriteAuthorizationModel`）→ 写回 storeID/modelID → `close(healthyC)`。
  - `isModelEqual`（`:385-411`）：去掉 `Id` 后用 `protojson.Marshal` 字符串比较（注释指出语言模型对象没有 equality 方法）。
  - `Write`（`:250-285`）：`OnDuplicate:"ignore"`、`OnMissing:"ignore"`；OpenFGA 内部错误（如限流）映射为 `TypeTooManyRequests/CodeTooManyRequests`。
  - `ReadTuples`（`:287-313`）：循环续页 `ContinuationToken`；失败包 `ErrCodeAuthZUnavailable`。
  - `ListObjects`（`:315-329`）：按 subject/relation/objectType 返回 `coretypes.MustNewObjectsFromStringSlice`。
- **EE 与 OSS 的 `CheckWithTupleCreation` 语义差异（重要更正/澄清，O13）**：OSS 实现忽略 `typeable/relation/selectors`，只查 roleSelectors；**EE `ee/authz/openfgaserver/server.go:37-102` 把 claims 映射为 subject（User/ServiceAccount，匿名走 `CheckWithTupleCreationWithoutClaims` → `ResourceAnonymous`）后用 `authtypes.NewTuples(typeable, subject, relation, selectors, orgID)` 生成**对象级** tuple 再 `BatchCheck`，任一 authorized 即通过，否则 `Forbidden`**。→ Obervable 结论：OSS 版是“角色级门控 + 事务定义表”，EE 才有资源对象 selector 级细粒度授权；本平台按 §10 做简化 9 操作 RBAC，两者都不照搬（记录为非差距，O13）。
- **路由层 authz 覆盖**：`pkg/apiserver/signozapiserver` 非测试文件 **42** 个；`ViewAccess/EditAccess/AdminAccess` 直接出现的仅 **9** 个文件——**因为主流写法是 `authzMiddleware.CheckResources(handler, roles...)`**（`dashboard.go` 14 处、`savedview.go:16-126` 5 处、`quickfilter.go:18-71` 3 处等，例如 dashboard 的 List/Get/GetSystemDashboard/Pin/Unpin 允许 Admin/Editor/Viewer，Create/Clone/Migrate/Update/Patch/Delete/Lock/Unlock 只允许 Admin/Editor；QuickFilter 的 Update 只允许 Admin）。
- `CheckResources`（`pkg/http/middleware/authz.go:161-205`）：从请求上下文取 `ResolvedResourcesFromContext`，对每个已解析资源调 `checkResource`（**前**：源资源 + 请求 verb；若资源实现 `ResolvedResourceWithTargetResource` 且非父子则**再检**目标资源），角色列表转 `TypeRole.MustSelector(role)`。→ SigNoz 的权限语义是“路由声明的角色 + 资源解析器给出的资源/动作”，不是简单的 endpoint 白名单。

#### 25.19.6 obs：`docs/product` 五篇核对与文档漂移（O11）

- `docs/product/ia.md`（255 行）：Datadog 式 **10 组 / 30+ 项**导航（概览 / AI 可观测 11 项 / APM / 日志 / 指标 / …），说明为何替换旧五分组；与侧栏实现（`src/pages`、§25.15 `access.tsx`）同源。属产品规划文档，非实现规格。
- `docs/product/design-system.md`（146 行）：“一套 token + 两档密度”，明确不引 SigNoz 490 个 SCSS Modules 与 `@signozhq/ui`，视觉取 Langfuse（Radix+Tailwind）、数据密集页取 SigNoz 密度。
- `docs/product/interaction-design.md`（152 行）：融合体三标准（视觉一致 / 交互参考+提升 / 技术栈统一），判据“上游的做法不动，除非我们手上有它没有的信息”，列 5 个独有优势。
- `docs/product/ui-review.md`（148 行）：10 轮自检记录（1440×900 截图 → 与 SigNoz 源码取值对比 → 修复 → 复检），**基准写成 `/tmp/refs/signoz` main@`7e9a1f4`**——① `/tmp` 路径随机器重启丢失、不可复现；② 该 commit 与本文档统一采用的 `../signoz-0.156.0`（`4a83911`）不一致；③ 文中引用的 SigNoz 路径为旧版（如 `container/SideNav/SideNav.styles.scss`、`TanStackTable.module.scss`），在本轮上游副本中未逐一复验。→ **O11（文档基准漂移：ui-review.md 引用 /tmp 路径与旧 commit）**，建议改为 `../signoz-0.156.0` + 固定 commit 并复跑关键取值。
- `docs/ops/internal`（占位）/ `docs/ops/testing.md` 已在 §25.18 读；`docs/product/known-issues.md`（290 行）：SQLite 数据规模硬上限（≤70 万 spans / ≤500MB 亚秒；1600 万行时 `/facets`、`/problems/{id}`、`/rootcause` 全部 15s 超时）、`obs prune --keep 3h` 与启动自检、A18 已闭环（rollup 下推）、P1 `/overview` 与 `/traces` 计数不一致（rollup `trace_1m` vs `COUNT(*)`）、2026-11-17/18 修复表（F-01…F-08）与回归门禁（`gt-check`、`ui-metrics` 等）。→ 与 §24.4 数据保留口径一致（`OBS_RETENTION_KEEP=3h`），并补充 **O12（known-issues 中 `/overview` 与 `/traces` 长窗口计数不一致是已知未修 P1；metrics 审计若涉及 traces 概览需引用）**。

#### 25.19.7 第八轮新发现与确认

| 编号 | 内容 | 证据 | 处理 |
|---|---|---|---|
| D15（扩大） | **9 个 UI 套件未接入任何自动门禁**：`ui-ai-extras`、`ui-ai-sweep`、`ui-dashboards`、`ui-eval`、`ui-metrics-dashboard-studio`、`ui-plan3`、`ui-plan4`、`ui-plan5`、`ui-sources-swap`（均不在 `run-all.sh` 循环，也不在 `check.sh` 映射） | §25.19.1；`scripts/run-all.sh:55-66`、`scripts/check.sh`、逐文件比对 | 更新 §21.3 D15 行：列 9 套件；DoD：接入或显式标注 manual-only 并在 docs/ops/testing.md 列出 |
| D16（新，P3） | OpenAPI 规范卫生：**28 个响应缺 `description`**（3.1 必需字段）；`CostBreakdown.by_model/by_service/by_namespace` 3 处嵌套 JSON Pointer `$ref`（合法但兼容性差）；`DashboardDoc` 无 `properties` | §25.19.2；`api/openapi.yaml` 脚本校验 | 新增 §21.3 D16：补 description、把 `BreakdownRow` 提为独立 schema、给 `DashboardDoc` 加说明；不阻塞功能 |
| O11 | `docs/product/ui-review.md` 基准为 `/tmp/refs/signoz` main@`7e9a1f4`，不可复现且与 `../signoz-0.156.0`（`4a83911`）不一致，所引旧路径未复验 | §25.19.6；`docs/product/ui-review.md:3-4` | 记录；建议改基准路径并复跑关键取值 |
| O12 | `docs/product/known-issues.md` 记录 `/overview` 与 `/traces` 长窗口计数不一致（rollup vs COUNT(*)）为已知未修 P1，与 metrics 概览数据口径相关 | §25.19.6；`docs/product/known-issues.md` | 记录；如指标概览复用 overview 口径需在验收注明 |
| O13 | SigNoz AuthZ 的 OSS/EE 语义分层已澄清：OSS 仅角色级（忽略 selectors），EE 才做对象级 `NewTuples(typeable,relation,selectors)` 校验；路由层用 `CheckResources(roles...)` + 资源解析（dashboard/savedview/quickfilter 均覆盖），直接 `View/Edit/AdminAccess` 仅 9 个文件 | §25.19.5；`pkg/authz/openfgaserver/server.go`、`ee/authz/openfgaserver/server.go:37-102`、`pkg/apiserver/signozapiserver/dashboard.go:18`、`pkg/http/middleware/authz.go:161-205` | 记录；确认 §10 简化 RBAC 不复制（非差距） |
| 确认 29 | Grafana `DashboardScene` 保存中后续字段编辑由 `getSaveAsFields` 保留（title/description/tags 逐字段比对回填） | `DashboardScene.tsx:1241-1260` | 记录；obs 无该机制（保存时若并发编辑只靠版本号） |
| 确认 30 | Grafana `discardChangesAndKeepEditing` 完整步骤：endEditPeriod('discarded') → 停 tracker → 释放程序化侧栏 → 克隆 `_initialState`（保留 mode/composerEditing）→ 清 editPanel/editview/overlay → 恢复 adHoc transform → 恢复 serializer annotations 并递增 predefined refreshId → 重启 tracker | `DashboardScene.tsx:1568-1630` | 记录；obs 丢弃修改无 pending changes/v2 序列化注解概念 |
| 确认 31 | Grafana 默认布局走 feature flag `GrafanaDashboardAutoGridDefault`（默认 true → AutoGrid），否则 classic grid；`PANEL_SEARCH_VAR`/`PANELS_PER_ROW_VAR` 写入 `state.panelSearch/panelsPerRow` | `DashboardScene.tsx:2697-2719,2753-2764` | 记录；obs 无面板搜索/自动网格 |
| 确认 32 | Grafana 编辑器 context 桥接 + pending 操作；`pendingSavedQuery` 仅在 QueryLibrary 抽屉打开时有效；`coauthoring/*` 为 AI 协同编辑契约/决策/差异，属本规格不做项 | `QueryEditorContextWrapper.tsx:33-70`、coauthoring 目录 | 记录；已补入 §17 不做清单 |
| 确认 33 | Grafana authz 为独立 gRPC 服务（cloud/grpc/inproc），按 `namespace|group/resource` FNV 哈希灰度路由到 RBAC/Zanzana，legacy check 影子重放 1% 采样、5 QPS、32 并发 | `pkg/services/authz/README.md`、`rollout.go:11-35`、`acimpl/legacy_check_shadow.go:27-40` | 记录；非差距（§10 简化 RBAC） |
| 确认 34 | SigNoz registry 双层：coretypes 静态表 + authtypes 倒排表（key=`verb:type:kind`），`openfgaserver` 启动即建/载 store“signoz”与模型（sqlite 专用、`TransformModuleFilesToModel(...,"1.1")`、protojson 判等） | `coretypes/registry.go`、`authtypes/registry.go`、`openfgaserver/server.go:71-91,331-411`、`sqlstore.go` | 记录；非差距 |

#### 25.19.8 仍未覆盖（下一轮候选）

- Grafana：`DashboardScene` 其余未读区间（`2260-2680` 的 v2/pending/导入导出辅助方法）、`manage-dashboards/import/components/*` 与 `PublicDashboardListPage`/`SnapshotListPage`、`pkg/api` 仪表盘端点、`pkg/services/authz/{rbac,zanzana,legacyclient}` 内部实现。
- SigNoz：`coretypes/registry_*.go` 全表（资源/事务/托管角色逐项）、剩余 7 个 K8s 实体、`lib/authz/devtools` 内部。
- obs：其余 9 个未接线 UI 套件内容（尤其 `ui-dashboards`/`ui-metrics-dashboard-studio` 的断言点）、`docs/ops` 其余文档（`api.md`/`deployment.md` 等）、`docs/product` 与当前路由实现的一致性抽查。

### 25.20 第九轮补读（2026-12-22，批次 61–68）

> 目标：按 §25.19.8 候选继续——Grafana 导入 V2/分包组件与 manage-dashboards 列表页、`pkg/services/authz` 内部（rbac/zanzana/legacyclient）、SigNoz coretypes 资源/类型/动词全表与 `frontend/src/lib/authz/devtools`、obs 9 个未接线 UI 套件的实际断言内容与运行前提、`docs/ops` 剩余四篇。仍全部为静态阅读（**未运行任何构建/测试**）。

#### 25.20.1 Grafana：导入分包组件与 manage-dashboards 列表页

- **`ImportOverview.tsx`**（`:27-118`）：导入按 schema 分派——`isDashboardV2Spec` → `ImportOverviewV2`；`isDashboardV1Spec` → `ImportOverviewV1`；否则报错“Invalid or unknown dashboard schema”。导入前还会用 `useGetResourceRepositoryView({folderName: selectedFolderUid, includeInstance:true})` 检查目标文件夹是否为 provisioning 仓库管理：处于 `Ready` 且有 repository、或 `Orphaned`/`Error` 时**fail closed**，改走 `ProvisionedImportOverview`（`:46-72`，注释：阻止标准导入写入受仓库管理的文件夹）；`folderUid` 来自 URL `folderUid` 参数并随选文件夹更新（`:28-30`）。
- **`ImportOverviewV2.tsx`**（`:34-120`）：提交前用 `truncateFloatGridItems(dashboard.layout)` 规范化浮点网格项（`hasFloatGridItems` 传给表单提示）；`applyV2Inputs(dashboardToSave, form)` 应用数据源等输入并覆盖 title（`:54-61`）；经 `getDashboardAPI('v2').saveDashboard(...)` 保存后，**手动** `dispatch(refetchChildren({parentUID, pageSize}))` 与 `invalidateQuotaUsage(dispatch)`（注释明确：v2 保存绕过 RTK Query，不手动失效则新导入仪表盘要硬刷新才出现在目标文件夹）；成功后 `locationUtil.stripBaseFromUrl(result.url)` 再 `locationService.push`；失败 `appEvents.emit(AppEvents.alertError, ...)`（`:79-82`）。
- **`ImportForm.tsx`**（V1，`:32-100`）：名称必填 + `validateTitle(v, folder.uid)` 异步重名校验；文件夹用 `FolderPicker permission="create"`；有一个特殊 effect（`:49-57`）：**覆盖已有仪表盘时即使 title/uid 有校验错误也强制提交**（注释：为了 overwrite）。
- **`ImportSourceForm.tsx`**（`:39-143`）：三种导入源——文件拖拽（`.json`/`.txt`，readAsText，隐藏文件列表）、grafana.com URL/ID（`validateGcomDashboard`）、JSON 文本域（`validateDashboardJson`，10 行）。
- **`PublicDashboardListPage.tsx`**（7 行）与 **`SnapshotListPage.tsx`**（15 行）：只是薄包装，分别渲染 `PublicDashboardListTable` 与 `SnapshotListTable`（后者包 `Page navId="dashboards/snapshots"`）。本规格 §17 已明确不做 public dashboard 与 snapshot，故仅登记为不移植。
- 对照：obs 导入（§25.19/§25.13）是“单入口 dry-run 预览 + warnings/blocked + 组件识别”，无 folder/provisioning/gcom/quota；Grafana 的 V2 保存后手动缓存失效、覆盖时跳过 title 校验属实现细节，均不构成新差距。

#### 25.20.2 Grafana：`pkg/services/authz` 内部结构

- **`rbac/`**：`service.go` 1487 行（实现 `authzv1.AuthzServiceServer` + `authzextv1.LegacyAuthzServiceServer`）、`mapper.go` 1072 行（action/scope 映射）、`tree.go` 108 行、`k8s_native_mapping.go` 143 行（k8s verb→RBAC action）、`legacy_internal.go` 180 行、`legacy_expression.go` 125 行；缓存 TTL **短 30s / 长 2min**（`service.go:34-37`），使用 `singleflight` 合并并发 check。请求模型 `checkRequest{Namespace, IdentityType, UserUID, Action, ActionSets, Group, Resource, Subresource, Verb, Name, ParentFolder}`、`listRequest{..., Options *ListRequestOptions{SkipCache}}`（`models.go:7-34`）——**按资源层级（ParentFolder）与动作集求值**，是服务端 RBAC 求值器而非仅角色查表。
- **`zanzana/`**：README 明确是 **OpenFGA 包装（Zanzibar 模型）的授权服务**，默认嵌入式同进程、需 Postgres，开 `[feature_toggles] zanzana=true`；server 拆分为 `server.go`、`server_check.go`、`server_query.go`、`server_write.go`、`server_mutate_{rolebindings,resourcepermissions,teambindings,org_role,folder}.go`，并有 `rbac_parity_test.go`（与 RBAC 对齐测试）。
- **`legacyclient/`**：`PrepareLegacyCheck`（`legacy_check.go:31-89`）在进入后台 goroutine 前深拷贝请求——`accesscontrol.ToLegacyExpression(evaluator)`、`LegacyActionRestriction.Actions` 克隆、`LegacyInternalIdentity`（含 Background 的 Permissions map 逐项克隆）、`RequesterOrgID`、`TeamIDs` 克隆，以及 `SkipCache/SkipScopeResolution` 标志；返回的 call 只捕获该快照。→ 这正是上一轮影子重放不会随调用方请求结束而出错的原因。
- 对照：本平台 §10 已定简化 9 操作 RBAC，不复制“RBAC 服务 + 映射器 + Zanzana/OpenFGA + legacy 兼容 + 影子重放”的多层体系（非差距，仅记录上游规模：仅 authz 服务端就 >5000 行非测试代码）。

#### 25.20.3 SigNoz：coretypes 全表与前端 authz devtools

- **`coretypes` 静态表**：`Types` 7 个（user / serviceaccount / anonymous / role / organization / metaresource / telemetryresource，含各自 ID 正则与允许的 verbs，`registry_type.go:9-27`）；`Verbs` 8 个（create/read/update/delete/list/assignee/attach/detach，`registry_verb.go:5-25`）；`Kinds` 与 `Resources` **各 40 项**（按花括号内列表去重；10 轮更正：上一轮 grep 把列表与变量声明重复计数成 80/80；`registry_kind.go`、`registry_resource.go` 各 87 行，分类 5 主体 + 30 metaresource + 5 telemetryresource）；`ManagedRoles` 4 个（`signoz-admin`/`signoz-editor`/`signoz-viewer`/`signoz-anonymous`，`registry_managed_role.go:4-15`）。
- **托管角色事务表**（`registry_managed_role.go:19-...`，全表）：admin 可对 role/user/serviceaccount attach/detach，对 auth-domain/cloud-integration/cloud-integration-service/integration/factor-api-key/factor-password/license/subscription/org-preference/org 管理，对 dashboard/pipeline/planned-maintenance/rule/saved-view/trace-funnel/ingestion-key/ingestion-limit/notification-channel/route-policy/apdex-setting/quick-filter/ttl-setting/deployment-host/user-preference 读/写/列，**audit-logs/meter-metrics 仅 admin read**，telemetry 三类信号 read，logs/traces/metrics-field read+update，public-dashboard 全管理；editor 对 dashboard/pipeline/planned-maintenance/rule/saved-view/trace-funnel/integration/ingestion-*/fields 可写，对 cloud-integration/notification-channel/route-policy/apdex/qt/ttl/llm-pricing 只读；**viewer 全部只读**（dashboard/saved-view/rule/pipeline/trace-funnel 等 read+list）；**anonymous 仅 public-dashboard read**。→ 角色权限全部由 `WildCardSelectorString` 授予，细粒度由 EE 的 selector 检查补（见 §25.19.5 O13）。
- **K8s 资源与 authz**：本仓 `pkg/types` 下无按实体逐一列 K8s resource 的文件（`Kind` 声明集中于 `coretypes/registry_kind.go`）；前几轮统计的 K8s 实体（Containers/Volumes/Nodes 等）来自 `pkg/apiserver/signozapiserver/inframonitoring.go` 路由表的列数，不是独立 authz 类型——**上一轮列出的“剩余 7 个 K8s 实体”实际不再产生新的 authz 模型项**（各实体统一归入 `metaresource` + 对应 verb）。
- **`frontend/src/lib/authz/devtools/`**：是**前端权限调试工具**，不是后端组件——`types.ts`（`OverrideState` 三态循环、`ObservedPermission`、`AuthZDevStore`）、`useAuthZDevStore.ts`（zustand store + `open/close/toggleAuthZDevModal`、`clearAllAuthZDevOverrides`）、`useAuthZQueryInvalidation.ts`（覆盖变更后失效权限查询）、`AuthZDevFloatingIndicator/` 与 `AuthZDevModal/` 两个组件目录。更正上一轮把 `authz/devtools` 当作后端包的说法：实际路径为 `../signoz-0.156.0/frontend/src/lib/authz/devtools/`，用于开发期模拟/观察权限覆盖，不属本平台需复制项。

#### 25.20.4 obs：9 个未接线 UI 套件的真实覆盖与运行前提（D15 细化）

逐套件读头注与断言名（`scripts/test/ui-*.mjs`）：

| 套件 | 行数 | 覆盖内容（头注/断言） | 运行前提 |
|---|---|---|---|
| `ui-metrics-dashboard-studio` | 626 | Metrics Summary（服务端目录 + stats 不支持显示 —）、搜索写 URL、指标详情抽屉（Metadata/引用/属性/能力缺失）、Overlay 保存、Inspect（Applied 聚合 + 等价 PromQL）、Explore（Content Outline/Signal Explorer/Query Inspector/Quick Filters/`__expr__` math/分屏/URL 状态/Rich History）、Saved Views 建/更新递增版本、基础设施组件页、Dashboard 渲染（row/stat/timeseries/table/text + fieldConfig mapping/变量/时间覆盖）、Dashboard 导入 | **需 demo server 且 `OBS_PROM_URL` 指向 mock Prometheus**（`ui-metrics-dashboard-studio.mjs:2`） |
| `ui-dashboards` | 248 | 唯一导入入口、Grafana 经典 JSON 预览/导入/变量 URL、Panel JSON、Kafka 自动关联（中间件页列导入的仪表盘并保留时间窗）、桌面 24 列/30px/8px 不重叠、移动端网格 | 需先启动 obs（或 vite dev）且存在 Kafka 组件/示例数据；不依赖 mock Prom |
| `ui-sources-swap` | 231 | “只改地址即生效”：起两个 obs-v1 日志 mock（:19080/:19081）与两个 app 实例（仅 `OBS_LOG_API`/SQLite 路径不同），验证切换数据源不改代码 | **自起 mock/实例**，不依赖主实例 |
| `ui-ai-extras` | 275 | 评估模板、智能体、人工纠错、评分分析 V2 卡片、Playground 多轮/存为 Prompt、Prompt 详情/导入导出/受保护 labels、自动化规则 | AI 可观测面，与指标审计无关 |
| `ui-ai-sweep` | 218 | AI 可观测全页面巡检：页面可打开、主按钮可点、页面数字与接口一致 | 同上 |
| `ui-eval` | 84 | 评估闭环（A1/A2/A3/A7/A9/A12/U5/U8） | 同上 |
| `ui-plan3` | 86 | 人工评分 / 监控器 / Playground / 合并 tab / 分组 | 同上 |
| `ui-plan4` | 130 | 评估模板 / 评估配置 / 数据集条目 / Score Config / 标注闭环 / 指标监控 | 同上 |
| `ui-plan5` | 70 | IO 预览 / URL 状态+pin / 虚拟化行高 / Prompt labels | 同上 |

- **关键事实**：`ui-metrics-dashboard-studio` 是**唯一自动化覆盖 Metrics/Explore/Dashboard Studio/基础设施组件页的 UI 套件**（25+ 条断言，见上表），而它需要 mock Prometheus；`run-all.sh` 只重启主实例（`restart_main()`：`./bin/obs --addr=:18700 --otlp-addr=:14320 --grpc-addr=:14321`，无 `OBS_PROM_URL`，`scripts/run-all.sh:37-51`），不启动 mock-prom 也不传 `OBS_PROM_URL`。`ui-metrics` 之所以能跑，是因为它**自起** mock-prom（`scripts/test/ui-metrics.mjs:77`，:19099）与独立实例（:18733，`OBS_PROM_URL` 指向 mock，`:296-302`）；`scripts/_fresh.sh:29` 与 `scripts/rebuild.sh:57` 只在检测到 `:19090` 已有 mock 时才附加 `OBS_PROM_URL=http://127.0.0.1:19090`。
- → **D15 的根因更精确**：`ui-metrics-dashboard-studio` 未接入是因为它假定已有一个带 mock Prom 的服务，而不是单纯漏加；`ui-dashboards` 未接入原因未在脚本中写明（依赖示例数据/页面流程，但不含外部 mock 前提）。**DoD 细化**：给 `ui-metrics-dashboard-studio` 在 `run-all.sh` 里配一个专属 mock-prom + 隔离实例（照 `ui-metrics.mjs` 自起模式，或在 `run-all.sh` 起 :19090 mock-prom 并让该套件主实例带 `OBS_PROM_URL`），再接入循环；`ui-dashboards` 直接接入循环（或显式在 `docs/ops/testing.md` 标 manual-only 并说明前置数据）；其余 7 个 AI 套件同样逐一定性并在 `docs/ops/testing.md` 列出。

#### 25.20.5 obs：`docs/ops` 剩余四篇与部署鉴权现状（O14）

- `docs/ops/demo-data.md`（67 行）：`scripts/demo/demo-dataset.py` 生成“多命名空间 × 多服务 × 智能体”数据，默认 6 个命名空间 × 2 个服务后缀 × (10 LLM + 10 标准) = **240 条链路**（9–14 span、5 层嵌套、含 DB/外部调用），用于服务页/瀑布/外部/DB/异常/漏斗/服务地图。
- `docs/ops/deploy.md`（267 行）：内网单机 SQLite 上线清单；**默认配置没有登录页，所有请求按本地 admin 处理**；建议 `OBS_AUTH_MODE=none` 时在反向代理做 SSO/Basic Auth，或用 `OBS_AUTH_MODE=ldap`（Basic 登录，禁止无 TLS 传 LDAP 密码）；OTLP 端口无单独鉴权，只应发内网；端口 18700（UI/API）、14320（OTLP HTTP）、14321（OTLP gRPC）。
- `src/pages/access.tsx`（`:1-60`）：访问与审计页实际只管两件事——**API Keys**（列表只返回前缀 + sha256 前 16 位，明文仅新建响应一次，存 secret）与**审计**（`agentApi.audit('168h')`，按 user/action/target/ip 过滤），并从 `/meta` 读当前 `role` 显示；**没有登录/会话 UI**。
- → **O14**：obs 的鉴权现状是“`OBS_AUTH_MODE=none|ldap` + API keys + 审计 + `/meta.role` 展示”，没有登录页/用户体系；§10 的“简化 9 操作 RBAC”与 §15 登录相关项需按此现实澄清（部署文档与实现一致：默认本地 admin，靠反向代理或 LDAP）。
- `docs/ops/llm-e2e.md`（46 行）：一条命令 `./scripts/e2e-llm.sh` 起干净实例→发 OTLP→**43 条断言**→退出码；`KEEP=1` 保留 :18790 实例。
- `docs/ops/llm-onboarding.md`（103 行）：OTel GenAI / Phoenix 原生 / Dify Phoenix / Langfuse v4 四种来源格式 → 平台只保留 `service` 与 `agent` 两维，映射以 `server/internal/ingest/otlp.go` 为准（与 §25.18 的 `e2e-llm.py` 四格式全读路径一致）。

#### 25.20.6 第九轮新发现与确认

| 编号 | 内容 | 证据 | 处理 |
|---|---|---|---|
| D15（细化） | `ui-metrics-dashboard-studio` 是唯一覆盖 Metrics/Explore/Dashboard Studio/基础设施组件页的 UI 套件（626 行、25+ 断言），但需 `OBS_PROM_URL` 指向 mock Prometheus；`run-all.sh` 的 `restart_main()` 不启动 mock-prom 也不传 `OBS_PROM_URL`（`ui-metrics` 靠自起 mock-prom + 独立实例:18733 才跑）；`ui-dashboards` 无外部 mock 前提但未接入 | §25.20.4；`scripts/run-all.sh:37-51`、`scripts/test/ui-metrics-dashboard-studio.mjs:2`、`scripts/test/ui-metrics.mjs:77,296-302`、`scripts/_fresh.sh:29` | §21.3 D15 DoD 改写：studio 配专属 mock-prom/隔离实例后接入，dashboards 直接接入，其余 7 套逐一在 testing.md 说明或接入 |
| O14 | obs 无登录页/用户体系：`OBS_AUTH_MODE=none`（默认，本地 admin）/`ldap`（Basic），+ API keys（明文仅显示一次）+ 审计 + `/meta.role`；`deploy.md` 与 `src/pages/access.tsx` 一致 | §25.20.5；`docs/ops/deploy.md:5-14`、`src/pages/access.tsx:1-60` | 记录；§10 简化 RBAC 与 §15 登录项需据此措辞（非本轮改动） |
| 确认 35 | Grafana 导入按 V1/V2 分派，且目标文件夹若属 provisioning 仓库管理（Ready+repo / Orphaned / Error）则 fail closed 走 `ProvisionedImportOverview` | `ImportOverview.tsx:27-72` | 记录；obs 无 provisioning/文件夹概念（非差距） |
| 确认 36 | Grafana V2 导入：`truncateFloatGridItems` 规范化浮点网格 + `applyV2Inputs` + `saveDashboard('v2')` 后手动 `refetchChildren`/`invalidateQuotaUsage`（v2 绕过 RTK Query）；失败走 `AppEvents.alertError` | `ImportOverviewV2.tsx:34-83` | 记录；obs 导入无 quota/folder 缓存 |
| 确认 37 | Grafana V1 导入覆盖已有仪表盘时即使 title/uid 校验失败也强制提交（特殊 effect）；导入源三种：文件（.json/.txt）、gcom URL/ID、JSON 文本域 | `ImportForm.tsx:49-57`、`ImportSourceForm.tsx:39-143` | 记录；obs 无 gcom 与覆盖特例 |
| 确认 38 | Grafana RBAC 服务端求值器按 `ParentFolder`/`ActionSets`/`Subresource` 求值，缓存 30s/2min + singleflight；Zanzana 是嵌入式 OpenFGA（需 Postgres，开关 `zanzana=true`）且有 rbac parity 测试；`PrepareLegacyCheck` 深拷贝所有请求字段（表达式/限制/内部身份含 background 权限/team/org/skip 标志）后再交后台执行 | `rbac/models.go:7-34`、`rbac/service.go:34-37`、`zanzana/README.md`、`legacyclient/legacy_check.go:31-89` | 记录；非差距（§10 简化 RBAC） |
| 确认 39 | SigNoz coretypes：7 Types / 8 Verbs / **40 Kinds / 40 Resources**（第 10 轮更正，原记 80 系 grep 重复计数）/ 4 托管角色；admin 可全管，editor 对 dashboard/saved-view/rule/pipeline 等可写、对 quick-filter/ttl-setting/apdex-setting 等只读，viewer 全只读，anonymous 仅 public-dashboard read；audit-logs/meter-metrics 仅 admin read；所有事务用 `WildCardSelectorString` | `coretypes/registry_{type,verb,kind,resource,managed_role}.go` | 记录；非差距；上一轮“剩余 7 个 K8s 实体”不产生新 authz 模型项 |
| 确认 40 | `authz/devtools` 实为**前端**调试工具（`frontend/src/lib/authz/devtools/`：OverrideState 三态循环、observed permissions、zustand store、弹层/浮标组件、查询失效），非后端包；另 `PublicDashboardListPage`/`SnapshotListPage` 只是 7/15 行薄包装 → §17 不做项 | §25.20.3、§25.20.1 | 记录；更正 §25.17 对 devtools 位置的表述 |
| O15 | `docs/product/ia.md` 声明“10 组 / 30+ 项”，但 `src/shell.tsx` 的 `GROUPS` 实测为 **8 组**（概览 / AI 可观测 / APM / 日志 / 指标 / 基础设施 / 告警 / 平台）；且 AI 可观测在 shell 里按“观测/评估/构建”三个小节组织，APM 项为 服务/链路/漏斗/服务地图/异常（ia.md 写 服务/错误追踪 等名称）——产品 IA 文档与现导航存在命名/分组数漂移 | §25.20.7；`docs/product/ia.md:21-31`、`src/shell.tsx:25-76` | 记录；建议对齐 ia.md 与 shell.tsx（或补全 2 个缺失组） |

#### 25.20.7 仍未覆盖（下一轮候选）

- Grafana：`pkg/services/authz/rbac/service.go` 与 `mapper.go` 正文（action 映射与 folder 继承求值）、`zanzana/server/server_check.go`/`server_query.go`、`pkg/api` 下仪表盘具体 handler、`manage-dashboards/import/utils/validation.ts` 与 `inputs.ts`。
- SigNoz：`coretypes/registry_kind.go` 与 `registry_resource.go` 40 项逐项差异（第 10 轮核对为一 一对应，见 §25.21.8）、`pkg/apiserver/signozapiserver/inframonitoring.go` 各 K8s 实体对应 authz 角色、`ee/authz` 其余文件。
- obs：`docs/product/ia.md` 与 `src/shell.tsx` 逐项对齐（已确认 shell 为 8 组、AI 组内分三小节，与 ia.md 的 10 组声明不一致，见 O15；其余页面标签未逐项比对）；`scripts/test/ui-metrics.mjs` 全文（自起实例模式细节）；剩余 7 个 AI 套件的断言与门禁归属。

### 25.21 第十轮补读（2026-12-22，批次 69–76）

> 目标：按 §25.20.7 候选继续——Grafana RBAC `Check/BatchCheck` 主流程、`mapper` 的 dashboard 动作集、Zanzana `Check/Query`、导入校验与 `applyV2Inputs`、`pkg/api/dashboard.go` 端点；SigNoz 40 项 kind/resource 对照、EE provider 组装、`inframonitoring.go` 的 authz 角色；obs `ui-metrics.mjs` 自起模式、`check.sh` 的 AI 路径映射、`docs/product/ia.md` 分组逐项对照。**并修正上一轮一个计数错误（见 §25.21.8）**。仍为静态阅读，未运行构建/测试。

#### 25.21.1 Grafana RBAC：`Check`/`BatchCheck`/`validateAction`/dashboard 动作集

- **`Check`（`pkg/services/authz/rbac/service.go:131-226`）流程**：`validateCheckRequest` → `permDenialCache` **负缓存**命中直接返回 deny（记指标）→ 建 folder tree getter 与 folder scope getter → `getCachedIdentityPermissions`（30s/2min 缓存）里 `checkPermission` 通过则直接 allow → 未命中则 `getIdentityPermissions` 打库取权限再 `checkPermission`；**仅当最终为 deny 时写入 `permDenialCache`**；任何校验/求值错误都返回 deny + error（不抛 500 误放行）。
- **`BatchCheck`（`:228-311,323-433`）**：把 batch 项按同一 `action`/`actionSets` 分组（`batchCheckGroup{action, actionSets, items, checkReqs, requiresFreshData}`），共享一次权限查询；`requiresFreshData` 用于要求跳过缓存的项。
- **`validateAction`（`:684-702`）**：先查 `mapper`，未注册资源回退 `newK8sNativeMapping(group, resource, subresource)`（`k8s_native_mapping.go:69-143`，动作格式 `{group}/{resource}:{verb}`，verb 由 `rbacVerbs` 归一：list/watch→get、patch→update、deletecollection→delete、get/set_permissions 保留）；**mapper 与回退表都找不到该 verb 时返回 `codes.NotFound("unsupported verb")` 错误**，而不是简单否定。`k8s_native_mapping.go:36-45` 注释明确：求值侧与授权声明侧必须读同一张 `rbacVerbs` 表，否则会静默拒绝。
- **`newDashboardTranslation()`（`mapper.go:169-201`）**：资源 `dashboards`、scope 属性 `uid`、**开启 folder 继承**；`actionSets`：`dashboards:create` → `folders:edit`+`folders:admin`（因为建仪表盘只属于 folder 动作集）；`DashboardViewActions` → `dashboards:view`+`folders:view`；`DashboardEditActions` → `dashboards:edit`+`folders:edit`；`DashboardAdminActions` → `dashboards:admin`+`folders:admin`。紧邻注释（`:203-207`）指出 **snapshot 权限在 Grafana RBAC 中是 unscoped 的**，存储层检查必须用那些动作而不能落到 K8s-native 资源权限——说明 dashboard/snapshot 等少数资源有显式 mapper，其余走 K8s-native 兜底。
- **`mapper.go` 其他 translation**：snapshot、notebook、folder、datasource query、app settings、service account、routing tree、alertmanager imports 等，每个 translation 暴露 `Action/Scope/Prefix/ActionSets/HasFolderSupport/SkipScope/SkipWildcard` 接口。
- 对照：这是 Grafana 服务端“动作映射 + folder 继承 + 正负缓存 + 批量分组”的求值器。本平台 §10 的简化 9 操作 RBAC 无 folder 层级（§17 不做文件夹），故 dashboard 的 folder actionSets 不适用；记录为上游事实，非差距。

#### 25.21.2 Grafana RBAC：Zanzana `Check` / `Query`

- **`Check`（`zanzana/server/server_check.go:21-60,61-...`）**：先 `acquireSlot("Check", namespace)` 做并发信号量限流；`mtReconciler.EnsureNamespace(ctx, namespace)` 按需 reconcile 该 namespace；随后 `check`：`authorize(ctx, ns, cfg)` → 若 `isLegacyPermissionDelegation(group, resource, subresource)` 则直接返回 `Allowed:false`（让调用方走 legacy 路径，不是拒绝）→ `getStoreInfo(namespace)` 取 OpenFGA store → `relation = common.VerbMapping[verb]` → `getContextuals(subject, teams)` 组装**关系元组（contextual tuples）** → `common.NewResourceInfoFromCheck(r)`；全链路带 OTel span 与请求耗时指标。
- **`Query`（`zanzana/server/server_query.go:17-96`）**：目前只实现一种操作 `QueryOperation_GetFolderParents`——`authorize` → `getStoreInfo` → `listFolderParents` 从 OpenFGA 读原始 tuple → 解析 `folder:UID`（允许 `#relation` 后缀，格式不符报错）→ 返回 `ParentUids`；`Operation==nil` 或其它操作类型报错。→ 即 Zanzana 不仅做 Check，还把 folder 祖先查询搬到服务端。
- 对照：OpenFGA 关系元组 + 团队上下文 + 服务端 folder 祖先展开，是 Grafana 的“Zanzibar”式授权方案；本平台无 folder/team 层级，不复制（§10/§17）。

#### 25.21.3 Grafana：导入校验与 V2 inputs 应用

- **`import/utils/validation.ts`（75 行）**：
  - `validateDashboardJson`（`:9-28`）：JSON 解析失败返回 "Not valid JSON"；若存在 `tags`：必须是数组（否则 `tags expected array`）、元素必须全是 string（否则 `tags expected array of strings`）、**每个 tag 长度 ≤50**（否则 `Dashboard tag too long, max 50 characters`）。
  - `validateGcomDashboard`（`:30-35`）：正则 `/(^\d+$)|dashboards\/(\d+)/` 匹配纯数字 ID 或 `dashboards/<id>` 路径，否则返回 "Could not find a valid Grafana.com ID"。
  - `validateTitle`（`:37-49`）：调 `validationSrv.validateNewDashboardName(folderUid, newTitle)`，仅当错误 `type === 'EXISTING'` 时返回消息（重名）。
  - `validateUid`（`:51-...`）：用 `getDashboardAPI().getDashboardDTO(uid)` 查同 UID 仪表盘，区分 V1/V2 取 title 与 folderTitle 给出“同名/同 UID 已存在”；**对 403 特判**——注释说明 Editor 导入 admin-only 同 UID 仪表盘会得到难懂的 403，因此专门转成可读提示。
- **`applyV2Inputs(dashboard: DashboardV2Spec, form)`（`inputs.ts:543-566`）**：从表单 key `datasource-<label>` 收集 `{uid, type, name}` 映射（要求 uid/type 均为 string）；对 dashboard variables 与 layout 中每个 section 的 variables 应用常量表单值（`applyConstantFormValue`）；最后 `replaceDatasourcesInDashboard({...dashboard, variables, layout}, mappings)` 批量替换。`isVariableRef` 识别 `$ds`/`${ds}` 引用；`stripExportOnlyLabels` 删除 `grafana.app/export-*` 仅导出用标签（`:568-588`）。`inputs.ts` 共 1077 行、`inputs.test.ts` 2705 行——导入数据源替换逻辑测试量很大。
- 对照：obs 导入（§25.13/§25.19）对 tags 与 UID 的处理无“tag ≤50 字符/必须字符串”的显式校验（待核，未在 obs 源码查）；Grafana 的 gcom/export 标签与文件夹重名逻辑因不做 gcom/folder 而不适用。

#### 25.21.4 Grafana：`pkg/api/dashboard.go` 经典 HTTP 端点

- 文件含：`GetDashboard`（`:69`）、`getDashboardHelper`（`:283`）、`DeleteDashboardByUID`（`:315`）、`deleteDashboard`（`:319`）、`PostDashboard`（`:367`）、`postDashboard`（`:379`）、`saveDashboardViaK8s`（`:436`）、`GetHomeDashboard`（`:678`）、`GetDashboardVersions`（`:790`）、`GetDashboardVersion`（`:883`）、`RestoreDashboardVersion`（`:956`）、`GetDashboardTags`（`:1014`）、`GetDashboardUIDs`（`:1030`）。
- 另有 `pkg/api/dashboard_permission.go`（仪表盘权限设置端点）与 `dashboard_snapshot*.go`。→ 经典 REST 与 K8s 存储并存（`saveDashboardViaK8s`），版本历史/恢复、home、tags、uids 都是独立端点；obs 的 API 表（§9）已覆盖对应的版本/恢复/tags 等能力（§19 已比对），此处仅确认上游数量与命名。

#### 25.21.5 obs：`ui-metrics.mjs` 自起模式全文要点（可复用的 D15 模板）

- 头注（`:1-16`）：自己管环境、**不碰 18700 既有实例**——`:19099` mock Prometheus（`scripts/test/mock-prom.py`，确定性公式 `value(i) = 100 + label_hash%13 + i*7`）、`:18733` 实例 A（`OBS_PROM_URL` 指向 mock）、`:18734` 实例 B（不配 Prometheus，页面必须显示“未配置”而非空图）；退出（含失败）只关自己拉起的进程。断言数字两条腿：接口返回的 length，或用**页面发出的实际请求体**重放 `/api/v1/query` 后重算（不重复实现页面计算，避免测试与页面一起错）。
- 启动细节（`:70-105`）：
  - `spawnProm()`：`python3 -S scripts/test/mock-prom.py 19099`（`-S` 跳过 site.py，注释：并行车道满载时解释器启动可慢到 19–34s）；若 :19099 已在跑则复用（`ownedProm` 仅关闭自己拉起的）。
  - `spawnObs(port, env, otlpPort, grpcPort)`：设置独立 `OBS_SQLITE_PATH`、`OBS_OTLP_ADDR`/`OBS_GRPC_ADDR` 到 19096/19094（A）与 19093/19092（B）；**删除 `PROM_URL/PROM_TOKEN/PROM_USER/PROM_PASS/OBS_PROM_URL`**（注释：`newMetricsSourceFromEnv` 在 `OBS_PROM_URL` 为空时回落 `PROM_URL`，实例 B 必须真的“没配”）；启动命令 `./bin/obs --addr=:<port> --otlp-addr= --grpc-addr=`（注释：空值 `--otlp-addr=` 被 main.go 的 `if *otlpAddr != ""` 忽略，若两个实例都带默认 :4318/:4317 会抢端口导致第二个退出）。
  - 等待 `/healthz`（90s）与 mock `/-/ready`（120s）。
- → 这套“自起 mock-prom + 两个隔离实例 + 清 PROM_* 环境 + 空 OTLP 地址”的模板可直接用于接入 `ui-metrics-dashboard-studio`（D15 DoD 的具体实现参考）。

#### 25.21.6 obs：`check.sh` 的 AI 路径映射与 7 个 AI 套件

- `check.sh:81-101` 的 `--changed` 映射没有任何一条指向 `ui-ai-extras/ui-ai-sweep/ui-eval/ui-plan3/ui-plan4/ui-plan5/ui-sources-swap`；AI 相关路径最高只映射到 `ui-llm`/`ui-annotations`（`src/pages/quality.tsx|annotations.tsx|cost.tsx → ui-llm ui-annotations`；`src/components/TraceExplorer.tsx|traces.tsx|llmtraces.tsx → ui-llm ui-apm ui-time`；`server/internal/api/* → ui-llm ui-apm`）。→ **D15 进一步确认**：7 个 AI 套件不仅不在 L2 全量，也从未进入 L1 任何映射；改动评估/Prompt/Playground 页面只会触发 `ui-llm`/`ui-annotations`。

#### 25.21.7 obs：`docs/product/ia.md` 逐组对照（O15 细化）

- `ia.md`（`:21-31`）表格声明 10 组：概览 / AI 可观测 / APM / 日志 / 指标 / 基础设施 / 告警 / **事件管理**（SLO / 值班）/ **看板**（Dashboards）/ **管理**（数据源 / 存储 / 访问与密钥 / 审计 / 用量）。
- `src/shell.tsx:25-76` `GROUPS` 实测 8 组：概览 / AI 可观测（内部 `section` 观测/评估/构建）/ APM / 日志 / 指标 / 基础设施 / 告警 / 平台；对照差异：
  - ia.md 的“事件管理（SLO/值班）”在 shell 中并入**告警**组（`/slo`、`/events` 在告警组；shell 的 `GROUPS` 中未见 `/oncall` 条目）；
  - ia.md 的“看板（Dashboards）”在 shell 中位于**平台**组的 `/platform/dashboards`（没有独立看板组）；
  - ia.md 的“管理”被 shell 的“平台”组取代（含 `/datasources`、`/platform/storage`、`/platform/access`、`/cost`、`/models`、`/settings/ai`、`/llm/onboarding`）；
  - APM：ia.md 写“服务 / 服务地图 / 错误追踪”，shell 为 服务/链路/漏斗/服务地图/异常。
- ia.md 后文“数据源约束”“真实 vs 示例”“review loop 记录”（`:33-...`）是**历史快照**：其中“日志三页仍是 mock”“指标探索/主机/容器/事件/值班/用量/标注队列示例数据”等与当前 `docs/ops/logstore-contract.md`、`ui-logs`/`ui-facets`/`ui-metrics` 套件存在明显时间差——**需产品确认是否已过时**（记录为 O16，未改 ia.md）。

#### 25.21.8 更正：SigNoz coretypes 实际为 40 Kinds / 40 Resources（上一轮误记 80）

- 上一轮用 `grep -c '^\s+Kind\|^\s+Resource'` 得到 80/80，是因为 `registry_kind.go`/`registry_resource.go` 里**每个 kind/resource 在 `var Kinds/Resources` 列表与其变量声明各出现一次**；按花括号内列表去重后实际为 **40 Kinds / 40 Resources**（用例：`registry_kind.go` 列表 40 项、无重复；`registry_resource.go` 同样 40 项）。按 `registry_resource.go` 分类：5 个主体/组织资源（Anonymous/Organization/Role/ServiceAccount/User）+ 30 个 `metaresource`（NotificationChannel/RoutePolicy/ApdexSetting/AuthDomain/Session/CloudIntegration/CloudIntegrationService/Integration/Dashboard/PublicDashboard/IngestionKey/IngestionLimit/Pipeline/UserPreference/OrgPreference/QuickFilter/TTLSetting/Rule/PlannedMaintenance/SavedView/TraceFunnel/FactorPassword/FactorAPIKey/License/Subscription/DeploymentHost/LogsField/TracesField/MetricsField/LLMPricingRule）+ 5 个 `telemetryresource`（Logs/Traces/Metrics/AuditLogs/MeterMetrics）= 40；`registry_kind.go` 的 40 个 Kind 与之一一对应。**已同步修正 §25.20.3、§25.20.6 确认 39、§25.20.7 与本条**；结论方向不变（admin/editor/viewer/anonymous 事务表如 §25.20.3 所列）。

#### 25.21.9 第十轮新发现与确认

| 编号 | 内容 | 证据 | 处理 |
|---|---|---|---|
| O16 | `docs/product/ia.md` 的 10 组（含事件管理/看板/管理）与 `shell.tsx` 8 组（告警含 SLO/事件、看板并入平台、管理→平台）不一致；且 ia.md 的“真实 vs 示例”“review loop 记录”是历史快照（称日志三页 mock、指标探索等为示例数据），与现行 logstore 契约及 ui-logs/ui-facets/ui-metrics 套件存在时间差，需产品复核 | §25.21.7；`docs/product/ia.md:21-31,33-...`、`src/shell.tsx:25-76` | 记录；建议更新 ia.md 或标注为历史规划 |
| D15（再细化） | `check.sh --changed` 的 AI 路径映射只到 `ui-llm`/`ui-annotations`，7 个 AI 套件从未进入 L1 映射；`ui-metrics.mjs` 提供了可直接复制的“自起 mock-prom + 隔离实例 + 清 PROM_* 环境 + 空 OTLP 地址”模板用于 `ui-metrics-dashboard-studio` | §25.21.5/§25.21.6；`scripts/check.sh:81-101`、`scripts/test/ui-metrics.mjs:1-16,70-105,290-308` | §21.3 D15 DoD 补：AI 路径补映射；studio 接入照 ui-metrics 模式 |
| 更正（计数） | SigNoz coretypes 上一轮“80 Kinds/80 Resources”系 grep 重复计数；**实际 40/40** | §25.21.8；`coretypes/registry_kind.go`、`registry_resource.go` 花括号列表去重 | 修正 §25.20.3/§25.20.6 确认 39/§25.20.7/§26 与导航 |
| 确认 41 | Grafana RBAC Check：负缓存 `permDenialCache` 命中即 deny；正缓存 30s/2min；仅 deny 写负缓存；校验/求值错误一律 deny+error。BatchCheck 按 action/actionSets 分组共享查询；`validateAction` 对 mapper 未注册资源用 `{group}/{resource}:{verb}` 兜底，支持 list/watch→get 等归一，未知 verb 返回 NotFound 错误 | §25.21.1；`rbac/service.go:131-226,323-433,684-702`、`k8s_native_mapping.go:11-45` | 记录；非差距（§10 简化 RBAC） |
| 确认 42 | Grafana dashboard translation：scope 属性 `uid`、开启 folder 继承，actionSets 映射 view/edit/admin 到 dashboards:* 与 folders:*；snapshot 权限 unscoped，注释要求存储层用显式动作不得落 K8s-native 兜底 | `rbac/mapper.go:169-207` | 记录；非差距（无 folder/快照） |
| 确认 43 | Zanzana Check 有并发槽限流、每次 `EnsureNamespace` reconcile、legacy permission delegation 直接返回 Allowed:false 交由调用方回落；用 `common.VerbMapping` 与 team contextual tuples。Query 只支持 GetFolderParents（解析 `folder:UID[#rel]`，空 folder 报错） | `zanzana/server/server_check.go:21-105`、`server_query.go:17-96` | 记录；非差距 |
| 确认 44 | Grafana 导入校验：tags 必须字符串数组且每个 ≤50 字符；gcom ID 正则 `^\d+\|dashboards/(\d+)`；title 重名返回 EXISTING；uid 冲突对 403 特判可读提示；V2 `applyV2Inputs` 读 `datasource-<label>` 映射并替换 dashboard variables/layout 中的数据源，剥除 `grafana.app/export-*` 标签 | §25.21.3；`import/utils/validation.ts:9-...`、`inputs.ts:543-588` | 记录；obs 导入无 gcom/export 标签逻辑（非差距）；tags 校验 OBS 侧已核对通过（§25.22.6，确认 52） |
| 确认 45 | SigNoz EE provider 组装：包装 pkg openfgaauthz provider + ee openfgaserver（带 licensing 与 onBeforeRoleDelete 钩子），EE schema embed `base.fga`（`ee/authz/openfgaschema/schema.go`）；`inframonitoring.go` 的 12 条路由（Hosts/Pods/Containers/Nodes/Namespaces/Clusters/Volumes/Deployments/StatefulSets/Jobs/DaemonSets/GetChecks）全部用 `CheckResources(..., Admin, Editor, Viewer)` 同一角色三元组，无逐实体授权模型 | §25.21.5；`ee/authz/openfgaauthz/provider.go`、`pkg/apiserver/signozapiserver/inframonitoring.go:14-280` | 记录；非差距 |
| 确认 46 | Grafana `pkg/api/dashboard.go` 经典端点：Get/DeleteByUID/Post/saveDashboardViaK8s/GetHome/GetDashboardVersions/GetDashboardVersion/RestoreDashboardVersion/GetDashboardTags/GetDashboardUIDs + `dashboard_permission.go` 权限端点与 snapshot 端点；REST 与 K8s 保存路径并存 | §25.21.4；`pkg/api/dashboard.go:69-1030` | 记录；obs API 对照见 §9/§19 |

#### 25.21.10 仍未覆盖（下一轮候选）

- Grafana：`rbac/service.go` 的 `checkPermissionWithFolderAuthz`/`checkInheritedPermissions`/`listPermission` 细节与 `rbac/store` 查询；`pkg/api/dashboard_permission.go`；`zanzana/server/server_write.go` 与 mutate 文件的写入语义；`graphite`/其它 translation 的完整表。
- SigNoz：40 个 kinds/resources 逐项与事务表交叉核对（是否有 kind 无 runtime 路由）；`ee/authz/openfgaauthz/provider.go` 余下方法（Role CRUD 如何受 licensing 约束）；`ee/authz/openfgaserver/sqlstore.go`。
- obs：`ui-metrics.mjs` 后续断言细节与 `mock-prom.py` 全文；`docs/product/design-system.md`/`interaction-design.md` 中可核对到代码的 token 值；`docs/ops/deploy.md` 余下章节（Doris、备份）；obs 导入 tags/uid 校验现状（确认 44 中的待核项）。

### 25.22 第十一轮补读（2026-12-22，批次 77–84）

> 目标：按 §25.21.10 候选继续——Grafana RBAC folder 授权模型（dual-check/继承/List 分叉/Zookie）、`pkg/api/dashboard_permission.go`、Zanzana 写入与 mutate 语义、SigNoz EE provider 角色 CRUD 与 license 约束、EE OpenFGA sqlstore；obs `mock-prom.py` 全文、导入 tags/uid 校验现状（解上一轮待核项）、`docs/ops/deploy.md` 余下章节与 product 设计/交互文档结构。仍为静态阅读，**未运行任何构建/测试**。

#### 25.22.1 Grafana RBAC：folder 授权模型（dual-check / 继承 / List 分叉 / Zookie）

- **`checkPermissionWithFolderAuthz`（`rbac/service.go:1090-1168`）**：针对 **mapper 未注册的 folder-scoped 资源**（如 `*.ext.grafana.app` CRD）采用 **“stack role AND folder permission”双重检查**：
  - `scopeMap[""]`（**空 scope 的 stack role 授权**，如 `widgets:create`）是前提，没有则直接 false；
  - 若 `ParentFolder` 为 root sentinel 且 `req.Name==""`（能力询问）或 root sentinel（命名对象但无父文件夹），直接由 stack role 决定放行；
  - 否则必须**再发一次权限查询** `getFolderScope()` 取 folder 动作的 scopeMap（读→`folders:read`、写→`folders:write`、权限动词→`folders.permissions:write`，并带 action-set 名以匹配 managed role 写入的 `folders:view/edit/admin`）；`folderScopeMap["*"]`（Folder admin）直接放行；`ParentFolder=="*"` 直接拒绝；否则 `checkInheritedPermissions` 沿 folder 树走继承。
- **`dualCheckFolderAuthz(verb)`（`:1170-1204`）**：get/list/watch → `folders:read` + `[folders:view, folders:edit, folders:admin]`；create/update/patch/delete/deletecollection → `folders:write` + `[folders:edit, folders:admin]`；**未知动词一律落到 `folders.permissions:write` + `[folders:admin]`**（注释：未分类动词必须过 folder-admin 门槛）。
- **`checkInheritedPermissions`（`:1208-1249`）**：root 空/根文件夹（非 create 且非 root-folder 用法）直接 false；取 folder tree 缓存，若 parent folder 不在树中则**强制 fresh 重建一次**（仍不在只记 error、不硬拒，注释：可能权限存在但 folder 尚未同步，待 mode 5 再收紧）；命中 `folders:uid:<ParentFolder>` 直接 true，否则遍历 `tree.Ancestors(...)` 查 `folders:uid:<祖先 UID>`。
- **`listPermission`（`:1298-1356`）**：**先于 `scopeMap["*"]` 提前返回之前**判断 `mapper.Get(...)` 是否命中——mapper 未命中直接走 `listPermissionWithFolderAuthz`（注释：资源类型通配 `*` 不能对 folder-scoped CRD 自动放行所有对象）；命中后：`scopeMap["*"] || (t.SkipScope(verb) && scopeMap[""])` → 返回 `All:true` + `Zookie`；按 `HasFolderSupport()` 取/建 folder tree；以 `folders:`/`folders.permissions:` 前缀区分 `buildFolderList` 与 `buildItemList`；**缓存命中时 `Zookie` 时间戳回拨 `-CacheTTL`**，未命中用当前时间（供调用方做增量一致性）。
- **`rbac/store/`**：`models.go`、`store.go`（104 行）、`folder_store.go`、`permission_store.go`、`queries.go`（非测试合计约 1451 行含测试；`sql_test.go` 291 行）——RBAC 直接读 SQL 权限/folder 表，不依赖 accesscontrol 服务缓存。
- 对照：folder 继承 + 双检查 + 通配防穿透，是 Grafana 为“K8s 原生资源 + 传统 RBAC”共存设计的；本平台 §17 不做文件夹层级，§10 简化 RBAC 无此模型（非差距）。

#### 25.22.2 Grafana：`pkg/api/dashboard_permission.go`（已标 Deprecated）

- 两个端点均标注 `Deprecated: true`，注释指向新路径 `/apis/dashboard.grafana.app/v1/namespaces/{ns}/dashboards/{uid}/access`：
  - `GET /dashboards/uid/{uid}/permissions`（`GetDashboardPermissionList`，`:34-74`）：uid 必填 → `getDashboardHelper` 取 dashboard → `getDashboardACL`（`:149-198`）调 `dashboardPermissionsService.GetPermissions` 并映射 `DashboardACLInfoDTO`（`dashboardPermissionMap` 把 `View/Edit` → `PERMISSION_VIEW/EDIT`，附 `PermissionName`）→ `filterHiddenACL`（`:200-...`）。
  - `POST /dashboards/uid/{uid}/permissions`（`UpdateDashboardPermissions`，`:91-140`）：注释明确 **“请求中未包含的既有权限会被移除”**（整表替换语义）；`validatePermissionsUpdate` 校验；构造 `DashboardACL`（UserID/TeamID/Role/Permission）→ 取当前 ACL 并 `append(filterHiddenACL(...))` 以保留隐藏项 → `updateDashboardAccessControl(orgID, uid, isFolder=false, items, acl)`。
- 对照：Grafana 有“按仪表盘 UID 的对象级 ACL（用户/团队/角色）”并有隐藏 ACL 保留逻辑；本平台 §10 只有简化 9 操作角色级 RBAC、无对象级 ACL（与 §21 C14 的 per-object 权限建议相关，非新增差距）。

#### 25.22.3 Grafana：Zanzana `Write` 与 `Mutate*`

- **`Write`（`zanzana/server/server_write.go:17-85`）**：`authorizeWrite(ctx, namespace, cfg)` 门禁 → `getStoreInfo(namespace)` → 转 OpenFGA tuple（`common.ToOpenFGATupleKey` / `ToOpenFGATupleKeyWithoutCondition`）→ `OnDuplicate:"ignore"` / `OnMissing:"ignore"` → **写入前后各调一次 `invalidatePermissionPrincipals(storeInf, writeTuples, deleteTuples)`（后者 defer）**，即写入涉及的 subject 权限缓存立即失效（含失败路径）→ OpenFGA 写；错误若是 gRPC status 则原样透传，否则统一 `failed to perform write request`。
- **Mutate 文件**（非测试合计约 1300 行）：`server_mutate_roles.go`（50 行，CreateRole/DeleteRole → `zanzana.RoleToTuples(roleName, permissions)` 生成/删除 tuples）、`server_mutate_rolebindings.go`（52 行，Create/DeleteRoleBinding → `GetRoleBindingTuple`）、`server_mutate_teambindings.go`（50 行，团队成员元组）、`server_mutate_resourcepermissions.go`（45 行，资源权限）、`server_mutate_org_role.go`（127 行，用户/服务账号/通用 org role 元组更新）、`server_mutate_folder.go`（126 行，folder 增改删 + `listFolderParents` 读父链）；**所有 mutate 的未知/不支持操作只 `logger.Debug("unsupported mutate operation")` 后跳过**（不报错）——统一走 `s.writeTuples(ctx, store, writeTuples, deleteTuples)`。
- 对照：Zanzana 的写入是“操作列表 → tuple 批量增删 + 权限缓存失效”，与 RBAC 的 SQL 直接求值是两套存储模型；本平台不引入（§10/§17）。

#### 25.22.4 SigNoz：EE provider 角色 CRUD、license 约束与事务关联授权

- **`ee/authz/openfgaauthz/provider.go`（337 行）** 组合：`pkgAuthzService`（pkg openfga provider，含 SQL 角色 store）、`openfgaServer`（ee 对象级校验）、`licensing`、`store authtypes.RoleStore`（`sqlauthzstore`）、`registry`、`onBeforeRoleDelete` 钩子。
- **`CheckTransactions`（`:89-121`）**：`authtypes.NewTuplesFromTransactionsWithCorrelations(transactions, subject, orgID)` 同时得到 tuple 与 **correlation map**；`openfgaServer.BatchCheck(tuples)` 后每个事务：自身 `txnID` 授权即通过，否则遍历其 correlationID 任一授权即通过（支持“角色指派/关联”类事务的传递授权）；返回 `TransactionWithAuthorization` 列表。
- **`CreateManagedUserRoleTransactions`（`:166-177`）**：一次 `Write` 写入 managed role 的 grant tuples（用户→角色）与 managed role 的 transaction tuples（角色→权限），即新用户初始化时把 `ManagedRoleToTransactions` 展开成实际 OpenFGA tuple。
- **托管角色 CRUD 与 licensing**：
  - `Create`（`:178-205`）：先 `licensing.GetActive(ctx, orgID)`，无有效 license 返回 `TypeLicenseUnavailable/CodeLicenseUnavailable`；按名查重（已存在→`ErrCodeRoleAlreadyExists`）；`authtypes.NewTuplesFromTransactionGroups(role.Name, orgID, role.TransactionGroups)` 生成 tuples → `provider.Write` → `store.Create`（**OpenFGA tuple 与 SQL role 行双写**，先 tuple 后 SQL）。
  - `Update`（`:210-240`）：license 门禁 + 取既有角色 + `readAllTuplesForRole` 读旧 tuple + `NewTuplesFromTransactionGroups(...updatedRole.TransactionGroups)` 生成目标 tuple + `DiffTuples(existing, desired)` 求增删 → `Write(addition, deletion)` → `store.Update`。
  - `Delete`（`:241-274`）：license 门禁 + 取角色 + **`role.ErrIfManaged()`（托管角色不可删）** + 依次调 `onBeforeRoleDelete` 钩子 + `readAllTuplesForRole` 读全量 tuple → `Write(nil, tuples)` 删除 + `store.Delete`。
  - 其余只读/授权查询方法（`GetByOrgIDAndName`/`List`/`Collect`/`ListByOrgIDAndNames`/`ListByOrgIDAndIDs`/`Grant`/`ModifyGrant`/`Revoke`/`CreateManagedRoles`）全部直接委托 `pkgAuthzService`（SQL store）；`Get` 委托 `provider.store.Get`。
- **EE OpenFGA sqlstore（`ee/authz/openfgaserver/sqlstore.go`）**：相比 OSS（仅 sqlite，§25.19.5），EE 增加 `pg` 分支——要求 `store` 实现 `postgressqlstore.Pooler`（否则 panic `postgressqlstore should implement Pooler`），用 `postgres.NewWithDB(pgStore.Pool(), nil, &sqlcommon.Config{MaxTuplesPerWrite: config.OpenFGA.MaxTuplesPerWrite, MaxTypesPerModelField: 100})`；其余方言报 `invalid_store_type`。
- 对照：SigNoz EE 的“角色 CRUD 需有效 license + OpenFGA/SQL 双写 + 删除前清理 tuple + 事务 correlation 授权”属企业版特性；本平台 §10 简化 RBAC 不复制（非差距），仅作为上游能力边界记录。

#### 25.22.5 obs：`mock-prom.py` 全文要点

- `scripts/test/mock-prom.py`（321 行）头注（`:1-38`）：确定性 Prometheus 模拟（默认 :19099，`MOCK_PROM_PORT` 可改），公式 `value(i) = 100 + (label_hash % 13) + i*7`；`label_hash` = 序列标签集按 key 排序成 `k=v,k=v` 字符串后的 **31 进制滚动哈希对 1000003 取模**；**只吃标签不吃时间**（同一 expr 不同时间窗基线不变，测试可用接口重算）；同时支持 GET query string 与 POST form body。
- 固定数据：**8 个指标**（`http_requests_total` counter、`http_request_duration_seconds` histogram、`process_cpu_seconds_total` counter、`gen_ai_client_token_usage_total` counter、`pg_stat_activity_count` gauge、`redis_commands_processed_total` counter、`kafka_consumer_lag` gauge、`up` gauge，各带 help/unit）；`LABEL_VALUES` 固定 service=`[api-gateway, checkout]`、model=`[qwen-max, qwen-plus]`、pod、host、instance、job=`prom-mock`；`DEFAULT_SERIES` 固定 3 条（api-gateway/checkout/qwen-max，均带 job），**无论 expr 是否含 `by()` 都返回这 3 条**（让“序列数”可对账）；`MAX_POINTS = 60`（6h@5m=73 点会截到 60，保持响应小且稳定）。
- 端点：`/api/v1/label/__name__/values`、`/api/v1/metadata`、`/api/v1/query_range`、`/api/v1/query`、`/api/v1/series`、`/api/v1/labels`、`/api/v1/label/<name>/values`、`/-/ready`（数据源“测试连接”探针）、**`GET/DELETE /__requests`**（记录已收到的查询 path/method/params，供测试核对**实际下发的 PromQL**）；非法表达式（括号不配对、空 expr、以运算符结尾）返回 **HTTP 400 + status=error**，用于覆盖 400 透传链路；`REQ_LOCK` 线程锁保护请求记录。
- 对照：obs 的指标测试数据完全由固定公式生成，断言可独立复算——与 §25.21.5 的“接口重放”模式配套；本平台测试资产记录，非差距。

#### 25.22.6 obs 导入 tags/uid 校验（解上一轮确认 44 待核项）

- `server/internal/dashboard/importer.go`：
  - `uidPattern = ^[A-Za-z0-9_-]{1,64}$`（`:26`）；导入时 `uid` 去空格：为空则 `randomUID()` 并加 warning（`Path:"uid", Code:"uid_generated", Message:"JSON 没有 uid，已生成 …"`，`:105-112`）；不匹配正则直接返回错误“uid 非法：只允许 1-64 位字母、数字、下划线和连字符”（`:112-114`）。
  - `normalizeTags`（`:372-400`）：`nil` → 空数组；非数组 → 错误“tags 必须是字符串数组”；元素非 string → 同错；逐项 `strings.TrimSpace`；**超过 50 runes → 错误 `tag "…" 超过 50 个字符`**（用 `len([]rune(s))` 按字符计）；空串丢弃。
- 结论：**obs 导入已实现与 Grafana 同口径的 tags 约束（必须字符串数组、单项 ≤50 字符）**，并额外做了 UID 正则校验/缺失自动生成 warning；上一轮“OBS 侧待核”已闭合（确认 44）。

#### 25.22.7 obs：`docs/ops/deploy.md` 余下章节与 product 两篇结构

- `docs/ops/deploy.md`（267 行）章节（`grep '^##'`）：1 内部测试上线清单（1.1 网络边界 / 1.2 构建与首次启动 / 1.3 SQLite 容量与保留期 / 1.4 备份与恢复 / 1.5 升级与回滚 / 1.6 日常巡检）；2 **Doris 版（生产，集群已存在）**（2.1 本地/预发一键起 Doris all-in-one / 2.2 小内存必设的客户端参数 / 2.3 建库与授权（Doris 4.1.5）/ 2.4 表自动创建 / 2.5 保留与分区 / 2.6 常见 MEM_LIMIT 排查）；3 演示数据；“存储后端选择（2026-12 起：SQLite 开发 / Doris 生产）”；“外部数据源（开发期 mock / 生产只改地址）”；“本地 mock 的生命周期（避免‘又显示未配置’）”。
- 事实登记：部署文档明确存在 **SQLite（开发/内测）与 Doris（生产）两套存储后端**，与 §24.4 的默认 SQLite/保留期口径不冲突但补充了生产形态；`scripts/doris-dev.sh`、`scripts/doris-dual-run` 等脚本见 §25.17。
- `docs/product/design-system.md`（146 行）：两档密度 token 表（紧凑 dense / 舒适 cozy），实现约定为 `@obs/ui` 的 `Table`/`List` 提供 `density="dense|cozy"`（默认 dense）、页面级用 `data-density` 继承、不做全局开关；另有从 SigNoz 源码固化的 `sg-*` 几何/密度类（只改几何不换 token）；落地步骤第一步“@obs/ui density 变体 + token（1 天）”。**全仓 `grep -rln "data-density\|density=" src` 无任何匹配**（`src/components` 中 `density` 也无命中）——两档密度与 `@obs/ui` density 变体尚未实现，`design-system.md` 该节属规划（O17）。
- `docs/product/interaction-design.md`（152 行）：5 个独有优势、**六个交互模式（P1 QueryBar / P2 ResultArea / P3 DetailDrawer / P4 CrossLink 实体芯片 / P5 空态·加载·错误 / P6 Keyboard）**、跨信号跳转矩阵、三档决策表（照搬/改造/自研超越）、与全局规范衔接、验收方式、本期不做。

#### 25.22.8 第十一轮新发现与确认

| 编号 | 内容 | 证据 | 处理 |
|---|---|---|---|
| 确认 47 | Grafana RBAC mapper-miss 资源采用 dual-check：stack role（空 scope）AND folder 权限；`dualCheckFolderAuthz` 读→folders:read(+view/edit/admin action sets)、写→folders:write(+edit/admin)、未知动词→folders.permissions:write(+admin)；继承沿 folder tree 祖先查 `folders:uid:*`，缓存不含父 folder 时强制重建一次（仍缺只记 error 不拒）；List 在 `*` 通配提前返回前分叉到 folderAuthz，缓存命中 Zookie 回拨 CacheTTL | §25.22.1；`rbac/service.go:1090-1168,1170-1204,1208-1249,1298-1356`、`rbac/store/` | 记录；非差距（无 folder） |
| 确认 48 | Grafana dashboard ACL 端点 `GET/POST /dashboards/uid/{uid}/permissions` 已标 Deprecated，新路径为 K8s `/apis/dashboard.grafana.app/v1/namespaces/{ns}/dashboards/{uid}/access`；POST 为整表替换（未包含的既有权限移除）且保留 filterHiddenACL 项；dashboardPermissionMap View/Edit→PERMISSION_VIEW/EDIT | §25.22.2；`pkg/api/dashboard_permission.go:20-145` | 记录；obs 无对象级 ACL（非差距，与 C14 相关） |
| 确认 49 | Zanzana `Write` 写入前后各失效 subject 权限缓存（后一次 defer）；OpenFGA 写入 ignore 重复/缺失；gRPC status 错误透传。Mutate 操作（roles/rolebindings/teambindings/resourcepermissions/org_role/folder）统一转为 tuple 增删；**不支持的 mutate 操作只 debug 日志后跳过** | §25.22.3；`zanzana/server/server_write.go:17-85`、`server_mutate_*.go` | 记录；非差距 |
| 确认 50 | SigNoz EE provider：`CheckTransactions` 支持 correlation tuple 传递授权；托管角色 Create/Update/Delete 需 `licensing.GetActive`（无 license → TypeLicenseUnavailable），Create 重名报 RoleAlreadyExists；Create 先写 OpenFGA tuple 再写 SQL 行（双写），Delete 先校验 ErrIfManaged→调 onBeforeRoleDelete→读全量 tuple 后删除；其余读/授权查询委托 pkg SQL store；EE OpenFGA 存储支持 sqlite+pg（pg 需实现 Pooler，否则 panic） | §25.22.4；`ee/authz/openfgaauthz/provider.go:89-274`、`ee/authz/openfgaserver/sqlstore.go` | 记录；非差距（EE 企业特性边界） |
| 确认 51 | obs `mock-prom.py`：确定性公式 `100+label_hash%13+i*7`（label_hash 31 进制模 1000003，只看标签）、8 固定指标、固定 LABEL_VALUES 与 3 条 DEFAULT_SERIES（无视 by()）、MAX_POINTS=60、GET+POST、`/-/ready`、`GET/DELETE /__requests` 核对实际 PromQL、非法 expr 返回 400 status=error | §25.22.5；`scripts/test/mock-prom.py:1-90` | 记录；测试资产 |
| 确认 52 | obs 导入校验闭合：UID 正则 `^[A-Za-z0-9_-]{1,64}$`（缺失自动生成并 warning `uid_generated`，非法报错）；`normalizeTags` 要求字符串数组、trim、≤50 runes、丢弃空串——与 Grafana tags 口径一致 | §25.22.6；`server/internal/dashboard/importer.go:26,99-116,372-400` | 关闭确认 44 的“OBS 侧待核”；obs 与 Grafana tags 校验对齐 |
| O17 | `docs/product/design-system.md` 约定 `@obs/ui` 的 `density="dense|cozy"`（默认 dense）+ 页面级 `data-density` 继承，但 **`src/` 全仓 grep `data-density`/`density=` 无命中**（`src/components` 内 `density` 也无匹配）→ 两档密度未落地，文档为规划 | §25.22.7；`docs/product/design-system.md:18-32`、`grep -rln "data-density\|density=" src` | 记录；产品/前端确认是否仍按该规格实施 |

#### 25.22.9 仍未覆盖（下一轮候选）

- Grafana：`rbac/store/queries.go` 与 `permission_store.go` SQL 细节；`buildFolderList/buildItemList`；`pkg/api/dashboard.go` 的 `getDashboardHelper/postDashboard/saveDashboardViaK8s` 正文（保存/版本冲突/权限校验顺序）。
- SigNoz：`ee/authz/openfgaserver` 其余方法（BatchCheck/Write 是否覆盖 pkg 的同名实现）；`pkg/authz/openfgaauthz/provider.go`（pkg 层的 RoleStore 委托细节）；`base.fga` 全文关系模型。
- obs：design-system 两档密度已全仓 grep 确认未落地（O17）；`docs/ops/deploy.md` 1.3–1.6 与 2.x 正文（备份/回滚/Doris 参数）；`docs/product/interaction-design.md` P1–P6 与现有组件实现逐项对照；`scripts/test/ui-metrics.mjs` 断言细节；`scripts/test/mock-prom.py` 其余 230 行。

### 25.23 第十二轮补读（2026-12-22，批次 85–92）

> 目标：按 §25.22.9 候选继续——Grafana RBAC 存储层与 List 构造、`pkg/api/dashboard.go` 的读取/保存/K8s 迁移主流程；SigNoz pkg provider（OSS 角色 CRUD 抛 unsupported、事务检查走 managed-role 预解析）与 `base.fga` 全文；obs `deploy.md` 1.3–1.6 与 2.x 正文、`interaction-design.md` P1–P6、`ui-metrics.mjs` 断言方式。**新发现 O18（deploy.md 自相矛盾）与 O19（Doris 分区只在启动时补的运维风险）**。仍为静态阅读，未运行构建/测试。

#### 25.23.1 Grafana RBAC：`rbac/store` 与 List 构造

- **`store/` 规模**：`queries.go` 85 行、`store.go` 104 行、`models.go` 21 行、`permission_store.go` 256 行、`folder_store.go` 299 行（含测试合计 1451 行，`sql_test.go` 291、`permission_store_test.go` 258、`folder_store_search_test.go` 137）。
- **`queries.go`**：SQL 用 `embed.FS` 加载 `*.sql` 模板（`//go:embed *.sql`，`template.Must(template.New("sql").ParseFS(sqlTemplatesFS, "*.sql"))`），`sqlQueryBasicRoles = basic_role_query.sql`、`sqlUserIdentifiers = user_identifier_query.sql`；`mustTemplate` 找不到模板直接 panic；查询结构体带 `sqltemplate.SQLTemplate`、`Validate()`，表名经 `legacysql.LegacyDatabaseHelper.Table("user")` 等按方言覆盖。
- **`permission_store.go`**：三种 `PermissionStore` 实现——`SQLPermissionsStore`（`GetUserPermissions`/`HasUserPermissions`，构造参数含 `forcePermissionRoleActionIndex`，对应配置 `[authorization] force_permission_role_action_index`；`getPermissionsQuery` 根据该开关切换查询）、`StaticPermissionStore`（包装 `accesscontrol.Service`，走旧权限服务，`getStaticRoles` 调 basic role 查询）、`UnionPermissionStore`（按序组合多个 store 的结果）——Grafana 灰度期间 RBAC 与 legacy 权限可并行提供数据。
- **List 构造**：
  - `buildFolderList(scopes, tree)`（`service.go:1426-1447`）：把每个 `folders:uid:<id>` scope 拆出 id 并**递归加入 `tree.Children(identifier)`**，返回 Items。
  - `buildItemList(scopes, tree, prefix, aliasRootFolderSentinels, allowRootFolder)`（`:1449-...`）：分别维护 `folderSet` 与 `itemSet`；root sentinel 处理有专门注释——`aliasRootFolderSentinels` 为 true 时把根标识同时别名为 `accesscontrol.GeneralFolderUID` 与 `""`（变量与库面板可持久化两种根形态），**但 dashboard/folder 不做别名**，因为 `Folders[""]` 会让任何“一般授权”的人匹配所有根下对象；`allowRootFolder` 控制是否放行 root 项本身。
- 对照：List 路径带 root sentinel 的兼容别名陷阱，本平台无 folder/variables 作用域模型，不涉及。

#### 25.23.2 Grafana：`pkg/api/dashboard.go` 读取/保存/K8s 迁移主流程

- **`getDashboardHelper`（`:283-300`）**：统一走 `DashboardService.GetDashboard({UID, OrgID, K8sGetAPIVersion})`，任何错误都映射为 **404 "Dashboard not found"**。
- **`GetDashboard`（`:69-130+`）**：
  - 取 `apiVersion` 查询参数传入 helper；
  - 若启用 public dashboards：查 `FindByDashboardUid`，非 NotFound 错误 → 500；命中且（license 开启 email sharing 或…）设 `publicDashboardEnabled`；
  - 数据仅在 `id`/`uid` 两个 key、其它内容缺失时判为无效 JSON → **500**；unified storage 不在 spec 里放 id，因此补写 `dash.Data.Set("id", dash.ID)` 保持 API 兼容；
  - 权限评估（按 `dashboards:uid:<uid>` scope）：`canSave` ← `dashboards:write`；`canEdit = canSave`，但 deprecated 配置 `ViewersCanEdit` 为 true 时强制为 true；`canDelete` ← `dashboards:delete`；`canAdmin` ← `dashboards.permissions:write`。
- **`postDashboard`（`:379-435`）**：
  - 拒绝 `cmd.IsFolder`（400，去 folders 端点）；
  - `cmd.Dashboard.Map()` 失败 → 400；
  - **`LooksLikeV2Spec(spec)` 且无 K8s wrapper → 400**（附 `LooksLikeV2SpecMessage` 提示：要么带 apiVersion 并用 spec 包装）；
  - 若 `LooksLikeK8sResource(spec)`：对 `apiVersion` 属于 dashboards 组的：**root 不得含 `id`**（400）、**必须含 `spec`**（400）；若含 `uid` 则从对象删除并 `SetName(uid)`；并打 `DEPRECATION WARNING: Accepting k8s style dashboard in legacy /api/dashboards/db`；`apiVersion==""` → 400；非 dashboard 组 → 400；
  - 否则（传统 JSON）：**默认设 `apiVersion = dashboardsV0.APIVERSION`**——注释解释：v0 让 apiserver mutate hook 剥掉 uid/version/id 而不跑 v1 schema 迁移，从而保留 legacy 调用者的面板内容；随后交 `saveDashboardViaK8s`。
- **`saveDashboardViaK8s`（`:436-520+`）**：解析 apiVersion；**`spec.title` 必填**（400）；namespace 由 `hs.namespacer(orgID)` 得出；用 dynamic client 指向 dashboard 资源；把放在 spec 里的 `uid`/`id`/`version` 提升为 k8s 元数据后从 spec 删除（让 apistore mutate hook 看到干净 spec）；重置 `kind:"Dashboard"`、namespace、清空 annotations/labels、删除 `status` 与 `access`（注释：调用方可能复制了 `/dto` 对象）；`meta.SetUID("")`/清 resourceVersion/finalizers/managedFields、`SetFolder(cmd.FolderUID)`、`SetMessage(cmd.Message)`；`name` 为空且 spec 有 uid 则用之；**legacy 数字 id 解析 `resolveLegacyInternalID`**：未知 id → 404、歧义 id → 500、传入 uid 与 id 指向不同仪表盘 → 400；若 name 非空且未取到 old 则 `client.Get`，NotFound 记 nil，**其它错误（含 403）经 `apierrors.ToDashboardErrorResponse` 原样透传**；`isCreate = old == nil`。
- 对照：Grafana 经典 REST 已基本是 K8s API 的兼容壳（v0/v1 分派、LegacyInternalID 解析、权限 scope 逐 uid 评估）；obs 采用直接 REST + SQLite/version 409（§9/§21 C14），非照搬对象。

#### 25.23.3 SigNoz：pkg provider（OSS）与 EE provider 的能力分界

- **`pkg/authz/openfgaauthz/provider.go`（212 行）**：
  - `Start/Healthy/Stop`、`BatchCheck`、`Write`、`ReadTuples`、`ListObjects` 委托底层 openfga server；
  - **授权读写**：`Grant` 生成 `role#assignee` tuples 写 OpenFGA；`Revoke` 删同类 tuples；**`ModifyGrant` = 先 `Revoke(existingRoleNames)` 再 `Grant(updatedRoleNames)`，两次独立 `Write`（非原子，中途失败会留下空授权）**；
  - `CreateManagedRoles` 只在 SQL 事务里 `store.Create`（不写 tuple）；
  - **`CreateManagedUserRoleTransactions`（OSS）只是 `Grant(signoz-admin, user)`**——与 EE 版（写 grant + managed-role transaction tuples）不同；
  - **`Create/Update/Delete` 返回 `TypeUnsupported + ErrCodeRoleUnsupported("not implemented")`**——OSS 不支持自定义角色 CRUD；EE 覆盖为带 license 校验 + OpenFGA/SQL 双写（§25.22.4）；
  - `CheckTransactions`：`NewTuplesFromTransactionsWithManagedRoles(transactions, subject, ...)` 返回 `tuples, preResolved, roleCorrelations`；tuples 为空直接返回预解析结果；否则 `BatchCheck` 后 `NewTransactionWithAuthorizationFromBatchResults`——**OSS 在代码侧预解析托管角色 + 角色关联（roleCorrelations），EE 则在 OpenFGA 做对象级 selector + correlation tuple 检查**；
  - 其它只读方法委托 `store`（`Get/GetByOrgIDAndName/List/Collect/ListByOrgIDAndNames/ListByOrgIDAndIDs`）。
- **`ee/authz/openfgaschema/base.fga`（64 行，module base）**：
  - `organization`：read/update ← `[user, serviceaccount, role#assignee]`；
  - `user`、`serviceaccount`：create/list/read/update/delete/attach/detach ← `[user, serviceaccount, role#assignee]`；
  - `anonymous`：无 relation（纯 subject 类型）；
  - `role`：`assignee: [user, serviceaccount, anonymous]` + create/list/read/update/delete/attach/detach ← `[user, serviceaccount, role#assignee]`；
  - `metaresource`：create/list/read/update/delete/attach/detach/**block** ← `[user, serviceaccount, role#assignee]`，其中 **`read` 额外允许 `anonymous`**（对应首轮确认的匿名 read public-dashboard 语义）；
  - `telemetryresource`：仅 `read: [user, serviceaccount, role#assignee]`（schema 层只允许读）。
  - 全模型关系值统一 `user/serviceaccount/role#assignee`（匿名仅 meta read）；没有 folder/team 类型——与 OSS 只有 4 托管角色的简化授权一致。
- 对照：OSS=SQL 角色存储 + 4 托管角色 + 预解析事务检查（不支持自定义角色 CRUD）；EE=+OpenFGA 对象级 + 角色 CRUD（license）；本平台 §10 简化 RBAC 不复制（非差距）。

#### 25.23.4 obs `deploy.md` 1.3–1.6 与 2.x 正文；新发现 O18/O19

- **1.3 SQLite 容量与保留期**：实测 ≤70 万 span / ≤500MB 主要接口亚秒，1600 万行时 `/facets`、`/problems/{id}`、`/rootcause` 15s 超时；内测建议 `OBS_RETENTION_KEEP=3d~7d`；看 `/api/v1/platform/storage` 的 warnings/spans/库大小，超 500MB 缩短保留或接 Doris；保留任务每小时一次，缩小保留期不会立刻缩文件，`VACUUM` 需约 2 倍磁盘并锁库（建议停服后执行）；演练 `obs prune --keep 7d --dry-run`。
- **1.4 备份与恢复**：SQLite 版有**两个库**——`OBS_SQLITE_PATH`（默认 `/data/obs.db`）与同前缀 **`.control` 控制面**（审计/Prompt/标注/命名空间注册表等），备份必须含两者及 WAL/SHM；流程为停服→`docker run alpine tar czf`→启动；恢复先 `down` 清空卷再解包；**不建议运行中 `cp obs.db`**（WAL 可能未合并）；升级前必须先备份。
- **1.5 升级与回滚**：先备份→保留旧 tag→`docker-build.sh`→`up -d`→查 `/healthz` 与 `/api/v1/platform/storage`；**不承诺跨版本 schema 迁移**（无数据迁移工具，涉及表结构时停服删 `obs.db` 及 `.control`/WAL/SHM 后启动重建空库，数据靠 1.4 备份）；分析面与控制面两个库别漏。
- **1.6 日常巡检**：`docker compose ps`、`docker stats --no-stream`、`logs --tail=100`、`curl /healthz`、`curl /api/v1/platform/storage | jq '{driver,db_bytes,spans,warnings}'`；unhealthy 看 `docker inspect .State.Health`；页面空但接口有数据先查时间范围/命名空间；**同一台 Docker 主机不能同时起两套（固定 `container_name: obs-platform`）**，需改 container_name/`-p`/三个宿主机端口。
- **2 章 Doris 版**：标题写“Doris 版（生产，集群已存在）”，控制面仍是 SQLite `.control`（必须挂卷），版本固定 **Apache Doris 4.1.5**（跨版本有方言坑），`OBS_DORIS_DSN` 走 MySQL 协议（FE 9030，`user:pass@tcp(host:9030)/obs?parseTime=true`），每环境独立 database；**2.2 客户端参数**：`OBS_DORIS_EXEC_MEM_LIMIT`（每条连接 `SET exec_mem_limit`，本地 64MB / 生产按 BE 放大）、`OBS_DORIS_PARALLEL=1`（`parallel_pipeline_task_num=1`）、`OBS_DORIS_QUERY_TIMEOUT=30` 秒，贴在连接上非全局；**2.3 建库授权**：Doris 4.1.5 **只认带 `_PRIV` 的权限名**（`GRANT SELECT ON ...` 会语法报错），最小权限 `SELECT_PRIV/LOAD_PRIV/ALTER_PRIV/CREATE_PRIV/DROP_PRIV`，不给 ADMIN/NODE；**2.4 自动建表**：`OBS_DORIS_AUTO_SCHEMA=1` 启动时缺核心表（spans/eval_scores）才执行内嵌 `CREATE TABLE IF NOT EXISTS`（`db.go:Open`，已有表跳过），**不会给老表加列**，升级需手工 ALTER 或删库重建；**2.5 保留与分区**：`spans` 与 5 张分钟聚合表（`metrics_1m`/`trace_1m`/`tool_1m`/`error_1m`/`edge_1m`）按天分区（RANGE epoch ms），**`traces`/`sessions` 不分区**（唯一键无时间列）；分区由应用启动时 `ensurePartitions`（`server/internal/store/doris/maintenance.go`）对“今天 −2 天 ~ +10 天”幂等补建，**只在启动时补——连续跑过 10 天后新一天数据会因无分区写入失败**；retention worker 每小时：配了 `OBS_RETENTION_KEEP` 走 `PruneKeep` 对 6 表 `DROP PARTITION`（整天粒度，3h/24h 等同），未配走 `Prune` 按 `OBS_RETENTION_CONTENT_DAYS`/`METADATA_DAYS` 做 `DELETE`（成本高）；**2.6 MEM_LIMIT 排查**：症状 500 / `MEM_LIMIT_EXCEEDED` / `MEM_ALLOC_FAILED`，先查进程 environ 确认 `OBS_DORIS_*` 进了环境，看 `doris-dev.sh status/logs` 的 BE mem_limit 与 cgroup OOMKill（日志是 `Killed` 非 SQL 报错），降低参数（32MB/15s 或 2100m 容器），生产按物理内存比例。
  - 2.6 末尾注记：**ClickHouse 后端已移除（2026-12）**，`--storage=clickhouse` 返回明确错误；**Doris 接入进度**：分析接口已按 P2–P6 接完（仅 `Analytics`/`TableStats` 返回“尚未实现”），本地实测通过，进度以 `docs/doris/full-review.md`（文件存在）为准；**生产集群复跑与保留策略验收完成前，生产继续用 SQLite，Doris 只做开发/预发联调**。
- **新发现 O18（deploy.md 自相矛盾）**：`docs/ops/deploy.md:92` 节标题“Doris 版（生产，集群已存在）”与 `:209`“存储后端选择（2026-12 起：SQLite 开发 / Doris 生产）”把 Doris 定为生产后端，但 `:200-201` 明说“生产集群复跑与保留策略验收完成前，生产继续用 SQLite，Doris 只做开发/预发联调”——同一文档对“生产是否已切 Doris”给出相反结论，需统一口径。
- **新发现 O19（Doris 分区运维风险）**：`ensurePartitions` 只在进程启动时补建“今天 −2 ~ +10 天”分区且无后台续建；进程连续运行超过 10 天后新一天的数据写入会失败（文档已警示“长跑实例需定期重启”），属已知运维约束但在生产形态下是定时炸弹；需确认是否有计划任务/重启策略兜底（本轮未查部署脚本）。

#### 25.23.5 obs：`interaction-design.md` P1–P6 摘录

- P1 QueryBar：`[信号/范围芯片] [chips 输入] [运行] [视图切换] [刷新]`；chips↔DSL 双向同步；补全字段来自 `/api/v1/logs/fields` 等；**回车提交、`Shift+Enter` 换行**；URL `?filter=&from=&to=` 可深链；空输入=全量；非法表达式就地报错不清空结果。
- P2 ResultArea：四视图 `List / Table / Chart / Live`（按模块裁剪），切换不重置查询与 from/to；游标分页 `nextCursor`（加载更多追加不跳滚动）；**>350 行启用虚拟滚动（行高 28），>5000 行截断并明确提示**；空态/错误/骨架三件套。
- P3 DetailDrawer：行点击右侧抽屉不跳页、`Esc` 关闭、`j/k` 上下切换；`?activeId=` 可深链；抽屉=标题区（实体芯片）+Tabs+属性表+关联区。
- P4 CrossLink 实体芯片：trace（显示后 16 位，hover 全 ID+复制）、span、service、app、session、host、metric 七类实体跳转与深链参数表；跳转保留时间窗与 namespace，靠浏览器后退返回（不自造历史栈）；跨区跳转不清过滤条件。
- P5 空态/加载/错误/未实现：无数据给一个可执行动作；骨架屏**超过 800ms 才显示**；出错原地错误块（错误码+中文原因+重试），不整页白屏/不弹 toast 了事；未实现页面明确“未接入”（501 文案）。
- P6 键盘（本期范围）：`Esc` 关抽屉/弹层、`j/k` 列表上下移动、`o/Enter` 打开详情、`w` 链路切瀑布/统计、`/` 聚焦查询条、`?` 快捷键帮助；**`⌘K` 全局搜索本期不做**。
- 说明：本节只登记文档规定；与现有组件实现逐项对照留待下轮（§25.23.6）。

#### 25.23.6 第十二轮新发现与确认

| 编号 | 内容 | 证据 | 处理 |
|---|---|---|---|
| O18 | `docs/ops/deploy.md` 自相矛盾：`:92` 节标题“Doris 版（生产）”与 `:209`“SQLite 开发 / Doris 生产” vs `:200-201`“生产继续用 SQLite，Doris 只做开发/预发联调” | §25.23.4；`docs/ops/deploy.md:92,200-201,209` | 记录；建议统一为当前真实状态（SQLite 生产/Doris 预发或更新进度） |
| O19 | Doris `ensurePartitions` 仅在启动时补“今天 −2 ~ +10 天”分区；进程连续运行 >10 天新一天分区缺失将导致写入失败（文档要求定期重启） | §25.23.4；`docs/ops/deploy.md:165-180`、`server/internal/store/doris/maintenance.go`（按文档引用） | 记录；建议加后台定时补分区或明确运维重启策略 |
| 确认 53 | Grafana RBAC store：SQL 模板 `embed.FS`（`basic_role_query.sql`/`user_identifier_query.sql`），`SQLPermissionsStore` 受 `force_permission_role_action_index` 影响，`StaticPermissionStore`（legacy accesscontrol）与 `UnionPermissionStore` 可组合 | §25.23.1；`rbac/store/queries.go:1-85`、`permission_store.go` | 记录；非差距 |
| 确认 54 | Grafana List 构造：`buildFolderList` 递归加 children；`buildItemList` 的 root sentinel 只对变量/库面板别名（`""` 与 GeneralFolderUID），dashboard/folder 故意不别名以防 `Folders[""]` 命中所有根对象 | §25.23.1；`rbac/service.go:1426-1452` | 记录；非差距 |
| 确认 55 | Grafana `GetDashboard`：404 统一映射；public dashboard 元信息与 license 特性；仅 id/uid 的无效数据 → 500；unified storage 补写 id；按 `dashboards:uid:<uid>` 评估 canSave(write)/canDelete(delete)/canAdmin(permissions:write)，`ViewersCanEdit` 强制 canEdit=true | §25.23.2；`pkg/api/dashboard.go:69-130,283-300` | 记录；obs 无 public dashboard/ViewersCanEdit（§17 不做） |
| 确认 56 | Grafana `postDashboard`：拒绝 folder；无 wrapper 的 V2 spec → 400；k8s 资源 root 禁 id、必须有 spec、uid 提升为 name、打印 deprecation warning；legacy JSON 默认 v0alpha1 以保留面板内容；`saveDashboardViaK8s` 提升并剥离 spec uid/id/version、重置 k8s 元数据/status/access、title 必填、legacy internal ID 404/500/400 约定、403 经 ToDashboardErrorResponse 透传 | §25.23.2；`pkg/api/dashboard.go:379-520` | 记录；C14 版本错误对照（Grafana 412 在 apiserver，见 §25.15） |
| 确认 57 | SigNoz pkg（OSS）provider：Grant/Revoke 写删 `role#assignee` tuples，`ModifyGrant` 为 Revoke+Grant 两次非原子 Write；`CreateManagedRoles` 仅 SQL 事务插入；`CreateManagedUserRoleTransactions` 仅授予 signoz-admin；**Create/Update/Delete 返回 ErrCodeRoleUnsupported**；`CheckTransactions` 用 `NewTuplesFromTransactionsWithManagedRoles` 预解析 + 角色关联 | §25.23.3；`pkg/authz/openfgaauthz/provider.go:111-212` | 记录；与 EE 分界已完整（§25.22.4） |
| 确认 58 | `ee/authz/openfgaschema/base.fga`（64 行）：organization/user/serviceaccount/role/metaresource/telemetryresource + 空 anonymous；role.assignee=[user,serviceaccount,anonymous]；metaresource 动作含 block 且 read 额外允许 anonymous；telemetryresource 仅 read；无 folder/team 类型 | §25.23.3；`ee/authz/openfgaschema/base.fga` | 记录；与 OSS 4 托管角色模型一致 |
| 确认 59 | obs deploy 备份必须同时含 `obs.db` 与 `.control`（及 WAL/SHM）；不支持跨版本 schema 迁移（需要时删库重建）；SQLite 保留 3d~7d 建议 + VACUUM 需约 2 倍磁盘并锁库；同机禁止双实例（固定 container_name）；Doris 4.1.5 权限名必须 `_PRIV` | §25.23.4；`docs/ops/deploy.md:31-91,131-210` | 记录；与 §24.4 保留口径并存（3h 演示/3d~7d 内测） |
| 确认 60 | Doris 分区/自动建表：`spans`+5 张分钟聚合表按天分区，`traces`/`sessions` 不分区；`OBS_DORIS_AUTO_SCHEMA=1` 仅 `CREATE TABLE IF NOT EXISTS` 不加列；`PruneKeep` 整天 DROP PARTITION，未配则按 CONTENT/​METADATA 天数 DELETE；ClickHouse 已移除 | §25.23.4；`docs/ops/deploy.md:142-210` | 记录；与 O19 一并关注 |

#### 25.23.7 仍未覆盖（下一轮候选）

- Grafana：`pkg/api/dashboard.go` `saveDashboardViaK8s` 520 行之后（版本冲突/overwrite/trims、响应 DTO）与 `saveDashboard`/`GetDashboardVersions` 正文；`rbac/service.go` 的 `buildFolderList` 后 `buildItemList` 余下 60 行与 `listPermissionWithFolderAuthz` 余下部分；`rbac/store/folder_store.go`。
- SigNoz：`ee/authz/openfgaserver/sqlstore.go` 已读，但 `pkg/authz/openfgaauthz/provider.go` 第 1–110 行构造/字段未读；`sqlauthzstore` 的 RoleStore 具体实现（前轮读过目录/方法名，未读 SQL 细节）；`base.fga` 条件（conditions）无。
- obs：`interaction-design.md` P1–P6 与现有组件/页面逐项核对（QueryBar 回车提交、`j/k`、`w`、`/`、`?`、`activeId` 深链、>350 行虚拟滚动、800ms 骨架延迟、`nextCursor` 分页、5000 行截断等）；`docs/ops/deploy.md` 3 章演示数据与“存储后端选择”“外部数据源”“本地 mock 生命周期”正文；`docs/doris/full-review.md`；`ui-metrics.mjs` 断言细节（`res.push` 封装在局部 helper 中）。

### 25.24 10 轮整体 Review Loop 记录（2026-12-23，整改后完整复跑）

> 统一约束：每轮均实际执行 `npx tsc --noEmit`、`go build ./...`、`go test ./server/...`（以下“构建/测试/TS”列均已通过），再按当轮主题执行静态审查与回归脚本；每轮日志为 `/tmp/loop-R1.log` … `/tmp/loop-R10.log`（仅临时调试，不在仓库）。独立 auditor 指出的缺口在循环前完成整改：§15 计数 50→47、§21.3 行状态全部 ✅、§23.2 旧差距文案移除、C5 DataFrame/Field 模型与 9 条单测、B3 `__name__=~` 远端回退、C12 refresh 0/1/2 请求数断言、UI 入口 bundle 同步、OpenAPI lint 脚本。

| 轮次 | 构建/测试/TS | 静态审查与回归脚本 | 发现 | 修复/动作 | 证据 | 风险/备注 |
| --- | --- | --- | --- | --- | --- | --- |
| R1 | ✅ tsc / build / `go test ./server/...` | `openapi-lint.py`、`api-contract.py`、`git diff --check` | OpenAPI lint 初版把合法 `$ref` 响应误报为缺 description | lint 改为解析 response `$ref` 后校验 description | 168 paths / 216 ops、`unresolved_refs=0`、`missing_descriptions=0`、api-contract 115/115、diff check 通过 | 无 |
| R2 | ✅ tsc / build / `go test ./server/...` | `frontend-selftests.mjs`（7 套）、`fieldconfig-selftest.mjs`、diff check | C5 单测初跑 2 项失败：用例把 organize 的字段索引名/merge 共同 key 构造错；实现需确认按原字段名与共同 key 行为 | 修正单测输入期望（保留真实实现断言）；补齐 B1 5 类型、B2 QuickFilters、C4 panelData、C9 layout/timeRange、D13 docDiff 单测 | frontend-selftests 7 套全部通过；fieldConfig 9 项通过 | 无 |
| R3 | ✅ tsc / build / `go test ./server/...` | `dialect-check.py`（32/32）、空库隔离实例 `e2e-llm.py`（42/42） | LLM E2E 脚本仍调用已下线 `/patterns`、`/dashboards` 路由 | 更新 `scripts/test/e2e-llm.py` 为当前路由/空库兼容断言 | dialect-check 32/32；e2e-llm 42/42（全新空库） | 无 Doris 集群，`doris-dual-run.py` 未跑；Doris Go 单测通过 |
| R4 | ✅ tsc / build / `go test ./server/...` | `ui-metrics-dashboard-studio.mjs` | C12 初版以绝对次数 1 断言失败（StrictMode 双请求），且测完未切回原 dashboard 导致后续行折叠超时 | C12 改为相对增量断言（range→仅 refresh=2 增加；依赖变化→仅 refresh=1 增加），并导航回原 dashboard | 87/87 通过（含 refresh 0/1/2 请求次数） | 无 |
| R5 | ✅ tsc / build / `go test ./server/...` | `openapi-lint.py`、`api-contract.py`、`git diff --check` | 无 | 无 | 213/213 路由、115/115 实测、OpenAPI fields 全通过、diff check 通过 | 无 |
| R6 | ✅ tsc / build / `go test ./server/...` | `frontend-selftests.mjs`（7 套）、`dialect-check.py`（32/32）、文档一致性脚本 | 文档/测试一致性复核发现并修正：C11 规格残留 draft 字样且缺 >100 facets 测试；§19 开头仍有“未实跑”旧句；B1/B2/C4/C9/D13 缺显式回归 | §7.0/§21 C11 删除 draft 并补 `TestListDashboardFacetsCompleteBeyondFirstHundred`（120 条）；更新 §19.1/§19.7/§19.8；补 5 套前端单测并接入 §23.1/§23.3 | 7 套前端单测通过；120 条 facets 测试通过；`DOCS_CONSISTENT §15=47 §21.3=0 stale §23.2=0 stale` | 无 |
| R7 | ✅ tsc / build / `go test ./server/...` | `ui-metrics-dashboard-studio.mjs`（87/87）、shell/node/python 语法检查 | 无 | 无 | 87/87；`bash -n`/`node --check`/`py_compile` 全部通过 | 无 |
| R8 | ✅ tsc / build / `go test ./server/...` | `openapi-lint.py`、`go vet ./server/...`、空库隔离实例 `e2e-llm.py`（42/42） | 无 | 无 | OpenAPI lint 通过；vet 无输出；e2e-llm 42/42 | 无 |
| R9 | ✅ tsc / build / `go test ./server/...` | `frontend-selftests.mjs`（7 套）、`api-contract.py`、`git diff --check`、文档一致性脚本 | 无 | 无 | 7 套前端单测通过；115/115；§15=47/§21.3 0 stale/§23.2 0 stale | 无 |
| R10 | ✅ tsc / build / `go test ./server/...` | 全量相关回归：`openapi-lint.py`、`api-contract.py`、`frontend-selftests.mjs`、`fieldconfig-selftest.mjs`、`ui-metrics-dashboard-studio.mjs`、`dialect-check.py`、空库 `e2e-llm.py`、UI 入口校验、diff/文档一致性 | 先前曾因恢复 `server/web/ui/index.html` 导致跟踪入口指向旧 bundle；已改正为保留最新构建产物 | 执行最新 `npx vite build` + `go build -o /tmp/obs-rework`，校验 index.html 引用的 assets 存在；同步 §23.1/§23.3/§26 | 168 paths/216 ops；115/115；frontend 7 套 + fieldConfig selftest 通过；UI 87/87；dialect 32/32；e2e 42/42；`UI_ENTRY_OK ['./assets/index-OqwB_6YT.js', './assets/index-DpM6O96z.css']`；diff/文档一致 | 未执行需外部 Doris 集群的 `doris-dual-run.py` |

结论：10 轮全部完成且每轮均含发现/修复/证据/风险记录；所有发现均已在本轮修复并复验，无遗留 P0/P1/P2 差距。

## 26. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-12-21（第一版） | 9 分钟初稿，证据不足，已作废 |
| 2026-12-21（第二版） | Grafana 源码级重写，覆盖 Dashboard JSON、面板编辑、导入导出、菜单/URL/迁移 |
| 2026-12-21（最终版） | 全量扫描 SigNoz 316 文件/43,103 行与 Grafana 1,391 文件/203,939 行；合并两家优点；新增统一 QuerySpec/Compiler、平台 display overlay、capability-aware stats/import、动作级权限、面板查询预算、键盘/响应式仪表盘编辑与分阶段验收 |
| 2026-12-21（新项目版） | 删除项目历史兼容约束；新增独立 `/explore`、Grafana 能力映射、Dashboard 版本历史；明确 Grafana JSON 迁移仅属于外部导入协议 |
| 2026-12-22（源码深读版） | 按状态机和数据流复核 Explore、Signal Explorer、Rich History、Quick Filters、Inspect、fieldConfig、变量时间、Panel Editor、保存/版本、错误与缓存；新增 Saved Views 服务端资源，修正 Panel Editor 为实时工作副本语义并补上游 TODO 缺口 |
| 2026-12-22（完整实现版） | 将唯一指标协议收敛到 Grafana `PromQuery + DataQueryRequest/targets[]` 并移除旧 metrics 与 infra 兼容层；完成 Metrics/Explore/Saved Views、Dashboard Browse/Edit/Save/Version、Panel Time/Compare、全 P1 面板、fieldConfig、ComponentSpec 四入口、权限/审计、服务端并发去重与缓存；补 45 项 Chrome 回归、导入往返、权限和 OpenAPI 契约测试 |
| 2026-12-22（实现复核版） | 基于同级 `../signoz-0.156.0` / `../grafana-13.4.0` 做源码级复核：修正头部状态/编号/源路径/证据索引/缺失表与端点，按实际代码重写 §15（47 项：32 [x] / 15 [ ]）与 §19（已完成/部分完成/未完成分类 + A/B/C/D 差距清单 + 上游源码对照 + P0/P1/P2 优先级）；明确宣称“全 P1 面板已完成”不成立，补列 Table 排序分页、transformations、dashboard/panel links、auto refresh、变量 refresh、Builder 类型感知、Quick Filters stale exclusion、Saved View deep link、旧 dashboards 表、固定 true 断言等差距 |
| 2026-12-22（详细审计文档版） | 新增 §20 逐能力状态总表（111 行，按 6 个子域）、§21 逐项差距规格（P0/P1/P2，含上游要点/当前实现/DoD/回归要求）、§22 上游源码精读笔记（SigNoz 5 大模块 + Grafana 18 个主题，全部核对到源码行号）、§23 测试覆盖矩阵与缺失测试清单、§24 常量/术语/差距索引；修正 §20 交叉引用，补充 §22.11 面板时间对比/覆盖、§22.18 Grafana Browse/Manage 与 Recently Viewed；本轮仅写文档不改代码 |
| 2026-12-22（深挖计划版） | 新增 §24.5 后续源码深挖优先级计划：前置 0A 门禁实跑 / 0B 引用与覆盖账本，第 1 梯队指标中心→查询内核→Explore→面板管线→仪表盘编辑/保存，第 2 梯队导入/基础设施/权限/契约/Browse，第 3 梯队测试补齐/文档拆分/上游收尾；给出每批必读文件、要回答的问题、已知 gap、产出与工作量 S/M/L |
| 2026-12-22（逐行深挖版） | 新增 §25 逐行深挖核对记录（批次 1–9）：覆盖账本、指标中心/查询内核/Explore/面板管线/仪表盘/导入/基础设施/权限/Browse 的逐项源码核对事实、12 条深挖新发现（D10 导入早退丢面板、B10 失败刷新丢图、B9 math 仅四则、A7 Inspect 选项模型、单位口径不一致、QuickFilters 清除语义、PanelEditor stacked 假切换/无持久化、组件推断超 registry、MetricFormula 死代码等）；更正旧结论（step 已消费、x_obs.unknown 不存在、unknown datasource 只 warning、QueryCard 有 hide/disabled、PaneTab 存在等）；同步更新 §7.9/§8.1/§9.2/§15.2/§18.2/§19/§20/§21/§22/§24 与行号引用 |
| 2026-12-22（第二轮补读版） | 新增 §25.13–§25.13.12：补读 obs `control/dashboards.go` 全文/`docDiff`/变量栏/`components/infra`，Grafana `DashboardScene` 保存·dirty·未保存状态机/`PanelEditNext/hooks`（持久化 key、默认宽度公式）/5 个白名单 transformer 精确语义/`DashboardMigrator` 版本链/`VariableEditorForm`/Browse/`PanelTimeRange`/`AccessControlAction`，SigNoz `Inspect` 子组件/`SavedViews` 动作与 AuthZ/`InfraMonitoring` 范围对照；新增 D13（docDiff 未忽略渲染字段）与 5 条确认项；更新 §21 C5 DoD、§21.3、§24.3、§25.12 与文档导航 |
| 2026-12-22（第三轮补读版） | 新增 §25.14–§25.14.10：补读 obs 测试（dashboards/saved_views/infra API）与 `PanelTimeRangeDrawer`/变量编辑器/`PanelRenderer` colorMode，Grafana `QueryEditor/*` 剩余组件、保存侧 `useDashboardSaveChanges`/`SavePendingChangesForm`/`SaveDashboardAsForm`、`SearchResultsTable`、`validateVariableName`、`DashboardScene` 预定义变量/进入编辑/模式守卫，SigNoz `Inspect/GraphView`/`ExpandedView`、`SavedViews` 行操作与 AuthZ、`InfraMonitoringK8sV2/Pods`；**更正** `colorMode` 已生效仅 `zoomBehavior` 运行时未用；确认 Grafana Alert 卡只读；新增 D14 测试缺口与 O1/O2 观察项 |
| 2026-12-22（第四轮补读版） | 新增 §25.15–§25.15.9：补读 Grafana 后端 RBAC（`pkg/services/accesscontrol` 权限模型/scope/角色/`/api/access-control` 与 412+version-mismatch 错误码）、`DashboardScene` 剩余方法/变量/链接/模式守卫、`QueryCard`/`saving/shared`、SigNoz 后端 OpenFGA AuthZ（`pkg/authz`/tuple/selector/中间件/`signozauthzapi`）、`Inspect` popover/TableView、`SavedViewsHeader`/`getSavedViewPath`、K8s attr keys，obs `access.tsx`/`api-contract.py`/`studio waitFor`；`/api/v1` 路由与 OpenAPI 213↔213 双向零差集；**D5 扩大**（waitFor 静默失败+固定 true）、C14 补 412/status 与 overwrite 证据、O3（审计说明静态）；A7 移到 21.2 |
| 2026-12-22（第五轮补读版） | 新增 §25.16–§25.16.9：补读 SigNoz OpenFGA AuthZ 实现（base.fga 模型、provider Role CRUD 未实现改走 SQL store、CheckTransactions 预解析 managed roles、signozauthzapi Check、前端 authz 常量 20s/50/50ms）、Grafana 后端保存校验（412 version-mismatch/overwrite、per-object `dashboards:uid:` 权限）、manage-dashboards 页面清单、QueryEditor Body/DetailsSidebar/OptionField/SidebarCard/TransformationCard、DashboardScene 1990-2260（样式复制粘贴、changePanelPlugin、loadView 取消与 editPanel hold）、accesscontrol legacy 表达式；obs api-ui-consumer 十类断言、check.sh/run-all.sh（每套件重启避免 OOM、pprof 抓取）、OpenAPI 8 端点字段级抽查一致；新增 O4/O5 观察项 |
| 2026-12-22（第六轮补读版） | 新增 §25.17–§25.17.7：补读 Grafana QueryOptionsOverlay/DetailsSidebar/StackedEditor（覆盖式侧栏/inert+blur/onBlur 校验/滚动同步/StackedAddBar）、manage-dashboards 导入入口（DashboardImportK8s）、basic_role_db_seed/database seeder（serverlock+批量 500+RoleStore 只载 fixed/plugin 角色）；SigNoz sqlauthzstore 角色 CRUD、openfgaserver/ee/authz 分层、10 个 K8s 实体列数 5–18 与 generated inframonitoring API、authz devtools；obs docs/ops/testing.md 三层策略、scripts/README、dialect-check/doris-dual-run/e2e-llm/gt-dataset/gt-check；OpenAPI 全量结构 lint 通过（216 ops/0 缺 summary/0 缺响应/35 refs 全部可解析）与请求 schema 抽查，新增 O6/O7 与确认 19–23 |
| 2026-12-22（第八轮补读版） | 新增 §25.19–§25.19.8：41 个 UI 套件门禁盘点（D15 扩大为 9 个未接线）、`api/openapi.yaml` 全量 schema 校验（D16：28 处缺 description + 3 处嵌套 pointer ref）、Grafana `DashboardScene` 剩余段/`QueryEditorContextWrapper`/coauthoring/`pkg/services/authz` 灰度与影子校验、SigNoz `coretypes/authtypes` 注册表/`openfgaserver` 剩余段/EE 对象级校验与路由 `CheckResources`、`docs/product` 五篇（O11 基准 `/tmp` 漂移、O12 known-issues P1、O13 OSS/EE AuthZ 分层）与确认 29–34 |
| 2026-12-22（第九轮补读版） | 新增 §25.20–§25.20.7：Grafana 导入 V2/分包组件与 Public/Snapshot 列表页、`pkg/services/authz` 内部（RBAC 服务求值器/ParentFolder/ActionSets/30s+2min 缓存/singleflight、Zanzana 嵌入式 OpenFGA、`PrepareLegacyCheck` 深拷贝）、SigNoz coretypes 全表（7 Types/8 Verbs/40 Kinds/40 Resources/4 托管角色；第 10 轮更正原 80 计数）与 `frontend/src/lib/authz/devtools` 更正、obs 9 个未接线套件断言与运行前提（D15 细化：studio 需 OBS_PROM_URL mock Prometheus）、docs/ops 四篇与部署鉴权现状（O14：无登录页，none/ldap + API keys + 审计）、`ia.md` vs `shell.tsx` 8 组漂移（O15）与确认 35–40 |
| 2026-12-22（第十轮补读版） | 新增 §25.21–§25.21.10：Grafana RBAC Check（负缓存/正缓存/错误即 deny）/BatchCheck 分组/validateAction K8s-native 兜底/dashboard actionSets + snapshot unscoped、Zanzana Check（并发槽/namespace reconcile/legacy delegation 返回 false/team contextual tuples）与 Query（仅 GetFolderParents）、导入 validation（tags≤50/gcom 正则/重名/UID 403 特判）与 applyV2Inputs（datasource-<label>/export-* 标签剥离）、`pkg/api/dashboard.go` 端点清单；SigNoz coretypes 40 项分类与 EE provider/schema/`inframonitoring` 12 路由统一角色；obs `ui-metrics.mjs` 自起 mock-prom+双隔离实例模板、`check.sh` AI 映射缺失（D15 再细化）、ia.md 10 组 vs shell 8 组（O15/O16）；**更正 coretypes 计数 80→40** 与确认 41–46 |
| 2026-12-22（第十一轮补读版） | 新增 §25.22–§25.22.9：Grafana RBAC folder dual-check（stack role AND folder + dualCheckFolderAuthz 动词映射 + 祖先继承 + List 分叉 + Zookie 回拨 CacheTTL）与 rbac/store；`pkg/api/dashboard_permission.go`（Deprecated→K8s access 子资源、POST 整表替换+保留 hidden ACL）；Zanzana Write（前后失效权限缓存、ignore 重复/缺失）与 6 个 mutate（未知操作 debug 跳过）；SigNoz EE provider（CheckTransactions correlation 传递授权、托管角色 CRUD license 门禁+OpenFGA/SQL 双写、Delete onBeforeRoleDelete、EE sqlstore sqlite+pg）；obs `mock-prom.py` 全文（公式/8 指标/3 series/MAX_POINTS=60/__requests/非法 expr 400）、导入 tags 与 uid 校验闭合确认 44、deploy.md 章节与 design-system/interaction-design 结构、全仓 grep 确认 design-system 两档密度未落地（O17）；确认 47–52 |
| 2026-12-22（第十二轮补读版） | 新增 §25.23–§25.23.7：Grafana RBAC store（embed SQL 模板/3 种 PermissionStore/Union）与 buildFolderList/buildItemList 根 sentinel 陷阱；`pkg/api/dashboard.go` 的 GetDashboard 权限评估与 public dashboard、postDashboard（V2 拒绝/v0alpha1 默认/K8s wrapper 校验）、saveDashboardViaK8s（spec 提升剥离、metadata 重置、legacy internal id 404/500/400、403 透传）；SigNoz OSS provider（Grant/Revoke tuples、ModifyGrant 非原子、Role CRUD unsupported、CheckTransactions 预解析托管角色）与 base.fga 全文；obs deploy 1.3–1.6（双库备份/无跨版本迁移/VACUUM）与 2.x（Doris 4.1.5 `_PRIV`/自动建表不加列/分区仅启动补建/PruneKeep 整天）；interaction-design P1–P6；**新增 O18**（deploy.md 生产 Doris 口径自相矛盾）、**O19**（Doris 分区运行 >10 天写入失败风险）与确认 53–60 |

| 2026-12-23（全部差距闭环版） | 完成 §21 P0/P1/P2 全部差距：Dify Phoenix 映射与文档同步；A1/A4/A5/D5/D1；查询内核 math 函数/比较/逻辑/幂/模与 step 统一；指标中心单位筛选/基数/Inspect 多标签与测试；Explore B1–B10；Dashboard C1–C14；面板 C4/C5/C6/C9；导入 D10/D11、死代码 D12、docDiff D13、D14 测试、D15 门禁说明、D16 OpenAPI；§15 47/47 [x]，§19.8 记录闭环；新增 §26 本轮变更 |
| 2026-12-23（10 轮整体 review loop） | 逐轮执行 build/test/tsc/静态审查/修复/记录，结果见 §25.24 与 §26 下方 Review Loop 记录；最终 Go build/test、tsc、OpenAPI lint、api-contract 115/115、ui-metrics-dashboard-studio 87/87 通过 |
| 2026-12-23（审计整改复跑版） | 修复 auditor 指出的证据/文档/入口缺口：§15 精确 47 项、§21.3 行状态全 ✅、§23.2 清除旧差距文案、§19.3/19.4 标注历史快照、§24 时间口径同步；新增 C5 DataFrame/Field 模型与 `fieldconfig-selftest.mjs`、B3 `__name__=~` 远端回退、C12 refresh 0/1/2 请求次数断言、`openapi-lint.py`；重建并保留 `server/web/ui/index.html` 与 assets 同步；按契约重跑 10 轮完整 build/test/tsc/回归并记录 §25.24 |
| 2026-12-23（最终审计闭环版） | 补闭 auditor 第二轮意见：C11 draft 从 §6.6/§7.0 规格删除、补 120 条 dashboard facets 全量聚合测试；新增 B1 5 类型、B2 QuickFilters、C4 panelData、C9 layout/timeRange、D13 docDiff 前端单测（`frontend-selftests.mjs` 7 套）；修正 §19 开头“未实跑”矛盾与 §19.7 验证说明；更新 §23.1/§23.2/§23.3/§23.4/§19.8 并复跑 10 轮完整门禁 |
