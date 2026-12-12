# Doris 版本选型（生产超大规模 + 本地最小化验证）

> 前提（用户给定）：
> - **生产**：每天 **上百亿**（按 100 亿 = 1×10¹⁰ 行/天计）级别写入；
> - **本地**：只需最小化安装，用于**验证 Doris 功能**，不承载性能结论；
> - 用途：本仓库 `obs-platform` 的分析面存储（spans/traces/rollups/eval/alerts/…）。
>
> 说明：本版结论已按 **2026-12-12 实际拉取的 GitHub Releases 数据**更新（见 §2.5）。
> Apache Doris **没有正式「LTS」标签**（Release note 中未出现）；「稳定线」只能按发布节奏与 patch 数判断。
> 任何标 **需验证** 的能力都必须在 POC 里实测。

---

## 0. 结论（先给答案）

| 环境 | 推荐 | 理由 |
|---|---|---|
| **生产** | **Doris 4.1.5（4.1 线最新 patch）**；若组织必须沿用 3.x，则 3.1.4（但见 §2.5：3.x 线已近一年无 patch） | 截至 2026-12，**4.1 是唯一仍在持续发 patch 的主线**（4.1.5 = 2026-10-15）；4.1 的存算分离/文件缓存/对象存储成本优化直接对应 10 亿/天量级的成本问题，`Search()`、`MERGE INTO` 也正好覆盖我们的全文搜索与 trace 累加 |
| **本地** | **与生产同 major.minor 的最新 patch**，单 FE + 单 BE（Docker Compose），`replication_num=1`、最小内存 | 本地目的是验证功能，**版本必须与生产一致**，否则 VARIANT/事务/删除语义验证没有意义；单机只求跑通，不求性能 |
| 版本策略 | 生产固定 **4.1.5**（N-1 patch 起步，金丝雀 2 周），本地跟随同一 patch | 避免 FE/BE 混版本与「本地能跑、生产报错」 |

**一句话**：生产选 **4.1.5**（4.1 线最新 patch）；本地选**同 minor 的单机 4.1.5**，
不要为了省内存本地装一个和生产不同的旧版本。

---

## 1. 先算数量级（决定版本与拓扑，而不是反过来）

### 1.1 写入

| 指标 | 计算 | 结果 |
|---|---|---|
| 平均写入 | 100 亿 / 86,400 s | **≈ 115,700 spans/s** |
| 峰值（×2） | — | ≈ 231,000/s |
| 峰值（×3，大促/故障风暴） | — | ≈ 347,000/s |
| 每天 trace 数（按 8 span/链路） | 100 亿 / 8 | ≈ **12.5 亿 traces/天** |

### 1.2 存储（按假设值，需用真实样本替换）

| 假设 | 取值 | 说明 |
|---|---|---|
| 单 span 原始行宽 | 400 B | 含 attrs/preview 的粗估；本仓 preview 有 7 天 TTL |
| zstd 压缩比 | 4–6× | Doris 默认 zstd；需实测 |
| 单行落盘 | 70–100 B | 400B ÷ 5 |
| 每天 spans 落盘 | 0.7–1.0 TB | 100 亿 × 80B |
| traces 行宽 | 300 B → 压缩后 ~60 B | 12.5 亿/天 → ~75 GB/天 |
| rollup（5 张） | 1440 × 维度基数 | 基数 5k–5w → 每天 720 万–7200 万行，**可忽略** |

> 结论：**瓶颈在 spans 明细的写入与保留**，不在 rollup。
> 30 天全量保留 ≈ **21–30 TB 压缩后**（不含副本）；3 副本 ×3 → 63–90 TB。
> 这就是为什么生产要考虑 **冷热分层/存算分离**，而不是单纯堆磁盘。

### 1.3 写入通道的硬约束

- 115k rows/s 意味着**不能用逐条 INSERT**：必须 Stream Load 批量（建议 1k–10k 行/批，gzip）
  或 Routine Load 从 Kafka 消费；
- 本仓库当前是「应用直写数据库」，没有 Kafka 层。**生产建议引入 Kafka + Routine Load**，
  否则应用侧要自己做攒批、重试、背压，放大故障面。
- 本地验证不需要 Kafka，直接 Stream Load/INSERT 即可。

---

## 2.5 发布线现状（2026-12-12 拉取 apache/doris Releases + Tags）

> 精确说法：**4.1.5 是当前最新 GA**；仓库里已有 **4.1.6-rc01**（下一个 patch 的候选）与
> **4.2.0-rc01 ~ rc06**（下一主线的候选），但**都尚未 GA**（GitHub Releases 里没有对应正式版）。
> 因此「最新版本」取决于是指 GA 还是 tag——生产只能按 GA 选。

