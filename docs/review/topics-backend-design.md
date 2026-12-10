# 话题自动发现：Langfuse 后端拆解 + 我们的落地设计

> 前端交互只是表层。真正决定「话题准不准、稳不稳、贵不贵」的是后端流水线。
> 本文从 Langfuse 的 worker / shared 代码拆出可复用的做法，再给出我们（Go + SQLite）的两期实现。

---

## 一、Langfuse 后端流水线（源码事实）

入口：`worker/src/features/topics/processTopicsExecution.ts`（46KB，snapshot fit 与 rule refit 共用）。
摘要：`summarizeAssembledTrace.ts`（facet 抽取 + 自动处理单条 trace）。
算法：`classifier.ts` / `numeric.ts` / `continuity.ts`。
模型：`worker/src/features/topics/llm/models.ts`（summary / embedding / naming 三个角色）。
状态与成本：`packages/shared/src/server/topics/{execution-store,cost-estimate,embeddings,nightly-refit}.ts`。

### 1. 一次 fit 的步骤（按代码顺序）

1. **取 cohort**：按 facet 的已存 summary 取窗口内数据；规则带 filter 时**在 fit 时重新匹配**（summary 本身不记录规则归属）。
2. **聚类**：向量归一化 → 余弦距离；簇心 = 成员向量的**归一化均值**（`classifier.ts:93`）。
3. **连续性**：与上一版簇心比对，命中则沿用 topic id 与名字（`continuity.ts`）；否则视为新话题。
4. **命名**：给新簇生成名字；**命名失败不丢数据**——保留上一版名字，下次更新重试（`processTopicsExecution.ts:667-733`）。
5. **发布门禁**：`const MIN_READY_SHARE`（`processTopicsExecution.ts:109`）——一次 run 里可读来源占比不够就**不发布**，继续用上一版地图。
6. **落库 + 状态**：`pending → running → completed / skipped / failed`；`published` 后旧地图只在必要时折叠。
7. **成本**：`cost-estimate.ts` 用输入 hash 做 key、Redis TTL（排队 15min / 完成 24h）、**每小时最多 10 次**估算。

### 2. 数据约束（这些是最容易踩的坑）

| 约束 | 出处 | 后果 |
|---|---|---|
| embedding 维度锁定 | worker README | 换 embedding 模型必须重跑全部摘要，否则向量空间不兼容 |
| 至少 100 条 summary 才 fit | nightly-refit README | 数据少时聚类无意义，宁可不发布 |
| 单次切片上限 1 万条 | `TOPICS_SLICE_MAX_TRACES` | 超了按 `unit_hash` 稳定采样，保证连续两晚尽量同一批 |
| 窗口 30 天，按 7/14/30 天回读 | nightly-refit README | 数据多时只读最近一段，避免全量扫描 |
| 摘要不带规则 | worker README | 规则 filter 在 fit 时重算，所以规则改了下一次 fit 才生效 |

### 3. 读下来最值得学的三点

1. **发布门禁**：宁可不更新，也不要发布一张"坏图"。我们现在的 `/patterns` 是实时算，没有这个概念。
2. **续命名 + 失败保留**：命名是一次 LLM 调用，失败不能把话题打回"未命名"，否则趋势断裂。
3. **成本可见**：估算单独成模块，有 hash 去重和限流，避免用户狂点"刷新地图"。

---

## 二、我们的两期设计

### 期 1：不引入 embedding（3–4 人天，先跑通业务）

数据表（SQLite）：

```sql
topic_runs(id TEXT PK, facet TEXT, from_ms INT, to_ms INT, status TEXT,
           model TEXT, prompt_tokens INT, completion_tokens INT,
           error TEXT, started_ms INT, finished_ms INT, published INT)
topic_items(run_id TEXT, idx INT, name TEXT, keywords TEXT, summary TEXT,
            trace_count INT, PRIMARY KEY(run_id, idx))
topic_assign(run_id TEXT, trace_id TEXT, topic_idx INT, confidence REAL,
             PRIMARY KEY(run_id, trace_id))
```

流水线：

```
采样 N 条（默认 500，按窗口内 trace 均匀抽）
  → 一次 LLM 调用：给每条打 topic/subtopic（JSON 数组）
  → 再一条调用：把标签归纳成 8–15 个话题 + 关键词 + 一句话描述
  → 落 topic_items / 用关键词回填 topic_assign（确定性、零推理）
  → status=completed, published=1
```

