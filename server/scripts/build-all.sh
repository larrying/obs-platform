#!/usr/bin/env bash
# Cross-compile static binaries for the platforms we ship to internal hosts.
set -euo pipefail
cd "$(dirname "$0")/.."
VERSION="${VERSION:-$(git describe --tags --always --dirty 2>/dev/null || echo dev)}"
mkdir -p dist
for target in linux/amd64 linux/arm64 darwin/amd64 darwin/arm64; do
  os=${target%/*}; arch=${target#*/}
  echo "▸ ${os}/${arch}"
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath \
    -ldflags "-s -w -X main.version=$VERSION" \
    -o "dist/agentobs_${VERSION}_${os}_${arch}" ./cmd/agentobs
  CGO_ENABLED=0 GOOS=$os GOARCH=$arch go build -trimpath \
    -ldflags "-s -w -X main.version=$VERSION" \
    -o "dist/sim_${VERSION}_${os}_${arch}" ./cmd/sim
done
(cd dist && sha256sum * > SHA256SUMS)
echo "artifacts in dist/"
