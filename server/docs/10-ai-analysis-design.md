# AI 排障分析设计（P0）

目标：给定「问题 / 告警 / 慢链路 / 服务」，用 LLM 产出**带证据的结案报告**，
而不是聊天。所有数字来自后端确定性计算，LLM 只做假设、解释、给下一步。

## 1. 数据流

```
target(problem|alert|trace|service)
  → ContextPack（确定性构建，字段上限/截断，带 evidence id）
  → LLM（OpenAI 兼容；现在 OpenCode Go，以后内网自建）
  → Verdict(JSON，schema 校验，引用必须可解析)
  → 持久化 ai_investigations + UI 渲染
```

## 2. ContextPack（≤ 32KB）

| 区块 | 字段 | 说明 |
| --- | --- | --- |
| target | kind/id/title/severity/status/first_ms/last_ms | 分析对象 |
| symptom | metric, current, baseline, delta_pct, window | 症状与基线偏离 |
| impact | [{type,name,error_rate,p95_ms,requests,share,is_root}] | 影响实体（份额=出现在多少失败链路中） |
| errors | [{type,message,count,first_ms,last_ms,service,tool,sample_trace_id,sample_span_id}] | 错误族（L2 含 message 原文） |
| exceptions | [{type,message,service,tool,model,attrs,stack}] | 异常聚类 + 失败 span 属性/堆栈 |
| slow_spans | [{trace_id,span_id,name,service,self_ms,share}] | self-time 热点 |
| dependency | {services:[...], edges:[{from,to,kind,count,error_rate}]} | 服务图切片（一跳） |
| related | {problems:[...], alerts:[...]} | 同窗口相关问题/告警 |
| samples | [{trace_id,summary,spans:[{name,kind,service,tool,model,status,duration_ms,error_type,input_preview,output_preview}]}] | 最多 3 条链路，L2 含原文（截断 2000 字） |
| meta | data_policy, sample_limit, generated_ms | 供模型了解数据边界 |

每条事实带 `ref`（如 `trace:abc123`、`span:abc:def`、`query:status:error`），
模型输出必须引用这些 ref。

## 3. Verdict JSON（强制 schema）

```json
{
  "verdict": "root_cause | contributing | inconclusive",
  "confidence": 0.0,
  "headline": "一句话结论（≤60 字）",
  "root_cause": {"entity_type": "service|tool|model|error|config", "entity": "query_order",
                 "mechanism": "...", "evidence_refs": ["trace:...", "query:..."]},
  "impact": "影响面描述",
  "hypotheses": [{"statement": "...", "status": "supported|refuted|unknown",
                  "evidence_refs": [...], "next_check": "..."}],
  "next_actions": [{"kind": "inspect|query|fix|rollback|mute", "label": "...",
                    "target": "trace:... 或 查询语句", "expected_effect": "..."}],
  "unknowns": ["缺少部署变更记录，无法判断是否为发布引入"],
  "citations": [{"ref": "...", "label": "样例链路 4.2s"}]
}
```

校验（失败即拒绝，不展示）：verdict 枚举合法；confidence ∈ [0,1]；每个 evidence_ref
能在 Pack 里找到；headline ≤ 120 字；至少 1 条 hypothesis。

## 4. 配置

```yaml
ai:
  enabled: true
  provider: openai_compatible
  base_url: https://opencode.ai/zen/go/v1
  model: deepseek-v4-pro
  api_key_env: AGENTOBS_AI_KEY      # 只从环境变量读
  session_id: agentobs-ai           # OpenCode Go 需要 x-opencode-session
  data_policy: L2                   # L0 聚合 | L1 +错误文本 | L2 +prompt/工具入参出参
  sample_traces: 3
  timeout: 90s
  max_output_tokens: 2000
  auto_investigate: false           # 先人工触发
  allow_actions: false              # 只建议，不执行
```

## 5. UI

- 问题详情页 / 告警抽屉顶部新增「AI 分析」按钮（手动触发）
- 面板结构：结论卡（verdict + headline + confidence）→ 根因（实体 + 机制 + 证据 chips）
  → 假设列表（supported/refuted/unknown）→ 下一步建议（每条可一键跳到对应视图）
  → unknowns（明确列出缺什么数据）→ 页脚（model / tokens / 耗时 / 数据档位）
- 证据 chip 点击：trace/span 跳到链路详情对应 span；query 跳到筛选后的链路页
- 失败降级：模型不可用 → 显示错误 + 保留确定性根因区块

## 6. 评测（P4 前先埋点）

每次分析落库：input_hash / model / tokens_in/out / latency_ms / verdict / 引用的 ref 数。
金标准：模拟器注入已知故障（工具 503 / 模型超时 / 成本暴涨），检查 precision@1 与引用有效性。

## P2 落地：右侧常驻 Copilot 面板

**形态**（对齐 Datadog Bits Chat / Dynatrace Davis CoPilot 的"外置面板 + 页面内入口"双轨）
- 顶栏 `Ask ⌘J` 按钮，右侧 396px 常驻面板，可收起；打开时页面内容右移，不遮挡
- 上下文条自动携带：当前页面 / 实体 id / 筛选 / 时间窗 / 环境（chip 形式，随导航刷新）
- 会话仅存在内存（暂无登录，不做服务端历史）
- 面板内可直接执行只读查询（6 个工具），步骤可折叠查看

**接口**
`GET /api/v1/ai/chat?payload={q,route,filter,from_ms,to_ms,kind,id,history}`
- SSE：`start` → `step_start`/`step_end` → `answer`（{answer, refs, followups, meta}）→ `done`
- 有实体（problem/alert/trace）时用该实体的 ContextPack；否则用当前页面的窗口聚合包（`aiPackPage`）
- 输出为 JSON `{answer, refs, followups}`；refs 只保留包内真实存在的引用，UI 渲染成可点 chip
- 每次问答仍落 `ai_investigations`（kind=chat）供审计

**入口整合**
- 问题详情：`AI 分析 ▾`（快速/深度/深挖/独立页）+ `问 Copilot` + `更多 ▾`（拓扑/告警/复制链接）
  —— 头部按钮从 8 个收敛到 5 个
- 告警抽屉、链路详情同样加了「问 Copilot」
- 面板里点证据 chip 直接跳转到对应链路/span/查询

**实测**：概览页问"成功率怎么样" → 5.3s 返回结构化回答 + 6 个证据 chip + 3 条追问建议；
问题详情页问"根因是什么" → 上下文 chip 自动带上 `error_rate:all`，回答覆盖根因/影响/注意项。
**回归**：UI smoke 19/19。
