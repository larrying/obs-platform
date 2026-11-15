# 事故恢复报告（2026-11-09 21:32 目录误删）

**结论：数据 100% 恢复，源码 ~97% 恢复，服务已正常运行。**

## 一、恢复方式

删除发生时服务进程（PID 2783771）仍在运行，还持有二进制、SQLite 文件和 WAL 的句柄：

1. `/proc/<pid>/exe` → 取回 `bin/agentobs`
2. `/proc/<pid>/fd/11 + fd/18` → 取回 `agentobs.db` + WAL，`wal_checkpoint(TRUNCATE)` 合并
3. `/proc/<pid>/fd/13/14` → 取回控制面库（Prompt / 数据集 / 实验）
4. 二进制内嵌的 `web/static/**` 通过 HTTP 导出 → **前端源码 100% 完整**
5. 后端 Go 源码：从 pi 会话记录（49MB JSONL）**按时间顺序回放**所有 `write` / `cat >` / Python 改写脚本，重建源码树，再用编译器逐项修复残留差异

## 二、数据

| 项 | 数量 |
| --- | --- |
| spans | 4,254,037 |
| traces | 623,398 |
| problems | 28 |
| alerts | 53（5 条 open） |
| eval_scores | 90,054 |
| prompts | 7 |

`PRAGMA integrity_check` = **ok**；24h 窗口 API 与原始表一致（362,072 vs 361,857，差 0.06%）。

## 三、源码

- Go：56 个文件 / **18,114 行**，`go build ./...` 通过，`go test ./...` 通过
- 前端：`web/static/**` 完整（views.js 3,519 行、style.css 83KB）
- 部署：`deploy/**`（Helm / compose / ClickHouse schema）、`docs/*.md`、`Makefile`、`Dockerfile`、`config.example.yaml` 均已恢复
- `cmd/sim` 模拟器已恢复并重建

## 四、已验证

- 30 个 API 端点全部 200
- 16 个页面全部正常渲染，无 console 错误
- 接入（`POST /api/v1/ingest/spans`，支持 `[span]` 与 `{"spans":[...]}`）实测通过
- AI（Copilot）实测：真实模型调用 10s 返回，`format=json` 正常
- 告警引擎、聚合 rollup、问题检测均在运行

## 五、已知差异（与删除前相比）

恢复的代码是"会话记录能还原的最后版本"，与删除前存在极小差异，已修复的：
- `histEdges` 少一个边界值（409600）→ 已补
- `ParseSpansJSON` 的 `{"spans":[...]}` 包装 → 已补
- `ai/chat` 的 `format=json` 模式 → 已补
- 告警引擎 map 初始化 → 已补

未能还原的：删除前最后几小时里未进入会话记录的零星改动（若有）。

## 六、建议

1. **立即做备份**：`scripts/backup.sh`（已补）→ 每日 `sqlite3 .backup` + 源码 `git` 快照
2. **源码入 git**：现在 `git init` 并推送到内网仓库，避免同类事故
3. 云盘开启自动快照策略
