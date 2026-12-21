# 指标探索、基础设施与仪表盘：SigNoz + Grafana 融合设计规格

> 文档类型：**可实施设计 / API 与交互契约**（设计阶段，不代表能力已落地）
> 基线日期：2026-12-21，深读修订：2026-12-22
> 项目状态：**新项目，尚未正式使用**。不保留旧路由、旧表、旧 URL、旧 API 或旧数据兼容层；原型实现可以直接替换或删除。
> 上游源码锁定：
> - **SigNoz**：`v0.156.0`，commit `4a83911`（`/tmp/signoz-src-full`）
> - **Grafana**：`v13.4.0`，commit `4382f47d`（`/tmp/grafana-src-full`）
>
> Grafana 在本方案中不是“只负责 Dashboard JSON 导入”，而是与 SigNoz 并列的一等体验来源：
> 查询工作台 `/explore`、仪表盘管理、网格编辑、面板编辑、fieldConfig、变量、时间覆盖、
> Query Inspector、Rich History、未保存保护和快捷键都以 Grafana 13.4 为主参考。
>
> 范围：指标目录与探索、Grafana Explore、指标详情/探查、Grafana 仪表盘全生命周期、
> Grafana V1 经典 JSON 导入导出、变量/时间/URL、基础设施组件化、权限审计、性能护栏与实施验收。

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
   - Grafana 导入不是“全有或全无”：返回 `applied / degraded / blocked` 报告，未知插件保留原 JSON 并渲染 `UnsupportedPanel`，绝不静默画错。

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
| **S1** | SigNoz `v0.156.0` 源码核验；下文行号来自 `/tmp/signoz-src-full` |
| **G1** | Grafana `v13.4.0` 源码核验；下文行号来自 `/tmp/grafana-src-full` |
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
- 不把 `#1/#2` 继续描述成“第 n 条查询”：`src/components/MetricFormula.tsx` 实际按返回 series 计算。新模型统一使用查询 `refId`（A/B/C）。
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

### 5.5 Grafana `__expr__` 公式与共享编译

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

### 5.6 Step 与预算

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

### 5.7 统一查询结果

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

- 搜索走服务端 `GET /api/v1/metrics/catalog?q=&type=&sort=&limit=&offset=`；超过 5,000 的目录也可被搜索命中。
- 搜索框保留“正在编辑的 draft expression”和“已应用的 expression”；输入不立即重跑，Run 后才应用，避免每敲一个字扫一次 stats。
- 默认按 `samples desc`；排序/分页写入 URL；每页大小映射为 SigNoz 的本地偏好能力，默认 50，可选 25/50/100。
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
5. 属性：标签 key、value 数、示例值；`valueCount > 250` 时默认只取最多 100 个值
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
3. 浏览器端按时间桶做 `Latest / Sum / Avg / Min / Max / Count / Rate`。桶边界以 UTC epoch 对齐，显示按用户时区。
4. 按选择的 label 做 `Sum by / Min by / Max by / Avg by`；缺值不补 0。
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
- `split` 保存左右 pane 与各自 query payload；Mixed datasource 下每个 query 仍保留自己的 datasource ref。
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
| Browse/Manage dashboards | `/platform/dashboards`：全字段搜索、tag/starred/datasource/panel type/created-by/draft 过滤、最近访问、列表/紧凑视图、多选批量操作、虚拟滚动 | P2/P3 |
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
- `packages/grafana-data/src/utils/dataLinks.ts:13-158`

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
- 变量 `refresh`：`0/never`、`1/onLoad`、`2/onTimeRange`。默认按类型给出：custom 无刷新，query 为 dashboard load，interval 为 time-range change。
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
- `timeShift` 对父时间范围整体平移；`timeFrom` 与 `timeShift` 可同时存在，但祖先时间窗变化时按 `zoomBehavior` 决定是否重算。
- `zoomBehavior` 支持 `panel_and_dashboard | dashboard | panel`，决定缩放面板时间时是否只改局部还是连带 Dashboard。
- `compareWith` 支持此前周期等模式，生成额外 query；`timeCompare.colorMode` 支持 standard / inverted / same-as-value，只影响 tooltip delta，不改变原始数据。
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
| `drow` | row pathId | 定位并滚动到指定 row；P3 |
| `shareView` | `link/embed/snapshot` | 分享抽屉；P5 |
| `inspect` | panel pathId | 打开检查抽屉 |
| `inspectTab` | `data|query|json|error` | 检查页签 |
| `_dash.hideTimePicker` 等 | 空/true | 单向隐藏，不写回 URL |

