# 并行轮 3：标注队列 E2E + 对比度量化 + 窄屏横滚可发现性

## A · 标注队列完整交互（新套件 `scripts/test/ui-annotations-flow.mjs`，30 断言）
覆盖：API 入队（幂等）→ 队列出现 → 点「通过」→ human 评分回写（`source=human / evaluator=human_review /
score=1 / label=pass / run_id=annotation:<id>`）→ 行离开待复核 + 进度计数 → 「已通过」筛选与按钮禁用 →
第二条「判失败」+ 备注回读（进 reasoning）→ 备注清空 → 「已判失败」筛选 → 「下一条」FIFO 领取 + 锁 +
队首一致 → 全程无 console error。
结果：**30/30**（`--fresh` 后复跑仍 30/30，脚本自造数据、幂等）。

## B · 深色/浅色对比度量化（新套件 `scripts/test/ui-contrast.mjs`）
9 个 AI 页面 × 浅/深色 × 16 类选择器，WCAG 比值（正文 4.5 / 次要 3.0，sRGB→linear，半透明背景叠 `--page`）。
首跑检出 **3 条 FAIL**，全是徽标白字：
| 页面 | 模式 | 选择器 | 比值 |
|---|---|---|---|
| /llm/apps | dark | `.pill`（100% 绿底）| 2.02 |
| /llm/apps | light | `.pill` | 2.24 |
| /sessions | dark | `.pill`（异常红底）| 2.99 |
修复：新增 `--ok-pill` / `--bad-pill`（浅 `#17803f` / 深 `#14703a`、`#c62828`），只给 `.pill.ok/.bad` 用；
`--ok/--bad` 保持原值不影响图表。复跑：**158/158 PASS**（浅 79、深 79，0 FAIL）。

## C · 窄屏横向滚动可发现性（CSS）
- `.tbl-wrap`：`scrollbar-gutter: stable` + `scrollbar-width: thin` + `scrollbar-color: var(--line-2) transparent`
  + WebKit 10px 滚动条（thumb hover 提亮），解决「macOS overlay 滚动条不悬停不显示 → 用户以为列丢了」。
- ≤1180：`.tbl-wrap` 底部 2px 留白，最后一行不被滚动条压住。
- 主会话补一条：固定列宽表（`table-layout:fixed` 的 colgroup 表）在 ≤1180 不再吃 720px 下限，
  改为 `min-width:100%` —— Prompt 表在 1100px 下动作列完整可见、不需要横向滚动。

## 验收
| 项 | 结果 |
|---|---|
| ui-annotations-flow（新） | 30/30 |
| ui-contrast（新） | 158/158 PASS（0 FAIL）|
| ui-ai-sweep / ui-eval-loop / ui-batch-labels-pg / ui-nav / ui-time | 33/33 · 15/15 · 14/14 · 25/25 · 16/16 |
| api-ui-consumer / gt-check / ai-accuracy / api-contract | 91/91 · 50/50 · 12/12 · 71/84 |
| go test / tsc | 全绿 / 0 error |

## 遗留
1. 1100px 下 Prompt 表表头被截断（`label 指`/`commit messag`），列全可见但表头文字不完整；
2. ui-contrast 每次跳 130 条「选择器不存在」（页面无表格/抽屉），后续可按页面声明采样集减少噪声；
3. 深色对比度只覆盖 16 类选择器，图表内部（ECharts 轴标签）未量化。
