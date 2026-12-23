# 测试与回归策略

> 目标：小改动 1–3 分钟给结论，里程碑才付全量的 13 分钟。
> 入口只有一个：`./scripts/check.sh`。

## 三层

| 层 | 命令 | 内容 | 耗时 |
|---|---|---|---|
| **L0 静态门 + 数据口径** | `./scripts/check.sh --fast` | `tsc --noEmit`、`go build ./server/...`、`go test ./server/...`、`gt-check`（46 条可手算断言） | 约 1 分钟 |
| **L1 受影响套件** | `./scripts/check.sh --changed [--fresh]` | L0 + 按 `git diff` 自动选出的 UI 套件 | 1–3 分钟 |
| **L2 全量** | `./scripts/check.sh --full --fresh` | 31 个 UI 套件 + ui-contrast + namespace-check + gt-check，干净实例 + 确定性数据；另有 9 个 manual-only 套件见文末 | 约 13–20 分钟 |

L2 只在三种情况跑：

1. **提交前合并**（一次动了多个模块）；
2. **公共层变更**：`src/ui.tsx`、`src/styles.css`、`src/shell.tsx`、`src/main.tsx`、`src/data/agentApi.ts`、`src/hooks.ts`；
3. **数据口径变更**：`server/internal/{ingest,store,query,eval}`。

## L1 映射表（写在 `scripts/check.sh` 里，改这里就改那里）

| 改动路径 | 套件 |
|---|---|
| 公共层（见上） | ui-nav + ui-theme + ui-time + ui-flows（并提示应走 `--full`） |
| `components/TraceExplorer.tsx`、`pages/traces.tsx`、`pages/llmtraces.tsx` | ui-llm + ui-apm + ui-time |
| `pages/{applications,apps,service}.tsx` | ui-apm + ui-service-types |
| `pages/{logs,patterns,logdetail}.tsx` | ui-logs |
| `components/{Copilot,AskAI,Md}.tsx`、`data/copilot.ts` | ui-copilot-entry + ui-copilot-pro |
| `pages/{quality,annotations,cost}.tsx` | ui-llm + ui-annotations |
| `pages/{topology,problems,trace}.tsx` | ui-apm + ui-flows |
| `pages/{datasources,storage,access,alerts}.tsx` | ui-infra + ui-nav |
| `pages/dashboard.tsx`、`pages/dashboards.tsx`、`components/dashboards/*` | ui-dashboards + ui-metrics-dashboard-studio |
| `server/internal/{store,query,ingest,eval}/*` | gt-check（L0 已含）+ ui-llm |
| `server/internal/api/*` | ui-llm + ui-apm |

## 数据时效（最容易踩的坑）

- 默认保留 **3 小时**；确定性套件断言的是「20 条链路 / 6 个评估器 / p95 2.1s」这类具体数字。
- 数据超过 2 小时，或失败信息长得像「数据为 0 / 条数对不上」，先加 `--fresh` 重建环境，**不要去改断言**。
- `check.sh` 会在数据条数 ≠ 20 时打印 `[warn]` 提示。

## 失败归类（只能归这三类）

1. **代码错** → 修代码；
2. **测试错**（口径写错、固定 sleep 等不到真模型、窗口算法和界面不一致）→ 修测试，并在提交信息里写清楚原因；
3. **数据/环境错**（过期、重复灌数、时钟跳变）→ `--fresh` 重跑。

**禁止**为了变绿而放宽断言或删除断言。历史教训：

- `ui-time` 曾把「界面窗口」和「脚本算的窗口」混为一谈（datetime-local 会丢秒），不是放宽，而是改成用界面实际应用的 `win` 去比对；
- `ui-copilot` 曾用固定 2.6s 等真模型（deepseek-v4.1-flash 要 5–20s），改成轮询；
- 服务页曲线曾用 span 口径（12 条链路显示 36 次），加 `scope=trace` 修的是**代码**，不是断言。

## 真模型套件

`ui-copilot*`、`ui-ai-model` 走真实模型（`scripts/dev-env.sh` 里的 key）。失败先重跑一次，区分「模型抖动/超时」和「面板真的坏了」。

## 本地钩子（自动兜底）

仓库没有任何服务器端 CI，所以用本地钩子兜住"忘跑"：

```bash
./scripts/install-hooks.sh     # 新克隆/换机器跑一次（设置 core.hooksPath）
```