规则：

- 连续输入/拖拽期间 URL 同步 debounce 200ms。
- 无权限、资源不存在或冲突参数进入 URL 时，页面清掉无效参数并说明原因，避免无限重试。
- `editPanel` 引用面板或 library panel 尚未加载时暂存 ID，等加载完成后打开；加载失败、被删除或场景整树替换则释放 hold 并清除 URL，避免之后重建时重新打开错误面板。
- 同时存在 `editPanel` 与 `viewPanel` 时以显式最新操作为准，同一 URL 快照里只能保留一个，不能让两个 pane 同时存在。
- 没有编辑权限、移动端禁止编辑或对象处于 planning 态时，直接清除 `editPanel/editview/shareView/autofitpanels`，不只禁用按钮而让 URL 反复触发。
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
- `public/app/features/dashboard-scene/scene/layout-default/findSpaceForNewPanel.ts:16-146`
- `public/app/features/dashboard-scene/scene/layout-default/DashboardGridItem.tsx:46-290`
- `public/app/features/dashboard-scene/scene/layout-default/row-actions/RowActions.tsx:20-120`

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
- 查询侧栏：Query / Expression / Transformation / Alert 四类卡，支持 stacked view、复制、隐藏/禁用、删除；删除表达式或 transformation 前需说明可能影响后续步骤。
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
- `public/app/features/dashboard-scene/panel-edit/PanelEditNext/QueryEditor/QueryEditorContent.tsx:18-100`
- `public/app/features/dashboard-scene/saving/SaveDashboardDrawer.tsx:53-260`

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
   - 其它 datasource → 面板标 `blocked:datasource_not_supported`，保留原 JSON。
5. 迁移旧 schema：
   - `singlestat → stat`
   - `graph → timeseries`
   - `table-old displayMode → cellOptions`
   - datasource string → `{uid,type}`
   - `hideFrom.viz=true` 补 `hideFrom.tooltip=true`
   - Angular rows 展平为 `gridPos`
6. 校验和去重 panel id；非法 `gridPos` clamp 并记录 warning。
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

导出：

- 输出 Grafana V1 经典 JSON，`schemaVersion:42`；这是导出协议，不代表平台内部结构需要兼容旧版本。
- 删除 `x_obs`；若存在 `x_obs.unknown` 且对应字段未被编辑，合并写回原字段。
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
    ID            string
    Kind          string // host | container | db | middleware
    DisplayName   string
    Exporter      string
    PresenceQuery string
    Overview      []MetricSpec
    InstanceCols  []ColumnSpec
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
| POST | `/api/v1/platform/dashboards/import` | dashboard:import |
| GET | `/api/v1/platform/dashboards/{uid}/export` | dashboard:export |
| GET | `/api/v1/platform/dashboards/{uid}/versions` | dashboard:read |
| GET | `/api/v1/platform/dashboards/{uid}/versions/{version}` | dashboard:read |
| POST | `/api/v1/platform/dashboards/{uid}/versions/{version}/restore` | dashboard:write |
| POST | `/api/v1/platform/dashboards/query` | dashboard:read |
| POST | `/api/v1/platform/dashboards/variables/query` | dashboard:read |

Dashboard 列表查询统一为 `GET /api/v1/platform/dashboards?q=&tag=&starred=&datasource_type=&panel_type=&created_by=&sort=updated|title&order=asc|desc&limit=&offset=`。
`q` 搜索 title/description/tags/panel title；所有过滤与排序都走服务端，URL 完整保存列表状态。最近访问是本机/用户偏好，可存 local storage，不进入全局 Dashboard 文档。

批量查询：

```json
{
  "from": 1766285000000,
  "to": 1766306600000,
  "vars": {"service": ["api", "web"]},
  "panels": [
    {
      "id": "panel-7",
      "maxDataPoints": 500,
      "minInterval": "15s",
      "queries": [],
      "formulas": []
    }
  ]
}
```

```json
{
  "results": {
    "panel-7": {
      "state": "done",
      "series": [],
      "warnings": [],
      "error": null,
      "meta": {
        "effectiveStepMs": 60000,
        "deduped": false,
        "durationMs": 42
      }
    }
  },
  "tookMs": 61
}
```

单面板失败不得使整批 500；顶层只在请求体非法、无读权限或全部无法调度时非 200。

### 9.3 Saved Views

