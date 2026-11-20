#!/usr/bin/env bash
# 构建 obs-platform 镜像：先构建前端（go:embed 需要），再 docker build。
# 内网没 node 镜像也没关系：前端在本机构建，镜像只需要 Go 基础镜像。
set -euo pipefail
cd "$(dirname "$0")/.."
SHA=$(git rev-parse --short HEAD 2>/dev/null || echo dev)
STAMP="${SHA}-$(date +%m-%d\ %H:%M)"
printf '%s' "$STAMP" > server/web/ui/build.txt
echo "[1/3] 构建前端 …"
npx vite build >/dev/null
echo "[2/3] 构建镜像 …"
GO_IMAGE=${GO_IMAGE:-golang:1.27-alpine}
docker build --build-arg GO_IMAGE="$GO_IMAGE" -t "${IMAGE:-obs-platform:${SHA}}" -t "${IMAGE_LATEST:-obs-platform:latest}" .
echo "[3/3] 完成：${IMAGE_LATEST:-obs-platform:latest}（build $STAMP）"
