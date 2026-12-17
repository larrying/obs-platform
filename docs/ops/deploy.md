# 部署（Docker Compose）

## 1. 内部测试上线清单（SQLite，单机）

目标：内网、单机、先试用。默认配置**没有登录页**，所有请求按本地 admin 处理；先确认边界再启动。

### 1.1 网络边界（最重要）

- **只开给内网/办公网**，不要映射到公网。至少用防火墙限制来源网段；
- 不要把 `18700`（UI/API）、`14320`（OTLP HTTP）、`14321`（OTLP gRPC）直接暴露到不可信网络；
- 需要登录时，优先在反向代理做 SSO/Basic Auth（Nginx `auth_basic` / 公司网关），本服务继续用 `OBS_AUTH_MODE=none`；
- 也可以用 `OBS_AUTH_MODE=ldap`（浏览器会弹 Basic 登录），但不要在无 TLS 的链路上传 LDAP 密码；
- `OBS_TOKEN` 是门户到上游实例的 `X-Obs-Token` 服务级凭证，**不是给浏览器用的**：给普通 UI 配了它，页面 API 会 401；
- OTLP 端口没有单独的鉴权，采集器只应发到内网地址。

### 1.2 构建与首次启动

```bash
cp .env.example .env
vi .env                       # 至少改端口/保留期；AI 段可先留空
./scripts/docker-build.sh     # 必须用脚本：先构建前端再打进镜像
docker compose up -d
# 打开 http://<host>:18700
```

- 不要直接 `docker build .`：干净 clone 里 `server/web/ui/assets` 不在 git 中，会嵌到缺失/过期 UI；
- 首次空库且 `OBS_DEMO_SEED=1` 会灌演示数据（6 个命名空间 × 5 链路，含 LLM 应用/模型/会话/错误）。演示数据的 `env` 取实例的 `OBS_ENV_NAME`（默认 `prod`）；内部测试实例建议在 `.env` 里设 `OBS_ENV_NAME=test`、`OBS_ENV_LABEL=测试环境`；
- 演示数据只在**空库首次启动**写一次；已经有数据后改 `OBS_DEMO_SEED` 不会重灌，需要换卷；接真实数据前可设 `OBS_DEMO_SEED=0`；
- 启动后先看：`curl -s localhost:18700/healthz`、`curl -s localhost:18700/readyz`、`curl -s localhost:18700/api/v1/platform/storage`。

### 1.3 SQLite 容量与保留期

- SQLite 后端已实测：**≤70 万 span / ≤500MB** 时主要接口亚秒；1600 万行时 `/facets`、`/problems/{id}`、`/rootcause` 会 15s 超时；
- 内部试用建议 `OBS_RETENTION_KEEP=3d~7d`（示例默认 7d），不要直接照搬生产的 30d；
- 看 `/api/v1/platform/storage` 的 `warnings`、`spans` 行数和库大小；超过 500MB 先缩短保留期或接 Doris；
- 保留任务每小时跑一次；改小保留期后不会立刻缩文件，`sqlite` 的 `VACUUM` 需要约 2 倍空闲磁盘、会锁库，建议停服后手工执行：`docker compose stop obs && docker compose run --rm obs prune --keep 7d --vacuum`；
- 演练：`docker compose exec obs /app/obs prune --keep 7d --dry-run`。

### 1.4 备份与恢复

SQLite 版有**两个库**：`OBS_SQLITE_PATH`（默认 `/data/obs.db`）和同前缀的 `.control` 控制面（`/data/obs.db.control`）。备份必须包含两者及 WAL/SHM。

```bash
# 停写后备份（卷名以 docker volume ls 为准，通常是 <project>_obs-data）
docker compose stop obs
mkdir -p backup
docker run --rm -v obs-platform_obs-data:/data -v "$PWD/backup":/backup alpine \
  sh -c 'tar czf /backup/obs-$(date +%F-%H%M).tgz -C /data .'
docker compose start obs

# 恢复：先 down，清空卷，再解包
docker compose down
docker run --rm -v obs-platform_obs-data:/data -v "$PWD/backup":/backup alpine \
  sh -c 'rm -rf /data/* && tar xzf /backup/obs-YYYY-MM-DD-HHMM.tgz -C /data'
docker compose up -d
```

