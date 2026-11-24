# scripts/ 目录约定

**入口脚本留在根目录**（被文档、钩子、人直接调用）：

| 脚本 | 用途 |
|---|---|
| `rebuild.sh` | 构建前端 + Go 二进制 + 重启 :18700 |
| `check.sh` | 分层回归：`--fast` / `--changed` / `--full` |
| `run-all.sh` | 全量 UI 回归（SQLite 后端） |
| `run-all-ch.sh` | 全量 UI 回归（ClickHouse 后端，会先重建镜像） |
| `pwlib.mjs` | Playwright 封装（所有 UI 套件共用） |
| `_fresh.sh` | 干净实例 + 确定性数据（被 run-all 复用） |
| `dev-env.sh` | 本地密钥/模型配置（gitignored） |
| `docker-build.sh` | 构建镜像 |
| `install-hooks.sh` | 启用 git 钩子 |
| `hooks/` | pre-commit / pre-push / commit-msg |

**子目录**：

| 目录 | 内容 |
|---|---|
| `test/` | 回归套件：`ui-*.mjs`（18 套）、`gt-check.py`、`gt-dataset.py`、`system-check.py`、`env-check.sh`、`e2e-llm.*` |
| `demo/` | 造数/演示：`demo-dataset.py`、`send-span.py`、`portal-demo.sh`、`test-env.sh` |

新增套件请放 `test/`，`import { start } from '../pwlib.mjs'`；新增造数工具放 `demo/`。
