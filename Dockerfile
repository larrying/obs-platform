# 单镜像：前端产物（server/web/ui，已由 `npm run build` 生成）通过 go:embed 打进二进制。
# 这样构建只需要 Go 基础镜像，内网离线也能 build（不需要 node 镜像 / npm registry）。
#
# 构建前先跑：  ./scripts/docker-build.sh           # 会自动先构建前端再 docker build
# 手工构建：    npx vite build && docker build -t obs-platform:latest .
ARG GO_IMAGE=golang:1.27-alpine
FROM ${GO_IMAGE} AS build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download
COPY server ./server
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags="-s -w" -o /out/obs ./server/cmd/obs

FROM alpine:3.20
RUN apk add --no-cache ca-certificates tzdata curl && adduser -D -u 10001 obs
WORKDIR /app
COPY --from=build /out/obs /app/obs
RUN mkdir -p /data && chown -R obs:obs /app /data
USER obs
ENV TZ=Asia/Shanghai \
    OBS_HTTP_ADDR=:18700 \
    OBS_OTLP_ADDR=:14320 \
    OBS_GRPC_ADDR=:14321 \
    OBS_SQLITE_PATH=/data/obs.db \
    OBS_INGEST_SPOOL_DIR=/data/spool
EXPOSE 18700 14320 14321
HEALTHCHECK --interval=15s --timeout=3s --start-period=20s --retries=5 \
  CMD curl -fsS http://127.0.0.1:18700/healthz || exit 1
ENTRYPOINT ["/app/obs"]