| 钩子 | 触发 | 行为 | 耗时 |
|---|---|---|---|
| `pre-commit` | `git commit` 时 | **硬门**：按暂存的文件类型跑 `tsc` / `go build` / `go test`，不过就挡住提交；**纯文档/脚本提交自动跳过** | 4s（只改前端）/ 28s（改后端） |
| `pre-push` | `git push` 时 | **硬门**：同上，范围是当前分支相对 HEAD 的全部改动 | 4–30s |
| `commit-msg` | `git commit` 时 | **软提醒**：改了公共层 → 建议 `--full`；改了数据口径 → 建议 `--changed`；改了 UI → 建议 `--changed`。永不阻塞 | <0.1s |

临时跳过：`git commit --no-verify` / `git push --no-verify`，或 `SKIP_CHECKS=1`。共用实现见 `scripts/hooks/_gate.sh`。提交信息里带 `check.sh`/`gt-check`/`回归` 字样时不会提醒（说明你已经跑过了）。

钩子只负责"最低限度"：真正判断该跑哪些套件的仍是 `check.sh --changed` 的映射表。

## 单独跑某一套

```bash
node scripts/test/ui-llm.mjs                      # 默认 127.0.0.1:18700
node scripts/test/ui-apm.mjs http://127.0.0.1:18790
python3 scripts/test/gt-check.py                  # 数据可手算验收
node scripts/test/fieldconfig-selftest.mjs        # 仪表盘 DataFrame/Field + 5 类 transformation 单测
node scripts/test/frontend-selftests.mjs           # Dashboard/Explore 纯逻辑单测（B1/B2/C4/C5/C9/D13 共 7 套）
python3 scripts/test/openapi-lint.py              # OpenAPI 同步 / $ref / response description lint
需要看截图时直接写 node 脚本用 scripts/pwlib.mjs 起浏览器
```

## 截图产物

临时截图请输出到 `/tmp`，不要留在仓库根目录。

## 磁盘（很容易被忽视）

`--full` 全套回归 + pre-commit 钩子会反复全量编译，`~/.cache/go-build` 会涨到 **十几 G**；前端产物如果不在构建前清理，`server/web/ui/assets` 会累积几百 M，并被 `go:embed` 打进二进制（曾出现 `bin/obs` 518M）。

已做的防护：

- `scripts/rebuild.sh` 构建前 `rm -rf server/web/ui/assets`（`build.txt` 在 assets 之外，不受影响）
- `scripts/rebuild.sh` 剩余空间 < 4G 时自动 `go clean -cache`
- 临时截图一律写 `/tmp`（`ui-theme` 已改）

手动急救：

```bash
go clean -cache                 # 通常一次释放 10-19G
rm -rf /tmp/.org.chromium.* /tmp/playwright_chromiumdev_profile-* /tmp/pw-mcp
npm cache clean --force
```

## 语义方言等价性（Phoenix / Langfuse）

```bash
python3 scripts/demo/gt-semconv.py http://127.0.0.1:14320 gen_ai gen_ai
python3 scripts/demo/gt-semconv.py http://127.0.0.1:14320 phoenix phoenix
python3 scripts/demo/gt-semconv.py http://127.0.0.1:14320 langfuse langfuse
python3 scripts/test/semconv-equiv.py
```

同一份语义数据（服务/模型/token/错误/会话/耗时）用三种属性方言各发一遍，
`/traces`、`/breakdown` 的数字必须完全一致 —— 这是「别名层」没有改变口径的硬证据。

## 执行顺序（有硬性依赖）

数据类断言（`gt-check` / `acc-check` / `edge-check` / `semconv-equiv*`）要求**窗口内只有确定性数据集**，
而 UI 套件会写入评分（`ui-plan3` 人工评分、`ui-plan4` 判定回写与数据集跑模型）、`edge-check` 会写边界 span。
因此必须按这个顺序跑，否则 `gt-check` 会看到 120 → 124 条评分、28 条链路而误报：

```
fresh_reset            # 干净实例 + gt-dataset
gt-check / acc-check / edge-check / dialect-check / semconv-equiv*
再跑所有 ui-*.mjs
```

反例（会误报）：先跑 `ui-plan4` 再跑 `gt-check` → 「评分列表 total = 120」失败（实际 124）。

### 套件顺序补充