- 不建议在运行中直接 `cp obs.db`：WAL 可能没合并，拷出来可能不一致；要么停服，要么用 SQLite 的 `.backup`；
- 备份文件含审计、Prompt、标注、命名空间注册表，按内部数据管理；
- 升级前必须先备份；升级本身见 1.5。

### 1.5 升级与回滚

```bash
# 1) 先按 1.4 备份
# 2) 拉新代码，构建带日期的镜像，保留旧 tag
docker tag obs-platform:latest obs-platform:before-$(date +%F)
./scripts/docker-build.sh
docker compose up -d
# 3) 看 /healthz 和 /api/v1/platform/storage
```

- 测试阶段不兼容旧 schema：更新涉及表结构时，停服删除 `obs.db` 及同前缀 `.control`/WAL/SHM 后启动，会按新 schema 重建空库（需要保留的数据先按 1.4 备份）；
- 分析面和控制面是两个库，恢复/清理时别只处理 `obs.db` 而漏掉 `.control`。

### 1.6 日常巡检

```bash
docker compose ps
docker stats --no-stream obs-platform
docker compose logs --tail=100 obs
curl -s localhost:18700/healthz
curl -s localhost:18700/api/v1/platform/storage | jq '{driver,db_bytes,spans,warnings}'
```

常见问题：容器 `unhealthy` 先看 `docker inspect --format '{{json .State.Health}}' obs-platform`；
页面空但接口有数据，先确认时间范围和命名空间/环境作用域；数据不更新看顶栏「数据截至」和采集器是否还在发。

> 多环境同机：compose 里固定了 `container_name: obs-platform`，同一台 Docker 主机不能同时起两套；
> 要么每个环境一台机器，要么复制 compose 改 `container_name`、`-p <project>` 和三个宿主机端口。

## 2. Doris 版（生产，集群已存在）

分析面切到 Doris；**控制面仍是 SQLite**（`OBS_SQLITE_PATH` 同前缀的 `.control`，容器内默认 `/data/obs.db.control`，必须挂卷）。
版本固定 **Apache Doris 4.1.5**：生产集群、预发、本地验证用同一版本（DDL 和函数按 4.1 写，跨版本混用会踩方言坑）。

```bash
cp .env.example .env
vi .env                       # 必填 OBS_DORIS_DSN=...；小内存实例加 2.2 的参数
./scripts/docker-build.sh
docker compose -f docker-compose.doris.yml up -d
curl localhost:18700/api/v1/platform/storage | jq .   # 应显示 doris
```

要点：

- `OBS_DORIS_DSN` 走 MySQL 协议（FE 默认 `9030`），格式
  `user:pass@tcp(host:9030)/obs?parseTime=true`；
- 每个环境用独立 database（`obs_dev` / `obs_test` / `obs_prod`），账号只授权自己的库（SQL 见 2.3）；
- **控制面永远是 SQLite**（审计/标注/Prompt/命名空间注册表），路径由 `OBS_SQLITE_PATH` 派生，必须挂卷；
- 保留与分区：天分区 + 保留期 DROP（整天粒度，见 2.5），`OBS_RETENTION_KEEP` / `OBS_RETENTION_CONTENT_DAYS` 对 Doris 已生效。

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
  （POC 实测 2100m 更稳，见 `docs/doris/poc-results.md`）；跑 Doris 时别同时开浏览器。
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

`OBS_DORIS_AUTO_SCHEMA=1`（默认开）：启动时若核心表缺失（`spans`/`eval_scores` 没有）就执行内嵌 DDL，
已有表则**跳过**（`db.go:Open`，避免每次启动都跑 20+ 条 `CREATE`）。表结构随二进制
（`server/internal/store/doris/schema/`），新集群/新库开箱即用。
但内嵌 DDL 是 `CREATE TABLE IF NOT EXISTS`，**不会给老表加列**：升级 schema 只有两条路——
手工 `ALTER TABLE`，或数据可删时 `DROP DATABASE obs_dev; CREATE DATABASE obs_dev;` 后重启（自动重建）。

### 2.5 保留与分区

