# Doris 版本选型（生产超大规模 + 本地最小化验证）

> 前提（用户给定）：
> - **生产**：每天 **上百亿**（按 100 亿 = 1×10¹⁰ 行/天计）级别写入；
> - **本地**：只需最小化安装，用于**验证 Doris 功能**，不承载性能结论；
> - 用途：本仓库 `obs-platform` 的分析面存储（spans/traces/rollups/eval/alerts/…）。
>
> 说明：Doris 版本迭代快，本文不写死 patch 号；**以官方 Releases 里当前最新 GA 为准**，
> 文中「3.x / 2.1.x」指代两条主线。任何标 **需验证** 的能力都必须在 POC 里实测。

---

## 0. 结论（先给答案）

| 环境 | 推荐 | 理由 |
|---|---|---|
| **生产** | **Doris 3.x 最新 GA（优先 LTS 线）**；若组织对新主线谨慎，则 **2.1.x 最新 GA** | 10 亿/天量级下，3.x 的存算分离（冷数据进对象存储）、MoW 压缩改进、VARIANT/倒排索引成熟度直接影响成本与可运维性；2.1.x 更稳但冷数据只能放本地盘 |
| **本地** | **与生产同 major.minor 的最新 patch**，单 FE + 单 BE（Docker Compose），`replication_num=1`、最小内存 | 本地目的是验证功能，**版本必须与生产一致**，否则 VARIANT/事务/删除语义验证没有意义；单机只求跑通，不求性能 |
| 版本策略 | 生产固定「N-1 patch + 金丝雀」，本地跟随同一 patch | 避免 FE/BE 混版本与「本地能跑、生产报错」 |

**一句话**：生产选 **3.x GA（或 2.1.x GA，取决于组织对 3.x 的接受度）**；本地选**同 minor 的单机版**，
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

### 方案 P1：Doris 3.x 最新 GA（推荐，若可接受新主线）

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

### 方案 P2：Doris 2.1.x 最新 GA（保守）

**适合**：公司已有 2.1 集群/运维规范，或对 3.x 稳定性存疑。

- 差异：没有存算分离 → 30 天数据全放本地盘（按 §1.2 估算 63–90 TB 含 3 副本）；
- 其余模型与 P1 相同；VARIANT/倒排/事务能力以 2.1 最新 patch 为准，**逐项 POC**；
- 升级路径：2.1 → 3.x 官方支持滚动升级（需按官方升级文档演练，FE 先升）。

### 不建议
- 选 2.0.x 或更早：MoW/部分更新/VARIANT 能力不足，回填与更新会很难受；
- 选 beta/RC：10 亿/天量级不赌未 GA 的版本。

### 版本固定策略
1. 选择当前 **最新 GA 的 N-1 patch**（不要 `.0` 首发 patch）；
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

### 5.1 版本
- **与生产同 major.minor 的最新 patch**；
- 单 FE + 单 BE（Docker Compose 或官方 quickstart），`replication_num=1`。

### 5.2 资源
- FE：2 GB 堆 + 2 GB 系统内存；
- BE：4 GB（`mem_limit: 4g`），关闭不必要的 compaction 调优；
- 磁盘：20–50 GB 足够（验证功能，不灌 1 亿行）。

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
services:
  doris-fe:
    image: apache/doris:fe-<与生产同 minor 的 tag>
    environment:
      - FE_SERVERS=fe1:127.0.0.1:9010
      - FE_ID=1
    ports: ["8030:8030", "9030:9030"]
    mem_limit: 2g
  doris-be:
    image: apache/doris:be-<同上 tag>
    environment:
      - FE_SERVERS=fe1:127.0.0.1:9010
      - BE_ADDR=127.0.0.1:9050
    ports: ["8040:8040"]
    mem_limit: 4g
    depends_on: [doris-fe]
```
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

- **本地**：`apache/doris` 单机 FE+BE，版本**跟生产同 minor 同 patch**，4–6 GB 内存，只跑 §5.5 清单。
- **生产**：**3.x 最新 GA**（优先 LTS 线；无对象存储/对新主线保守则 2.1.x 最新 GA），
  3 FE + POC 实测决定的 BE 数，Kafka+Routine Load，按天分区 + 冷热分层，Unique MoW + Aggregate rollup 混合建模。
- **不要**：用本地最小化集群的性能数据推导生产容量；不要把「本地能跑」当成「生产可用」。
