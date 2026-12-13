# 部署（Docker Compose）

## 1. 最小起步（SQLite，无外部依赖）

```bash
cp .env.example .env
vi .env                       # 改端口/保留期，AI 段可先留空
docker build -t obs-platform:latest .   # 或 ./scripts/docker-build.sh
docker compose up -d
# 打开 http://<host>:18700
```

## 2. Doris 版（生产，集群已存在）

分析面切到 Doris；**控制面仍是 SQLite**（`data/control.db`，必须挂卷）。
版本固定 **Apache Doris 4.1.5**：生产集群、预发、本地验证用同一版本（DDL 和函数按 4.1 写，跨版本混用会踩方言坑）。

```bash
cp .env.example .env
vi .env                       # OBS_STORAGE=doris + OBS_DORIS_DSN=... + 2.2 的小内存参数
docker build -t obs-platform:latest .
docker compose up -d
curl localhost:18700/api/v1/platform/storage | jq .   # 应显示 doris
```

要点：

- `OBS_DORIS_DSN` 走 MySQL 协议（FE 默认 `9030`），格式
  `user:pass@tcp(host:9030)/obs?parseTime=true`；
- 每个环境用独立 database（`obs_dev` / `obs_test` / `obs_prod`），账号只授权自己的库（SQL 见 2.3）；
- **控制面永远是 SQLite**（审计/标注/Prompt/系统注册表），路径由 `OBS_SQLITE_PATH` 派生，必须挂卷；
- 保留期在 Doris 后端**还没接**（见 2.5）：`OBS_RETENTION_KEEP` / `OBS_RETENTION_CONTENT_DAYS` 目前只对 SQLite 生效。

### 2.1 本地/预发一键起 Doris（all-in-one）

```bash
./scripts/doris-dev.sh start     # 起容器并轮询 SHOW BACKENDS 到 Alive=true（超时 300s）
./scripts/doris-dev.sh status    # 容器状态 + backends + 内存
./scripts/doris-dev.sh logs 200  # docker logs 尾部
./scripts/doris-dev.sh stop      # 停并删容器；/home/admin/doris-data 里的库/账号保留
```

- 镜像 `apache/doris:all-in-one-4.1.5`，一个容器 = 1 FE + 1 BE；端口 `18030`(FE HTTP) / `19030`(FE MySQL) / `18040`(BE HTTP)，
  故意避开默认 `8030/9030/8040`，可以和旧容器并存排查。
- **本地最小 1900m**：容器 `--memory=1900m --memory-swap=2900m`、`FE_HEAP=512m`、BE `mem_limit = 1000M`，
  并关页缓存/自动 compaction、扫描线程 1、`sys_mem_available_low_water_mark_bytes=16777216`——都在脚本的 `docker run` 里，
  不要只改一半：BE 的 `mem_limit` 是进程内限，不等于 cgroup 限，RSS 会超。
- 1900m 是「功能能跑」的地板，不是性能环境：大批量写入和 rollup 全量重放仍可能撞上限
  （POC 实测 2100m 更稳，见 `docs/review/doris-poc-results.md`）；跑 Doris 时别同时开浏览器。
- 脚本不写死密码、不建业务账号：`OBS_DORIS_DSN` 由调用方自己 export（`start` 成功后会打印模板）。

### 2.2 小内存必设的客户端参数

```bash
OBS_DORIS_EXEC_MEM_LIMIT=67108864   # 64MB：每条连接 SET exec_mem_limit
OBS_DORIS_PARALLEL=1                # parallel_pipeline_task_num=1：单机别开并行分片
OBS_DORIS_QUERY_TIMEOUT=30          # 秒：查询级超时，避免一条大查询拖死 FE
```

三个值都贴在**连接**上（只影响 Doris 后端），不是全局 SQL 变量；不配就用 Doris 默认。
生产集群按单 BE 内存放大 `OBS_DORIS_EXEC_MEM_LIMIT`（如 `268435456` = 256MB），别直接抄本地的 64MB。

### 2.3 建库与授权（Doris 4.1.5）

```sql
-- 每个环境一个库，账号只碰自己的库
CREATE DATABASE IF NOT EXISTS obs_dev;
CREATE USER IF NOT EXISTS 'obs'@'%' IDENTIFIED BY '<自己生成的强口令>';
GRANT SELECT_PRIV, LOAD_PRIV, ALTER_PRIV, CREATE_PRIV, DROP_PRIV ON obs_dev.* TO 'obs'@'%';
```