`scripts/test/ui-plan5.mjs` 会为验证“分页/pin”追加 20 条确定性数据（gt-dataset），
因此它必须**排在其它 UI 套件之后**；否则后续 `ui-llm` 会看到 24 条链路（12×2）而误报。
推荐顺序：数据类 → ui-eval/plan2/plan3/plan4/llm/nav/... → **ui-plan5 最后**。

## 日志浏览器（ui-logs）—— 2026-12-06 重写

`src/pages/logs.tsx` 已从 mock 页改为真实数据页（`/api/v1/query` + `/logs/fields` + `/logs/{id}/context`），
`scripts/test/ui-logs.mjs` 随之按新规格重写（16 条）：

| 断言 | 口径 |
|---|---|
| 列表命中数 = 接口 rows.length | 页面数字必须来自接口，不自己算 |
| ERROR 命中数 = 接口返回 | 同上 |
| 图表命中数 = 接口 scalar.value；序列求和 = scalar | 图表与单值自洽 |
| 抽屉 / activeId / Esc / 上下文锚点 | P3 + P6 |
| `/` 聚焦、非法表达式就地报错且保留结果 | P1 + P6 |
| 空态有可执行动作 | P5 |
| Live 暂停后不追加 | P2 |

注意：`ROW_LIMIT=500` 与页面一致；改页面 limit 时同步改脚本，否则会误报"命中数不符"。

## 数据漂移

`ui-plan5`/`ui-plan4` 会写入 `shared-app-<ts>` 之类的额外链路，跑完会污染 `ui-llm`/`ui-namespace` 的计数断言。
**顺序上把这类套件排最后，或整体加 `--fresh`**；不要为了变绿去放宽计数。

## 指标页（ui-metrics）—— 真实数据版

`scripts/test/mock-prom.py` 提供确定性 Prometheus（:19099，`value(i)=100+label_hash%13+i*7`）；
`scripts/test/ui-metrics.mjs` 自己拉起两个临时实例（:18733 配置 mock、:18734 不配置），**不碰 :18700**，结束自行 kill。

18 条断言分三类：
1. **与接口对照**：目录项数 = `/api/v1/metrics/catalog` 长度；序列数 = `/api/v1/query` 的 `series.length`；
2. **可手算**：图例 avg/min/max 由脚本用同一份 series 重算并比对；
3. **失败路径**：非法 PromQL → 400 → `metrics-error` 且保留上次序列；未配置数据源 → 明说「未配置」且不画空图。

注意：主实例（:18700）默认没有配 `OBS_PROM_URL`，指标页会显示「未配置数据源」提示——这是**正确行为**，
不是缺陷；`ui-ux-audit` 已把该错误块视为「可操作内容」。

## 标注队列 E2E（ui-annotations-flow）—— 30 断言，自造数据、可重复跑

`scripts/test/ui-annotations-flow.mjs` 跑完整交互闭环：API 入队（幂等）→ 队列里能看到 →
「通过」判定 + human 评分回写（`source=human / evaluator=human_review / score=1 / label=pass /
run_id=annotation:<id>`）→ 行离开待复核 + 进度计数 → 「已通过」筛选与按钮禁用 → 第二条「判失败」+
复核备注回读（进 `reasoning`）→ 备注清空 → 「已判失败」筛选 → 「下一条」FIFO 领取 + 锁 + 队首一致 →
全程无 console error。

```bash
node scripts/test/ui-annotations-flow.mjs                       # 默认 http://127.0.0.1:18700
node scripts/test/ui-annotations-flow.mjs http://127.0.0.1:18790
BASE=http://127.0.0.1:18700 node scripts/test/ui-annotations-flow.mjs
./scripts/run-all.sh --fresh                                    # 回归里的位置：ui-annotations 之后、ui-theme 之前（默认 900s 超时）
```

**依赖**

- 服务在跑，`BASE` 同时提供页面与 `/api/v1`（脚本用 `fetch` 造数据、用页面做交互）。
- **24h 内要有真实链路**：第一条断言读 `/api/v1/traces?from=24h&limit=200`，为 0 直接 fatal 退出。
  `--fresh` 灌的确定性数据满足；只跑历史库时注意演示数据会滑出窗口（见「数据时效」）。