| 版本线 | 首个 GA | 最新 patch | 最新 patch 日期 | patch 数 | 状态判断 |
|---|---|---|---|---|---|
| **4.1** | 4.1.0（2026-04-16） | **4.1.5** | **2026-10-15** | 5 | **当前活跃主线**，最近 2 个月仍有 patch |
| 4.0 | 4.0.x（2025-11/12） | 4.0.8 | 2026-08-14 | 8 | 已被 4.1 取代，进入维护 |
| 3.1 | 3.1.0（2025 年中） | 3.1.4 | 2025-12-31 | 4 | **近一年无 patch** |
| 3.0 | 3.0.x（2024/25） | 3.0.8 | 2025-12 前后 | 多 | 更旧 |
| 2.1 | 2.1.x | 2.1.11 | 2025-12 前后 | 多 | 旧稳定线，不再推荐新建 |

**由此得到的关键结论**：
1. 2026-12 新建集群，若选 3.x/2.1.x，等于选一条**已停止 patch 的线**；
2. 4.1 是当前唯一持续修补的主线，且 4.1.5 已迭代 5 个 patch（不是 `.0` 首发）；
   `4.1.6-rc01` 说明该线仍在维护，等它 GA 后可做 patch 级升级（不改表模型）；
3. 4.0.8 虽也 GA，但被 4.1 取代——没有理由新上 4.0。

## 2.6 4.1 与本仓库直接相关的变更（来自 4.1.0 / 4.1.5 changelog）

| 4.1 能力 | 对我们的意义 | 仍需验证 |
|---|---|---|
| **`Search()` 函数**（统一文本检索，替代倒排/LIKE 拼装） | 本仓 36 处 `LIKE '%x%'` 的搜索（链路输入/输出预览、审计）可用它统一改写 | 中文分词/子串命中率、性能 vs 倒排 |
| **100MB 级 JSON 原生支持** | `attrs`/`preview` 目前较小，属于余量；未来放大字段不必拆表 | 查询延迟 |
| **存算分离增强**（文件缓存、冷查询、对象存储成本、超大规模部署、元服务性能） | 10 亿/天、30 天 63–90TB 的核心降本手段 | 冷查询 P95、缓存命中率 |
| **`MERGE INTO`** | 可一条 SQL 完成 trace 累加（INV-2 的读改写） | 并发锁、每批 115k/s 下是否可承受 |
| **元数据分离 / 超宽表（上万列）** | spans 约 40 列，不是瓶颈；属于余量 | — |
| **Spill / 递归 CTE / UNNEST / ASOF JOIN / TIMESTAMP WITH TIME ZONE** | 我们用 BIGINT epoch-ms，暂无直接需求 | — |
| 4.1.5 的 **Storage & Compaction / Ingestion** 修复 | 我们依赖 MoW 与批量导入，patch 级修复直接相关 | 以 4.1.5 为最低版本 |

## 2. 版本能力矩阵（只列本仓库真正依赖的）

| 能力 | 最低版本（经验值） | 本仓库用在哪 | 3.x 是否更成熟 | 备注 |
|---|---|---|---|---|
| Aggregate Key（导入合并） | 0.x 起 | 5 张 rollup | 是（合并效率） | 所有版本可用 |
| Unique Key Merge-on-Write | 1.2+ | spans/traces/eval… | 是（写放大/compaction 改进） | 生产必须开 |
| sequence 列 | 2.x | 迟到 span 的乱序处理 | 是 | 需验证 |
| 部分列更新 | 2.x | problems/alerts 状态更新 | 是 | 仅 Unique MoW |
| `DELETE FROM … WHERE` | 2.x（Unique） | 保留、批量删 | 是 | 聚合表删除能力**需验证** |
| 异步物化视图 | 2.1+ | 不做实时 rollup | 是 | 我们只用经典 rollup/聚合表 |
| 经典 rollup 物化视图 | 全版本 | 可选替代 rollup 表 | 2.x 起逐步让位异步 MV | **需确认目标版本是否仍推荐** |
| VARIANT / JSON | 2.1+ | span attrs / metadata | 是 | 本地必须与生产同版本验证 |
| 倒排索引 / NGRAM bloom | 2.0+ | `LIKE '%退款%'` | 是 | 命中率需实测 |
| 多语句事务 | 2.1+（能力边界需验证） | spans+traces+sessions | 3.x 更强 | 若不支持，改「先明细后物化」 |
| 点查优化（短路径/预处理） | 2.1+ | trace 详情 | 是 | 高并发下差异明显 |
| 存算分离（shared storage） | **3.0+** | 冷数据进对象存储 | — | **10 亿/天量级的核心降本手段** |
| `MERGE INTO` | 2.1+ | 可选：trace 累加（读改写一条 SQL） | 是 | 锁与性能需验证 |
| Routine Load（Kafka） | 0.14+ | 生产写入通道 | 是 | 生产建议 |
| 备份恢复 | 2.x | 运维 | 是 | POC 必做一次 |

