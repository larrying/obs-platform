# 并行轮 2：深色全量巡检 + Prompt 列宽 + 评分分析窄屏

三条 worker 车道并行；主会话负责构建、真机截图、回归与合并。

## A · Prompt 版本表列宽（quality.tsx）
- 最终 widths：name 15% / version 6% / labels 11% / label_evidence 10% / commit 18% / tags 11%（合计 71%），
  动作列 29%（≈325px）。
- 动作区改为可换行容器（`flex:1 1 auto; minWidth:0; flexWrap:wrap`）：列宽不足时整块换行、仍右对齐，
  不再和「归属」下拉重叠。
- 1440 实测：production 徽标、`客服/退款` 两个 tag 一行、commit 显示 14+ 汉字、动作三控件不重叠。

## B · 深色 + 窄屏 CSS（styles.css）
- 深色：卡片头/tab 分隔线提到 `--line-2`、`.empty .e-icon` 底 `--surface-3`、`.modal` 1px 描边。
- ≤1180：`.ph-title`/`.ph-actions`/`.toolbar` 允许换行、`.card{min-width:0}`、卡片内宽表横向滚动。
- 主会话补两条（原 steer 未送达）：`.kpi-foot` 单行省略（修 6 卡片时 `rules-only` 断词）、
  深色下评估器齿轮按钮 `color: --t2`/hover `--t1`。

## C · 评分分析响应式（score-analytics）
- 面板网格 `minmax(min(100%,520px),1fr)`：1100px 下单列、不横向溢出。
- 相关性图用 ResizeObserver 量容器：<700px 时高度 240→200、右留白 12→34。
- 混淆矩阵：列头/行头/公式允许 break-word（fixed 布局不再压到隔壁格），第三列代入式换行；
  指标值列仍右对齐。
- 主会话补：A/B 下拉最小宽 104px（1440 双列时曾被挤成 `em`/`late`）、公式行底部加 4px 不再被裁。

## 验收
| 项 | 结果 |
|---|---|
| 深色 1440 | apps / sessions / evals / score-analytics / score-configs / prompts / playground / experiments / annotations 逐页截图（`/tmp/pw-mcp/dark-*.png`）|
| 复检 | 评估 KPI 6 个全显示、脚注单行；A/B 下拉全名；Prompt tags 一行；1100 单列不溢出 |
| UI 套件 | ui-ai-sweep 33/33、ui-eval-loop 15/15、ui-batch-labels-pg 14/14、ui-nav 25/25、ui-time 16/16 |
| API/数据 | gt-check 50/50、api-ui-consumer 91/91、ai-accuracy 12/12、api-contract 71/84 |
| 构建 | tsc 0 error、go test ./server/... 全绿 |

## 仍遗留
1. 1100px 下 Prompt 表右侧动作列会落到横向滚动区外（需横向滚动才看全）；
2. 1100px 下评分分析副标题与 A/B 选择器同排略挤（已可读）；
3. 深色只截图未做像素级对比度测量；`annotations` 空态下按钮区未逐一交互。
