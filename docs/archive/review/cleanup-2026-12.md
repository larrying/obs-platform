# 工程整理 Review Loop（2026-12-13）

> 目标：代码结构可读、多人协作规范、删除临时产物/无用测试、文档目录化、compose 开箱即用（SQLite/Doris）。
> 方法：每轮先找问题 → 修 → 用命令验证；共 3 轮。

## Loop 1：结构审查

发现：

- 仓库根目录有 **12 张临时 PNG**（`a3-*.png`、`ch-*.png`、`docs*.png`…），全部未跟踪；
- `tsconfig.tsbuildinfo` 被误跟踪；`scripts/test/acc-check.log`、`scripts/data/*.log` 是运行残留；
- `scripts/codemod/signoz-to-obs.mjs`、`scripts/gen-doris-stubs/`、`scripts/test/shot.mjs` 已无运行引用；
- `docs/screenshots/` 18 张截图是旧 ClickHouse/旧 UI 的验收图，已被新截图流程取代；
- `docs/` 根目录 50+ 文件平铺，历史计划与当前方案混在一起；
- `api/openapi.yaml` 与 `server/web/ui/openapi.yaml` 重复（后者是构建拷贝，保留）。

修复：

- 删除/忽略根目录 PNG、`tsbuildinfo`、日志、旧截图；
- 删除 codemod、stub 生成器、截图工具；
- 文档重组为 `product/ ops/ architecture/ doris/ reference/ archive/`，历史材料进 `archive/`；
- 新增 `CONTRIBUTING.md`、`README.md`、`docs/README.md`、`server/internal/store/doris/doc.go`（文件职责表）。

验证：

```bash
git ls-files | grep -E '\.(png|jpg|log|tmp)$|tsbuildinfo'   # 0
find docs -maxdepth 2 -type f | sort                        # 目录符合预期
```

## Loop 2：行为审查

发现/确认：

- `go build ./...`、`go test ./server/...`、`tsc --noEmit` 全绿；
- 删除截图/日志/生成器后，`scripts/_fresh.sh` + `api-ui-consumer.py` **91/91**、`namespace-check.py` **5/5**；
- `py_compile` 首次批量执行因冷启动出现超时假象，逐个 30s 重跑全部 rc=0；
- 脚本目录引用（`mock-prom.py`、`shot.mjs`）逐个核对：保留仍被引用的，删除无引用的。

修复/验证命令：

```bash
GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=700MiB GOGC=40 go build ./...
GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=700MiB GOGC=40 go test ./server/...
npx tsc --noEmit
bash -c '. scripts/_fresh.sh && fresh_reset'
python3 scripts/test/api-ui-consumer.py http://127.0.0.1:18700
python3 scripts/test/namespace-check.py http://127.0.0.1:18700 http://127.0.0.1:14320
```

结果：build/test/tsc 通过；consumer 91/91；namespace 5/5。

## Loop 3：文档与部署审查

发现/确认：

- 文档移动后 9 处 `docs/...` 引用断链（archive 内部互引）→ 全部修正，最终 **0 断链**；
- `docs/ops/deploy.md` 的 Doris 段落仍写 `docker compose up -d` → 改为 `-f docker-compose.doris.yml`；
- `docs/ops/testing.md` 仍引用已删除的 `docs/screenshots/` → 删除该句；
- `docker-compose.yml`（SQLite）与 `docker-compose.doris.yml`（外部 Doris）均可 `docker compose config -q` 通过；
- Doris compose 强制要求 `OBS_DORIS_DSN`，未填会在 compose 阶段直接报错，避免起一个连不上库的实例。

验证：

```bash
docker compose -f docker-compose.yml config -q
OBS_DORIS_DSN=dummy docker compose -f docker-compose.doris.yml config -q
python3 - <<'PY'  # 文档内 docs/*.md 引用检查
...
PY
```

结果：compose 两份均通过；文档断链 0。

