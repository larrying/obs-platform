# 链路搜索：与 Langfuse / SigNoz 的源码级对比与吸收

对象：`/traces`（顺带 `/traces?filter=kind:llm` 的 LLM 视图 —— 同一个实现）。
两边结论都来自源码，不是凭印象。

## 一、上游怎么做的

### Langfuse（`main@e812de0`）

| 能力 | 源码位置 | 关键设计 |
|---|---|---|
| 搜索框 | `features/search-bar/components/TableSearchBar.tsx` | 表格上方一条搜索条（`EventsSearchBarRow`），查询串与 scope 都存在 URL 上 |
| 搜索范围 | `features/search-bar/hooks/useFullTextSearch.ts:27-58` | URL 参数 `search` + `searchType`（数组，取值为 `id / content / input / output`），可多选范围 |
| 结构化筛选 | `features/traces/TracesTable.tsx:213-215`（`getTraceFilterConfig`）、`features/filters/config/traces-config.ts` | 字段注册表驱动：字符串/数值/时间/枚举，各有操作符；筛选在左侧 filter sidebar，可保存视图 |
| 表格 | `features/traces/TracesTable.tsx` | 列可见性、行高 compact、行点击开 peek 抽屉 |
| 提交语义 | `features/search-bar/lib/commit.ts` | 搜索/筛选改动后显式提交（不是每个字符都发请求） |

要点：**全文搜索是「范围可选的」**（默认只搜 id，可加 content/input/output）；筛选是结构化的，不是手写表达式。

### SigNoz（`main@7e9a1f4`）

| 能力 | 源码位置 | 关键设计 |
|---|---|---|
| 查询构建器 | `container/TracesExplorer/QuerySection/index.tsx` → `components/QueryBuilderV2/QueryBuilderV2.tsx` | Traces 页只用 where 子句（`showOnlyWhereClause`），key 与 value 都有下拉补全 |
| 字段配置 | `components/QueryBuilderV2/queryBuilderFields.utils.ts`、`queryBuilderFields.types.ts` | 字段的 hidden/disabled/pinned 由规则决定，属性类型决定操作符 |
| 操作符 | `components/ListFilter/dsl/dslGrammar.ts:81` 起（CONTAINS / NOT CONTAINS / EXISTS / IN / REGEXP…）、`lib/newQueryBuilder/getOperatorsBySourceAndPanelType.ts` | DSL 语法 + 结构化 UI 双向；`*` 通配等价 CONTAINS |
| 快捷筛选 | `container/TracesExplorer/QuickFilters/*` | 常用条件一键开关（点亮即加条件） |
| 自动补全 | `hooks/queryBuilder/*` + `QueryBuilderSearchV2` | key 与 value 来自后端字段接口，输入即过滤 |

要点：**键值都有补全、常用条件可一键开关**；表达式与 UI 是同一份查询状态。

## 二、我们改之前缺什么

| 差距 | 影响 |
|---|---|
| 全文搜索只搜 `lower(name)`（`store/sqlite/sqlite.go` 的 `f.Text` 分支） | 搜「退款」永远是 0 条 —— 用户以为是搜索坏了。Langfuse 的 content 范围是能搜输入/输出的 |
| 没有键补全 | 用户得记住 `duration:>2000`、`@db.system:` 这些字段名 |
| 没有取值补全（输入框里，只有 chips 弹窗里有） | 服务名/模型名只能手打 |
| 没有快捷筛选 | 「只看错误」「慢请求」要手写三个表达式 |
| 表达式与快捷入口不联动 | 点筛选面板的值会写 chips，但输入框里手写的条件不会出现在 chips |

## 三、这轮吸收进来的（已上线）

1. **全文搜索覆盖输入/输出**（对齐 Langfuse `searchType: content`）
   `server/internal/store/sqlite/sqlite.go` 的 traces 文本条件由
   `lower(name) LIKE ?` 改为
   `lower(name) LIKE ? OR lower(service) LIKE ? OR EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = traces.trace_id AND (lower(s.input_preview) LIKE ? OR lower(s.output_preview) LIKE ?))`；
   `expr.go` 的 `text` 分支同步改。实测：`退款` → 命中 4 条（以前 0）、`卡丢了` → 4 条。
   代价：带 `EXISTS` 的全文查询是 O(窗口内链路数)，6h/2h 窗口实测 1.8s 内；后续可加 `spans(trace_id)` 之外的预览索引。

2. **输入即补全（字段 + 取值）**（对齐 SigNoz QueryBuilder 的 key/value 建议）
   `src/components/traces/TraceQueryBar.tsx`：
   - 字段提示表 `FIELD_HINTS`（service/status/name/model/agent/app/session/kind/tool/duration/cost/tokens/@db.system/@peer.service/@http.status_code）
   - 取值来自当前结果集（服务/系统/Agent/应用/状态/模型/工具），输入 `service:pa` 即列出
   - ↑↓ 选择、Tab 补全、Esc 关闭；**Enter 永远是「运行查询」**（不让 Enter 先补全 —— 用户按习惯回车却只补半截条件会以为没反应）
   - 落点：`data-testid="traces-suggest"` / `traces-suggest-item`

3. **快捷筛选（开关式）**（对齐 SigNoz QuickFilters）
   `只看错误 status:error`、`慢于 1s duration:>1000`、`LLM 调用 kind:llm`、`有工具调用 tool:*`、`有外部调用 @peer.service:*`。
   点一次加条件并立即查询，再点移除；条件写进 URL `?filter=`，与输入框、chips 同一份真源。
   修掉一个自己引入的缺陷：快捷筛选原先基于「上次提交的 filter」，会把用户没提交的半句输入静默丢掉 → 改为基于输入框当前文本。

4. **提示与可发现性**
   输入框 placeholder 写成 `service:api-gateway status:error duration:>2000`；
   快捷行右侧写明「全文搜索直接输入关键词（例如 退款），会搜链路名与输入/输出」。

## 四、证据

| 断言 | 结果 |
|---|---|
| `ui-apm-traces` 新增 6 条（字段补全 / 取值补全 / 全文搜索=接口 / 快捷开关加 / 快捷开关减） | 25 → **31/31 passed** |
| `ui-llm`（LLM 视图同一实现） | 19/19 |
| `ui-ux-audit` / `ui-nav` / `ui-annotations` | 113/113、27/27、5/5 |
| 手工验证 | `退款` 命中 2 条（改前 0）；`service:pa` 弹出 `pay-agent / pay-gateway`；点「只看错误」→ URL `filter=status:error`、4 行、按钮 `aria-pressed=true`；再点 → 条件移除 |

## 五、还没做的（与上游的剩余差距）

1. **多选搜索范围**（Langfuse 的 `searchType: ["id","content"]`）：我们目前是一个输入框 + `*` 通配，没有范围开关。想做的话在输入框左侧加 4 个范围 chip。
2. **结构化筛选侧栏**（Langfuse filter sidebar / SigNoz QB 的字段行）：我们的 chips 只支持等值，比较符必须写表达式。下一步可把 chips 升级成 `field op value` 三件套。
3. **保存视图**：产品决策不做，这里不讨论。
4. **全文搜索的性能**：现在每次都要扫窗口内 traces + EXISTS spans；10 万 span 的窗口需要 1–2s。若要更快，可加 `spans(trace_id, input_preview)` 的 FTS5 虚拟表。
