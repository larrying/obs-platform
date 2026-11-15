# 容量、部署与运维

## 1. 容量模型

### 1.1 单条数据的体积

| 数据 | 原始 | ClickHouse 压缩后 |
|---|---|---|
| span 元数据（无内容） | ~600 B | **~180 B** |
| 内容（prompt+completion，截断 4KB） | ~2 KB | ~700 B |

内容只保留采样链路（默认 5%），错误链路全保留：
`内容体积 = span/s × 采样率 × 0.7KB`

### 1.2 三档容量

| 档位 | span/s | 元数据/天 | 30 天 × 副本 | CH 节点 | Kafka | ingest | writer | query |
|---|---|---|---|---|---|---|---|---|
| 中 | 10k | 155 GB | ~9 TB (2×2) | 4 | 3 / 48 分区 | 2 | 2 | 2 |
| 大 | 50k | 780 GB | ~70 TB (4×3) | 12 | 5 / 96 | 4 | 3 | 3 |
| 超大 | 100k | 1.6 TB | ~140 TB (6×3) | 18 × 8TB NVMe | 9 / 192 | 8 | 6 | 4 |

> 副本数按 3 计算。CH 节点规格建议 32C / 128GB / NVMe，单节点承载 1.5–2 万 span/s 写入。

### 1.3 Kafka 估算

```
吞吐 = span/s × 单条 JSON 大小（~1.2KB）
100k/s → 120 MB/s → zstd 压缩后 ~30 MB/s
分区数 ≥ 峰值吞吐 / 单分区 5MB/s
保留 12h（只做削峰，不做长期存储）
```

## 2. K8s 部署

```bash
helm upgrade --install agentobs deploy/helm/agentobs -n observability --create-namespace \
  -f values-prod.yaml
```

要点：

- `ingest` 与 `query` 均无状态，HPA 按 CPU（建议再加 QPS 自定义指标）。
- `writer` 用 Kafka 消费组做分区分配，副本数 ≤ 分区数。
- `podDisruptionBudget.minAvailable=1` 防止滚动更新全断。
- `readOnlyRootFilesystem=true`，只有 `/var/spool` 与 `/tmp` 是 emptyDir。
- `GOMEMLIMIT` 与容器 limit 对齐，避免 OOM Kill。

## 3. 缩容/扩容顺序

- 扩容：Kafka 分区（只能加）→ CH 分片（需重新分布）→ ingest/query 副本。
- 缩容：先降 ingest 副本（有 spool 保护）→ query → writer（注意 rebalance）。

## 4. 保留与归档

| 层 | 内容 | 时长 | 手段 |
|---|---|---|---|
| 热 | span 元数据 | 30 天 | CH 分区 TTL |
| 热 | prompt/completion | 7 天 | **列级 TTL**（列值清空，元数据保留） |
| 冷 | 归档内容 | 按合规要求 | CH `TO VOLUME 'cold'`（S3/OSS）或导出 Parquet |

## 5. 故障处理手册

| 症状 | 判断 | 处理 |
|---|---|---|
| `agentobs_ingest_dropped_spans_total` 上升 | 下游写入跟不上 | 看 CH 写入延迟；扩容 writer；检查是否 merge 风暴 |
| `queue_depth` 持续 > 50% | 消费能力不足 | 加 ingest 副本或降低 batch_interval |
| `/readyz` 失败 | 存储不可用 | 检查 CH 连接与认证；ingest 仍可接收（spool 兜底） |
| 磁盘 spool 增长 | 长时间下游中断 | 确认 CH 恢复后会自动回放；必要时扩 spool sizeLimit |
| 查询超时 | 扫描量过大 | 缩短时间窗；检查是否绕过预聚合 |

## 6. LDAP 接入

```yaml
auth:
  mode: ldap
  session_secret: <32B 随机>
  ldap:
    url: ldap://ldap.corp.local:389
    bind_dn: cn=svc-agentobs,ou=services,dc=corp,dc=local
    bind_password: <Secret>
    base_dn: ou=people,dc=corp,dc=local
    user_filter: (uid=%s)
    start_tls: true
  role_mapping:
    "cn=agentops,ou=groups": ops
    "cn=platform,ou=groups": platform
    "cn=developers,ou=groups": dev
```

流程：服务账号 bind → 按 `user_filter` 搜索用户 DN → 用用户 DN + 密码 bind 验证 →
读 `memberOf` 映射角色 → 签发 HMAC Cookie（12h）。

## 7. 备份

- ClickHouse：`BACKUP ... TO S3(...)` 或依赖副本重建。
- 平台元数据（租户、API Key、告警规则）：`agentobs-meta` 库单独备份。
- SQLite（本地/小规模）：停机或 `.backup` 在线备份。

## 8. 自监控

```yaml
- alert: AgentObsIngestDrop
  expr: rate(agentobs_ingest_dropped_spans_total[5m]) > 0
  for: 10m
- alert: AgentObsQueueDepth
  expr: agentobs_ingest_queue_depth > 10000
```

---

## 9. ClickHouse 部署要点（实测）

### 9.1 两套 schema

