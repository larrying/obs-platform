# AGENTS.md（AI/自动化代理必读）

这个工程由 AI 代理持续维护。本文件是**唯一的开发规范入口**；开始改代码前必须先读完。

## 红线

1. 仓库根目录、`docs/` 根目录禁止新增图片、日志、临时文件：
   `*.png|jpg|jpeg|webp|log|tmp`、`tsconfig.tsbuildinfo`、临时数据库。截图输出到 `/tmp`。
2. 前端只改 `src/` / `packages/`；后端只改 `server/`；不要动生成物（`server/web/ui/assets`、`bin/`）。
3. 不提交密钥；不在代码/文档里写死密码。
4. 新增 Store 方法必须同时实现 SQLite + Doris；Doris 侧禁止留下 `errNotImplemented`。
5. 修复 bug 先写复现断言，再改代码；禁止放宽断言变绿。
6. 大块工作先看 `docs/README.md` 找现有方案，避免重复造轮子。
7. 新增回归脚本必须能被 `scripts/run-all.sh` 或文档中的命令重复执行，不能依赖一次性手工状态。

## 1. 目录边界

| 目录 | 归属 | 规则 |
|---|---|---|
| `src/` | 前端（React/Vite/TS） | 只放源码；不提交 `dist/`、截图、临时 JSON |
| `packages/` | 前端共享包（ui/data/charts/format） | 改公共组件必须同步 `src/` 调用方 |
| `server/` | Go 后端 | `server/internal/*` 按领域分；`store/doris` 是生产分析库实现 |
| `api/` | OpenAPI 真源 | `api/openapi.yaml` 唯一真源，`server/web/ui/openapi.yaml` 是构建产物 |
| `scripts/` | 开发/测试/演示 | `test/` 只放可重复执行的套件；临时脚本放 `/tmp` |
| `docs/` | 文档 | 目录说明见 `docs/README.md`；历史材料进 `docs/archive/` |

**禁止**：仓库根目录出现 `*.png`、`*.log`、`*.tmp`、临时数据库、`tsconfig.tsbuildinfo`、个人脚本。
截图一律输出到 `/tmp`；需要长期保留的截图放 `docs/assets/`（当前没有则先不新增）。

## 2. 提交与分支

- 提交信息：`<type>(<scope>): <summary>`，type 用 `feat|fix|refactor|docs|test|chore|perf`。
- 一个提交只做一件事；破坏性变更在正文写 `BREAKING CHANGE:`。
- 提交前必须跑（按改动范围）：

  ```bash
  export PATH=$PATH:/home/admin/.local/go/bin
  GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=700MiB GOGC=40 go build ./...
  GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=700MiB GOGC=40 go test ./server/...
  npx tsc --noEmit
  ```

- 前端改动还要跑相关 `scripts/test/ui-*.mjs`；API 改动跑 `scripts/test/api-ui-consumer.py`。
- 共享 `Table`、时间选择器、`EntityChip` 等公共组件改动，必须单独说明影响面。
- 提交前 `git status` 必须没有临时产物。

## 3. 后端结构约定

```
server/internal/
  api/        HTTP handler；不写 SQL
  store/      Store 接口 + 后端实现
    sqlite/   开发/CI 参考实现
    doris/    生产实现（按 read_*/insert/rollup/maintenance 分文件）
  ingest/     OTLP → pipeline → store
  control/    控制面 SQLite（prompts/datasets/settings/…）
  query/      DSL 解析
  eval/       评估 worker
```

Doris 包内文件职责：

| 文件 | 职责 |
|---|---|
| `db.go` / `connector.go` | 连接、连接级 SET、schema 检查 |
| `insert.go` | spans 幂等写入 + traces/sessions 派生 |
| `rollup.go` | 分钟批、水位、RepairGaps |
| `where.go` / `guard.go` | 过滤条件、列表窗口护栏 |
| `read_*.go` | 按领域拆分的读方法 |
| `maintenance.go` | 分区/保留/TableStats |
| `tags.go` | 对象标签（Tagger 接口） |

规则：

- 所有 SQL 的标识符带反引号（`system` 等是保留字；列名现在是 `namespace`）。
- 新增 Store 方法必须同时实现 SQLite + Doris；不允许 `errNotImplemented` 长期存在。
- 时间统一用毫秒 epoch；查询必须带时间窗与租户/命名空间护栏。
- 写路径必须幂等（Unique Key / 派生重算），删除/保留优先按分区。

## 4. 测试与数据

- 数据可删：本地/CI 用 `--fresh`；Doris 测试库用 `obs_dev_<name>`，不要连生产。
- 每次修复 bug：先写一个能复现的断言，再改代码。
- 失败只归三类：代码 / 测试 / 数据；数据类先重建，禁止放宽断言变绿。
- 新增回归脚本必须能被 `scripts/run-all.sh` 或文档中的命令重复执行，不能依赖一次性手工状态。

## 5. 文档

- 新文档先确认目录（`ops/ product/ architecture/ doris/ reference/`），不要堆在根目录。
- 历史方案/评审进 `docs/archive/`；当前有效的方案进 `docs/doris/` 等。
- 文档中的命令必须可复制执行；路径使用仓库相对路径。

## 6. Review Loop（每个功能至少一轮）

1. 自测：build/test/typecheck + 相关回归脚本；
2. 结构审查：文件归属、命名、是否有临时产物；
3. 行为审查：边界条件、空数据、权限/租户、失败重试；
4. 记录：在 PR/提交正文写「发现 / 修复 / 证据 / 风险」。
