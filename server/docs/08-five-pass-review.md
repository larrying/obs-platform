# 五遍 Review：Datadog / Dynatrace 核心能力对照

评审对象：当前 `origin/main` 工作区（含 ClickHouse 驱动、查询语言、告警、三视角）。
评审方式：**五遍独立视角**，每遍给出「对照表 + 证据 + 缺口定级」。
证据来源：本机两套存储（SQLite / ClickHouse 26.4）上的真实请求与 E2E 输出。

> 结论速览：**数据面（采集/存储/查询/下钻）已接近可用产品**；
> 差距集中在 **AI 闭环（评估/实验/Prompt）**、**因果诊断（拓扑+基线+变更）**、
> **平台协作（notebook/看板/共享视图）** 三块。

---

## Pass 1 · 对照 Datadog Agent Observability（产品完整度）

| 能力 | Datadog | Obs Platform | 判定 | 证据/说明 |
|---|---|---|---|---|
| Trace 列表（prompt-response 对） | ✅ | ✅ | 对齐 | `/api/v1/traces`，3h 30ms |
| 查询语法 `AND/OR/()/-/*/@attr` | ✅ | 🟡 | 差 `@attr` | 自研解析器支持 OR/括号/通配/否定/数值；任意 span 属性过滤未做 |
| Facet 面板 + OUTLIERS | ✅ | ✅ | 对齐 | 自过滤修正 + 错误率提权 |
| Live Search（15 分钟不落索引） | ✅ | 🟡 | 轮询 | 3s 轮询近 5 分钟，非流式；无“搜索 100% 原始流量”缓冲 |
| 列自定义 / 排序 / 保存视图 | ✅ | ✅ | 对齐 | 列选择持久化；视图存本地 |
| Trace 侧栏 5 tab | ✅ | ✅ | 对齐 | Overview / IO / Errors / Evaluations / Attributes |
| Flame graph | ✅ 聚合火焰 | 🟡 | 瀑布 | 有 self-time/关键路径/折叠/缩放，但无跨 trace 聚合火焰 |
| 分组分析 + Top List | ✅ 支持 parent/root | 🟡 | 1–2 维 | 缺 `parent(x)` / `root` 分组 |
| Patterns（UMAP+HDBSCAN+AI 命名+散点） | ✅ | ❌ | 规则 | 关键词规则分类，无层级/散点/Outliers 聚类 |
| Insights（自动根因+影响+建议） | ✅ | 🟡 | 规则 | 6 条阈值规则，非 ML；无影响面排序 |
| Evaluations（托管 + LLM-judge + 外部） | ✅ | 🟡 | 目录 | 评估器注册表 + 分数表结构，**无执行器** |
| Annotation Queues | ✅ | ❌ | — | 未实现 |
| Offline Experiments | ✅ | ❌ | — | 仅表结构/API 占位 |
| Prompt Management（版本/运行时拉取/A-B） | ✅ | ❌ | 字段 | 只有 `prompt_name/version` 关联，无注册表 CRUD |
| 成本/token 归因 | ✅ | ✅ | 对齐 | 模型价目表 + 三向分摊 |
| 敏感数据扫描（可配置规则集） | ✅ | 🟡 | 内置 | 采集端 8 条正则，不可配、无命中审计报表 |
| 导出 API | ✅ | ✅ | 对齐 | CSV（审计留痕） |
| RBAC + data access control | ✅ 细粒度 | 🟡 | 4 角色 | 无 team/tenant 级数据隔离策略 |
| 保留策略（15/30 天分层） | ✅ | ✅ | 对齐 | 元数据 30d / 内容 7d / 列级 TTL |
| APM 关联 | ✅ | ❌ | — | 无 service ↔ trace 的 APM 双向跳转 |
| SDK/自动埋点 | ✅ 多框架 | 🟡 | 协议 | OTLP + 原生 JSON；无框架 auto-instrument 包 |

**Pass 1 结论**：浏览与排查主路径对齐；**AI 闭环（评估→实验→Prompt）是最大空缺**，
这恰好是 Datadog 在过去两年的主要护城河。

---

## Pass 2 · 对照 Dynatrace（诊断与平台深度）

