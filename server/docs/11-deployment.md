# 部署方式梳理

> 本文只描述**代码实际支持**的形态。文中标注 ❌ 的部分是设计文档态，未实现。

## 一、决策速查

| 场景 | 形态 | 命令 | 依赖 |
| --- | --- | --- | --- |
| 本地试用 / Demo | 单进程 + SQLite | `./bin/agentobs --addr=:8686 --otlp-addr=:4318` | 无 |
| 单机生产（< 5k span/s） | 单进程 + ClickHouse | `./bin/agentobs --storage=clickhouse --config ch.yaml` | ClickHouse |
| 容器化（单容器） | compose 默认 | `docker compose -f deploy/compose/docker-compose.yml up -d` | Docker |
| 容器化（+ClickHouse） | compose override | `docker compose -f …/docker-compose.yml -f …/docker-compose.ch.yml up -d` | Docker |
| 内网 K8s（单副本） | Helm（只开 query/all） | `helm install agentobs deploy/helm/agentobs` | K8s |
| 内网 K8s（多副本拆分） | ❌ 不可用，见第五节 | — | 需要先实现 Kafka 总线 |

## 二、可用形态

### A. 单进程 + SQLite（开箱即用）

```bash
make build
./bin/agentobs --addr=:8686 --otlp-addr=:4318
# 数据默认落在 ./data/agentobs.db
```

- 一个进程承担：HTTP/UI、OTLP 接入、rollup 聚合、问题检测、告警、评估
- 单机上限参考：约 5k span/s 写入、3000 万 span（~3GB 库）查询 p95 < 200ms
- 常驻建议用 `scripts/serve.sh`（supervisor + GOMEMLIMIT）或交给 Docker / K8s

### B. 单进程 + ClickHouse（单机生产）

```bash
# 1. 建表（单机版 schema；集群用 schema.sql）
# 单节点不需要手工建表：agentobs 启动时用内嵌 DDL 自动创建
# 集群版才需要手工执行：
clickhouse-client --multiquery < internal/store/clickhouse/schema/cluster.sql

# 2. 启动
cat > ch.yaml <<'YAML'
role: all
storage:
  driver: clickhouse
  clickhouse:
    addrs: ["127.0.0.1:8123"]
    database: agentobs
    username: default
    password: <pwd>
YAML
./bin/agentobs --config ch.yaml --addr=:8686 --otlp-addr=:4318
```

- CH 侧三张 AggregatingMergeTree 聚合表 + 物化视图，查询不扫原始 span
- 已实测：25 个接口 200，模拟器 24.5 万 span 写入正常

### C. 容器（两种，都已验证）

**需要放进部署目录的文件（5 个）**

| 文件 | 作用 |
| --- | --- |
| `docker-compose.yml` | 基础服务定义 |
| `docker-compose.ch.yml` | ClickHouse 覆盖层 |
| `config.yaml` | 全部业务参数（挂到容器内） |
| `clickhouse-limits.xml` | CK 内存/并发上限（同一文件挂 config.d + users.d，见 docs/04 §9.2） |
| `.env.example` | 密钥与镜像名模板 |

**内网镜像直跑（不需要源码）**

```bash
cd deploy/compose
cp .env.example .env          # 改 AGENTOBS_IMAGE / CLICKHOUSE_IMAGE / CH_PASSWORD

# C1 单容器 + SQLite
docker compose up -d

# C2 加 ClickHouse：在 .env 里取消这一行注释，然后还是同一条命令
#   COMPOSE_FILE=docker-compose.yml:docker-compose.ch.yml
docker compose up -d
```

已实测（两个镜像从零启动）：ClickHouse 容器 healthy → agentobs 启动时用**内嵌 DDL
自动建表** → OTLP protobuf/gzip/JSON/gRPC 四条路径全部 200 → 数据可查。

要点：

- `docker-compose.yml` 里**没有 build 段**，只用镜像；从源码构建叠加
  `-f docker-compose.build.yml`
- 不需要挂载 SQL：建表 DDL 已 `go:embed` 进二进制（`internal/store/clickhouse/schema`）
- 用 override 文件而不是 compose profile：profile 会连带启动默认服务，两个
  `agentobs` 会抢 8686 端口
- 内网 registry 只改 `.env` 的 `AGENTOBS_IMAGE` / `CLICKHOUSE_IMAGE`，不动 compose


### 出问题先跑自检

```bash
cd /opt/agentobs
./diag.sh            # 或 bash <(curl -s ...)，纯只读
```

