# 部署（Docker Compose）

## 1. 最小起步（SQLite，无外部依赖）

```bash
cp .env.example .env
vi .env                       # 改端口/保留期，AI 段可先留空
docker build -t obs-platform:latest .   # 或 ./scripts/docker-build.sh
docker compose -f docker-compose.sqlite.yml up -d
# 打开 http://<host>:18700
```

## 2. ClickHouse 版（推荐生产）

```bash
cp .env.example .env
vi .env                       # OBS_CH_PASSWORD 与 clickhouse 服务保持一致
docker build -t obs-platform:latest .
docker compose up -d          # 起 clickhouse + obs，等 healthcheck 通过
curl localhost:18700/api/v1/meta | jq .storage   # 应为 clickhouse
```

要点：

- **ClickHouse 26.4 镜像默认用户必须设密码**（`CLICKHOUSE_PASSWORD`），否则客户端报 `REQUIRED_PASSWORD`；
- `OBS_CH_AUTO_SCHEMA=1` 会在库为空时自动建表（单节点 DDL）；集群请用 `server/internal/store/clickhouse/schema/cluster.sql`；
- **控制面永远是 SQLite**（审计/标注/Prompt/系统注册表），路径由 `OBS_SQLITE_PATH` 派生（`/data/obs.db` + `.control`），必须挂卷；
- CH 的 8123 只在 compose 内网暴露，不映射到宿主机；
- 磁盘：原始 span 与汇总表分开保留（`OBS_RETENTION_KEEP` / `OBS_RETENTION_CONTENT_DAYS`）。

## 3. 多环境（dev/test/prod 同页切换）

每个环境各跑一套 compose（把 `OBS_ENV_NAME` 改成 dev/test），然后在**门户**实例上配置：

```yaml
OBS_ENVS: "test:测试环境=http://obs-test:18700#token,dev:开发环境=http://obs-dev:18700#token"
```

门户按 `?env=` 把请求转发到对应实例，数据物理隔离。

## 4. 演示数据

`OBS_DEMO_SEED=1` 时首次启动会灌一批演示数据（多系统 × 多服务 × LLM 应用），便于打开就能看到 AI 可观测效果。

## 存储后端选择（2026-12 起：默认 SQLite）

本机（3.5 GB 内存）实测：ClickHouse 容器常驻约 700 MB，并在后台持续 merge；
与并行编译/UI 回归同时跑会触发内核 OOM（曾把跑工作流的 `pi` 进程杀掉）。
因此**默认只用 SQLite**，ClickHouse 仅在需要验证双后端等价性时临时起：

```bash
# 默认（SQLite，数据在 data/obs.db）
./scripts/rebuild.sh

# 仅验证 CH 后端时（先确保没有别的重负载任务在同一台机上）
bash scripts/run-all-ch.sh
# 验证完立刻关：
docker stop obs-clickhouse && docker update --restart=no obs-clickhouse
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