| 能力 | Dynatrace | Obs Platform | 判定 | 说明 |
|---|---|---|---|---|
| PurePath 瀑布 | ✅ | ✅ | 对齐 | self-time 并集算法、关键路径、瓶颈标记 |
| Problems（严重度/影响/根因/证据/建议） | ✅ | ✅ | 形态对齐 | 规则产出，字段结构一致 |
| Davis 因果分析 | ✅ 基线+拓扑+因果排序 | ❌ | 规则 | 固定阈值，无自动基线、无因果图 |
| Smartscape 拓扑 | ✅ 实时依赖图 | ❌ | — | 无 Agent→Tool→模型供应商 图 |
| 变更关联（部署/配置） | ✅ | ❌ | — | 无部署事件接入 |
| Frequent issues（重复问题归并） | ✅ | ❌ | — | 同规则同对象合并，但无“历史复发”识别 |
| SLO app（SLI 自定义、错误预算、燃尽） | ✅ | 🟡 | 只读 | 可用性 SLI + 预算/燃尽计算，无创建/编辑 |
| DQL（join/timeseries/lookup） | ✅ | 🟡 | 子集 | 有过滤/聚合，无 join、无 DQL 语法 |
| Notebooks / 变量看板 | ✅ | ❌ | — | 固定看板 |
| Grail buckets + 字段级权限 | ✅ | 🟡 | TTL | 有 TTL/分区，无 bucket 级 ACL、无 fieldsets |
| Filter segments / user app states | ✅ | 🟡 | 近似 | 镜头默认值 + 本地保存视图，非服务端共享 |
| Alerting profiles / 维护窗口 | ✅ | ✅ | 对齐 | 静默窗口 + matcher；无按团队路由的 profile |
| 日志与 trace 关联 | ✅ | ❌ | — | 未采集 logs（仅 span events） |

**Pass 2 结论**：**单条链路的深度够用，跨实体的因果与协作层缺失**。
Dynatrace 的护城河是 Smartscape + Davis，我们目前只是“规则版 Problems”。

---

## Pass 3 · 正确性与一致性（可复现证据）

| 检查 | 方法 | 结果 |
|---|---|---|
| 全链路 E2E（SQLite） | `./scripts/e2e.sh :8686` | **80/80 通过** |
| 全链路 E2E（ClickHouse） | `./scripts/e2e.sh :8787` | **80/80 通过** |
| 跨存储一致性 | 同一 OTLP 写入两库后比对 | `spans=4 dur=4200 critical=2400 tokens=2900/236 cost=0.009610 self-sum=4200` **完全一致** |
| OR 分区 | `a + b = (a OR b)` | sqlite 50447+16808=67255；ch 29959+10062=40021 |
| 否定分区 | `error + (-error) = total` | sqlite 8510+92395=100905；ch 3955+55346=59301 |
| 通配符 | `service:cs-*` | 与 `service:cs-agent` 一致 |
| 幂等 | 同 span 重复投递 2 次 | 1 trace / 1 span（SQLite 唯一索引；CH ReplacingMergeTree+FINAL） |
| self-time 不变量 | `Σself ≤ duration` | 通过（子区间并集，不是简单相减） |
| rollup vs raw | 6h 概览对比 | 偏差 < 0.5% |
| 空窗口 | `from=1m` 无数据 | 返回 0，不报错（曾因 `SUM()` NULL 崩过） |

**Pass 3 结论**：数据正确性可交付；两套存储语义一致，切换不改行为。

---

## Pass 4 · 可运维性与规模

### 4.1 延迟（318k spans）

| 查询 | SQLite | ClickHouse |
|---|---|---|
| overview 3h | 40ms | 78ms |
| traces 列表 50 行 | 2ms | 31ms |
| series 3h | 3ms | 8ms |
| facets 3h | 6ms | 42ms |
| breakdown model | — | 13ms |
| SLO 24h | — | 22ms |

小数据量 SQLite 更快（无网络序列化）；CH 的价值在数据量放大后的列存扫描与压缩。

### 4.2 资源与故障

| 场景 | 结果 |
|---|---|
| SQLite 进程 `kill -9` | 3s 内自动拉起，数据完整（100,905 traces） |
| ClickHouse 容器重启 | 4s 内 API 恢复可查 |
| ClickHouse 停止 | API 返回明确 500，进程不崩；CH 恢复后自动可用 |
| 200 次连续 overview | SQLite RSS 37MB；CH 客户端 7MB；CH 容器 361MB |
| 60 并发请求 | 0 错误 |
| 单实例保护 | 第二个 supervisor 被 flock 拒绝 |

### 4.3 规模缺口（诚实）

- **Kafka 消费未实现**：当前 ingest 直写 CH（async_insert 削峰），没有跨机房削峰/回放能力。
- **未做 100k/s 压测**：本机 2C3.5G 不具备条件，压测脚本已备（`cmd/sim`），需要独立环境出数。
- **CH 集群未验证**：集群 schema（Replicated + Distributed）已写，单节点验证通过。
- **多副本/故障转移未测**：writer 单写、query 无状态，理论上可水平扩，但未在 K8s 验证。

---

## Pass 5 · 交互与体验

已具备：⌘K 命令面板、`/` 聚焦、`g o/t/p` 跳转、`?` 帮助、面包屑、可移除/可排除 chips、
facet 搜索 + OUTLIERS、列选择、排序、保存视图、LIVE、拖选缩放、分组分析、CSV 导出、
瀑布图折叠/搜索/缩放/深链、骨架屏、数据新鲜度、三视角差异化默认值。

