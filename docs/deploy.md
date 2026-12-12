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

```bash
cp .env.example .env
vi .env                       # OBS_STORAGE=doris + OBS_DORIS_DSN=...
docker build -t obs-platform:latest .
docker compose up -d
curl localhost:18700/api/v1/platform/storage | jq .   # 应显示 doris
```

要点：

- `OBS_DORIS_DSN` 走 MySQL 协议（FE 默认 `9030`），格式
  `user:pass@tcp(host:9030)/obs?parseTime=true`；
- 每个环境用独立 database（`obs_dev` / `obs_test` / `obs_prod`），账号只授权自己的库；
- 初始化表结构：`obs --doris-recreate`（数据可删，直接重建）；表结构随二进制内嵌；
- **控制面永远是 SQLite**（审计/标注/Prompt/系统注册表），路径由 `OBS_SQLITE_PATH` 派生，必须挂卷；
- 磁盘/保留：`OBS_RETENTION_KEEP` / `OBS_RETENTION_CONTENT_DAYS` 由应用层按分区 DROP 执行。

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
