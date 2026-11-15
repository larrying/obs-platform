SHELL := /bin/bash
VERSION ?= $(shell git describe --tags --always --dirty 2>/dev/null || echo dev)
GO ?= go
LDFLAGS := -s -w -X main.version=$(VERSION)
BIN := bin

.PHONY: help build build-all run demo seed test bench e2e vet clean vendor docker helm-lint offline fmt

help:
	@echo "make build     编译单二进制（agentobs）"
	@echo "make run       本地起服务（SQLite + 内存总线，端口 8686/4318）"
	@echo "make demo      起服务并灌 3 小时演示流量"
	@echo "make seed      仅灌数据"
	@echo "make test      单元测试"
	@echo "make bench     基准测试（ingest/查询）"
	@echo "make docker    构建镜像"
	@echo "make vendor    生成 vendor/ 供内网离线构建"
	@echo "make offline   使用 vendor 目录离线编译"
	@echo "make helm-lint 校验 Helm chart"

build:
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(BIN)/agentobs ./cmd/agentobs
	CGO_ENABLED=0 $(GO) build -trimpath -ldflags "$(LDFLAGS)" -o $(BIN)/sim ./cmd/sim

build-all:
	./scripts/build-all.sh

run: build
	GOMEMLIMIT=1200MiB GOGC=60 ./scripts/serve.sh

demo: build
	./scripts/demo.sh

seed: build
	./$(BIN)/sim -url http://localhost:8686 -rate 10 -duration 1s -backfill 3h

test:
	$(GO) test ./... -count=1

e2e: build
	./scripts/e2e.sh

bench:
	$(GO) test ./internal/... -run '^$$' -bench . -benchmem -count=1

vet:
	$(GO) vet ./...

fmt:
	$(GO) fmt ./...

vendor:
	$(GO) mod tidy
	$(GO) mod vendor

offline:
	CGO_ENABLED=0 $(GO) build -mod=vendor -trimpath -ldflags "$(LDFLAGS)" -o $(BIN)/agentobs ./cmd/agentobs
	CGO_ENABLED=0 $(GO) build -mod=vendor -trimpath -ldflags "$(LDFLAGS)" -o $(BIN)/sim ./cmd/sim

docker:
	docker build --build-arg VERSION=$(VERSION) -t agentobs:$(VERSION) -t agentobs:latest .

helm-lint:
	helm lint deploy/helm/agentobs

clean:
	rm -rf $(BIN) data
