# Obs Platform

单仓可观测平台：链路 / 日志 / 指标 / 基础设施 / AI 可观测。

## 快速开始

```bash
# 开发/演示：SQLite，零外部依赖
cp .env.example .env
./scripts/docker-build.sh     # 先构建前端并打进镜像
# 默认无鉴权，只适合内网/网关后
docker compose up -d
# 打开 http://localhost:18700

# 生产：Doris（集群已存在）
vi .env            # 填 OBS_DORIS_DSN
docker compose -f docker-compose.doris.yml up -d
```

本地编译：

```bash
export PATH=$PATH:/home/admin/.local/go/bin
./scripts/rebuild.sh
```

## 目录

| 目录 | 说明 |
|---|---|
| `src/` + `packages/` | 前端 SPA 与共享包 |
| `server/` | Go 后端（单二进制） |
| `api/openapi.yaml` | OpenAPI 3.1 真源 |
| `scripts/` | 开发/测试/演示脚本 |
| `docs/` | 文档（入口 `docs/README.md`） |

开发规范见 `AGENTS.md`（AI/自动化代理必读）。

> 内网测试部署请先看 `docs/ops/deploy.md` 的「内部测试上线清单」：演示数据、保留期、备份恢复和无鉴权边界都在那里。