- **可重复跑**：标注队列没有删除接口，所以每次运行用本次唯一的 `reason`（`e2e-ann-<ts>-N`）定位自己的行；
  `trace_id` 优先取没进过队列的链路，实在没有就复用一条 —— 后端 `INSERT ... ON CONFLICT(queue,trace_id)`
  会把它重置成 `pending`，重复跑不报错、断言不受影响（已在 `--fresh` 后复跑验证 30/30）。
- **数据副作用**：会留下 `pending/pass/fail` 行与 `source=human` 评分。因此在 `run-all.sh` 里排在
  `ui-annotations` 之后（断言标注条数/评分条数的套件都在它前面）。

**典型输出**（形态示意，逐条断言一行）

```
PASS  前置：24h 内有真实链路可以造标注样本
PASS  POST /api/v1/annotations 入队样本（返回 status=pending，字段回显）
PASS  判定通过同时把结论写回评分（提示「已写回评分」，没有 score_warn 失败提示）
...
PASS  全流程无 console error

30/30 passed
```

失败时是 `FAIL  <断言>  · <诊断细节>`，最后一行 `N/M passed`，**退出码 1**；某一步抛异常时还会打
`[fatal] <原因>` 和一条「套件无异常中断」的 FAIL（此时总数变 31）。

## 对比度量化（ui-contrast）—— 9 页 × 浅/深 × 16 选择器

`scripts/test/ui-contrast.mjs` 输出**可逐行核对的比值表**（页面 × 模式 × 选择器 → fg/bg + ratio），
不是「有没有 bug」的布尔断言。口径：fg 取首个可见带文字元素的计算色 `color`；bg 取向上第一个非
transparent 的 `backgroundColor`，半透明（rgba/color-mix）叠到 `--page` 上；比值 = `(L1+0.05)/(L2+0.05)`，
L 按 sRGB→linear 标准公式；颜色串统一交给浏览器解析（画 1×1 canvas 读像素），所以 `rgb()/color()/
color-mix()/oklch()` 都落到同一 sRGB 空间。

```bash
node scripts/test/ui-contrast.mjs                                   # BASE=127.0.0.1:18700，THEME=both
BASE=http://127.0.0.1:5273 THEME=dark node scripts/test/ui-contrast.mjs
node scripts/test/ui-contrast.mjs http://127.0.0.1:18790           # argv[2] 也是 BASE
```

**依赖**：服务在跑（前端可执行 + 页面有数据）；**只读，不写数据**，不要求 `--fresh`。浏览器走仓库既有的
`scripts/pwlib.mjs`（Playwright MCP headless），不新增依赖。抽屉/弹窗类文本只在打开时才存在，多数页面记为
`SKIP - not-found`，这是预期行为、不影响其余选择器的量化。

**典型输出**

```
BASE=http://127.0.0.1:18700 THEME=both 页面=9 选择器=16
列：状态 页面 模式 选择器 比值 fg/bg（括号内是字号与判定门槛，仅最差 5 条里给）
<状态> <页面> <模式> <选择器> <比值> <fg> / <bg>
SKIP  /#/sessions <模式> <选择器> - not-found

=== 汇总 ===
量化 N 条：PASS a / WARN b / FAIL c；跳过 M 条；未量化页面 K 次
  light 量化 … 条：PASS … / WARN … / FAIL …
  dark  量化 … 条：PASS … / WARN … / FAIL …
最差 5 条：
  <比值> <状态> <页面> <模式> <选择器> <fg> / <bg>「<文字>」（<字号>px 小字/次要|正文，门槛 ……）
跳过原因：not-found×130 …

exit 0
```

上一轮实测（`docs/archive/review/ai-ui-parallel-round-3.md`）：288 个采样点（9×2×16）里量化 **158 条
（浅 79 / 深 79）**，其余 **130 条 SKIP**（页面没有表格/抽屉/弹窗）；首跑检出 3 条 `.pill` 徽标白字 FAIL
（2.02 / 2.24 / 2.99），加 `--ok-pill` / `--bad-pill` 后复跑 158/158 PASS、0 FAIL。

**阈值策略**

| 分类 | 判定 | 门槛 |
|---|---|---|
| 正文（`font-size` ≥ 14px） | ≥ 4.5 PASS；3.0–4.5 **WARN**（不红）；< 3.0 FAIL | 4.5（WCAG AA 正文） |
| 小字（< 14px）或 `.dim/.card-sub/.kpi-foot` | ≥ 3.0 PASS；< 3.0 FAIL | 3.0（AA large） |

