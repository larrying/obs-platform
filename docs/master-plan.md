# 总计划：双赛道对标（AI 可观测 → Langfuse；APM/日志/指标/基础设施 → SigNoz）

> 用户决策（2026-12-05）：
> - **AI 可观测全面向 Langfuse 看齐**（参考基线：`/tmp/refs/langfuse` = `main@e812de0`，v4.94.0，Next.js 16 + React 19 + tRPC + Prisma + ClickHouse）
> - **APM / 日志 / 指标 / 基础设施全面向 SigNoz 看齐**（参考基线：`main@7e9a1f4`，2636 tsx；react-query v3 + antd 5 遗留 + @signozhq/ui 新设计系统 + ANTLR DSL + virtuoso）
> - 两条赛道**互不混用**：不要把 Langfuse 的模式套到 APM，反之亦然。
> - 旧 mock 页全部废弃，不做兼容层（`docs/rebuild-plan.md`）。

---

## 赛道 A · AI 可观测 → Langfuse

### A.1 已完成（18 项，`312b9b2` / `821cf2c` / `60fb478` / `be68a15`）

评估模板（LLM-as-judge + `{{var}}` + outputDefinition + 版本化）· 评估配置（filter/sampling/delay/time_scope/variable_mapping）· DatasetItem + items API + 从链路加入 + 纯文本跑模型 · Score Config（text/description/archived/不可变/显式 value）· 标注闭环（判定回写 human_review + next 锁 + 游标）· Monitor 改名「评估计划」+ 指标监控 · Prompt labels/config/commitMessage/tags · IO 预览（对话/Markdown/JSON + 5 万截断）· 会话对话视图 · 评论 · 成本价目表编辑 · 人工评分（三量表）· 链路列表 URL 状态 + 翻页冻结 · 瀑布虚拟化对齐 · 统计视图 · 火焰图。

### A.2 剩余（对齐 Langfuse 全量）

| # | 项 | Langfuse 依据（`docs/compare/`） | 人日 |
|---|---|---|---|
| A-1 | **Playground 多窗口对比 + 保存闭环**（多模型并排、保存到数据集 / 写成新 Prompt 版本 / 直接打分） | `features/playground/page/*`（19 tsx） | 3 |
| A-2 | **Automations**（trigger → action：webhook/Slack/钉钉/邮件；执行记录与重试） | `schema.prisma:2435-2470` `Automation`/`AutomationExecution`，`ActionType{WEBHOOK,SLACK,GITHUB_DISPATCH,PAGERDUTY}` | 2.5 |
| A-3 | **模型定义**（`matchPattern` 匹配规则 / `pricingTiers` 阶梯价 / `unit` / `tokenizer` / cache token 价 / 组织级共享） | `features/models/components/*`（`ModelsSettings`/`EditModelButton`/`PriceUnitSelector`/`PricingSection`） | 3.5 |
| A-4 | **Score Analytics 分布/相关**（直方图、两评估器 pearson/spearman、混淆矩阵、采样披露） | `features/score-analytics/*`、`scores-chart-view/*` | 2 |
| A-5 | **Prompt 版本依赖 + 文件夹 + 受保护 label** | `schema.prisma:1213-1265`（`PromptDependency`/`PromptProtectedLabels`）、`features/prompts/components`（`DeleteFolder`/`DuplicateFolderButton`） | 2 |
| A-6 | **Trace Graph（DAG）** | `features/trace-graph-view/*`（1196 行 + `buildStepData`/`elkLayout`） | 3（自研 expanded 版 150–250 行可吃 60% 价值） |
| A-7 | **Saved Views 服务端化 + 全站统一**（现在 localStorage，Langfuse 是服务端 preset，含列序/列可见/排序/筛选） | `useTableViewManager`（`TracesTable.tsx:1351-1382`） | 2 |
| A-8 | **API Key 管理页**（现在 `access.tsx` 是 disabled 占位） | `features/public-api/components/*` | 1 |
| A-9 | **观察级评论 + 评论数徽标** | `features/comments`（`objectType: TRACE/OBSERVATION/SESSION`）、`TraceTree.tsx:130` 徽标 | 0.5 |
| A-10 | **Sessions 保存视图 + 分页** | `features/sessions/hooks/useSessionViewSelection.ts` | 0.5 |
| A-11 | **Tag 管理与按标签筛选** | `features/tag/*`（`TagManager`/`TagInput`）、`schema.prisma` prompts.tags | 1 |
| A-12 | **批量操作补齐**（打标签 / 加数据集 / 删除） | `features/batch-actions/*` | 1 |
| A-13 | **Dataset 版本化**（`validFrom/validTo/isDeleted` + `DatasetRuns` 对象） | `schema.prisma:1085-1130` | 2 |
| **小计** | | | **24** |

