# legacy（归档，勿用）

- `deploy/`：旧项目的 compose / helm 模板。**当前唯一部署入口是仓库根目录的** `Dockerfile` + `docker-compose.yml` / `docker-compose.sqlite.yml`（见 `docs/deploy.md`）。
- `scripts/`：旧项目的运维脚本（backup / build-all / demo / diag / check-perspectives）。现用脚本在仓库根 `scripts/`（见 `scripts/README.md`）。

保留只为查历史，不要据此部署或排障。