- **退出码**：存在 FAIL，或页面未能量化（导航/采样失败、单页超时 45s、一条都没采到）→ **1**；否则 0。
  WARN 不阻断：正文 3.0–4.5 记为「不达 AA 正文但高于 AA large 下限」的待修项。
- **提/降阈值**只改 `scripts/test/ui-contrast.mjs` 顶部，不动判定函数 `grade()`：
  - `BODY_TARGET`（默认 4.5）/ `SMALL_TARGET`（默认 3.0）—— 门槛数字；
  - `SECONDARY` 集合 —— 想把某类再明确成「次要文字」（字号 ≥ 14px 也按 3.0 算）就加进去；
  - `PAGES`（9 条）/ `SELECTORS`（16 条）/ `THEME`（`light|dark|both`）—— 覆盖范围。
- **收紧的顺序**：先修掉 FAIL（真不达标）→ 再把 WARN 当门槛抬（等同全站 AA 正文）→ 最后才改 WARN 逻辑。
  **放宽只允许在**「设计上确实是大字/装饰」时做，并在本节写明原因，别为了变绿直接降 `BODY_TARGET`。
- `run-all.sh` 给它的超时是 **1200s**（默认 900s）：18 次导航 × 单页 45s 上限 ≈ 810s，卡住只杀自己；
  `timeout` 杀进程（exit 124）会让 run-all 记该套件失败，不会静默算通过。

## 套件清单与环境前提（2026-12-07）

| 套件 | 职责 | 环境前提 |
|---|---|---|
| `gt-check` | 数据口径（53 条，含三方言） | 需 `--fresh` 灌的确定性数据 |
| `ui-nav` / `ui-nav-groups` | 导航归属、高亮、菜单项 | — |
| `ui-llm` | AI 可观测主链路 | 20 条演示链路 |
| `ui-ai-pagination` | 应用与智能体（服务 Tab）/链路服务端分页与排序、评分标签语义、评分维度校验、Peek 通过率 | 需 6h 内 LLM 数据与评分 |
| `ui-ai-review` | AI 页面逐按钮巡检：模型 CRUD/匹配、评估器开关、会话筛选/详情、评分分析、服务行跳转、链路详情开关 | 会临时建/删模型探测项、切换并复原评估器开关 |
| `ui-apm` / `ui-apm-nav` / `ui-apm-traces` / `ui-apm-trace-detail` / `ui-apm-services` / `ui-apm-funnels` / `ui-apm-map` / `ui-apm-exceptions` / `ui-apm-errors` | APM 路由/归属、服务列表与服务详情四 Tab、链路探索与详情、Funnels、服务地图、Exceptions | 旧 APM 路由下线；服务详情四 Tab；trace detail?view/thread |
| `ui-logs` | 日志页（真实数据 + 列选择 + CSV） | `/api/v1/query` 的 logs 信号 |
| `ui-facets` | facets 侧栏（点值 → URL + 计数一致） | 同上 |
| `ui-metrics` | 指标页 | **自起 mock Prometheus（:19099）+ 两个临时实例（:18733 配、:18734 不配）** |
| `ui-infra` | 基础设施四页 | **未配 PROM_URL 时应显示 503 降级，且不得出现假数字** |
| `ui-entity` | 实体芯片跨信号跳转 | 需 6h 内有链路数据（1h 会空） |
| `ui-time` / `ui-theme` / `ui-flows*` / `ui-annotations` / `ui-ai-model` / `ui-copilot*` / `ui-ux-audit` / `ui-service-types` / `ui-namespace` | 交互/主题/流程/审计 | 部分会写数据（排在前面） |
| `namespace-check` | 命名空间维度 | 需要主实例与 OTLP 端口可写 |
| `ai-4format-accuracy.py` | AI 可观测四格式（OTel GenAI / Phoenix / Dify Phoenix / Langfuse v4）全功能数据准确性：4 条链路×4 格式，核对服务/智能体/链路/详情/会话/模型/成本/错误/Prompt/评估/概览/流量曲线 | 独立空实例（见下），会自动等待分钟 rollup 与评估 worker（约 1–2 分钟） |
| `ui-ai-extras` | AI 可观测 P0/P1/P2 新能力巡检：应用与智能体单入口/双 Tab/查询保留/服务与智能体列表/下钻、评分分析 V2 三卡、链路人工纠错、评估模板新建/试跑/绑定/删除、Prompt 详情/导出/受保护 labels/导入、Playground 多轮消息与存为 Prompt、自动化新建/启停/删除 | 需主实例有 LLM 链路与 Prompt 数据；临时对象自动清理，可重复跑 |

