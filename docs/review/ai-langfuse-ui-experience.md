# AI 可观测体验对标 Langfuse（源码级）与整改记录

日期：2026-12-17  
范围：只优化现有 AI 可观测功能，不新增功能。对标对象：Langfuse 源码（本地 checkout commit `370bd76`，`web/src/features/traces/`、`web/src/features/sessions/`、`web/src/features/prompts/` 等）。

## 1. 数据验证方式

- 三方言 OTLP 属性：`python3 scripts/test/dialect-check.py` → **32/32 PASS**（OTel、Phoenix、Langfuse 属性；Langfuse EVALUATOR/GUARDRAIL 不计 LLM 调用、Phoenix `llm.token_count.total`/retrieval/embedding/model、cache/token/TTFT 等）。
- 演示数据集：`_fresh.sh` 生成 OTel/Dify 风格 12 条 LLM 链路 + 3 个会话。
- 额外造数：一条带结构化 `input.messages`/`output.messages` 的 trace（system prompt 120 字符 + user + assistant），验证对话气泡与系统提示词折叠。

## 2. 源码级对标发现

| 维度 | Langfuse 源码行为 | 整改前我们的行为 | 结果 |
|---|---|---|---|
| LLM 链路列表默认列 | `TracesTable` 默认展示时间/名称/Input-Output/Latency/Model/Token/Cost/Error，trace id/session id/user id 等放列选择器 | 入了 13~14 列，1280 下 Input/Output、成本被挤出或截断；与 APM 列完全一致 | LLM 视图改 Langfuse 顺序的 8 列：开始、入口/操作、输入/输出、耗时、Token、成本、错误、模型；**DOM 顺序也按此渲染**（`ApmTraceExplorer.tsx` defaultCols + `TraceTableView.tsx` LLM 列序/列宽） |
| 链路详情首屏 | 打开 trace 即展示选中 observation 的预览；IO 是核心信息 | 默认 `spanTab=overview`，普通 trace 默认不选 span → 详情区空，右侧 legend 也空白；LLM 用户必须点 span、再点”输入/输出“ | `src/pages/trace.tsx`：LLM 视图默认 `输入/输出` tab；打开即自动选中 span（error → root → 首个有 IO 的 LLM span → 任意有 IO span），并写入 `?span=`；仅当找不到有 IO 的 span 才回退 root |
| 系统提示词 | `SystemPromptCollapse`：长 system prompt 默认折叠，只显示头部/预览 | system 消息整段气泡直接铺开，挤占对话主体 | `src/components/IOPreview.tsx` 新增 `SystemBubble`：默认一行「系统提示词 · N 字符 · 预览 · 展开」，可展开/收起 |
| 瀑布宽度 | 树/预览分配宽度，窄屏保证时间轴可见 | 右 legend 固定 300px，<=1180 才收窄；1280 轨被挤；刻度标签在 1280 重叠 | `src/styles.css`：<=1360 时 legend 220px、名称列 360px（<=1180 保持 300px/220px）；<=1280 刻度隔一个显示 |
| 列选择器 | 列开关不改变已选列的展示次序语义 | 新默认列后，LLM 视图点任一列开关会按旧 `TRACE_COLUMNS` 顺序重排，首屏顺序跳回旧顺序 | `ApmTraceExplorer.tsx` `toggleColumn` 改为保持当前列序追加/移除 |
| 评估 KPI 脚注 | 信息不截断 | 6 张 KPI 并排时 `rules-only` 被 ellipsis 截成 `rules-o...` | `quality.tsx` 将 `judgeMode` 映射为中文短标签（rules-only→规则、llm→LLM 评估、mock→模拟） |
| 链路详情布局 | `TraceLayoutDesktop` 树/导航在左、观察预览在右，可拖拽分隔条，视口变窄自动收成上下结构 | 瀑布在上、span 详情纵向堆在下，首屏 IO 被挤到下方，右侧 300px 图例占空间 | `trace.tsx` 改为 `.trace-dual` 左右双栏：左瀑布 + 折叠图例，右 span 详情/IO 预览；分隔条支持拖拽与双击复位（宽度存 `localStorage['obs:trace.detailW']`，默认 480）；≤1180px 自动恢复上下堆叠并隐藏分隔条；`IOPreview` 标题/字符数不换行，详情内 tab 不溢出 |

## 3. 变更文件

- `src/components/traces/ApmTraceExplorer.tsx`
- `src/components/traces/TraceTableView.tsx`
- `src/pages/trace.tsx`（左右双栏 + 拖拽分隔条 + 折叠图例 + 窄屏堆叠）
- `src/components/IOPreview.tsx`
- `src/components/traces/span/SpanPanelTabs.tsx`（注释同步）
- `src/pages/quality.tsx`
- `src/styles.css`
- `scripts/test/ui-ai-sweep.mjs`（新增 LLM 默认选中 + 默认 IO tab + 双栏/拖拽/窄屏堆叠回归断言）
- 构建产物 `server/web/ui/{build.txt,index.html}`

## 4. 验证结果

- `node scripts/test/ui-ai-sweep.mjs` → **37/37 PASS**（含双栏/拖拽/窄屏堆叠与默认 IO 断言）
- `node scripts/test/ui-llm.mjs` → **17/17 PASS**
- `node scripts/test/ui-apm-traces.mjs` → **33/33 PASS**
- `node scripts/test/ui-plan5.mjs` → **8/8 PASS**
- `node scripts/test/ui-eval-loop.mjs` → **15/15 PASS**
- `node scripts/test/ui-entity.mjs` → **12/12 PASS**
- `python3 scripts/test/dialect-check.py` → **32/32 PASS**
- 视觉截图（Playwright 1440×900 / 1280×800）：
  - `/tmp/pw-mcp/lf-r1-apps.png`
  - `/tmp/pw-mcp/lf-r1-traces3.png`
  - `/tmp/pw-mcp/lf-r1-traces-1440.png`
  - `/tmp/pw-mcp/lf-r1-detail-1440.png`
  - `/tmp/pw-mcp/lf-r1-detail-1280b.png`
  - `/tmp/pw-mcp/lf-r1-system.png`
  - `/tmp/pw-mcp/lf-r1-evals-1440.png`

## 5. 仍存在但不新增功能的范围

- 当前已完成树 + IO 预览左右双栏和可拖拽分隔条；窄屏（≤1180px）自动上下堆叠。进一步的多面板宽度动画/用户自定义布局属于交互增强，未做。
- 多语言、高级 JSON 高亮、跨 trace 全局搜索等属于新功能/大改，未在本轮处理。
- `uitest.mjs` 依赖专用调试端口 `127.0.0.1:9333`，本地未启动该浏览器环境，未纳入本轮结果。

