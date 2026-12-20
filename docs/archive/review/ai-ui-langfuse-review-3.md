# AI 可观测 · Langfuse 源码对照三轮 review（2026-12-19）

对照对象：本地 Langfuse 源码（`/tmp/langfuse`，`web/src/components/table/PaginationBar.tsx`、`DataTable*`、`TraceLayoutDesktop`、trace/session/score 页面组件）。目标不是加新功能，而是去掉开发向痕迹、对齐 Langfuse 的紧凑信息层级与交互，并把每个页面的主要按钮走通。

## Loop 1：逐页看现状，先清「开发向 / 重复 / 错位」

发现（截图 `/tmp/pw-mcp/l3-*.png`）：

- 链路页顶部有 `真实数据 · POST /api/v1/query`、原始 `命名空间` 值和底部开发者快捷键提示；表格每行常驻「问 AI」按钮，左侧留出 74px 操作列把「开始」往后推。
- 会话页在浏览器里本地过滤、本地排序，底部还有「本页命中」和开发说明；Finance KPI 行与表格卡重复表达同一批数字。
- 评估页标题仍叫「评估中心」，与合并后的菜单「评估」不一致；顶部「运行评估」和评估器卡片里的「立即评估」重复；卡片里出现 `worker`、`模型 judge`、技术性口径长句。
- 评分分析页卡片标题被长副标题和公式挤占；相关性/混淆矩阵直接铺长公式；评估器分布卡片说明夹一堆公式。
- 标注页未使用时备注输入框仍占一行；提示文案偏内部；KPI 有重复计数。
- Prompt 页副标题和行内 `label 是环境指针...` 等解释过长；Playground 无变量时仍渲染空变量卡片，把「运行」按钮挤出首屏。
- 评分维度/模型页把操作规则全部铺在正文，技术说明（如 400 行为）直接出现在用户界面。

修复：

- `src/components/traces/ApmTraceExplorer.tsx`：删开发 badge、raw namespace badge、底部提示；分类统计的 `namespace` 值用 `namespaceName()` 显示中文名，过滤仍用原始值（`FacetsSidePanel` 新增 `formatValue`，值展示与过滤解耦）。
- `src/components/traces/TraceQueryBar.tsx` / `TraceTableView.tsx` / `TraceAggregate.tsx`：删长操作说明；表格行内「问 AI」改为默认透明、行 hover / focus-within / 触屏显示，并把操作列移到所有列之后（`src/styles.css` `.trace-ask-ai`），消除表头前空白。测试仍可通过行内按钮触发助手。
- `src/pages/sessions.tsx`：列表改为服务端 `q`+`min_turns`+`errors_only`+`min_cost`+分页（复用统一 `PaginationBar`，testId `sessions`），删本地过滤/本地排序/「本页命中」/重复 KPI 卡；空态保留清空筛选。
- `src/pages/playground.tsx`：左栏改为独立滚动 + 底部固定 `.pg-run-bar`，无变量时隐藏变量卡片，清理重复提示与占位文案；`src/pages/quality.tsx` 合并页签下评估/评分文案精简。
- `src/pages/annotations.tsx`：空态隐藏备注行、KPI 改为 队列 / 待复核 / 已完成 / 低分样本（不再重复当前筛选）、表格副标题改为「点链路 ID 查看详情」；`src/styles.css` 统一 KPI 栅格。
- `src/pages/score-analytics.tsx` 及 `score-analytics/{ScoreHistogram,CorrelationPanel,ConfusionPanel}.tsx`：删「全部由明细在前端计算」；公式收进 `<details>` / cell 短公式，卡片副标题减短；`src/pages/score-configs.tsx` 规则说明折叠；`src/pages/models.tsx` 计价说明去掉「后端」口吻。
- `src/pages/session.tsx`：费用/错误/评估覆盖等 6 个 KPI 一行栅格（`.session-kpis`）。

## Loop 2：按页点按钮 + 视觉/深色/窄屏复查

发现并处理：