它会依次打印：容器状态 → 最近日志 → `/healthz` 与首页 → 存储后端（含 CK 版本与表数量）
→ 挂载文件检查 → 内存/磁盘。最常见的三类问题能直接看出来。

> ⚠️ **文件没拷会变成空目录**：compose 里的 bind mount 指向不存在的路径时，Docker
> 会创建一个**同名空目录**（root 所有）。CK 会静默忽略它 —— 系统照常运行，但
> **内存限制完全没生效**（实测仍是默认 1 GiB mark cache / 1000 并发）。
> `diag.sh` 第 5 节会把这种目录标红。

### 配置放在哪（compose）

**两份文件，职责不重叠**：

| 文件 | 放什么 | 为什么分开 |
| --- | --- | --- |
| `config.yaml`（挂到容器内） | **全部业务参数**：采样率、批量/队列/分片、限流、保留期、评估器、对象存储、时长阈值… | 100+ 个字段有嵌套结构，用 YAML 带注释才读得懂；也是 Helm 用的同一个文件 |
| `.env` | **只能放密钥**：CH 口令、API Key、LDAP bind 密码、bootstrap token、session secret | 密钥不能进版本库，也不能写进要交给运维的 config.yaml；Compose 还会用它做变量插值（镜像名、内存上限） |

优先级：`config.yaml` < `.env`（仅当该变量非空）< 命令行 flag。

> 留空的 `AGENTOBS_*` 会被忽略，所以 `.env` 里不填就完全以 `config.yaml` 为准。
> 这也意味着：**改采样率、批量、限流、保留期请改 `config.yaml`**，不要指望在 `.env` 里设（除了上表那几项密钥，其它 `AGENTOBS_*` 不会透传进容器）。

结构性变量（必须用 env，因为 override 文件要改它们）：`AGENTOBS_STORAGE`、
`AGENTOBS_SQLITE_PATH`、`AGENTOBS_CH_*`。

### docker-compose.ch.yml 为什么只有几行

它是 **override 文件**，不是独立文件。两种跑法：

**A. 想一直用 CH：在 `.env` 里写一行，之后命令都不用再带 -f**

```bash
cd deploy/compose
echo 'COMPOSE_FILE=docker-compose.yml:docker-compose.ch.yml' >> .env
docker compose up -d        # 已按 CH 启动
docker compose down         # 也是同一组文件
```

实测：`COMPOSE_FILE` 写在 `.env` 里对所有子命令生效（up / down / logs / ps），
且启动后 `/api/v1/meta` 返回 `storage=clickhouse`。

**B. 临时手写两个 -f（不改 .env）**

```bash
docker compose -f docker-compose.yml -f docker-compose.ch.yml up -d
```

（显式 `-f` 会覆盖 `.env` 里的 `COMPOSE_FILE`。）

Compose 把两份文件 **按服务合并**，所以 `docker-compose.yml` 里的所有环境变量、
端口、卷、healthcheck 全部继承，`.ch.yml` 只写“换成 ClickHouse 后需要变的部分”：

- `AGENTOBS_STORAGE` / `AGENTOBS_CH_*`（存储后端换成 CH）
- `clickhouse` 服务定义（镜像、卷、健康检查）
- `depends_on`（等 CH healthy 再起 agentobs）

合并结果可以自己看：

```bash
docker compose -f docker-compose.yml -f docker-compose.ch.yml config
```

### Copilot（AI 分析）配置

Copilot 是唯一需要外部依赖的功能：一个 **OpenAI 兼容**的 `/chat/completions` 端点。
不配也能跑，只是页面上的「问 Copilot」会返回 `AI is not configured`。

配置走环境变量，写在 `deploy/compose/.env`（compose 会自动读取）。Copilot 放在
`.env` 而不是 `config.yaml` 的原因：`AGENTOBS_AI_KEY` 是密钥，和它配套的
base_url/model 放在一起最不容易漏。

| 变量 | 说明 | 示例 |
| --- | --- | --- |
| `AGENTOBS_AI_ENABLED` | `1` 开启 | `1` |
| `AGENTOBS_AI_BASE_URL` | OpenAI 兼容根路径（**不带** `/chat/completions`） | `http://llm-gateway.intra:8000/v1` |
| `AGENTOBS_AI_MODEL` | 模型名 | `qwen2.5-72b-instruct` |
| `AGENTOBS_AI_KEY` | API Key（内网无鉴权时随便填一个非空值） | `sk-xxx` |
| `AGENTOBS_AI_POLICY` | 发给模型的数据范围 `L0/L1/L2` | `L2`（默认，含脱敏样例） |
| `AGENTOBS_AI_SESSION` | 可选，网关的会话/追踪 ID | — |