### A.3 明确不做（与定位冲突或收益低）

`RBAC/多项目/组织`（内网单租户）· `公开分享链接` · `media 附件` · `folders`（除 Prompt）· `dashboard/widgets/chart-view`（已有产品决策不做看板）· `batch-exports 定时导出` · `skills/ai-gateway/in-app-agent 活动流` · `Code eval 沙箱`（用户已定：只做 LLM-as-judge）。

---

## 赛道 B · APM / 日志 / 指标 / 基础设施 → 参考 SigNoz（v5：单 SPA 复制，无兼容网关、无接入）

> 最新决策见 [`track-b-copy-plan.md`](track-b-copy-plan.md) 顶部与 [`interaction-design.md`](interaction-design.md)。
> fork（v3）与自研重写（v2）均已作废；当前做法：**同一 SPA 内按 SigNoz 的逻辑实现，数据走 `/api/v1/query`**。

> 详见 `docs/rebuild-plan.md`（v2，无历史包袱）。技术栈：**不引 antd**（SigNoz 自己也在迁离 antd → `TanStackTableView`），改为 **TanStack Table + react-virtuoso + 现有自绘 CSS + ECharts**。

| # | 包 | 内容 | 人日 |
|---|---|---|---|
| B0 | 底座 | `<VTable>`（TanStack Table + virtuoso）· DSL 统一 · `useQueryState` · 适配层（fixture/internal）· 契约测试 | 5 |
| B1 | **日志**（P0） | 四视图（List/Table/Chart/Live）URL 驱动 · chips↔DSL + 字段补全 · 频率图框选 · 游标分页 · 详情面板 · 上下文 10 行 · SSE Live · Saved Views | 10 |
| B2 | **指标**（P1） | 目录 · 查询构建 · 图表（含图例 min/max/avg）· 详情抽屉 · 公式/对比周期 · 深链 | 7 |
| B3 | **APM**（P2） | 服务列表 · 服务详情 5 tabs · 链路探索器四视图 · 链路详情升级 · span 四 tab · 服务地图 | 9 |
| B4 | **基础设施**（P3） | Hosts 列表 · K8s 层级（cluster→node→ns→pod→container）· 详情抽屉 | 5 |
| B5 | 告警/SLO/看板（P4，已确认要做） | 规则编辑 + 投递记录 · SLO 燃尽接真数据 · 看板（SigNoz `DashboardPage/Panels`） | 10 |
| B6 | 删除 + 菜单定稿 + 全量回归 | 删 `mock.ts` 与 12 个 mock 页、重写断言 | 2 |
| **小计** | | | **48** |

---

## 共享约定（两条赛道都遵守）

| 约定 | 说明 |
|---|---|
| 参考版本锁定 | Langfuse `e812de0`（v4.94.0）；SigNoz `main@7e9a1f4`。引用一律"文件 + 函数名"，行号会漂 |
| 数据采集 | metrics/log 由公司内部系统提供；我们只做**归一化接口 + 适配层**（`OBS_LOGSTORE=fixture\|internal`） |
| 数字可手算 | 每包必须有确定性 fixture 与手算断言（沿用 `gt-check` 模式） |
| 不建双实现 | 新页面上线即删旧 mock 页与旧断言，不留兼容层 |
| 菜单 | B1 完成后统一重排（已同意可改） |

---

## 排期（按"先见效"排序）

| 阶段 | 内容 | 人日 | 里程碑 |
|---|---|---|---|
| 1 | A-8 API Key 页 + A-9 观察级评论 + A-10 sessions + A-11 tag + A-12 批量（小而快） | 4 | Langfuse 侧"无明显缺口" |
| 2 | B0 底座 + B1 日志 | 15 | 日志页去 mock（第一个可见成果） |
| 3 | A-1 Playground + A-2 Automations + A-3 模型定义 | 9 | 评估/告警闭环完整 |
| 4 | B2 指标 + B3 APM | 16 | 四域中三个去 mock |
| 5 | A-4 Score Analytics + A-5 Prompt 依赖 + A-7 Saved Views 服务端化 + A-13 Dataset 版本化 | 7.5 | Langfuse 对齐度 ≈95% |
| 6 | B4 基础设施 + B5 告警/SLO/看板 + B6 收尾 | 17 | 四域全部去 mock |
| 7 | A-6 Trace Graph（可选） | 3 | — |
| **合计** | | **71.5** | |

**建议**：先做阶段 1（4 天，快速清掉 Langfuse 小缺口），再做阶段 2（15 天，日志页跑起来给你看），然后按序推进。
