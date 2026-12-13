# 文档目录

| 目录 | 内容 |
|---|---|
| `product/` | IA、设计系统、交互、功能对齐、已知问题、UI 走查 |
| `ops/` | 部署、测试、演示数据、LLM 接入、日志契约 |
| `architecture/` | 前端技术栈与分层 |
| `doris/` | Doris 迁移方案、POC、全量评审、版本选型、与 CH 对比 |
| `reference/` | SigNoz 源码分析、Langfuse/SigNoz 对比、外部参考 |
| `archive/` | 历史计划、review loop、一次性分析；不再维护 |

## 当前有效文档

- 部署：`ops/deploy.md`（SQLite / Doris 两套 compose）
- 测试：`ops/testing.md`
- Doris：`doris/migration-plan.md`、`doris/full-review.md`、`doris/poc-results.md`、`doris/version-selection.md`
- 产品：`product/ia.md`、`product/design-system.md`、`product/feature-parity.md`
- 接入：`ops/llm-onboarding.md`、`ops/logstore-contract.md`

> 历史材料（旧计划、十轮 review、已被推翻的方案）在 `archive/`，只作追溯，不作为实现依据。
