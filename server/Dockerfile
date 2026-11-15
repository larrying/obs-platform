# Multi-stage build; final image is distroless/static so the binary can run in
# locked-down internal clusters (no shell, no package manager).
ARG GO_IMAGE=golang
ARG GO_VERSION=1.27-alpine
# Runtime base. Default is distroless (no shell); internal clusters that cannot
# reach gcr.io can point this at a mirror, e.g.
#   --build-arg RUNTIME_IMAGE=docker.1panel.live/library/alpine:3.20
ARG RUNTIME_IMAGE=gcr.io/distroless/static-debian12:nonroot

FROM ${GO_IMAGE}:${GO_VERSION} AS build
WORKDIR /src
ENV CGO_ENABLED=0 GOOS=linux
# Module proxy is a build arg: internal networks usually cannot reach
# proxy.golang.org, and a Chinese mirror keeps the build reproducible.
ARG GOPROXY=https://goproxy.cn,direct
ENV GOPROXY=${GOPROXY} GONOSUMDB=* GONOSUMCHECK=1 GOFLAGS=-mod=mod
# Cap compiler memory: a parallel build of this project peaks ~1.5GB, which is
# enough to OOM a 2-core/3.5GB host that also runs the server.
ARG BUILD_GOMEMLIMIT=1200MiB
ENV GOGC=40 GOMEMLIMIT=${BUILD_GOMEMLIMIT}
# Cache modules first.
COPY go.mod go.sum ./
RUN go mod download
COPY . .
ARG VERSION=dev
RUN go build -p 2 -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/agentobs ./cmd/agentobs && \
    go build -p 2 -trimpath -ldflags "-s -w -X main.version=${VERSION}" -o /out/sim ./cmd/sim && \
    mkdir -p /out/data && chown -R 65532:65532 /out/data

FROM ${RUNTIME_IMAGE}
COPY --from=build /out/agentobs /agentobs
COPY --from=build /out/sim /sim
# 65532 is distroless' "nonroot"; using the numeric uid keeps the same
# non-root guarantee on other bases (alpine, busybox) where the name is absent.
COPY --from=build --chown=65532:65532 /out/data /data
WORKDIR /data
USER 65532:65532
EXPOSE 8686 4318 4317
ENTRYPOINT ["/agentobs"]
