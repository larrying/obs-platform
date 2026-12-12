# Doris P0 POC 实测结果（4.1.5 本地 all-in-one）

> 日期：2026-12-12　脚本：`scripts/test/doris-poc.sh`（可对集群复跑）
> 环境：apache/doris:all-in-one-4.1.5，Docker `--memory=2100m`，`FE_HEAP=640m`，
> `BE mem_limit=1200M`，关页缓存/自动 compaction，`sys_mem_available_low_water_mark=32M`。
> 目的：先验证「会否决方案」的四项，再决定是否写 `store.Store`。

---

## 1. 结果总览

| 项 | 结果 | 关键数字 |
|---|---|---|
| P0-2 幂等（Unique Key MoW） | ✅ | 同 key 写 2 次 = 1 行 |
| VARIANT 属性 | ✅ | `attrs['dify']['app_id']` = `a123` |
| P0-3 跨批累加（MERGE INTO） | ✅ | 两批 100+200 → 300 tokens / 3 spans / 1 error |
| 写入吞吐 | ✅（仅功能参考） | 5000 spans（25×200 行）4.8–7.0s ≈ 700–1000 spans/s |
| P0-7 精确 p95 | ✅ | 窗口法最近秩 = **950**（手算一致） |
| 内置 `PERCENTILE` | ⚠️ 不可直接用 | `PERCENTILE(dur,0.95)` = **950.05**（线性插值，非最近秩） |
| P0-6 DELETE by key | ✅ | 删除后 0 行 |
| P0-6 分区 DROP | ✅ | 2 分区删 1 → 1 行 |
| P0-5 中文搜索 LIKE | ✅ | 10 万行 `%退款%` 命中 50000，**78ms** |
| P0-5 中文倒排（parser=chinese） | ✅ | MATCH_ANY 命中 50000，**130ms** |
| 4.1 其他 parser | ❌ | `unicode` / `ngram` 建表直接报错 |

脚本最终输出：**全部 PASS**（`FAIL=0`）。

---

## 2. 三个必须写进设计的发现

### 2.1 MoW 表的「分区列必须在 UNIQUE KEY 里」

第一次建表直接失败：

```
ERROR 1105: Merge-on-Write table's partition column must be KEY column
```

即下面这种「按 `start_ms` 分区、唯一键只有 `(tenant,trace_id,span_id)`」**不合法**：

```sql
UNIQUE KEY(tenant, trace_id, span_id)
PARTITION BY RANGE(start_ms) (...)
```

**影响**：

- `spans`：把 `start_ms` 加进唯一键（`tenant,trace_id,span_id,start_ms`）。span 不可变，
  重复投递的 `start_ms` 相同，去重语义不变。
- `traces` / `sessions`：分区列若用 `start_ms`，同样必须进键；但 traces 是**累加更新**的，
  若 `MERGE` 改了 `start_ms`，键变化会**多出一行**（旧行残留）→ 不能直接用 `start_ms` 分区。
  设计上改为稳定的 `dt`（首次写入确定、之后不改）并进键，或这两张表**不分区**（按容量再评估）。
- 这是 A 级证据（本地实测报错），不是文档推测。

### 2.2 精确 p95 不能用 `PERCENTILE`

- `PERCENTILE(x, p)` 的 `p` 必须 ∈ `[0,1]`，传 `95` 直接报错。
- 传 `0.95` 时结果是 **950.05**（线性插值），而平台口径是**最近秩**（第 950 个 = **950**）。
- 正确写法（已实测等于手算）：

```sql
SELECT dur FROM (
  SELECT dur, ROW_NUMBER() OVER (ORDER BY dur) rn, COUNT(*) OVER () c
  FROM spans WHERE ...
) t WHERE rn = CEIL(0.95 * c)
```

→ `traces` 口径的 `p95_ms`、`/breakdown` 的精确分位，全部走窗口法，**禁用 `PERCENTILE`/`PERCENTILE_APPROX`**。

### 2.3 中文倒排索引可用，但要选对 parser

- `INDEX idx (msg) USING INVERTED PROPERTIES("parser"="chinese")` ✅ 建表/查询都通。
- `parser=unicode`、`parser=ngram` 在 4.1.5 上**建表报错**。
- 10 万行规模下 `MATCH_ANY`（130ms）反而比 `LIKE`（78ms）慢——小数据量倒排没有优势，
  真正收益要等千万行再测；结论：**先保留 `LIKE` 作为功能基线，倒排作为 P1 优化项**。

---

## 3. 本地内存地板（重要，和 1.4GB 的旧结论不同）

| 容器内存 | FE heap | BE limit | 结果 |
|---|---|---|---|
| 1200m | 448m | 640M | 容器 OOMKilled |
| 1400m | 384m | 900M | 小查询可用；**1000 行 INSERT 把 FE(384m) 打崩** |
| 1500m | 640m | 800M | 5k 行写入中途 **BE 被 cgroup OOM 杀**（FE 560 + BE ~1000 > 1500） |
| 1750m | 640m | 1000M | 同样 BE cgroup OOM（仍不够） |
| **2100m** | **640m** | **1200M** | ✅ 全 POC 通过；容器 1.93/2.05GiB，宿主剩 ~1.0GB |

结论：

- **本地 POC 地板 ≈ 2.1GB 容器**；1.4–1.5GB 只能跑「2 行插入」级别的冒烟。
- BE 的 `mem_limit` 是进程内软/硬限，**不能替代 cgroup 限额**：BE 实际 RSS 会超过 `mem_limit`
  （jemalloc/非跟踪分配），所以容器要留 ≥300MB 余量。
- FE heap 384m **不够**处理 1000 行多值 INSERT（FE 直接退出、容器重启）；640m 稳定。
- 宿主 3.5GB：Doris 2.1GB + pi 0.7GB ≈ 满，**跑 POC 时不要开浏览器**；日常开发仍用 SQLite。

## 4. 数据持久化坑

`docker run` 不加 volume 时，**删容器 = 丢库/丢用户/丢表**（本地已踩：重建容器后
`obs_poc` 和 `obs` 账号消失）。已在启动命令加：

```
-v /home/admin/doris-data/fe:/opt/apache-doris/fe/doris-meta
-v /home/admin/doris-data/be:/opt/apache-doris/be/storage
```

## 5. 对迁移方案的影响（已回写 `doris-migration-plan.md`）

1. `spans` 唯一键加 `start_ms`；`traces/sessions` 的稳定分区键待定（P0 追加一项）。
2. 精确分位统一窗口法；`PERCENTILE` 从设计中删除。
3. 中文搜索 P1 再上倒排；P0 用 `LIKE` 基线。
4. 本地开发配置从 1.4GB 上调为 **2.1GB / FE 640m / BE 1200M**，且只用于功能验证。
5. 性能数字（700–1000 spans/s）**不可用于生产结论**：这是 2.1GB 容器 + 关 compaction 的结果，
   真实吞吐要在集群上测。

## 6. 待办（P0 剩余）

- [ ] 在**生产集群的独立库**复跑本脚本（拿真实版本/硬件数字）。
- [ ] `traces/sessions` 分区键方案：`dt` 进键 vs 不分区，用 30 天数据量测查询延迟。
- [ ] `MERGE INTO` 并发压测（5k/s、多 writer）与锁竞争。
- [ ] 千万行中文搜索（LIKE vs 倒排）P95。
- [ ] `INSERT IGNORE` 语义（用于 `eval_scores`/`object_tags` 幂等）。
