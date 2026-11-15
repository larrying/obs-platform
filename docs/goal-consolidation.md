# 目标：单仓收敛（agentobs 全部代码 → obs-platform，然后废弃 agentobs）

状态：**待 reviewer 审查**。这是用户的最终决定，优先级高于此前所有“代理/部分迁移”方案。

## 1. 目标（用户原话的落地表述）

1. obs-platform 成为**唯一代码仓**，包含：前端（React 8 页）+ 后端（agentobs 全部 Go 代码）+ 联邦查询层（待写）。
2. agentobs 仓库**最终归档/删除**，不再作为独立可运行产品维护。
3. 不是“保留两套通过 HTTP 通信”，而是**代码级合并**（同一 go module / 同一构建产物或同一仓内多 cmd）。

## 2. 非目标

- 不要求保留 agentobs 的前端（19 路由原生 JS，已被 React 重写 8 页取代）。
- 不要求保留 agentobs 的独立部署形态（独立二进制可保留为 obs-platform 的一个 cmd）。
- 不要求在本次合并中解决 span-only → 多信号（另案）。

## 3. 待合并资产（实测）

| 资产 | 规模 | 备注 |
|---|---|---|
| Go 后端 | 20,311 行 / 69 文件 | api 6,894（其中约 4,506 行是 alert/eval/ai/rootcause 等业务 handler 壳）、store 7,113（含 CH 2,370）、ingest 1,519、其余 ~4.7k |
| 表结构 | 25 张（control 库另 3 张） | 5 张 rollup + spans/traces/sessions/problems/alerts/evals/prompts/audit |
| 数据 | 1.99GB / 292.7 万 span / 42.9 万 trace / 8,578 session | 据判断是 cmd/sim 演示流量（最新 11-11） |
| 测试 | 12 个测试文件 | alert/analyzer/control/cost/eval/model 零测试 |
| 文档 | docs/01–12 + README/RECOVERY | 含产品规格、架构、API、OTel 兼容、竞品差距 |
| 脚本 | e2e.sh(80 断言)/otel-conformance.py/ui-smoke.mjs/demo.sh/diag.sh/backup.sh | 与前端同源，需保留 |
| 部署 | Dockerfile、compose、helm | |
| 前端（待弃） | web/static 原生 JS 19 路由 | 与 React 前端并存会双份 |

## 4. 约束

- 人力 1 人；节奏上用户希望“先迁移、再继续建设”。
- 前端已经重写 8 页并接 mock；后端为 0 行。
- 已知外部消费者情况：**未确认**（`/api/v1`、`:4317` OTLP 是否有脚本/SDK 在用）。
- 已知历史数据是否需要：**未确认**（若只是演示数据可重灌）。

## 5. 需要 reviewer 回答的问题

1. 单仓合并的**技术形态**该选哪种：Go workspace（多 module）/ 单 module 多 internal 包 / 单仓多 cmd？对 `internal/` 可见性、import 路径、构建产物、CI 的影响分别是什么？
2. **Git 历史**要不要保留（git subtree / filter-repo 合并 vs 直接拷贝）？对 1 人项目这点重要吗？
3. 合并后必然出现的**冲突清单**：包路径（`github.com/agentobs/agentobs/internal/...` 39 处 store、31 处 model）、配置结构体（两套 config）、端口（4317/4318/8686 与前端 5273）、schema 所有权、类型重复（Go model 与 TS types）、脚本路径假设（所有脚本都 `cd "$(dirname "$0")/.."`）。
4. **双前端**怎么处理：React 8 页 + 原生 JS 19 路由并存多久？`web/embed.go` 与 Vite 构建产物如何共处？
5. **“废弃 agentobs”的退出标准**应该怎么写才不是空话（可判定的条件 + 时间点 + 谁验）。
6. 全量搬入会不会把 **span-only 设计 / 59 方法 god interface / tenants 半成品**固化成平台永久约束？有没有“搬进来但隔离”的做法？
7. 1 人排期：合并 + 数据 + 验证的真实人日是多少？失败最可能的原因与抽身信号。