- 深色 1440 / 1100：Playground 在 1100x800 时左侧可滚动且运行按钮固定可见；链路页 1100 下操作列移到末尾后可多显示耗时/Token/成本列；Playground/评估/会话/标注/评分分析/评分维度/Prompt 与实验逐页截图检查（`/tmp/pw-mcp/l4-*.png`）。
- 文案继续去内部化：`后端`、`worker`、`模型 judge`、`接口还没就绪` 等改成用户向说明（评估任务每 60 秒运行一次、LLM 评估、服务暂不可用等）；`desc="后端返回 0 行"` 改为当前条件无日志。
- Prompt 页：`含 N 个 Prompt + M 个实验` 改 `N Prompt · M 实验`，删冗余「未注册提示」，`label` 说明缩短；评估页 `Prompt 与实验` 保留 3 个顶层 tab 的既有测试约束。
- 重点按钮手工验证：评估页「立即评估」点击后返回 toast「已跑一次：0 条评分」；标注页「未指派」点击 → 输入 `alice` → Enter → 行内显示 `alice` 且接口 `assignee=alice`；应用页行内「链路 / 成本 / 评估」由 `ui-ai-review` 覆盖；分页/排序/末页回退由 `ui-ai-pagination` 覆盖。
- 修复测试基座问题：fresh 只有 2 条标注时，判完最后一条列表清空导致备注输入框随列表卸载，`ui-annotations-flow` 误报「备注未清空」；测试改为接受「值为空」或「输入框随空列表消失」，非放宽产品断言。
- 修复测试断言：`ui-ai-review` 适配会话页新服务端搜索（无命中显示空态、`sess-` 命中 3 行）与统一分页器 title。

## Loop 3：最终回归证据

环境：fresh_reset 后分别执行（单跑；脚本按需更换状态时在套件前 fresh）。

| 套件 | 结果 |
|---|---|
| `tsc --noEmit` / `./scripts/rebuild.sh` | 0 error / 成功 |
| `go test ./server/internal/{api,store/sqlite,store/doris,control,ingest}` | 全绿 |
| `ui-ai-review` | 29/29 |
| `ui-ai-pagination` | 18/18 |
| `ui-ai-sweep` | 37/37 |
| `ui-annotations-flow` | 30/30 |
| `ui-annotations` | 5/5 |
| `ui-eval-loop` | 15/15 |
| `ui-flows2` | 15/15 |
| `ui-llm` | 17/17 |
| `ui-apm-traces` | 33/33 |
| `ui-nav` | 37/37 |
| `ui-plan3` | 20/20 |
| `ui-plan5` | 8/8 |
| `ui-copilot-entry` | 7/7 |
| `ui-ai-model` | 8/8 |
| `ui-theme` | 8/8 |
| `ui-contrast` | 138/138 PASS，跳过 22（无宿主/图表 ECharts 文字），最差 4.13 PASS |

## 已知边界 / 风险

- 当前 `/tmp/langfuse` 是源码参考，不引入 Langfuse 的 cursor 分页（我们的接口是 offset/limit）；两处分页视觉/交互（页码输入、每页条数、首末页、结果范围、末页回退）已对齐。
- 1100 窄屏下链路表仍会横向滚动（列多），滚动容器与固定列宽已保证不叠字；没有做列隐藏之外的移动端专用布局。
- 标注页「未指派」输入框 Blur 即保存、Esc 取消，手工验证了 Enter 保存；自动化未覆盖 Esc 取消。
- 评分分析示例数据分数均 1.0，散点退化/相关性不可计算是数据性质，不是前端问题；公式默认折叠，展开可看。
- 演示数据会被写操作测试改动，交付前用 `bash -c '. scripts/_fresh.sh; fresh_reset'` 重置。
- 没有新增后端接口；后端已有分页/排序（前序任务）保持不变，本轮只改前端与回归测试。

## 文件

前端：`src/components/logs/FacetsSidePanel.tsx`、`src/components/score-analytics/{ConfusionPanel,CorrelationPanel}.tsx`、`src/components/traces/{ApmTraceExplorer,TraceAggregate,TraceQueryBar,TraceTableView}.tsx`、`src/pages/{annotations,applications,logs,models,playground,quality,score-analytics,score-configs,session,sessions,trace}.tsx`、`src/styles.css`。
测试：`scripts/test/{ui-ai-review,ui-annotations-flow}.mjs`。
构建：`server/web/ui/index.html`、`server/web/ui/build.txt`（embed 产物）。