```bash
# deploy/compose/.env
AGENTOBS_AI_ENABLED=1
AGENTOBS_AI_BASE_URL=http://llm-gateway.intra:8000/v1
AGENTOBS_AI_MODEL=qwen2.5-72b-instruct
AGENTOBS_AI_KEY=sk-internal-xxx
AGENTOBS_AI_POLICY=L2
```

改完 `docker compose up -d` 重启即生效（配置在启动时读取，不支持热加载）。

自检：

```bash
PAYLOAD=$(python3 -c "import json,urllib.parse;print(urllib.parse.quote(json.dumps({'q':'成功率怎么样','route':'overview'},ensure_ascii=False)))")
curl -s "localhost:8686/api/v1/ai/chat?format=json&payload=$PAYLOAD" | jq '.answer, .meta'
```

返回 `answer` + `meta.model/latency_ms` 即为打通；只返回 `{"steps":null}` 说明
`q` 没传进去（该接口的参数名是 `payload` 里的 JSON，不是 `q=` 查询参数）。

**数据边界**：`L2` 会把**脱敏后**的 prompt/response 样例发给模型（邮箱/手机/身份证/
银行卡/API Key/JWT 在采集端已脱敏）。如果模型在外部网络，建议降到 `L1`（只发聚合数值）。

镜像细节：

- 多阶段构建，运行阶段默认 `distroless/static-debian12:nonroot`（无 shell）
- **内网拉不到 gcr.io 时**换成镜像源：

  ```bash
  docker build \
    --build-arg GO_IMAGE=docker.1panel.live/library/golang \
    --build-arg RUNTIME_IMAGE=docker.1panel.live/library/alpine:3.20 \
    -t agentobs:latest .
  ```

- 构建期内存受限（`GOGC=40 GOMEMLIMIT=1200MiB go build -p 2`），
  避免在 2C/3.5GB 这类小机器上构建时把宿主机 OOM
- 运行阶段用数值 UID `65532:65532`，任何基础镜像都能保持非 root
- 镜像内含 `/agentobs` 与 `/sim`（造数据用）

实测（本机）：镜像 29MB，容器启动后 RSS **11.9MB**，`/healthz` 200，
写入+查询链路通。

## 三、配置维度（代码实际行为）

| 维度 | 取值 | 状态 |
| --- | --- | --- |
| `role` | `all` | ✅ HTTP + OTLP + 全部后台 worker |
| | `query` | ✅ HTTP + worker（不监听 OTLP） |
| | `ingest` | ❌ 启动即失败（要求 bus=kafka） |
| | `writer` | ⚠️ 可启动，但无独立逻辑（≈ all 去掉 worker） |
| `storage` | `sqlite` | ✅ |
| | `clickhouse` | ✅ |
| `bus` | `memory` | ✅ 唯一实现 |
| | `kafka` | ❌ 只有配置校验，无生产者/消费者 |
| `auth.mode` | `none` | ✅ 默认 |
| | `apikey` | ✅ `X-API-Key` + `AGENTOBS_BOOTSTRAP_ADMIN_TOKEN` |
| | `ldap` | ✅ `ldapBind`（AD/LDAP 绑定 + 角色映射） |
| `retention` | `metadata_days=30` / `content_days=7` | ✅ `Prune` 每小时执行 |
| `sampling.head_percent` | 默认 100 | ✅ 内容字段采样（错误链路始终保留） |

### 端口

| 端口 | 用途 |
| --- | --- |
| 8686 | HTTP / UI / REST API |
| 4318 | OTLP/HTTP 接入（protobuf 或 JSON，支持 gzip） |
| 4317 | OTLP/gRPC 接入（h2c，Python / Java / .NET 默认） |
| 8787 / 4320 | （本地验证时用的第二实例，非默认） |

### 探活

```bash
curl localhost:8686/healthz   # 存活
curl localhost:8686/readyz    # 就绪（存储可用）
curl localhost:8686/metrics   # Prometheus 指标
```

### 环境变量（覆盖 config.yaml）