- **4.1.5 只认 `SELECT_PRIV` / `LOAD_PRIV` 这种带 `_PRIV` 的权限名**；MySQL 风格的
  `GRANT SELECT ON ...` 会直接语法报错（`no viable alternative at input 'GRANT SELECT'`）。
- 权限按最小面给：建表/重建要 `CREATE_PRIV`+`DROP_PRIV`+`ALTER_PRIV`，写数据要 `LOAD_PRIV`，查询要 `SELECT_PRIV`；
  不要给 `ADMIN_PRIV`/`NODE_PRIV`。
- 校验：`SHOW GRANTS FOR 'obs'@'%';` 的 `DatabasePrivs` 里应出现 `internal.obs_dev: Select_priv,Load_priv,...`。

### 2.4 表自动创建

`OBS_DORIS_AUTO_SCHEMA=1`（默认开）时，进程建连后跑内嵌 DDL（`CREATE TABLE IF NOT EXISTS`），
幂等、重启不删数据；表结构随二进制（`server/internal/store/doris/schema/`），升级即生效。
只有「数据可删、要推倒重建」才用 `obs --doris-recreate`——它删表重建，不是 schema 迁移工具。

### 2.5 保留与分区（现状：还没接）

- 核心表 DDL 只有 `DISTRIBUTED BY HASH`，**没有分区**（`spans`/`traces`/`sessions` 与 rollup 六表都一样）；
- 后端的 `Prune` / `PruneKeep` 仍是 P1 占位（返回 `doris: 该接口尚未实现`），所以 Doris 后端
  **不会**按 `OBS_RETENTION_KEEP` / `OBS_RETENTION_CONTENT_DAYS` 删旧数据；
- 因此上生产前必须补「动态分区 + `DROP PARTITION`」（P7，见 `docs/review/doris-migration-plan.md`）；
  过渡期只能手工清：`DELETE FROM obs_dev.spans WHERE start_ms < <ms>`，或整库重建。容量规划按「不删」算。

### 2.6 常见 MEM_LIMIT 排查

症状：接口 500，日志/响应含 `errCode = 2, detailMessage = Memory limit exceeded`、`MEM_LIMIT_EXCEEDED`、
`MEM_ALLOC_FAILED`，或 rollup 那个分钟批整批失败。

1. **单查询超限**：先确认参数真的进了进程环境——
   `tr '\0' '\n' < /proc/$(pgrep -f 'bin/obs' | head -1)/environ | grep OBS_DORIS`。没设就是 0（不限制），
   最大那条 rollup `INSERT…SELECT` 会吃满 BE。
2. **BE 自身上限**：`./scripts/doris-dev.sh status` 看容器内存；`./scripts/doris-dev.sh logs | grep -i mem`
   看 BE 的 `mem_limit`/低水位有没有生效。BE RSS 超 `mem_limit` 属正常（jemalloc 非跟踪分配），
   所以容器要留 ≥300MB 余量；被 cgroup OOMKill 时日志是 `Killed`，不是 SQL 报错。
3. **本地压不住就降**：1900m 下把 `OBS_DORIS_EXEC_MEM_LIMIT` 降到 `33554432`（32MB）、
   `OBS_DORIS_QUERY_TIMEOUT` 降到 15；或换 2100m 容器（FE 640m / BE 1200M 是 POC 的稳定点）。
4. **生产**：`mem_limit` 用物理内存百分比（如 `80%`），`exec_mem_limit` 按「单 BE 可用内存 / 并发查询数」给，
   不要把本地的 1000M / 64MB 抄过去。

> ClickHouse 后端已移除（2026-12）：`--storage=clickhouse` 会返回明确错误，
> 代码在 git 历史里可随时找回。
>
> **Doris 接入进度（2026-12-12）**：P1 骨架已完成——可连接、可自动建表、可启动；
> 82 个分析接口仍是占位（返回「尚未实现」）。P2（写入）/P3（列表）完成前，
> 生产继续用 SQLite，Doris 仅用于开发联调。

## 3. 多环境（dev/test/prod 同页切换）

每个环境各跑一套 compose（把 `OBS_ENV_NAME` 改成 dev/test），然后在**门户**实例上配置：

