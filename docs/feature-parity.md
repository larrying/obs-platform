# 旧版 → 新版 功能对齐清单

规则：每条必须有证据（旧文件行 / 新文件行）。**未勾选的就是没迁移，不写“基本完成”。**

## A. 链路浏览（旧 views.js explorer）
| # | 能力 | 旧版证据 | 新版 | 状态 |
|---|---|---|---|---|
| A1 | 分面面板（7 组、多选 OR） | views.js facets | traces.tsx Facets | ✅ |
| A2 | 直方图 **拖拽刷选**时间窗 | charts.js:691 "Brushable histogram … drag to select" | 仅点击选时段 | ❌ 待做 |
| A3 | LIVE 开关（3s 轮询、保状态） | views.js:725,926 `ex.live` | 无 | ❌ 待做 |
| A4 | 保存视图 | views.js savedView | localStorage 保存视图 | ✅（无后端持久化）|
| A5 | 查询补全 / 语法高亮 | searchbox.js autocomplete | 无 | ❌ 待做 |
| A6 | 分页 | views.js pager | 加载更多(offset) | ✅ |
| A7 | CSV 导出 | /export/traces.csv | 导出按钮 | ✅ |
| A8 | **hotspots 面板**（`?hotspots=1`） | views.js:709-710,1181 hotspotsPanel | 无 | ❌ 待做 |
| A9 | **exceptions 面板** | views.js exceptions ×8 | 无 | ❌ 待做 |
| A10 | 错误视图切换（errors=1） | views.js:572-600 | 用查询 status:error | ✅（等价）|

## B. 链路详情（旧 charts.js waterfall 780 行）
| # | 能力 | 旧版证据 | 新版 | 状态 |
|---|---|---|---|---|
| B1 | 折叠 / 展开子树 | charts.js:778 `collapsed/onToggle`, :845 | 无 | ❌ 待做 |
| B2 | 缩放窗口（拖选） | charts.js:778 `zoom/onZoom/onRange` | 无 | ❌ 待做 |
| B3 | 时间线平铺模式 | charts.js:789 `flat` | 无 | ❌ 待做 |
| B4 | 根因高亮 | charts.js:778 `rootCause` | 无（rootcause API 未接） | ❌ 待做 |
| B5 | trace 内搜索 | charts.js:778 `search` | ✅ 搜索框 | ✅ |
| B6 | span 选中详情 | drawerOpen ×23 | 底部详情 + IO/错误 | ✅ |
| B7 | span 级 Errors / Evaluations 分栏 | views.js `'Errors' 'Evaluations'` | 页面级评估 tab | ⚠️ 部分 |
| B8 | 关键路径 / 瓶颈标记 | charts.js 注释 | 右栏服务占比 | ⚠️ 部分 |

## C. 其它旧页面
| # | 页面/能力 | 旧版 | 新版 | 状态 |
|---|---|---|---|---|
| C1 | 概览 8 卡 | overview | 概览 6 KPI + 2 图 + 问题 | ✅ |
| C2 | 会话 / 会话详情 | sessions/session | sessions/session | ✅ |
| C3 | 话题 | patterns | patterns | ✅ |
| C4 | 问题 / 详情 / 对比 | problems/problem/compare | problems/problem/compare | ✅ |
| C5 | 告警（规则/静默/渠道） | alerts | 记录/规则/静默 + 新建/删除 | ⚠️ 渠道未做 |
| C6 | 拓扑 | topology | topology（真图 + 箭头 + 图例） | ✅ 超过旧版 |
| C7 | 评估 / 实验 / Prompt | evals/experiments/prompts | quality 四 tab | ⚠️ 实验创建未做、Prompt 无 diff |
| C8 | 平台/管道/目录/存储/成本/审计 | 6 页 | platform 六 tab | ⚠️ 目录页后端返回空 |
| C9 | SLO | 无 | slo 页 | ✅ 新增 |
| C10 | AI Copilot（SSE + 工具步骤） | ai_chat | 侧栏 SSE | ⚠️ 未配置模型，未验证流式 |

## D. 全局交互
| # | 能力 | 旧版 | 新版 | 状态 |
|---|---|---|---|---|
| D1 | ⌘K 命令面板 | palette.js | ✅ 真键盘事件可跳转 | ✅ |
| D2 | toast | 46 处 | ✅ | ✅ |
| D3 | 抽屉（drawerOpen） | 23 处 | Drawer 组件 | ✅ |
| D4 | 列选择器 | 无 | ColumnChooser（持久化） | ✅ 新增 |
| D5 | 键盘 `/` 聚焦 | 无 | 链路页 | ✅ 新增 |
| D6 | `?` 快捷键帮助 | 无 | 无 | ❌ 待做 |

## 优先补做顺序
1. B1/B2/B3/B4（waterfall 折叠/缩放/平铺/根因）—— 链路排障主路径
2. A2（直方图拖拽刷选）、A3（LIVE）
3. A8/A9（hotspots/exceptions 面板）
4. C5 渠道、C7 实验创建与 Prompt diff、C10 Copilot 流式验证