| 文件 | 用途 |
|---|---|
| `internal/store/clickhouse/schema/single.sql` | 单机 / 本地联调：`MergeTree` + projection + 4 个物化视图（已内嵌，进程启动时自动建表） |
| `internal/store/clickhouse/schema/cluster.sql` | 集群：`ReplicatedMergeTree` + `ON CLUSTER` + Distributed（需手工执行，`auto_schema=false`） |

物化视图会产出 `metrics_1m` / `tool_1m` / `trace_1m` / `sessions_1m`，**仪表盘只读这四张表**；
`spans` 只服务明细与下钻。`spans` 用 `ReplacingMergeTree(ingested_ms)`，主键
`(tenant, trace_id, span_id)` 天然去重（重复投递不会重复计数），另有 `by_time` projection
供时间范围扫描。

### 9.2 小机器跑 CK 必须限内存

CK 默认值对一个 2 GiB 容器是危险的（实测 CK 26.4）：

| 设置 | 默认 | 问题 |
| --- | --- | --- |
| `mark_cache_size` | 1 GiB | 单这一项就占掉容器一半 |
| `uncompressed_cache_size` | 1 GiB | 再来一半 |
| `max_concurrent_queries` | 1000 | 2 核机器上并发一多就顶满 |
| `max_memory_usage`（单查询） | 0（不限） | 一条大聚合就能拖死实例 |

CK 会读取 cgroup 上限（`system.asynchronous_metrics` 里的 `CGroupMemoryTotal`），
所以 `max_server_memory_usage` 默认是 0.9 × 容器内存 —— 但**缓存和单查询不限**，
结果往往是被内核 OOM Kill（exit 137），而不是优雅拒绝。

compose 里只带**一份**配置文件，同时挂到 `config.d` 和 `users.d`：

```yaml
volumes:
  - ./clickhouse-limits.xml:/etc/clickhouse-server/config.d/limits.xml:ro   # 服务端
  - ./clickhouse-limits.xml:/etc/clickhouse-server/users.d/limits.xml:ro    # profile
```

同一份内容挂两处是可行的：CK 只读取自己关心的那一段，多余的 key 会被忽略
（实测启动无告警，两边设置都生效）。

`clickhouse-limits.xml`（服务端）：

```xml
<clickhouse>
  <max_server_memory_usage_to_ram_ratio>0.8</max_server_memory_usage_to_ram_ratio>
  <max_concurrent_queries>32</max_concurrent_queries>
  <mark_cache_size>134217728</mark_cache_size>
  <uncompressed_cache_size>67108864</uncompressed_cache_size>
</clickhouse>
```

同一个文件里还有单条查询的部分（挂到 users.d 才生效）：

```xml
<clickhouse>
  <profiles><default>
    <max_memory_usage>1073741824</max_memory_usage>
    <max_bytes_before_external_group_by>268435456</max_bytes_before_external_group_by>
    <max_bytes_before_external_sort>268435456</max_bytes_before_external_sort>
  </default></profiles>
</clickhouse>
```

实测生效值（2 GiB 容器）：`max_server_memory_usage=1.6 GiB`、
`max_concurrent_queries=32`、`mark_cache=128 MiB`、单查询 `1 GiB`；
超限的查询报 `MEMORY_LIMIT_EXCEEDED` 而容器存活。

> ⚠️ **`<profiles>` 必须放 `users.d`，写进 `config.d` 会被静默忽略**
> （实测 `system.settings` 里仍是 0）。这一点很容易踩。

> ⚠️ `background_pool_size` 不要随便调小：低于 16 会触发
> `number_of_free_entries_in_pool_to_execute_mutation` 校验，CK 启动即退出。

### 9.3 Docker 挂载的坑

不要把**整个 `config.d` 目录**挂进去 —— 会覆盖镜像自带的 `docker_related_config.xml`
（其中 `listen_host=::`），结果是只监听 127.0.0.1，端口映射全部 connection reset。
只挂单个文件：

```bash
-v /path/limits.xml:/etc/clickhouse-server/config.d/limits.xml:ro
```

### 9.4 单机启动（本地验证）

```bash
docker run -d --name agentobs-ch -p 8123:8123 \
  --memory=1200m -v $PWD/ch-data:/var/lib/clickhouse \
  -v $PWD/limits.xml:/etc/clickhouse-server/config.d/limits.xml:ro \
  -e CLICKHOUSE_USER=default -e CLICKHOUSE_PASSWORD=agentobs \
  -e CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1 \
  clickhouse/clickhouse-server:26.4

docker exec -i agentobs-ch clickhouse-client --user default --password agentobs \
  --multiquery < internal/store/clickhouse/schema/cluster.sql

AGENTOBS_STORAGE=clickhouse AGENTOBS_CH_ADDRS=127.0.0.1:8123 \
AGENTOBS_CH_PASSWORD=agentobs ./bin/agentobs --addr=:8787
```

### 9.5 实测数据（318k spans，单机 CK 26.4）

| 查询 | ClickHouse | SQLite |
|---|---|---|
| overview 3h | 78ms | 40ms |
| traces 列表（50 行） | 31ms | 2ms |
| series 3h | 8ms | 3ms |
| facets 3h | 42ms | 6ms |
| breakdown model | 13ms | — |
| analytics 1 维 | 10ms | — |
| SLO 24h | 22ms | — |

小数据量下 SQLite 更快（无网络/序列化开销）；规模上来后 CH 的列存与向量化才体现价值。
