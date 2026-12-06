# 测试与回归策略

> 目标：小改动 1–3 分钟给结论，里程碑才付全量的 13 分钟。
> 入口只有一个：`./scripts/check.sh`。

## 三层

| 层 | 命令 | 内容 | 耗时 |
|---|---|---|---|
| **L0 静态门 + 数据口径** | `./scripts/check.sh --fast` | `tsc --noEmit`、`go build ./server/...`、`go test ./server/...`、`gt-check`（46 条可手算断言） | 约 1 分钟 |
| **L1 受影响套件** | `./scripts/check.sh --changed [--fresh]` | L0 + 按 `git diff` 自动选出的 UI 套件 | 1–3 分钟 |
| **L2 全量** | `./scripts/check.sh --full --fresh` | 17 个 UI 套件 + gt-check，干净实例 + 确定性数据 | 约 13 分钟 |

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
需要看截图时直接写 node 脚本用 scripts/pwlib.mjs 起浏览器
```

## 截图产物

历史截图归档在 `docs/screenshots/`；新的临时截图请输出到 `/tmp`，不要留在仓库根目录。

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

`ui-plan5`/`ui-plan4` 会写入 `shared-app-<ts>` 之类的额外链路，跑完会污染 `ui-llm`/`ui-system` 的计数断言。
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

## 环境套件（ui-env）自愈

`ui-env` 依赖 `:18792`（test 环境实例）。若未监听，脚本会自动执行 `scripts/demo/test-env.sh` 再等就绪，
避免"上一步刚好没跑 --fresh"造成的假红。

## 套件清单与环境前提（2026-12-07）

| 套件 | 职责 | 环境前提 |
|---|---|---|
| `gt-check` | 数据口径（53 条，含三方言） | 需 `--fresh` 灌的确定性数据 |
| `ui-nav` / `ui-nav-groups` | 导航归属、高亮、菜单项 | — |
| `ui-llm` | AI 可观测主链路 | 20 条演示链路 |
| `ui-apm` / `ui-apm-traces` / `ui-apm-services` / `ui-apm-errors` | APM 四页（服务/链路/服务地图/异常） | 链路卡列表、服务详情 6 tab |
| `ui-logs` | 日志页（真实数据 + 列选择 + CSV） | `/api/v1/query` 的 logs 信号 |
| `ui-facets` | facets 侧栏（点值 → URL + 计数一致） | 同上 |
| `ui-metrics` | 指标页 | **自起 mock Prometheus（:19099）+ 两个临时实例（:18733 配、:18734 不配）** |
| `ui-infra` | 基础设施四页 | **未配 PROM_URL 时应显示 503 降级，且不得出现假数字** |
| `ui-entity` | 实体芯片跨信号跳转 | 需 6h 内有链路数据（1h 会空） |
| `ui-time` / `ui-theme` / `ui-flows*` / `ui-annotations` / `ui-ai-model` / `ui-copilot*` / `ui-ux-audit` / `ui-service-types` / `ui-system` | 交互/主题/流程/审计 | 部分会写数据（排在前面） |
| `system-check` / `env-check` / `ui-env` | 系统维度与多环境门户 | env-check 起 18790/18791，ui-env 需要 18792（缺失时自愈启动） |

### 已知不稳定与对策

1. **Playwright MCP 偶发自杀**：进程退出时 Node 报 `unsettled top-level await`（exit 13）。
   `run-all.sh` 会 `reap()` 后**重跑一次**，仍失败才计失败。
2. **obs 长跑 RSS 涨到 1.2~1.5GB**：run-all 每 6 套重启主实例；RSS>700MB 时先抓
   `/debug/pprof/heap` 与 goroutine 到 `/tmp/obs-mem/` 再重启。见 `known-issues.md`。
3. **演示数据滑出窗口**：超过 6h 后 `1h` 窗口会空。断言依赖"窗口内有数据"的套件
   （如 `ui-entity`）用 6h 窗口；需要精确数字时用 `--fresh`。
