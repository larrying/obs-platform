# 并行轮：AI 可观测列表补列 + Prompt 布局 + 窄屏/深色

三条 `worker` 车道并行（文件所有权互斥，禁止 git/构建/浏览器），主会话统一 tsc/build/Playwright/回归。

## A · 列表补列（sessions / traces）
- `/sessions`：新增「类型」（workflow→工作流 / chatflow→对话流 / agent→智能体，空 `—`）与「状态」
  （normal→绿色 Pill、error→红色 Pill）两列，无排序箭头（后端固定 start_ms 排序，没有白名单）。
- `/traces`：新增「类型」列（`agent_type`），默认可见、接入现有 `?cols=` 列开关，不新增筛选。
- 文案映射唯一真源 `agentTypeLabel()`（`TraceTableView.tsx`），会话页复用，避免两页漂移。
- 发现并修复一个后端 bug：`agent_type` 只在 `metadata` 非空时才推导，
  纯 OTel/gt 数据集（没 metadata）全部为空 → ingest 改为 metadata 之外也按 span kind/名字推导；
  老数据用 `meta.agent_fields_v1` 标记做一次性回填（删标记重启实测：3 个会话类型从 `—` 变「智能体」）。

## B · Prompt 布局
- FolderPane：数量与「+ 新建」不再互相挤压（flex:0 0 auto + nowrap + gap），空态文案缩短、按空格折行。
- Prompt 版本表：共享 `Table` 的 `widths` 之前**声明了但从未使用**（ServiceTable 传的是死代码）——
  现在传 widths 时渲染 `<colgroup>` + `table-layout:fixed`，不传保持原状。
- 列宽按截图实测调了两轮：64% 时动作列吃掉 36%、tags 竖排；78% 时下拉与按钮重叠；最终 68%
  （name 16 / version 6 / labels 11 / evidence 12 / commit 15 / tags 8）动作列 ~360px。
- 「Prompt 与实验」tab 旁补「含 N 个 Prompt + M 个实验」，tab 计数不变。

## C · 窄屏 + 深色（纯 CSS）
- ≤1180：卡片头高度自适应 + 副标题两行截断、KPI 最小宽 160、`.tbl-wrap > .tbl` 最小宽 720 横向滚动、
  顶栏隐藏说明文字（环境/系统/用户名）收紧下拉宽度。
- 深色：时间面板阴影、预设/日期 hover、端点日期前景色、表头 hover 与分隔线、顶栏时间触发器 hover。
- **本轮实测补充**：链路页「聚合」工具条基类 `flex-wrap:nowrap`（sig.css:40），1100px 下子项叠字；
  补窄屏规则允许换行、说明保持单行。

## 验收（主会话）
| 项 | 结果 |
|---|---|
| 1440 截图 | sessions 类型/状态列、traces 类型列、Prompt 表格列宽、时间面板 |
| 1100 截图 | 顶栏不换行、KPI 4 列、表格横向滚动、聚合工具条不再叠字 |
| 深色截图 | traces 页表头/侧栏/工具条对比可读 |
| ui-ai-sweep / ui-eval-loop / ui-batch-labels-pg / ui-apm-traces | 33/33 · 15/15 · 14/14 · 31/31 |
| ui-nav / ui-time / ui-wave2 / ui-wave3 | 25/25 · 16/16 · 16/16 · 10/10 |
| gt-check / consumer / ai-accuracy / api-contract | 50/50 · 91/91 · 12/12 · 71/84 |
| go test ./server/... / tsc | 全绿 / 0 error |

## 遗留
1. Prompt 表 tags 列 8%（≈90px）仍会把两个标签折成两行，行高轻微增加——可再收 commit/evidence 或把
   动作列的「归属」下拉移到第二行；
2. 1100px 下聚合条右侧说明会被视口裁切（不叠字了，但可读性一般）；
3. 深色只验了 traces 页，sessions/prompts/quality 未逐页截图。