| 方法 | 路径 | 权限 |
| --- | --- | --- |
| GET | `/api/v1/saved-views?source=&scope=mine|shared&q=&starred=&limit=&offset=` | saved_view:read |
| POST | `/api/v1/saved-views` | saved_view:write |
| GET | `/api/v1/saved-views/{id}` | saved_view:read |
| PUT | `/api/v1/saved-views/{id}` | saved_view:write；带 version |
| DELETE | `/api/v1/saved-views/{id}` | saved_view:write |
| POST | `/api/v1/saved-views/{id}/clone` | saved_view:write |

Saved View 请求体：

```json
{
  "name": "Kafka error rate",
  "source": "metrics",
  "visibility": "private",
  "query_payload": {
    "queries": [],
    "formulas": []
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

- 指标名、label 名、instance 名仍走严格 regex 校验（沿用 `server/internal/metrics/catalog.go:27-35`、`server/internal/infra/client.go:49-55`）。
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
```

说明：

- `doc_json` 是完整 `DashboardDoc`；title/tags/updated 是列表冗余列，单事务内同步。
- PUT 在一个事务里做 `WHERE uid=? AND version=?`，影响 0 行返回 409。
- 每次成功保存写一条 `dashboard_versions`，支持 Grafana 风格的版本查看与恢复；恢复操作本身生成新版本，不改历史行。
- `dashboard_stars` 只保存个人收藏关系，不污染 Dashboard 文档；列表的 starred 过滤在此表 join。
- `saved_views` 是 query 级保存视图，不是 dashboard；visibility 与权限在后端校验，PUT 使用 version 乐观锁。
- `metric_overlays` 没有分析库副本，因为指标不落平台库。
- 开发库 schema 可以直接重建；不读取、不转换、不维护旧 `dashboards` 表。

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
  VersionHistory.tsx
  InspectDrawer.tsx
  fieldConfig.ts
  layout.ts
  model.ts
  timeRange.ts
  useDashboardData.ts
  docDiff.ts
src/components/infra/
  componentApi.ts
  RelatedDashboards.tsx
  useInfra.ts
src/data/
  dashboardsApi.ts
  metricPromApi.ts
