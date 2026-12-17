# 演示数据集（LLM 应用 + 标准应用）

一句话：`scripts/demo/demo-dataset.py` 造「多命名空间 × 多服务 × LLM 应用 × 标准应用」的数据，
链路深（9–14 个 span、5 层嵌套）、含**数据库调用**与**外部调用**，用来演示服务页、
链路瀑布、外部/数据库调用面板、异常、漏斗、服务地图。

## 造多少

```bash
# 默认：6 个命名空间 × 2 个服务后缀 × (10 条 LLM + 10 条标准) = 240 条链路
DEMO_SERVICES_PER_SYS=2 python3 scripts/demo/demo-dataset.py http://127.0.0.1:14350 \
  --systems 6 --per-sys 10 --std-per-sys 10

# 只造 2 个命名空间的小样本（改代码后自测用）
python3 scripts/demo/demo-dataset.py http://127.0.0.1:14320 --systems 2 --per-sys 2 --std-per-sys 2
```

参数：
- `--systems N`：用 CATALOG 前 N 个命名空间（每个命名空间有自己的标准服务 / LLM 服务 / 应用 / 模型）
- `--per-sys M`：每个（服务）造 M 条 LLM 链路
- `--std-per-sys K`：每个标准服务造 K 条链路
- `--seed`：随机种子（只影响时间微抖与错误落点；trace/span id 用 uuid4，跨运行不冲突）
- `DEMO_SERVICES_PER_SYS=n`：每个命名空间派生 n 个服务后缀（`pay-gateway` / `pay-gateway-b`）

`scripts/_fresh.sh` 在 **test 环境实例**（:14350）自动灌这份数据；prod 仍只灌 `gt-dataset.py`
（12 条、可手算），避免破坏精确断言。

## 一条 LLM 链路长什么样（14 span）

```
POST /v1/agent/chat            server  http.status_code
└ agent.run                    gen_ai.agent.name / conversation.id / user.id / model / ml_app
  ├ agent.plan                 chat（小模型，tokens）
  ├ retriever.search           retrieval.query / retrieval.documents
  │  ├ embeddings              gen_ai.operation.name=embeddings
  │  └ postgresql.query        db.system / db.name / db.operation / peer.service   ← 数据库调用
  ├ llm.chat                   gen_ai.usage.* / temperature / finish_reasons
  ├ tool.query_order           gen_ai.tool.name / tool.parameters
  │  └ GET http://inventory-api/v1/query   peer.service / http.status_code          ← 外部调用
  ├ tool.refund_check
  │  └ GET http://payment-api/v1/query                                            ← 外部调用
  ├ llm.chat.final             可能换模型（一条链路多个模型）
  ├ cache.set                  db.system=redis / cache.key
  └ response.write
```

标准服务链路（9 span）：`GET /api/orders` → handler → `postgresql.query`（db）+
`redis.get`（cache）+ 两次外部 HTTP + `pricing.calculate`。

错误注入：约 5% 的链路在**具体 span** 上失败（`ext` 外部调用 502 / `db` 查询失败 / 入口 5xx），
错误率在服务页约 10%（同一服务里错误链路占比），不是整条链路一刀切。

## 怎么在界面上看

1. 顶栏「环境」切到 **测试环境**（demo 数据在 test 实例上，prod 是手算数据集）
2. 「服务」页：LLM 应用 2 行 + 标准服务 2 行；点行直达详情
3. 服务详情：**外部调用** tab（redis-cache / inventory-api / payment-api …）、**数据库调用** tab（postgresql / mysql / redis）
4. 「链路」页默认表格：耗时、错误、模型、输入输出摘要
5. 点任意链路：瀑布里 kinds = `LLM / RET / EMB / DB / TOOL / RPC / CACHE / INT`

## 本轮顺带修掉的两个真问题

1. **统一链路页不认环境**：`packages/data` 的 `apiFetch` 没有把 `?env=` 带上，切到测试环境后
   `/traces`、`/logs`、`/metrics` 仍然打 prod → 永远是 0 条。已在该 client 里统一补 `env` + `namespace`
   （`scopeParams()`），页面不用各自记。
2. **LLM 应用清单混进标准服务**：`/llm/apps` 直接展示 `/api/v1/applications` 的全部行，
   标准服务的 app 回落成服务名后被当成「LLM 应用」。现在按「有模型或 token > 0」过滤。

另外：瀑布行首的 kind 之前对数据库/外部调用都显示 `INTERNAL`。现在按 OTel `span_kind=client`
+ 属性显示 `DB / CACHE / RPC`，并给 `retriever / embedding` 加了 `RET / EMB` 短标签（列宽 44px）。