要点（直接抄 Langfuse 的工程约束）：
- **发布门禁**：LLM 输出解析失败率 > 20% 或有效条数 < 50 → `skipped`，页面继续显示上一版
- **重跑幂等**：`run.id = sha1(facet|window|model|sample_seed)`，重复请求直接返回同一个 run
- **成本记录**：每次 run 记 usage；页面显示"本次归纳消耗 xk token"
- **失败不清空**：LLM 挂了 → run=failed，上一版仍服务
- **字数控制**：单条 prompt 截断 1KB，超长不参与归纳（避免一条 10 万 token 的输入）

对外接口：

```
POST /api/v1/topics/run      { facet, from, to, sample }  → { run_id }
GET  /api/v1/topics/latest   ?facet=                      → { run, items[] }
GET  /api/v1/topics/{run}/traces?topic=2                  → 分页链路
```

UI（等这层有了再放回来）：
- 链路表加 **话题列**、搜索支持 `topic:<name>`、详情页话题徽标
- 「话题」页 = 结果视图（分布 + 点话题看链路），配置只有"立即重新归纳"

### 期 2：真正上 embedding（+5–6 人天，等量上来再做）

在期 1 的表上加：

```sql
ALTER TABLE topic_items ADD centroid BLOB;         -- float32 归一化向量
ALTER TABLE topic_assign ADD distance REAL;
-- 摘要缓存：同一条 trace 的摘要可复用
CREATE TABLE topic_summary(trace_id TEXT, facet TEXT, text TEXT,
                           embed BLOB, model TEXT, dim INT, created_ms INT,
                           PRIMARY KEY(trace_id, facet));
```

算法照 Langfuse 的三点来：
1. **归一化 + 余弦**：`centroid = normalize(mean(vectors))`，距离用余弦；维度不符直接报错（不猜）
2. **连续性**：新簇心与上一版比对（阈值如 0.15），命中则沿用 id/名字
3. **k 的选择**：先用肘部法/轮廓系数在 8–20 之间选，别写死

调度：每天一次，`slot = 固定小时 + hash(project)%30min`，避免所有项目同时跑；单次读 30 天内数据，超 1 万条按 trace 哈希稳定采样。

---

## 三、两期对比

| 维度 | Langfuse | 我们期 1 | 我们期 2 |
|---|---|---|---|
| 摘要 | LLM 逐条 | LLM 批量（一次 50 条） | 同期 1，缓存复用 |
| 聚类 | embedding + 余弦 | 无（LLM 直接归类） | embedding + 余弦 |
| 命名 | LLM | LLM（归纳时一起出） | LLM（新簇才命名） |
| 增量 | 向量就近分配 | 下次重跑 | 就近分配 + 夜跑 |
| 稳定性 | topic 版本 + 连续性 | run 版本（整份替换） | 连续性（沿用 id/名字） |
| 成本 | 三块 | 一块（分类+归纳） | 摘要 + 向量 + 命名 |
| 设施 | 向量列 + 夜跑 + Redis | 无 | 向量列（SQLite BLOB 即可） |

---

## 四、风险与取舍

| 风险 | 期 1 是否可控 | 说明 |
|---|---|---|
| 标签漂移 | 中 | 每次重跑可能换名字。缓解：整份替换、页面标注 run 时间 |
| 采样偏差 | 中 | 500 条抽样对大流量项目不准。缓解：按 trace 哈希均匀抽 + 显示样本量 |
| LLM 输出不合法 | 低 | 严格 JSON + 重试 1 次 + 解析失败率高就 skipped |
| 成本失控 | 低 | 单次上限 + run 去重 + 每小时次数限制（抄 Langfuse 的 hourly limit） |
| 没有 embedding 画不了地图 | 接受 | 期 1 只出分布/树；地图等期 2 |

---

## 五、建议的下一步

1. 先做期 1 的 **离线验证脚本**（0.5 天）：拿现有 60 条 LLM 链路跑两遍归纳，人工看标签是否稳定、覆盖是否合理
2. 稳定后再落表和接口（2 天），最后接 UI（1.5 天，含 topic 列 + 过滤）
3. 期 2 等日活数据量到 1–2 万条再启动，不要提前建向量设施

如果要开始，我会先交付第 1 步的验证结果（同一批数据两次归纳的差异），再决定要不要上表结构。
