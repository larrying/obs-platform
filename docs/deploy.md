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