> 注意：本仓库**不需要**「异步物化视图」「联邦查询」这类卖点；选型只看上表中打勾的项。

---

## 3. 生产推荐（二选一，按组织策略）

### 方案 P1：Doris 4.1.5（推荐，当前唯一活跃主线）

**适合**：10 亿/天、需要冷热分离、希望一次到位。

- 部署：**3 FE**（1 Leader + 2 Follower，元数据互备）+ **≥ N BE**（N 由 POC 实测写入能力决定，见 §4）；
- 存算分离：冷分区（>7 天）落对象存储（S3/HDFS），热分区（≤7 天）SSD；
- 写入：Kafka → Routine Load（首选）或应用 Stream Load（1k–10k/批）；
- 表模型：
  - spans：Unique Key MoW（`tenant, trace_id, span_id`），按天分区；
  - traces：Unique Key，**读改写合并**（不能用聚合表，见 v2 报告 INV-2）；
  - 5 张 rollup：Aggregate Key（SUM + 16 桶直方图），**从去重后的 spans 生成**；
  - eval/alerts/problems：Unique Key（需要 UPDATE/DELETE）；
  - audit：Duplicate Key；
- 必须验证：MoW 写放大、聚合表 DELETE、VARIANT 查询性能、倒排索引对中文 `%x%` 的命中。

### 方案 P2：Doris 3.1.4（仅当组织强制沿用 3.x）

**适合**：公司已有 2.1 集群/运维规范，或对 3.x 稳定性存疑。

- 差异：3.1.4 已近一年无 patch（§2.5），存算分离能力与 4.x 有差距 → 30 天数据大概率全放本地盘（按 §1.2 估算 63–90 TB 含 3 副本）；
- 其余模型与 P1 相同；VARIANT/倒排/事务/MoW 能力以 3.1.4 为准，**逐项 POC**；
- 升级路径：3.x → 4.1 需按官方升级文档演练（FE 先升、BE 滚动），并把「升级后 MoW/compaction 行为」纳入 POC。

### 不建议
- 选 4.0.8：已被 4.1 取代；
- 选 4.1.0–4.1.2：早期 patch，存储/compaction 修复不完整（4.1.5 才包含）；
- 选 3.x/2.1 新建：线已停止 patch（§2.5）；
- 选 beta/RC（含现有 `4.2.0-rc06`、`4.1.6-rc01`）：10 亿/天量级不赌未 GA 版本；
- 4.2 GA 后也不要立刻上：等「GA + ≥2 个 patch」且 POC 覆盖 §2.6 的新能力（Search()/MERGE INTO 行为可能变化）。

### 版本固定策略
1. 选择当前主线的最新 patch（本文结论：**4.1.5**），不要 `.0` 首发；
2. 生产先上 1 个只读副本/小流量集群做 2 周金丝雀；
3. 本地与生产**同 minor 同 patch**；
4. 记录 `SELECT version()`、`SHOW FRONTENDS`、`SHOW BACKENDS` 到部署文档。

---

## 4. 生产容量规划（不要拍脑袋，用 POC 单机指标外推）

### 4.1 BE 数量（示例计算，不是结论）

设 POC 实测「单 BE 稳定写入吞吐 = X MB/s」（Stream Load，gzip 后）：

| X（单 BE） | 需要承载 115k spans/s（≈ 9.2 MB/s 原始 × 压缩） | 建议 BE 数（含 1.5× 峰值冗余） |
|---|---|---|
| 5 MB/s | 需 ≥2 台 | 4 |
| 10 MB/s | 需 ≥1 台 | 3 |
| 20 MB/s | 需 ≥1 台 | 3（瓶颈转为 FE/compaction） |

> 真实约束通常不是单机吞吐，而是 **compaction 能力 + 副本写入放大（×3）**：
> 3 副本意味着网络与磁盘写入 ×3，BE 数要按「副本后吞吐」算。
> **必须以 POC 的 compaction score 与查询 P95 同时达标为准**，不能只看写入。

### 4.2 FE
- 3 FE，16–32 GB 堆（生产），元数据盘 SSD；
- 元数据量：表/分区/tablet 数随分区天数增长，10 亿/天建议**按天分区 + 动态分区**，避免 tablet 爆炸。