src/styles-{explore,metrics,dashboard-studio,dashboards,infra-components}.css
```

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
- OpenAPI、权限矩阵、审计与 115 端点 contract test。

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

## 15. 验收清单

### 15.1 查询内核

- [x] Builder 默认：counter `sum(rate(metric[5m]))`；gauge `avg(metric)`；histogram `histogram_quantile(0.9, sum by (le) (rate(metric_bucket[5m])))`。
- [x] Builder / Code 共用同一 `expr`；matcher 写入和 Quick Filters 反向排除有浏览器回归，不解析私有 filter DSL。
- [x] 未知 metric type 不自动按 counter；显示 U1 警告。
- [x] `__expr__ math` 以 `$refId` 引用；依赖拓扑、循环、缺失 ref 返回明确 400。
- [x] effective step 同时考虑 span、minInterval、maxDataPoints。
- [x] 超过 series/point/expression/panel 上限时显式 `truncated/400`，不静默丢。

### 15.2 `/metrics` 与 `/explore`

- [x] `/metrics` Summary / Details / Inspect 刷新、后退、深链都可恢复。
- [x] stats 不可用时列显示 `—` + 原因；treemap 不展示假数据。
- [x] 指标详情 overlay 的保存/删除后立即失效缓存并反映到页面。
- [x] 属性下钻到 `/explore` 自动生成 filter/by。
- [x] Inspect 30min 边界、50 series 截断、缺值断线、取消竞态测试通过。
- [x] Quick Filters 覆盖 selected/related/all、`IN` 与 `NOT IN`、仅此项、刷新期间 stale exclusion、重复 key 禁用和只清管理操作符。
- [x] `/explore` 支持 Content Outline、builder/code、多 query、`__expr__ math`、Run All 单 target batch、Cancel all、左右分屏与独立错误隔离。
- [x] 新运行取消旧订阅；旧响应晚到不覆盖新结果；取消不提示错误、不写历史。
- [x] Signal Explorer 服务端搜索、分批加载、标签展开、已选指标与 URL 状态正确；5 分钟缓存、in-flight 合并、20 词 LRU、失败不缓存。
- [x] Rich History 支持搜索、时间过滤、收藏、删除、评论、复制链接和重新运行；收藏项不受 14 天普通历史清理。
- [x] Saved Views 支持新建、更新、另存、删除、mine/shared 分组、URL 打开和 version 409；权限错误不泄露名称。
- [x] Query Inspector 的 Data / Query / Stats / JSON / Error 五个页签数据一致。
- [x] 不存在的旧参数和旧路径直接报错或清理，不保留兼容解析分支。

### 15.3 仪表盘

- [x] §16 示例 JSON 导入后报告 `warnings:[]`，渲染 2 面板 + 1 行，导出 key 字段往返一致。
- [x] `__inputs` + `${DS_PROMETHEUS}` 导入后无 `${`。
- [x] 非法 JSON、缺 title、tags 非数组、超长 tag、越界 gridPos、V2 resource、schema>42 均有指定错误。
- [x] 未知插件渲染 `UnsupportedPanel`，导出仍保留原 type/options。
- [x] 白名单 transformation 可执行；未知 transformation 阻塞该面板原数据并保留配置。
- [x] Browse 搜索与 tag/star/datasource/panel type/created-by 过滤都由服务端执行；最近访问可清空；列表虚拟滚动无整页重绘。
- [x] fieldConfig 覆盖 defaults/overrides、mapping 先于 unit、decimal/noValue、absolute/percentage threshold 和 data link 内置变量；危险 link 协议被拒绝。
- [x] 变量 URL 多值、All、refresh=2、依赖顺序与循环 warning 正确。
- [x] 变量支持 `defaultToAll`、allValue、text/value 分离、refresh 三种策略、依赖图、未知变量与 usage 检查。
- [x] 面板时移/Compare 与绝对时间边界行为正确。
- [x] Panel Editor 实时更新工作副本；退出保留修改；Discard panel changes 恢复快照；没有虚假的 Apply 二段状态。
- [x] Undo/Redo 同时覆盖 Dashboard 与 Panel Editor 内修改；动作描述可读，至少 50 步。
- [x] Save Drawer Details/Changes 可切换；JSON diff 分组；saveTimeRange/Variables/Refresh 开关不写回未选择字段。
- [x] 保存冲突 409；放弃/恢复草稿；键盘移动缩放可用。
- [x] 保存生成不可变版本；版本列表、查看、比较和恢复生成新版本的行为正确。
- [x] Panel Inspect 包含 Data/Stats/Query/Metadata/Errors&Notices/JSON/Help，且原始数据与 fieldConfig 后数据可区分。
- [x] Panel 菜单所有扩展最终按 action id 唯一；`v/e/i/p x/p c/p d/p r/p l/mod+s/t +/-` 在输入框外生效、输入框内不误触。
- [x] 390px 单列重排无横向溢出、无重叠，编辑按钮禁用且有 tooltip。

### 15.4 权限/安全/审计

- [x] 角色矩阵与 UI 禁用 tooltip 一致。
- [x] service token 不能创建/更新/导入 dashboard 或写 metric overlay。
- [x] Service token 默认不能写 Saved View；普通 dev 只能写自己的 view，share 需显式权限。
- [x] data link 拒绝 `javascript:` / `data:`。
- [x] `/platform/access` 出现 dashboard/import/update/star/version restore、saved view 与 metric overlay 审计。

### 15.5 工程门禁

- [x] `go build ./...`
- [x] `go test ./server/...`
- [x] `npx tsc --noEmit`
- [x] OpenAPI contract test、前端 UI 回归、无障碍/contrast 检查通过
- [x] `git diff --check`

---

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
- 不将平台 `namespace` 隐式注入 PromQL；有明确标签映射后再作为一等能力设计。
- 不声称支持 Prometheus 不存在的 stats；能力不支持时保持 `—`。

---

## 18. 上游源码证据索引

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
| Query options / editor | `QueryEditor/Header/QueryOptionsBar.tsx:31-177`；`QueryEditor/QueryEditorContent.tsx:18` |
| Browse / Manage | `public/app/features/browse-dashboards/BrowseDashboardsPage.tsx`；`components/{SearchView,BrowseFilters,RecentlyViewedDashboards}.tsx` |
| URL 状态 | `public/app/features/dashboard-scene/scene/DashboardSceneUrlSync.ts:18-300` |
| 脏状态/未保存 | `public/app/features/dashboard-scene/scene/DashboardScene.tsx:576-625,1370-1496`；`saving/DashboardPrompt.tsx` |
| 24 列网格 / 行 | `public/app/core/constants.ts:3-10`；`scene/layout-default/DefaultGridLayoutManager.tsx:549-608`；`DashboardGridItem.tsx:46-290` |
| 新面板落位 | `public/app/features/dashboard-scene/scene/layout-default/findSpaceForNewPanel.ts:16-146` |
| 面板菜单/快捷键 | `public/app/features/dashboard-scene/scene/PanelMenuBehavior.tsx:60-760`；`scene/keyboardShortcuts.ts:42-430` |
| 变量系统 / 依赖 | `public/app/features/variables/utils.ts:15-246`；`dashboard-scene/scene/VariableControls.tsx:42-265`；`dashboard-scene/variables/utils.ts:16-241` |
| 字段 display/config | `packages/grafana-data/src/field/displayProcessor.ts:44-224`；`fieldOverrides.ts:86-360`；`fieldDisplay.ts:122-260` |
| 阈值/颜色 / data links | `packages/grafana-data/src/field/thresholds.ts:8-40`；`fieldColor.ts:198-420,547-600`；`public/app/features/panel/panellinks/link_srv.ts:28-360`；`packages/grafana-data/src/utils/dataLinks.ts:13-158` |
| 导入校验/输入映射 | `public/app/features/manage-dashboards/import/utils/validation.ts:8-29`；`public/app/features/manage-dashboards/import/utils/inputs.ts:37-193,360-512,672-1077` |
| 迁移 | `public/app/features/dashboard/state/DashboardMigrator.ts:85-151,212-330,544-719,885-903` |
| 保存抽屉 / diff / errors | `saving/{SaveDashboardDrawer,SaveDashboardForm,useSaveDashboard,getDashboardChanges,saveErrors}.ts(x)`；`dashboard/components/SaveDashboard/SaveDashboardDiff.tsx` |
| 版本历史 / restore | `dashboard-scene/settings/version-history/{VersionHistoryTable,VersionHistoryComparison,VersionHistoryButtons}.tsx` |
| 面板 Inspect / JSON | `dashboard-scene/inspect/{PanelInspectDrawer,InspectDataTab,InspectJsonTab,InspectStatsTab}.tsx` |
| 加载/版本 | `public/app/features/dashboard-scene/pages/DashboardScenePageStateManager.ts:118-191,1413-1485` |
| 页面状态 | `public/app/features/dashboard-scene/scene/types/dashboard.ts:25-108` |
| 仪表盘 schema | `packages/grafana-schema/src/raw/dashboard/x/types.gen.ts:872-1030,1216-1391` |

### 18.3 本仓库基线

| 主题 | 文件 |
| --- | --- |
| 指标页 | `src/pages/metrics-explorer.tsx`、`src/components/metrics/*`、`src/data/metrics.ts` |
| ECharts | `src/ui.tsx:456-527` |
| 本地公式 | `src/components/MetricFormula.tsx:19-167` |
| 指标后端 | `server/internal/metrics/catalog.go`、`server/internal/metrics/prometheus.go`、`server/internal/api/metrics_api.go`、`server/internal/api/query.go:229-378` |
| 基础设施 | `server/internal/infra/{client,hosts,services,containers}.go`、`server/internal/api/infra_api.go`、`src/pages/infra-detail.tsx`、`src/pages/containers.tsx` |
| Control | `server/internal/control/store.go:115-183,811-912` |
| 认证 | `server/internal/api/api.go:250-430`、`server/internal/api/apikeys.go` |
| 产品规范 | `docs/product/{ia,design-system,interaction-design,known-issues}.md` |

---

## 19. 当前实现状态

本节只陈述 2026-12-22 当前工作树，不能把前文目标当成已实现。

| 模块 | 状态 | 当前已有 | 仍缺 |
| --- | --- | --- | --- |
| 统一指标查询内核 | 已完成 | Grafana `PromQuery + DataQueryRequest/targets[]`、`__expr__ math` 拓扑求值、effective step/预算、变量服务端插值；旧 metrics filter 协议 400 | 仅保留 Prometheus 协议数据源；其他供应商需另写 Source 适配，不扩展私有 query spec |
| `/metrics` | 已完成 | Summary/Details/Inspect、服务端搜索/排序/分页、stats capability 感知、overlay 保存删除并作用于 metadata+catalog、引用、属性下钻、treemap 条件渲染 | 标准 Prometheus 不提供 samples/series 时保持 `—`，不伪造 |
| `/explore` | 已完成 | Grafana 工具栏、Content Outline、左右 split、Builder/Code、单 batch Run All、`__expr__ math` 依赖展开、Cancel、Signal Explorer、Quick Filters、Rich History（备注/收藏/重跑/加 Dashboard）、Saved Views、Query Inspector | 团队共享历史仍由服务端 Saved Views 承担；Rich History 按规格本地保存 |
| Saved Views | 已完成 | control store + CRUD/clone/star、mine/shared、版本 409、所有权/share 权限、UI 新建/更新/偏离提示/删除 | 无（分享/embed 属 P5 评估项） |
| Dashboard Browse/View | 已完成 | 服务端 q/tag/star/datasource/panel type/created-by/sort/pagination、最近访问、虚拟行、批量导出/删除、star/clone、完整 fieldConfig、阈值/mapping/unit/noValue/data links、Panel Inspect 7 页签、版本历史 | 无（文件夹层级与 public/embed 按规格不做） |
| Dashboard Edit | 已完成 | 24 列/30px/8px 网格、8×6→12×8 落位、级联碰撞、row 折叠、拖拽/键盘移动缩放、实时三栏 Panel Editor、Discard snapshot、50 步 Undo/Redo、Save Drawer Details/Changes、409、版本 Compare/Restore、本地草稿 | 移动端按规格只读 |
| Grafana JSON 导入/导出 | 已完成 | V1 dryRun/冲突策略/组件推断、`__inputs` 清理、datasource/type 迁移、hideFrom/table-old/Angular rows、5 个 transformation 白名单、未知面板/字段保留往返、ImportReport | V2 K8s 资源明确拒绝，不伪装兼容 |
| 基础设施组件化 | 已完成 | 固定四入口；Host/Container/DB/Middleware 都走 `ComponentSpec` overview/instances/series；KPI、趋势、动态列、逐实例时序、DB/中间件页内组件切换、未接入步骤、related dashboards 与返回保留 | 旧 `/api/v1/infra/{hosts,containers,...}` 与旧前端取数已删除；只保留单数 canonical API |
| 权限/审计 | 已完成 | `/meta.permissions`、动作级 `canControl`、service token 默认只读、Saved View 所有权/share、overlay 写权限、Dashboard/import/export/star/clone/version restore、Saved View、overlay 审计 | 暂无显式服务 token scope 配置；当前按只读安全默认 |
| 自动化验证 | 已完成 | Go build/test、TypeScript、Vite build、OpenAPI 115 端点 contract、Dashboard/Infra 旧回归、48 项 Metrics/Explore/Studio/ComponentSpec Chrome 回归、1440/390 响应式、对比度 142/142 | ECharts canvas 内文字无法由 DOM 对比度脚本量化，颜色由共享主题 token 控制 |

---

## 20. 变更记录

| 日期 | 变更 |
| --- | --- |
| 2026-12-21（第一版） | 9 分钟初稿，证据不足，已作废 |
| 2026-12-21（第二版） | Grafana 源码级重写，覆盖 Dashboard JSON、面板编辑、导入导出、菜单/URL/迁移 |
| 2026-12-21（最终版） | 全量扫描 SigNoz 316 文件/43,103 行与 Grafana 1,391 文件/203,939 行；合并两家优点；新增统一 QuerySpec/Compiler、平台 display overlay、capability-aware stats/import、动作级权限、面板查询预算、键盘/响应式仪表盘编辑与分阶段验收 |
| 2026-12-21（新项目版） | 删除项目历史兼容约束；新增独立 `/explore`、Grafana 能力映射、Dashboard 版本历史；明确 Grafana JSON 迁移仅属于外部导入协议 |
| 2026-12-22（源码深读版） | 按状态机和数据流复核 Explore、Signal Explorer、Rich History、Quick Filters、Inspect、fieldConfig、变量时间、Panel Editor、保存/版本、错误与缓存；新增 Saved Views 服务端资源，修正 Panel Editor 为实时工作副本语义并补上游 TODO 缺口 |
| 2026-12-22（完整实现版） | 将唯一指标协议收敛到 Grafana `PromQuery + DataQueryRequest/targets[]` 并移除旧 metrics 与 infra 兼容层；完成 Metrics/Explore/Saved Views、Dashboard Browse/Edit/Save/Version、Panel Time/Compare、全 P1 面板、fieldConfig、ComponentSpec 四入口、权限/审计、服务端并发去重与缓存；补 45 项 Chrome 回归、导入往返、权限和 OpenAPI 契约测试 |