## 仍存在的风险/未做

- `run-all.sh` 全量（30+ UI 套件）未在本轮跑完（本机内存/时间）；
- Docker 镜像未实际 build/up（只做了 compose 语法校验）；
- `docs/archive/` 内部仍有少量相对路径链接未逐条人工点开；
- 删除的旧截图如果外部文档引用，需从 git 历史恢复。

## 结论

结构、规范、文档、compose 四项完成第一版整理；后续新增功能按 `CONTRIBUTING.md` 执行，禁止再往根目录/`docs/` 根堆临时文件。

## 补充：三个风险的实际执行（2026-12-13 晚）

### 1) 全量回归真实跑了两次

第一次 `./scripts/check.sh --full --fresh`：**rc=7**，7 个套件失败，逐项定位：

| 失败 | 根因 | 修复 |
|---|---|---|
| `ui-ai-model` / `ui-copilot` / `ui-copilot-pro` AI HTTP 400 | 全局 `system → namespace` 重命名误把 LLM 消息角色 `"system"` 改成 `"namespace"`（`ai/client.go`、`ai_chat.go`、`ai_agent.go`、`ai_config.go`） | 恢复 `Role: "system"` |
| `ui-llm` 轮次列读到「智能体」 | 会话表新增「类型」列，测试硬编码 `children[3]` | 按表头「轮次」动态取列 |
| `ui-apm` 链路 ID 0 行 | 表格新增多选列，测试取 `children[0]`（空复选框） | 按表头「链路 ID」动态取列 |
| `ui-wave2` webhook 200 | 依赖外部 19077 mock | 测试内自建 http mock，结束关闭 |
| `env-check` dev 20 条 | `send-span.py` 里 `if namespace:` 变量未定义（重命名误改） | 改回 `if system:` |
| `ui-copilot` 上下文仍显示「链路探索」 | Copilot 读 `?query=`，实际路由用 `?filter=`；且 `llm/traces` 被重写为 `traces?filter=kind:llm` | 读取 `filter`，按 `kind:llm` 显示「LLM 链路」 |
| `ui-copilot-pro` 内嵌「问 AI」chip 缺失 | 表格重写后 `AskAI` 入口丢失（真实功能回归） | `TraceTableView` 恢复操作列 + `AskAI` |

第二次 `./scripts/run-all.sh --fresh`：**rc=0，失败套件数 0**（含 ui-copilot 10/10、ui-copilot-pro 10/10、ui-ai-model 8/8、ui-apm 10/10、ui-llm 17/17、ui-wave2 16/16、env-check 9/9）。

### 2) Docker 实际构建 + 两套 compose 启动

- `docker build -t obs-platform:verify2 .` **成功**（Go 多阶段构建）；
- **SQLite**：`docker compose -p ... up -d` → healthcheck `healthy`，`/healthz` 200，`/api/v1/platform/storage` 200；
- **Doris**：本地起 `apache/doris:all-in-one-4.1.5`（1900m）+ `docker-compose.doris.yml` →
  healthcheck `healthy`、`/healthz` 200、DSN 连通；
  但本机 1.9GB 实例上 `/api/v1/traces` 触发 `MEM_LIMIT_EXCEEDED`（已知本机内存限制，不是部署配置错误），
  集群环境需按 P8 验证。

### 3) AI Agent 是否会自动看规范

- 新增根目录 `AGENTS.md`：第一条就是「改代码前必须先读 CONTRIBUTING.md」，并列出红线；
- pre-commit `_gate.sh` 新增硬拦截：暂存区出现 `*.png/jpg/log/tmp`、`tsconfig.tsbuildinfo` 直接拒绝提交；
- 但**不能保证所有 AI 工具自动读取**：只有支持 `AGENTS.md` 约定的工具会自动加载；其他工具仍需在 prompt/项目配置里显式引用。工程侧靠 hook + CI 兜底。