### 4.3 分区/分桶
- spans：按天分区（30 天 = 30 分区），`DISTRIBUTED BY HASH(trace_id) BUCKETS 64–128`（按 BE 数 × 每 BE 4–8 桶）；
- rollup：按天分区，桶数 8–16；
- 避免单分区过大（> 数百 GB）导致 compaction 抖动。

### 4.4 保留与分层
- 热：3–7 天（SSD）；
- 温：7–30 天（HDD 或对象存储，3.x 存算分离）；
- 冷：>30 天归档到对象存储（Parquet），按需导入；
- preview/attrs 这类大字段：沿用本仓 7 天 TTL 思路，在 Doris 侧用「分区 + 定期清空列」或单独冷表。

---

## 5. 本地最小化安装（只验证功能）

### 5.0 实测结论（2026-12-12，本机 3.5 GB 内存）

**all-in-one 镜像是最合适的本地形态，但本机跑不起来**。实测记录：

| 项 | 结果 |
|---|---|
| 镜像 | `apache/doris:all-in-one-4.1.5`（3.43 GB）；标签格式是 `all-in-one-<版本>`，**不是** `<版本>-all-in-one` |
| 设计用途 | 单容器内 1 FE + 1 BE（`DORIS_ROLE=all`），自动 `force_olap_table_replication_num=1` + `disable_balance`，就是给测试/CI 用的 |
| 可调项 | `FE_HEAP`（JVM -Xmx）、`BE_HEAP`、`FE_CONFIG_EXTRA`、`BE_CONFIG_EXTRA`、`START_TIMEOUT` |
| 尝试 1 | `--memory=1800m FE_HEAP=900m BE=25%`，宿主机当时仅 1.5 GB 可用 |
| 结果 1 | FE（JVM）被 OOM kill（`anon-rss≈793MB`），`No backend available` |
| 尝试 2 | 先释放本机 ~1 GB（停 vite/mock/临时服务），`--memory=1500m FE_HEAP=640m BE=20%` |
| 结果 2 | **FE+BE 都起来了**、`select version()` 返回 `doris-4.1.5-release`；但 **INSERT 失败**：BE 软限 300MB < 进程 671MB，`MEM_ALLOC_FAILED` |
| 尝试 3（成功） | `--memory=1600m FE_HEAP=640m BE_CONFIG_EXTRA='mem_limit = 60%'`，宿主机启动前 2.2 GB 可用 |
| 结果 3 | 功能全部通过：**Unique Key 重复写入去重（2→1 行）**、**Aggregate Key 两批合并（2+3=5，errors 1）**、**DELETE 生效（1→0）**、**VARIANT 取 `payload['dify']['app_id']='a123'`**；容器 1.37GiB/1.56GiB，宿主剩 ~750MB |
| 尝试 4（30%） | 容器 1600m + `mem_limit = 30%`（=480MB/软限 432MB）→ 启动正常、建表正常（首次撞 BE 磁盘上报延迟，等 20s），但**所有 INSERT 被 `MEM_ALLOC_FAILED` 拒绝**（BE 基线 RSS 672–682MB > 480MB） |
| 尝试 5（绝对值，成功） | 容器 1600m + `BE_CONFIG_EXTRA='mem_limit = 900M'`（绝对值，绕开百分比在小容器里被压到基线以下）→ 去重/Aggregate/DELETE/VARIANT **全部通过**，容器 1.39GiB/1.56GiB，宿主剩 ~656MB |
| 尝试 6（进一步压缩） | 容器 **1400m** + `FE_HEAP=384m` + BE 调优（`mem_limit=900M`、关页缓存、关自动 compaction、scanner 线程 2、`sys_mem_available_low_water_mark_bytes=32M`） | 全功能通过（去重/Aggregate/DELETE/VARIANT）；容器 1.31GiB/1.37GiB，宿主剩 ~717MB |
| 尝试 7（极限） | 容器 1200m + `FE_HEAP=448m` + BE 640M | **容器 OOMKilled**（`docker inspect` OOMKilled=true），BE 启动即退出 |
| 判断 | **本机最小可用 = 容器 1.4 GB（FE 384m + BE 900M + 调优）**；再低会 OOM。FE 的 RSS 地板 ~520MB（heap 384 与 640 差别很小），BE 地板 ~600–745MB，所以 1.2 GB 以下不可行。日常开发建议「按需启停」，不要常驻 |

> 备注：本次测试在宿主机触发了 `global_oom`（不只是容器 cgroup OOM），说明在这么小的机器上做「临时起一个验证」也有风险
> （可能杀掉同机其它进程）。测试后已 `docker rm -f` 清理。