### AI 可观测四格式数据准确性（独立实例）

`scripts/test/ai-4format-accuracy.py` 用 OTel GenAI、原生 Phoenix、Dify Phoenix（`instance_id` → service、`metadata.app_id` → agent，缺省回退 `resource.openinference.project.name`）、Langfuse v4 四种真实上报形态各发同一份可手算数据，逐项核对 AI 可观测全部读接口，并断言四格式服务/链路/评估/智能体数字一致。平台只保留 service 与 agent 两维：不再有 `app` / `app_mode` / `agent_type`，`metadata.app_name` / `app_mode` 只保留在原始 metadata 中，节点 span 不污染两维。**不要只在主实例上跑**（会多出 16 条链路，影响依赖“20 条链路”的确定性套件）；用独立端口 + 临时库：

```bash
go build -o bin/obs ./server/cmd/obs
rm -rf /tmp/ai4-verify && mkdir -p /tmp/ai4-verify
OBS_SQLITE_PATH=/tmp/ai4-verify/obs.db OBS_INGEST_SPOOL_DIR=/tmp/ai4-verify/spool \
  setsid nohup ./bin/obs --addr=:18710 --otlp-addr=:14330 --grpc-addr=:14331 \
  >/tmp/ai4-verify/server.log 2>&1 </dev/null &
OTLP=http://127.0.0.1:14330 OBS=http://127.0.0.1:18710 \
  python3 scripts/test/ai-4format-accuracy.py
```

脚本每轮带随机 `RUN` 后缀，可重复执行；收尾可 `fuser -k 18710/tcp`。

### 已知不稳定与对策

1. **Playwright MCP 偶发自杀**：进程退出时 Node 报 `unsettled top-level await`（exit 13）。
   `run-all.sh` 会 `reap()` 后**重跑一次**，仍失败才计失败。
2. **obs 长跑 RSS 涨到 1.2~1.5GB**：run-all 每 6 套重启主实例；RSS>700MB 时先抓
   `/debug/pprof/heap` 与 goroutine 到 `/tmp/obs-mem/` 再重启。见 `known-issues.md`。
3. **演示数据滑出窗口**：超过 6h 后 `1h` 窗口会空。断言依赖"窗口内有数据"的套件
   （如 `ui-entity`）用 6h 窗口；需要精确数字时用 `--fresh`。


## Manual-only UI 套件（2026-12-22 复核）

以下 9 个套件未接入 `run-all.sh` 的 L2 自动清单（也不在默认全量门禁里），需要按前置条件手动执行，或在相关改动时单独运行：

| 套件 | 前置条件 | 说明 |
|---|---|---|
| `ui-ai-extras` | 主实例有 LLM 链路与 Prompt 数据 | 临时对象自动清理，可重复跑 |
| `ui-ai-sweep` | 主实例有 AI 可观测数据 | 人工/本地巡检脚本 |
| `ui-dashboards` | 主实例可访问控制面 | Browse/列表/导入相关，无外部 mock 前提 |
| `ui-eval` | 需主实例有评估数据 | 评估流程回归 |
| `ui-metrics-dashboard-studio` | **mock Prometheus（:19090）+ 独立隔离实例**（脚本参数传入 base，例如 `:18704`） | 指标中心/Explore/Dashboard Studio 全量回归；会导入并清理临时 Dashboard/Saved View |
| `ui-plan3` | 主实例有 AI 观测数据 | 人工评分相关，会写评分 |
| `ui-plan4` | 主实例有 AI 观测数据 | 判定回写与数据集跑模型 |
| `ui-plan5` | 主实例有 AI 观测数据 | 计划/自动化相关巡检 |
| `ui-sources-swap` | 主实例可访问控制面 | 数据源切换/配置巡检 |

说明：`scripts/check.sh --changed` 对 `src/pages/dashboard*.tsx` / `src/components/dashboards/*` 会映射到 `ui-dashboards` 与 `ui-metrics-dashboard-studio`，但后者仍需 mock Prometheus；在无 mock 的环境请手动启动 `./scripts/mock/up.sh prom` 并按独立实例运行。
