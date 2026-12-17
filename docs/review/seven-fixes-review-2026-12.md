# 七项问题修复与三轮 review（2026-12-17）

来源：内部测试环境接入 Dify→Phoenix 真实 trace 后，用户贴图反馈 7 个问题。

## 问题与修复

1. **瀑布里四个 CHAIN + 一个 LLM、服务和应用同名**
   - Langfuse 源码级行为：trace tree/span 主标签是 `observation.name`（span 名称），observation type 是独立的小徽标；不拿 service/app 文本占据 span 名称的位置。Dify 的 workflow/节点层级会产出多级 CHAIN，LLM 调用单独为 LLM，这是 Dify 遥测结构本身。
   - 本地展示根因：`.wf-text`（span 名）可收缩，而 `.wf-svc` 服务名与 `.wf-dur` 在旧布局里抢走宽度，导致截图里名字列被 UUID 服务名占满、看起来每行都一样。修复为名称列内按「KIND → 名称优先省略 → 服务名次要 → 耗时永不收缩」布局；服务不再盖住名称。
   - 服务与应用同值原因：Dify Phoenix resource 只有 `service.name` / `openinference.project.name`，没有 `ml_app` 独立应用维度；`appName()` 在缺 `ml_app` 时回退 service。`agent` 则来自 metadata 的 `app_name`（节点 span 不写 `app_name`）。
2. **error 判定标准**
   - 后端 `buildSpan` 统一判定并落 `status=error`：OTLP status code = ERROR；`error.type` 属性；exception event；Dify metadata `level=ERROR`（即使 OTel span status 为 OK）；Langfuse `observation.level=ERROR`。
   - 只有明确 error 才显示红 Pill；没有 status 数据的 span 显示中性 `unset`，不再误标为 `ok`。trace 页概览/详情使用后端原始状态。
3. **鼠标处耗时被遮挡**
   - 修复瀑布名称列 flex 布局，耗时移出可收缩文本区；桌面名称列 420px。
   - 新增 `--wf-name-w` 变量，≤1180px 收窄为 300px，使轨道和刻度尺有足够宽度；1100px 下 `0/10000/20000/30000` 刻度不再重叠，耗时完整显示（`/tmp/pw-mcp/r2-1100-light2.png`）。
4. **中文展示为 `\uXXXX`**
   - 新增 `src/lib/displayText.ts`：只读展示解码 `\uXXXX`、代理对、`\u{}`、常见转义及嵌套 JSON 字符串，深度限制 6，不碰 URL/路径。
   - `IOPreview`、`JsonTree` 接入；同时补齐列表/预览 surface：`TraceTableView` 输入输出列、`TracePeek.IOBlock`、`session` 轮次问答、`quality` 最近链路、`llmonboarding` 输入输出预览。
5. **角色标签与中文展示**
   - `IOPreview` `ROLE_LABEL` 补齐中文：用户、助手、系统、开发者、工具。
   - 后端 `messagesPreview` 两处把角色误写成 `"namespace"`（重命名遗留）已改回 `"system"`，并加单测 `TestMessagesPreviewSystemRole`。验证截图 `/tmp/pw-mcp/r2-1100-io.png` 显示「系统」「用户」与解码后的中文。
6. **没有命名空间的 trace，顶栏显示异常**
   - 默认命名空间固定登记为 `默认命名空间`（id 稳定派生）；`GET /api/v1/namespaces` 空库也至少返回这一项；顶栏加载中不闪空选项。
   - 旧库兼容迁移：控制面 `MigrateNamespaceReferences`，分析面 `MigrateNamespaceAliases` 改写 spans/traces/eval_scores/metrics_1m/trace_1m 中的旧兜底名/旧 id/空串；启动时幂等合并到新默认命名空间。新增迁移单测与 E2E 验证（旧数据 20 条迁移后在默认命名空间可见，旧值 0 条）。
7. **API 与所有地方残留旧术语**
   - 清理 OpenAPI 中的旧命名空间参数与 `by_system` 响应字段，spec/内嵌副本同步；`python` 遍历 spec 无旧 key。
   - 清理前端、后端注释/文案、文档、测试断言；保留的“系统”仅为内部/日志系统、设计系统、system prompt、角色「系统」、`db.system` 等合理语义。
   - 真功能缺口：`packages/data/client.ts` 的 `scopeParams()` 仍读 `obs:system` 下发 `system=`，导致 `apiFetch` 调用带不上当前命名空间；已改为 `obs:namespace`→`namespace`。`packages/data/schemas/traces.ts` 同步 `namespace` 并补 `agent_id/agent_type`；`query-client.ts` 改 `namespaces`。
   - 附带修复：同一 trace 页面切 trace id 时旧选中 span 残留（`picked` ref 按 id 记录并重置选择）。

## 三轮 review loop

### Loop 1：实现与正确性
- `go test ./server/...` 全绿；`npx tsc --noEmit` 0。
- 迁移单测 + 临时实例旧库 E2E 通过。
- `ui-namespace 11/11`、`ui-apm-traces 33/33`、`ui-entity 12/12`、`edge-check 13/13`。
- 用真实 OTLP 灌入含 system 角色/Unicode/中文 span 名的 trace，截图验证 I/O、属性、状态、无 console error。

### Loop 2：视觉与边界
- 1440/1100、浅色/深色截图巡检；发现 1100px 刻度尺重叠与轨道过窄 → 增加响应式名称列变量并复测。
- 1100px 浅色/深色 I/O 截图确认中文、角色标签、耗时、服务列均正常；`browser_console_messages error` 为 0。
- 发现并修复预览列表 Unicode 残留与 `apiFetch` 命名空间作用域缺口。
- 重跑相关 UI 套件全部通过。

### Loop 3：全量回归与收口
- `./scripts/run-all.sh --fresh`：**失败套件数 0**（包含 ui-nav、ui-apm-traces、ui-logs、ui-theme、ui-namespace、ui-contrast、namespace-check、env-check、ui-env 等）。
- 独立 API/数据校验：`api-ui-consumer 91/91`、`api-contract 88/106`（其余为占位 id 的预期 400/404）、`gt-check 50/50`、`ai-accuracy 12/12`、`ui-ai-sweep 33/33`。
- 最终重新 `fresh_reset`，测试数据回到确定性演示集，主实例 `:18700` 健康。
- 详情截图归档：`/tmp/pw-mcp/r2-1100-light2.png`、`/tmp/pw-mcp/r2-1100-dark2.png`、`/tmp/pw-mcp/r2-1100-io.png`、`/tmp/pw-mcp/r2-unicode-*.png`。

## 风险与说明
- 旧默认命名空间迁移在启动时执行，针对历史 SQLite 数据；若生产库很大，后续可加一次性 marker 避免每次启动扫描。
- `api-contract` 的 18 条未过均为占位 id 的预期失败，不是新回归。
- Langfuse 源码参考基于本仓已有对标分析与公开仓结构；本地 sparse checkout 不包含 web 完整源码，未拉取远端。