```
AGENTOBS_ROLE AGENTOBS_STORAGE AGENTOBS_BUS AGENTOBS_HTTP_ADDR AGENTOBS_OTLP_ADDR
AGENTOBS_SQLITE_PATH AGENTOBS_CH_ADDRS AGENTOBS_CH_PASSWORD
AGENTOBS_KAFKA_BROKERS AGENTOBS_RATE_LIMIT
AGENTOBS_AUTH_MODE AGENTOBS_BOOTSTRAP_ADMIN_TOKEN AGENTOBS_SESSION_SECRET
AGENTOBS_LDAP_URL AGENTOBS_LDAP_BASE_DN AGENTOBS_LDAP_BIND_DN AGENTOBS_LDAP_BIND_PASSWORD
AGENTOBS_EVAL_ENABLED AGENTOBS_EVAL_BATCH AGENTOBS_EVAL_LOOKBACK_MIN AGENTOBS_EVAL_MAX_PER_DAY
AGENTOBS_JUDGE_BASE_URL AGENTOBS_JUDGE_MODEL AGENTOBS_JUDGE_API_KEY AGENTOBS_JUDGE_MOCK
AGENTOBS_AI_ENABLED AGENTOBS_AI_BASE_URL AGENTOBS_AI_MODEL AGENTOBS_AI_KEY
AGENTOBS_AI_SESSION AGENTOBS_AI_POLICY
```

## 四、部署形态与角色的关系

```
                    ┌──────────────┐
   OTLP ──────────► │ ingest       │ ❌ 未实现（需要 Kafka）
                    └──────┬───────┘
                           │ kafka ❌
                    ┌──────▼───────┐
                    │ writer       │ ⚠️ 无独立逻辑
                    └──────┬───────┘
                           │
                    ┌──────▼───────┐
   UI/REST ◄────────│ query        │ ✅
                    └──────────────┘
```

当前唯一完整形态是 `all`（三者合一）。

## 五、未实现的部分（要做到"内网 K8s 拆分部署"需要补的）

| 缺口 | 影响 | 工作量 |
| --- | --- | --- |
| Kafka 总线（produce/consume） | compose `prod` profile、Helm 多副本全部不可用 | 2–3 天 |
| `role=ingest` 无状态写入 | 无法把接入层独立扩容 | 含在上面 |
| `role=writer` 独立落库 | 无法把写入层独立扩容 | 含在上面 |
| Helm 多角色模板 | 现在只有单 Deployment | 0.5 天 |
| CH 集群版 schema 校验 | `schema.sql` 用 ON CLUSTER，未在真实集群验证 | 0.5 天 |

## 六、推荐落地路径（内网 K8s）

**阶段 1（可用，1 天内）**
- 单 Deployment（`role=all`）+ CH StatefulSet
- 副本数 1，PVC 挂 `/data`（SQLite 模式）或直连 CH
- Service + Ingress 暴露 8686；OTLP 暴露 4318（HTTP）与 4317（gRPC）

**阶段 2（拆分，2–3 天）**
- 实现 Kafka 总线 + ingest/writer 角色
- Helm 拆成 3 个 Deployment + HPA（模板已存在，缺代码支持）

**阶段 3（多租户/高可用）**
- CH 集群（ReplicatedMergeTree）+ 多 query 副本
- LDAP 接入 + 角色映射

## 七、内存与容量

| 项 | 建议 | 说明 |
| --- | --- | --- |
| `GOMEMLIMIT` | `min(宿主机内存 × 0.35, 2GiB)` | 2C/3.5GB 机器用 900MiB |
| SQLite `cache_kib` | 小机 65536（64MB） | writer 独享，readers 各取 1/8 |
| SQLite `read_conns` | 小机 4 | 每个 reader 各持一份页缓存，**会相乘** |
| 容器 `mem_limit` | agentobs 1g / clickhouse 2g | 防止单容器拖垮宿主机 |
| 构建期 | `GOGC=40 GOMEMLIMIT=1200MiB go build -p 2` | 编译峰值约 1.5GB |

> 实测教训：在 2C/3.5GB 机器上，`GOMEMLIMIT=1200MiB` 的服务 + 8 个 SQLite
> reader（128MB 缓存）+ docker build 同时进行会把宿主机 OOM（连 agent 进程都被杀）。

## 八、运维要点

1. **备份**：`scripts/backup.sh`（SQLite `.backup` + gzip + 源码 tar，保留 3 天）；CH 用 `BACKUP TABLE` 或磁盘快照
2. **内存**：单机建议 `GOMEMLIMIT=1200MiB GOGC=60`（2C3.5G 实测稳定）
3. **CH 升级**：`CREATE TABLE IF NOT EXISTS` 不会加列，schema 文件末尾有幂等 `ALTER TABLE ... ADD COLUMN IF NOT EXISTS` 段，升级时执行一次
4. **保留期**：`retention.metadata_days`（默认 30）与 `content_days`（默认 7）由每小时 `Prune` 执行
5. **健康检查**：K8s 用 `/healthz`（liveness）+ `/readyz`（readiness）
6. **首次启动**：自动 seed 4 条默认告警规则；空库时概览页显示引导卡（可一键发送测试链路）