- **分区**：`spans` 与 5 张分钟聚合表（`metrics_1m`/`trace_1m`/`tool_1m`/`error_1m`/`edge_1m`）按**天**分区
  （`PARTITION BY RANGE(start_ms)` / `RANGE(bucket_ms)`，区间是 epoch ms）；`traces` / `sessions` 不分区
  （唯一键里没有时间列，切不了）。
- **分区由应用启动时补**：`ensurePartitions`（`server/internal/store/doris/maintenance.go`）在
  `AutoSchema` 时对「今天 -2 天 ~ +10 天」执行 `ADD PARTITION IF NOT EXISTS`，幂等。
  ⚠️ 只在启动时补：进程连续跑过 10 天后，新一天的数据会因为没分区而写入失败——长跑实例需定期重启。
- **保留**：retention worker 每小时跑一次。配了 `OBS_RETENTION_KEEP` 就走 `PruneKeep`，对上面 6 张表
  `DROP PARTITION`（**整天粒度**：实际保留 ≈ 配置值 ~ 配置值+1 天，`3h`/`24h` 这种写法也一样）；
  没配 `KEEP` 则走 `Prune`，按 `OBS_RETENTION_CONTENT_DAYS`（spans）/ `OBS_RETENTION_METADATA_DAYS`
  （traces/sessions）做 `DELETE`——这两张表只能 DELETE，成本高，生产建议直接配 `KEEP` 让分区 DROP 生效。
- 上线前先演练：`obs prune --keep 7d --dry-run` 看会丢哪些分区；`DROP PARTITION` 不可回滚，
  容量规划按「保留天数 × 日增量」算，别按全量历史算。

### 2.6 常见 MEM_LIMIT 排查

症状：接口 500，日志/响应含 `errCode = 2, detailMessage = Memory limit exceeded`、`MEM_LIMIT_EXCEEDED`、
`MEM_ALLOC_FAILED`，或 rollup 那个分钟批整批失败。

1. **单查询超限**：先确认参数真的进了进程环境——
   `tr '\0' '\n' < /proc/$(pgrep -f 'bin/obs' | head -1)/environ | grep OBS_DORIS`。没设就不发 `SET`
   （用 FE 默认值），最大那条 rollup `INSERT…SELECT` 很容易吃满 BE。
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
> **Doris 接入进度**：分析接口已按 P2~P6 接完（只剩 `Analytics` / `TableStats` 返回「尚未实现」），
> 本地实测通过，进度以 `docs/doris/full-review.md` 为准；生产集群复跑与保留策略验收完成前，
> 生产继续用 SQLite，Doris 只做开发/预发联调。

## 3. 多环境（dev/test/prod 同页切换）

每个环境各跑一套 compose（把 `OBS_ENV_NAME` 改成 dev/test），然后在**门户**实例上配置：

```yaml
OBS_ENVS: "test:测试环境=http://obs-test:18700#token,dev:开发环境=http://obs-dev:18700#token"
```

门户按 `?env=` 把请求转发到对应实例，数据物理隔离。

## 4. 演示数据

`OBS_DEMO_SEED=1` 时首次启动会灌一批演示数据（多命名空间 × 多服务 × LLM 应用），便于打开就能看到 AI 可观测效果。
演示数据的 `env` 取实例的 `OBS_ENV_NAME`，命名空间取演示目录里的命名空间名；只在空库首次启动写一次。
内部测试建议 `OBS_ENV_NAME=test`；接真实数据前设 `OBS_DEMO_SEED=0` 或换一个空卷。

## 存储后端选择（2026-12 起：SQLite 开发 / Doris 生产）

只保留两个分析后端，职责固定：

| 后端 | 场景 | 说明 |
|---|---|---|
| `sqlite` | 开发、CI、单测、离线演示 | 零依赖，`data/obs.db` |
| `doris` | 生产/预发 | 现有集群，独立 database |

```bash
# 开发/CI（SQLite）
./scripts/rebuild.sh

# 本地 Doris 功能验证（1900m 容器；跑时别开浏览器）
./scripts/doris-dev.sh start
DORIS_USER=root DORIS_PORT=19030 DORIS_DB=obs_dev ./scripts/test/doris-poc.sh   # POC 只建 poc_* 表，不碰 obs 表
./scripts/doris-dev.sh stop
```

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