```yaml
OBS_ENVS: "test:测试环境=http://obs-test:18700#token,dev:开发环境=http://obs-dev:18700#token"
```

门户按 `?env=` 把请求转发到对应实例，数据物理隔离。

## 4. 演示数据

`OBS_DEMO_SEED=1` 时首次启动会灌一批演示数据（多系统 × 多服务 × LLM 应用），便于打开就能看到 AI 可观测效果。

## 存储后端选择（2026-12 起：SQLite 开发 / Doris 生产）

只保留两个分析后端，职责固定：

| 后端 | 场景 | 说明 |
|---|---|---|
| `sqlite` | 开发、CI、单测、离线演示 | 零依赖，`data/obs.db` |
| `doris` | 生产/预发 | 现有集群，独立 database |

```bash
# 开发/CI（SQLite）
./scripts/rebuild.sh

# 本地 Doris 功能验证（2.1GB 容器；跑时别开浏览器）
docker start doris
./scripts/test/doris-poc.sh
docker stop doris
```

判断当前后端：`curl -s localhost:18700/api/v1/platform/storage | grep -o '"driver":"[a-z]*"'`

判断当前后端：`curl -s localhost:18700/api/v1/platform/storage | grep -o '"driver":"[a-z]*"'`


## 外部数据源（开发期 mock / 生产只改地址）

| 信号 | 开发期 | 生产 | 说明 |
|---|---|---|---|
| 指标 | `OBS_PROM_URL=http://127.0.0.1:19090`（`scripts/mock/prom.py`，28 个指标族） | `OBS_PROM_URL=http://prom.internal:9090` | Prometheus 协议；支持路径前缀、`OBS_PROM_TOKEN`/`OBS_PROM_USER/PASS` |
| 日志 | `OBS_LOGSTORE=internal` + `OBS_LOG_API=http://127.0.0.1:19080`（`scripts/mock/logs.py`，数据集 A/B） | `OBS_LOG_API=http://log.internal:8080` | **自研 obs-v1 契约**（`api/logstore.openapi.yaml`）；内部服务跑 `scripts/test/logstore-contract.py` 全绿即接入 |
| 链路 | 本平台自己的存储（OTLP :14320 摄入） | 同 | 唯一由本平台存储的信号 |

启动脚本：`./scripts/mock/up.sh`（19080 日志）与 `python3 scripts/mock/prom.py --port 19090`。
鉴权：`OBS_LOG_TOKEN` / `OBS_PROM_TOKEN`（Bearer）或 `OBS_PROM_USER/PASS`（Basic）。
未配置时页面显示"未配置 + 重试"，**不会**返回假数据。

日志契约不变量（适配器与测试都按此校验）：
1. 同一 filter 下 aggregate 分组之和 = rows.total；
2. 逐页 cursor 拉完 = 一次大 limit（顺序一致、零重复）；
3. context 必含锚点；from_ms>0 且窗口 ≤90 天否则 400；
4. 未知过滤字段 → 400（不静默忽略）。


## 本地 mock 的生命周期（避免"又显示未配置"）

`scripts/mock/up.sh`（默认两个都起）：
- `logs` → `:19080`（obs-v1 日志，数据集 A/B / 故障注入）
- `prom` → `:19090`（Prometheus 协议，28 个指标族 + 最小 PromQL 求值）

`scripts/rebuild.sh` 与 `scripts/_fresh.sh` 会**自动拉起**缺失的 mock 并轮询到健康为止，
然后把 `OBS_PROM_URL` / `OBS_LOGSTORE=internal` / `OBS_LOG_API` 注入实例 —— 所以正常情况下
不需要手动起 mock。

若页面仍显示「数据源未配置」，按顺序查：

1. `curl -s localhost:19090/-/ready` 与 `curl -s localhost:19080/health`；
2. `tr '\0' '\n' < /proc/$(pgrep -f 'bin/obs --addr=:18700' | head -1)/environ | grep OBS_`
   —— 实例启动时没带 env，说明当时 mock 没就绪（脚本已加轮询，若仍发生请贴日志）；
3. `./scripts/mock/down.sh && ./scripts/mock/up.sh`，再 `./scripts/rebuild.sh`。

清理一切残留：`./scripts/dev-clean.sh`（不动 mock，只清临时端口/浏览器）。
