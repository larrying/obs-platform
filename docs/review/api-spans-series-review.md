# signal=spans 端点 review（一轮）

范围：`POST /api/v1/query {signal:"spans"}` —— span 级时序（模型/智能体/工具四张图的数据源）。

## 发现与修复

| # | 发现（复现方式） | 修复 | 证据 |
|---|---|---|---|
| 1 | `groupBy:["model","service"]` 时曲线里冒出 `model=(unknown)`，且计数比 `/breakdown` 大 | 只要分组里含 model/prompt/provider，就按 `kindCond` 收窄并 `AND col <> ''`（与 breakdown 同口径） | 2 维分组修复前 6 条曲线含 unknown；修复后 4 条，`Σcount = 20` 与 breakdown 一致 |
| 2 | `groupBy:["model","model"]` → SQL 重复别名报错（把驱动错误原样抛给用户） | 维度去重（大小写归一）| 修复后 200，单条曲线 |
| 3 | 时间窗无护栏：传 3 年窗口直接扫 rollup | 与 GET 路径一致加 90 天护栏，400 中文 | `from=91d` → `400 时间窗超过 90 天…` |
| 4 | series 点格式与 traces/logs 不同（对象 vs `[ts,v]`），文档没写清会踩 | spec 明确：spans 的 `points` 是对象数组 `{ts_ms, …}`；consumer 增断言 | 文档 + 断言 |
| 5 | `scalar` 多指标时只回 `metrics[0]`，语义不明确 | 保持（scalar 是单值），spec 里写清"scalar 取 metrics[0]" | spec |
| 6 | tool 分组没有 token 列 | 走 `tool_1m`，`tokens_in/out` 恒 0（工具本身不产 token，与 breakdown 一致） | tool 曲线 count/avg_ms 正常，token 为 0 |

## 一致性对账（本轮）

| 检查 | 结果 |
|---|---|
| `Σ series(model).count` vs `/breakdown?field=model&scope=span` | 20 = 20 ✅ |
| `Σ tokens_in / tokens_out` vs breakdown | 2000/1000 = 2000/1000 ✅ |
| `scalar count` vs 不分组 series 分桶之和 | 60 = 60 ✅ |
| 模型曲线无 `(unknown)` | ✅ |
| 2 维分组（service×model）无 `(unknown)` | ✅ |
| 时区/桶对齐 | `(bucket_ms/step)*step`，step 最小 1 分钟，与 rollup 的分钟桶对齐 ✅ |

## 已知限制

1. 空桶不补零：某个 5 分钟没有任何模型调用时该点缺失（前端按"无数据"处理即可；与 `/overview` series 行为一致）。
2. `p95_ms` 由 16 桶直方图插值，可能略高于真实最大值（与 breakdown 的服务行同源）。
3. `groupBy=agent` 会出现 `(unknown)` 桶：没有 `gen_ai.agent.name` 的 span 不属于任何智能体；要"按智能体看模型调用"需要 SDK 把 agent 名注入子 span（Dify 部分版本只写在 agent.run 上）。
4. 仅支持 2 个分组维度；3 维以上 400。
5. 数据源是 `metrics_1m`：刚入库的最近 1 分钟内可能还没 rollup（`ensureRollup` 会在查询前补跑最近几分钟）。

## 回归

gt-check 50/50 · ai-accuracy 12/12 · api-ui-consumer **92/92** · api-contract 71/84（其余为占位 id 的 400/404）· `go test ./server/...` 全绿。
