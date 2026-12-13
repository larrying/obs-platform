# 第二批开发计划（P0/P1/P2）与执行状态

> 依据：`docs/reference/compare/`（1195 行源码级对比，Langfuse `e812de0` vs 我们）
> 决策（用户 2026-12-05）：① 只做 LLM-as-judge，不做代码沙箱；② 纯文本数据集条目**要支持**"先跑模型再评估"；③ 接受把现有 `monitors` 改名「评估计划」；④ 保留已修的 3 个问题（`bda5245`）。

## 进度总览

| 波次 | 项 | 状态 |
|---|---|---|
| 准备 | 3 个真 bug 修复（hooks/死配置/死代码） | ✅ `bda5245` |
| 准备 | P0 路由与 501 占位 | ✅ `5a3447d` |
| 第 1 波 | P0-1 评估模板 · P0-2 评估配置 · P0-3 数据集条目 · P0-4 Score Config · P0-5 标注闭环 · P1-6 Monitor 改名+指标监控 | ✅ `312b9b2`（含 ui-plan4 23 条断言） |
| 第 2 波 | P1-1 IO 预览（Lane D）· P1-2 URL 状态+翻页冻结 + P1-5 虚拟化参数（Lane E）· P1-7 Prompt labels（Lane F） | 🔄 3 条车道并行 |
| 第 2b 波 | P1-3 三面板拖拽 · P1-4 Log View 内联展开+peek（两者共用 trace.tsx/ui.tsx，必须串行） | ⏳ 待第 2 波后 |
| 第 3 波 | P2-1 automations · P2-2 model 定义 · P2-3 score analytics · P2-4 API Key 页 · P2-5 tag · P2-6 批量操作 · P2-7 sessions 分页 · P2-8 观察级评论 | ⏳ 待启动 |
| 不做 | trace-graph-view(DAG) · RBAC/多项目 · 公开分享 · media · folders · dashboard/widgets · skills/ai-gateway · batch-exports | — |

## 第 1 波车道分工（文件所有权）

| 车道 | 负责项 | 独占文件 |
|---|---|---|
| **A** | P0-1 评估模板（仅 LLM-as-judge）+ P0-2 评估配置（filter/sampling/delay/timeScope） | `api/eval_templates.go`、`api/eval.go`、`eval/templates.go`(新)、`eval/worker.go`、`eval/judge.go`、`control/store.go`、`store/store.go` |
| **B** | P0-3 数据集条目（CRUD + 从链路加入 + 实验消费 + 纯文本跑模型再评估） | `api/dataset_items.go`、`api/control.go`、`control/store.go`*、`src/pages/quality.tsx`、`src/pages/experiment.tsx`、`src/data/agentApi.ts` |
| **C** | P0-4 Score Config（text/description/archive/不可变/显式分值）+ P0-5 标注闭环（判定回写/锁/游标）+ P1-6 Monitor 改名与指标监控 | `api/eval.go`*、`api/annotations.go`、`api/monitors_api.go`、`src/pages/annotations.tsx`、`src/pages/monitors.tsx`、`quality.tsx`(仅评分类型列)、`agentApi.ts`* |

\* 共用文件：`control/store.go`、`agentApi.ts`、`quality.tsx`、`eval.go` 由两车道触及 → **由我（主会话）在整合时合并**，车道只允许追加、不得改签名。

## 每项的验收口径（写入测试）

| 项 | 验收 |
|---|---|
| P0-1 | 建模板（含 `{{input}}`）→ vars 自动提取 → 同名再建 version=2 → 默认 2 个内置模板行为不变（现有 6 条评估器断言仍绿） |
| P0-2 | 配 `filter=app:llm-bot` 只评该应用；`sampling=50` 命中率 30–70%；`delay_ms` 生效；`time_scope=new` 不回溯 |
| P0-3 | CSV 3 条 → items 可见可改可删；从链路加 1 条（source_trace_id 非空）；实验 `items` 数与可评估条目一致、`pending_text_items` 单独计数；纯文本条目 `POST /items/{id}/run` 产出 `last_output` 并写回评分 |
| P0-4 | 改 `kind` → 409；`kind=text` 可录入；categories 重排不改历史分含义；archived 不参与 worker |
| P0-5 | 判定后 `/scores` 出现 `human_review`；`next=1` 两次不同 id；锁 5 分钟过期 |
| P1-6 | UI 文案「评估计划」；`kind=metric` 的 monitor `run` 返回 `severity` 并写 alerts |

## 第 2 波要点（待启动时细化）

- **P1-1 IO 预览**：对话气泡（`gen_ai.input/output.messages`）+ Markdown 最小实现 + 复制/展开 + 视图切换持久化 + 截断阈值 50k（当前 2000）。
- **P1-2 URL 状态**：`pageIndex/pageSize/orderBy/columns` 进 URL；排序走服务端；首次翻页冻结 `range.to`（解决写入中翻页重复/漏行）。
- **P1-3 三面板**：拖拽分隔（原生实现）+ 宽度持久化 + 右栏折叠（参考 560/340–460/260/360/40）。
- **P1-4 Log View**：`Table` 可展开行（行内 IO）+ peek 侧面板（不离开列表）+ 虚拟化 `expanded:150`。
- **P1-5 虚拟化参数**：阈值 120→350、行高 26→28/150、overscan 12→100、缩进 maxDepth 5/12px、预取 rootMargin 100px/debounce 250ms。
- **P1-7 Prompt labels**：`production`/`latest` 唯一性 + `config`(temperature/max_tokens) + `commitMessage` + `tags`。