仍缺（按用户可感知程度）：

| # | 缺口 | 影响 | 优先级 |
|---|---|---|---|
| 1 | 表格无键盘行导航（j/k + Enter） | 排障高频操作，鼠标效率低 | P1 |
| 2 | 抽屉不可拖拽调宽、不支持分屏对比 | 看长 prompt 时体验差 | P2 |
| 3 | 无“对比两条链路/两个 Prompt 版本” | 调 Prompt 的刚需 | P1 |
| 4 | 保存视图只在本地，不能团队共享 | 协作缺失 | P1 |
| 5 | 无深浅色切换、无中英双语 | 企业内推广的软要求 | P2 |
| 6 | 无无障碍（键盘焦点、aria） | 合规/体验 | P2 |
| 7 | 空状态只给一句话，没有引导动作 | 新用户上手慢 | P2 |
| 8 | 移动端未适配 | 值班手机看告警 | P3 |

---

## 汇总：与两家的“核心差距”排序

### P0（决定能不能替换 Datadog 的单点）
1. **评估执行器**：LLM-as-judge 跑起来，分数回写 + 页面展示（Datadog 的核心差异点）。
2. **Prompt 注册表 CRUD + 运行时拉取 + A/B**：没有它，“改 Prompt 有没有变好”无法闭环。
3. **Kafka 消费 + 多副本写入**：生产规模的前提（当前单写）。
4. **`@attr` 任意属性过滤 + parent/root 分组**：查询表达力的最后一公里。

### P1（决定能不能替代 Dynatrace 的运维场景）
5. **自动基线 + 因果排序**：把 6 条固定阈值升级为“相对自身基线”的异常检测。
6. **变更关联**（部署事件注入）：诊断从“现象”升级为“原因”。
7. **服务/工具拓扑图**：Agent → Tool → 模型供应商，支撑影响面分析。
8. **告警按团队路由（profiles）+ 维护窗口模板**。
9. **共享视图/团队空间**（服务端存储，不只是 localStorage）。

### P2（差异化）
10. Patterns 升级：embedding 聚类 + AI 命名 + 散点图 + Outliers。
11. Notebook / 自定义看板（含变量）。
12. 离线实验 + 标注队列 + 数据集版本管理。
13. 字段级脱敏规则集 + 命中审计（对齐 fieldsets / Sensitive Data Scanner）。
14. 日志接入与 trace 双向关联。

---

## 建议的下一周计划（按投入产出）

| 天 | 任务 | 产出 |
|---|---|---|
| D1–D2 | 评估执行器（规则 + LLM judge 接口 + 采样 + 回写） | Evaluations 页面可用，能回答“这条链路好不好” |
| D3 | Prompt 注册表 CRUD + 运行时拉取 API | Prompt 版本 diff + 链路关联 |
| D4–D5 | Kafka producer/consumer + 多 writer 验证 | 生产拓扑闭环，可削峰 |
| D6 | `@attr` 过滤 + parent/root 分组 + 键盘导航 | 查询与操盘效率对齐 Datadog |
| D7 | 自动基线告警（滑动分位数）+ 团队路由 | 诊断从“阈值”到“基线” |

> 明确不做（现阶段）：Smartscape 级拓扑推理、Davis 级因果推断、Notebook 自由编排 ——
> 这三项是 Dynatrace 十年积累，短期投入产出比低，先把“评估 + Prompt + Kafka”做扎实。

## Pass 6 — 排障动线对齐 Dynatrace（Problems / Root cause）

**结论**：问题页从「卡片 + 抽屉」升级为「趋势 + 表 + 详情页」，并把根因从
"一段文案"升级为"实体 + 因果链 + 份额 + 基线证据"。

- 列表：趋势图、状态/类别/严重度筛选、Open 置顶、CSV 导出、行内根因摘要。
- 详情：Impact 表（服务/工具/模型，含份额条与根因红标）、解析路径（入口→根因）、
  假设排序（置信度 + 一键打开样例 span / 只看这个）、证据图（当前 vs 基线带）、
  事件时间线（open/update/recovery）、建议动作、样例链路。
- 后端：`/api/v1/rootcause` 输出 `root_entity`、`path[]`、`impact[]`、`baseline`；
  问题行新增 `category/root_entity/impacted/events/duration_ms/closed_ms/frequent`。
- 数据模型：`error_1m`（错误聚类预聚合）、`edge_1m`（服务→工具/模型拓扑）、
  `rollup_minute`（覆盖判定）三张派生表，把 3h 错误聚类 17s→0.02s、
  拓扑 25s→5ms、10h 序列 25s→0.14s、问题详情 25s→~1s（warm）。
- 回归：E2E 97/97、导航 13/13。

**遗留**（下一轮）：多选问题对比、频繁问题合并、异常点标注、评论/工单、
Logs tab、Deployment 视角、告警↔问题合并展示。