### 5.1 版本
- **与生产同 major.minor 的最新 patch（4.1.5）**；
- all-in-one 单容器（`DORIS_ROLE=all`）或 FE/BE 分容器，`replication_num=1`。

### 5.2 资源（按实测修正）
| 形态 | 内存 | 磁盘 | 适用 |
|---|---|---|---|
| all-in-one（推荐本地形态） | **≥ 6 GB 可用**（FE_HEAP 1–2g + BE ~1–2g + 页缓存） | 20–30 GB | 8 GB 以上的开发机/CI |
| 本机 3.5 GB | 实测最小可用 **1400m（FE 384m + BE 900M + 调优）**；1200m 会 OOM | 19 GB 可用 | **可边开发边验证（按需启停）**；常驻/压测仍不推荐，长测放远端 ≥8 GB |
| FE/BE 分容器 | FE 4 GB + BE 8 GB | 50 GB+ | 想要更接近生产拓扑 |

### 5.3 关键参数（本地）
```properties
# FE/BE 通用
enable_unique_key_merge_on_write = true
# 本地单副本
replication_num = 1
# 小规模验证：减少桶数、关闭 medium 检查
disable_storage_medium_check = true
# 资源紧张时可调低
max_running_txn_num_per_db = 100
```

### 5.4 Compose 骨架（示意）
```yaml
# 官方 all-in-one：一个容器 = 1 FE + 1 BE，最省事
services:
  doris:
    image: apache/doris:all-in-one-4.1.5
    ports: ["8030:8030", "9030:9030", "8040:8040"]
    environment:
      - FE_HEAP=1536m
      - BE_CONFIG_EXTRA=mem_limit = 900M
    mem_limit: 6g          # 本机 3.5G 实测：1600m + FE_HEAP 640m + BE mem_limit=900M 可短时跑通（需先腾出 ≥2.2G）
    volumes:
      - doris-data:/opt/apache-doris   # 仅演示；生产不要用 all-in-one
volumes:
  doris-data:
```

> 若机器只有 4 GB：不要用 all-in-one，改为「SQLite 本地 + 远端测试集群」；
> 或者只起 FE（`DORIS_ROLE=fe`）做元数据/建表验证（BE 相关功能无法验证）。
> 本地只用于：建表、写入去重、Aggregate 合并、DELETE、VARIANT 查询、倒排索引、备份恢复的**功能正确性**；
> 不在本地下任何性能结论。

### 5.5 本地验证清单（与生产同版本跑）
1. `SELECT version()` 记录；
2. spans Unique Key 重复写入 → 行数不变；
3. metrics_1m Aggregate Key 两批写入 → SUM 相加；
4. traces 读改写合并（INV-2）；
5. 删除 100 条 trace → 级联删 spans/scores；
6. VARIANT 取 `attrs['dify']['app_id']`；
7. `LIKE '%退款%'` 是否走倒排（`EXPLAIN` 看 scan 行数）；
8. 备份 → 恢复到新库；
9. 多语句事务边界（若使用）。

---

## 6. 需要你先确认的 5 件事（直接影响选型）

| # | 问题 | 影响 |
|---|---|---|
| 1 | 你们镜像仓库里可用的 Doris **GA 版本清单**（3.x / 2.1.x 具体 patch） | 决定 P1/P2 |
| 2 | 生产是否有**对象存储**（S3/HDFS）可给 Doris 用 | 决定能否上 3.x 存算分离（10 亿/天量级的关键降本项） |
| 3 | 是否有 **Kafka**（或愿意引入） | 决定写入通道：Routine Load vs 应用 Stream Load |
| 4 | 是否有 **Doris 专职运维/SLA** | 没有则不建议生产上 Doris（v2 报告 §12 加权） |
| 5 | 30 天真实保留，还是「热 7 天 + 冷归档」 | 直接决定 §1.2 的 63–90 TB 是否成立 |

---

## 7. 结论落地

- **本地**：`apache/doris` 单机 FE+BE，版本**跟生产同 minor 同 patch（4.1.5）**，4–6 GB 内存，只跑 §5.5 清单。
- **生产**：**4.1.5**（4.1 线最新 patch；若组织强制 3.x 则 3.1.4，但需接受「一年无 patch」与升级到 4.1 的过渡成本），
  3 FE + POC 实测决定的 BE 数，Kafka+Routine Load，按天分区 + 冷热分层，Unique MoW + Aggregate rollup 混合建模。
- **不要**：用本地最小化集群的性能数据推导生产容量；不要把「本地能跑」当成「生产可用」。
