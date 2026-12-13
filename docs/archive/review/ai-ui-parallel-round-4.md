# 并行轮 4：窄屏表头换行 + 新套件入 run-all + 对比度按页采样

## A · 窄屏表头（CSS）
- 新增 `@media (max-width:1180px)` 规则：`.tbl-wrap > .tbl > thead > tr > th` 允许换行
  （`word-break: keep-all` + `overflow-wrap: normal`），`height:32px; min-height:32px; padding:4px 0; vertical-align:middle`。
- 关键决策：`min-height` 在 `table-cell` 上 Blink 直接忽略，行高下限必须用 `height:32px`；
  两行内容自动撑到 ~41px，单行仍是宽屏的 32px。
- 第一版用 `overflow-wrap:anywhere` 把「版本」拆成两行，二次修正为 `keep-all`（CJK 不字间断行，
  英文/带空格表头仍按空格换行）。1100px 实测：版本单行、label 指向/commit message 两行完整。
- 影响面：共享 Table 的所有页面（quality 两个 tab、/llm/apps、/sessions、trace 详情、models、
  score-configs、alerts 规则表、实验对比、容器、基础设施、服务调用）；不受影响：卡片里裸摆的
  `.tbl`（混淆矩阵/容器透视，表头行内 nowrap + 固定高）与 TraceTableView 自己的滚动层。

## B · run-all 接入（脚本 + 文档）
- `run()` 支持逐套件超时（默认仍 900s），`timeout` 杀掉（rc=124）记为失败；`bad` 模式识别 `ERROR ` 前缀
  （原来 ui-contrast 整页未渲染只打 ERROR 会被判绿）。
- `ui-annotations-flow` 进入 UI 套件循环（ui-annotations 之后）；`ui-contrast` 独立 `timeout 1200`
  （18 次导航 × 45s 上限），放在 UI 区尾部、`namespace-check` 之前（只读不灌数据）。
- `docs/ops/testing.md` 新增两节：标注队列 E2E（30 断言、幂等与数据副作用）、对比度量化
  （阈值正文 4.5 / 次要 3.0，FAIL 即 exit 1，如何提阈值）。

## C · 对比度按页采样 + 图表文字（脚本）
- 从「每页固定 16 选择器」改为**按页面声明采样集**（不存在的不采样，不再刷 SKIP）：77 采样点/模式。
- ECharts：尝试 `[_echarts_instance_]` 容器取实例 option 的 axisLabel/legend/title 颜色；
  本仓 EChart 组件未暴露实例、页面也没有 `window.echarts` → 记 `echarts-global-missing` 跳过
  （设计上不猜颜色），留作后续：给图表容器加 `data-echart-host` 并暴露只读实例。
- 新增 `MODE=light|dark|both`、`PAGES=`、`BASE=` 环境变量。
- 实跑：**146/146 PASS（0 FAIL，图内文字 0 条）**。

## 验收
| 项 | 结果 |
|---|---|
| ui-contrast（新版） | 146/146 PASS |
| ui-annotations-flow | 30/30 |
| ui-ai-sweep / ui-eval-loop / ui-batch-labels-pg / ui-nav / ui-time | 33/33 · 15/15 · 14/14 · 25/25 · 16/16 |
| consumer / gt-check / ai-accuracy / api-contract | 91/91 · 50/50 · 12/12 · 71/84 |
| go test / tsc / bash -n run-all.sh / node --check | 全绿 |

## 遗留
1. ECharts 图内文字仍无法量化（缺实例出口）；
2. 1100px 下窄表的短列（版本 6%）虽然表头不拆字，列内容仍会省略（refund-…）；
3. run-all 未整体跑一遍（逐套件超时改动只做了 `bash -n` 与单套件验证）。
