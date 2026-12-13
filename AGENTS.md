# AGENTS.md（AI/自动化代理必读）

**开始改代码前必须先读 `CONTRIBUTING.md`**（目录边界 / 提交规范 / 测试要求 / Review Loop）。
本文件只列会直接导致提交被拒绝的红线。

## 红线

1. 仓库根目录、`docs/` 根目录禁止新增图片、日志、临时文件：
   `*.png|jpg|jpeg|webp|log|tmp`、`tsconfig.tsbuildinfo`、临时数据库。截图输出到 `/tmp`。
2. 前端只改 `src/` / `packages/`；后端只改 `server/`；不要动生成物（`server/web/ui/assets`、`bin/`）。
3. 不提交密钥；不在代码/文档里写死密码。
4. 新增 Store 方法必须同时实现 SQLite + Doris；Doris 侧禁止留下 `errNotImplemented`。
5. 改完必跑（按改动范围）：
   ```bash
   export PATH=$PATH:/home/admin/.local/go/bin
   GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=700MiB GOGC=40 go build ./...
   GOFLAGS=-p=1 GOMAXPROCS=2 GOMEMLIMIT=700MiB GOGC=40 go test ./server/...
   npx tsc --noEmit
   ```
6. 修复 bug 先写复现断言，再改代码；禁止放宽断言变绿。
7. 大块工作先看 `docs/README.md` 找现有方案，避免重复造轮子。

## 提交前自检

- `git status` 没有临时产物；
- 提交信息 `<type>(<scope>): <summary>`；
- 行为变更在正文写「发现 / 修复 / 证据 / 风险」。
