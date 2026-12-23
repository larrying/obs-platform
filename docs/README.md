# 文档目录

| 目录 | 内容 |
|---|---|
| `product/` | IA、设计系统、交互、已知问题、UI 走查 |
| `ops/` | 部署、测试、演示数据、LLM 接入、日志契约 |
| `doris/` | Doris POC、全量评审、版本选型、与 CH 对比 |
| `reference/` | SigNoz 源码分析、Langfuse/SigNoz 对比、外部参考 |
| `review/` | 当前轮次的 AI 对齐与交互走查记录（近期有效） |
| `archive/` | 历史计划、旧版对照、一次性分析；不再维护 |

## 当前有效文档

- 部署：`ops/deploy.md`（SQLite / Doris 两套 compose；不做跨版本数据迁移）
- 测试：`ops/testing.md`
- 演示数据：`ops/demo-data.md`
- Doris：`doris/full-review.md`、`doris/poc-results.md`、`doris/version-selection.md`
- 产品：`product/ia.md`、`product/design-system.md`、`product/interaction-design.md`、`product/known-issues.md`、`product/ui-review.md`
- 接入：`ops/llm-onboarding.md`、`ops/logstore-contract.md`
- 参考：`reference/apm-refactor-design.md`（APM 重构详细设计，SigNoz 0.157.2）、`reference/apm-signoz-source-alignment.md`、`reference/metrics-design.md`、`reference/langfuse-comparison.md`

> 历史材料（旧版对照、旧计划、十轮 review、已被推翻的方案）在 `archive/`，只作追溯，不作为实现依据。
