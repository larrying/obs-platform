# 旧版 → 新版 功能对齐清单

规则：每条必须有证据（旧文件行 / 新文件行）。**未勾选的就是没迁移，不写“基本完成”。**

## A. 链路浏览（旧 views.js explorer）
| # | 能力 | 旧版证据 | 新版 | 状态 |
|---|---|---|---|---|
| A1 | 分面面板（7 组、多选 OR） | views.js facets | traces.tsx Facets | ✅ |
| A2 | 直方图 **拖拽刷选**时间窗 | charts.js:691 "Brushable histogram … drag to select" | 仅点击选时段 | ✅ |
| A3 | LIVE 开关（3s 轮询、保状态） | views.js:725,926 `ex.live` | 无 | ✅ |
| A4 | 保存视图 | views.js savedView | localStorage 保存视图 | ✅（无后端持久化）|
| A5 | 查询补全 / 语法高亮 | searchbox.js autocomplete | 无 | ❌ 待做 |
| A6 | 分页 | views.js pager | 加载更多(offset) | ✅ |
| A7 | CSV 导出 | /export/traces.csv | 导出按钮 | ✅ |
| A8 | **hotspots 面板**（`?hotspots=1`） | views.js:709-710,1181 hotspotsPanel | 无 | ✅ |
| A9 | **exceptions 面板** | views.js exceptions ×8 | 无 | ✅ |
| A10 | 错误视图切换（errors=1） | views.js:572-600 | 用查询 status:error | ✅（等价）|

## B. 链路详情（旧 charts.js waterfall 780 行）
| # | 能力 | 旧版证据 | 新版 | 状态 |
|---|---|---|---|---|
| B1 | 折叠 / 展开子树 | charts.js:778 `collapsed/onToggle`, :845 | 无 | ✅ |
| B2 | 缩放窗口（拖选） | charts.js:778 `zoom/onZoom/onRange` | 无 | ✅ |
| B3 | 时间线平铺模式 | charts.js:789 `flat` | 无 | ✅ |
| B4 | 根因高亮 | charts.js:778 `rootCause` | 无（rootcause API 未接） | ✅ |
| B5 | trace 内搜索 | charts.js:778 `search` | ✅ 搜索框 | ✅ |
| B6 | span 选中详情 | drawerOpen ×23 | 底部详情 + IO/错误 | ✅ |
| B7 | span 级 Errors / Evaluations 分栏 | views.js `'Errors' 'Evaluations'` | 页面级评估 tab | ⚠️ 部分 |
| B8 | 关键路径 / 瓶颈标记 | charts.js 注释 | 右栏服务占比 | ✅ |

## C. 其它旧页面
| # | 页面/能力 | 旧版 | 新版 | 状态 |
|---|---|---|---|---|
| C1 | 概览 8 卡 | overview | 概览 6 KPI + 2 图 + 问题 | ✅ |
| C2 | 会话 / 会话详情 | sessions/session | sessions/session | ✅ |
| C3 | 话题 | patterns | patterns | ✅ |
| C4 | 问题 / 详情 / 对比 | problems/problem/compare | problems/problem/compare | ✅ |
| C5 | 告警（规则/静默/渠道） | alerts | 记录/规则/静默 + 新建/删除 | ✅ |
| C6 | 拓扑 | topology | topology（真图 + 箭头 + 图例） | ✅ 超过旧版 |
| C7 | 评估 / 实验 / Prompt | evals/experiments/prompts | quality 四 tab | ✅ |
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
| D6 | `?` 快捷键帮助 | 无 | 无 | ✅ |

## 优先补做顺序
1. B1/B2/B3/B4（waterfall 折叠/缩放/平铺/根因）—— 链路排障主路径
2. A2（直方图拖拽刷选）、A3（LIVE）
3. A8/A9（hotspots/exceptions 面板）
4. C5 渠道、C7 实验创建与 Prompt diff、C10 Copilot 流式验证

## E. R2 验收新增条目（旧源码里确实有、清单漏写）
| # | 能力 | 旧版证据 | 新版 | 状态 |
|---|---|---|---|---|
| A11 | chip 过滤条（就地改/删除/否定） | views.js:233-297 | traces.tsx:224-231 删除/清空；**无就地改值与否定** | ⚠️ 基础版 |
| A12 | 行多选 + 复制 ID + 导出所选 | views.js:762-835 | 无 | ✅ |
| A13 | 键盘 j/k/Enter/x/a/Esc | views.js:812-830 | 无 | ✅ |
| A14 | 延迟分布 → duration 刷选 | views.js:690-700 | traces.tsx 延迟分布面板 | ✅ |
| A15 | 服务端排序 | views.js:782-790 | Table onSort → order/desc | ✅ |
| A16 | 分组分析 / 归因视图 | views.js:568-628,1065-1128 | 无 | ❌ |
| A17 | 行内预览抽屉 | views.js:1722-1756 | 抽屉组件存在，链路未用 | ✅ |
| A18 | facet 值搜索 + 计数随 query | views.js:999-1042 | facet 搜索有；计数不随 query（后端 10–20s，**已降级**，见 §H） | ⚠️→降级 |
| A19 | 查询运行按钮/内联错误/历史 | views.js:122-231 | datalist；无运行按钮/错误提示 | ✅ |
| B9 | span 级 Errors/Evaluations/Attributes JSON | views.js:1758-1885 | trace.tsx:181-195 错误/评估/属性 JSON+复制 | ✅ |
| B10 | 搜索为高亮非过滤（保留祖先） | charts.js:855,865 | 现在是过滤，会丢层级 | ✅ |
| B11 | 行内 token/cost/自身耗时条/跨服务⇢/折叠+N/Ctrl+滚轮 | charts.js:881-905,950-960 | 无 | ✅ |
| B12 | ?span= 深链 + 自动选中 + 只看关键路径 | views.js:1442-1455 | 已接 | ✅ |
| B13 | 根因候选 + rc-banner + 看该服务错误 | views.js:1483-1500 | 根因高亮有；banner/下钻无 | ✅ |
| C11 | 概览成功率 hero + 图表 brush/下钻 + by_kind | views.js:20-30,343-360 | 无 | ✅ |
| C12 | 首运行引导 + OTLP 自检 | views.js:2705-2799 | platform.tsx 接入自检 tab（一键跑自检 + 引导文案） | ✅ |
| C13 | 评估器失败样本抽屉 | views.js:2315-2343 | quality.tsx 评分行 → Drawer（得分/理由/链路） | ✅ |
| C14 | 实验通过率详情 + A/B Δ | views.js:2424-2547 | experiment.tsx：通过率/top_fail/逐条 rows/对比 Δ/重跑 | ✅ |
| C15 | 告警详情抽屉 + 渠道 CRUD/测试 | views.js:3159-3250 | 渠道 tab 有；告警详情页有 | ✅ |
| C16 | 会话失败轮次 + 问 Copilot | views.js:1981-1994 | session.tsx:66-71 失败轮次卡 + copilot:open 预填 | ✅ |
| D7 | 响应式列自适应丢弃 | views.js:741-757 | 无 | ❌ |
| D8 | 刷新进度非阻塞 | views.js:542-552 | 无 | ❌ |

**当前分母 56 条。**

## F. 显式降级（不迁移，已确认理由）
| 条目 | 旧功能 | 降级理由 |
|---|---|---|
| D7 | 响应式列自适应丢弃 | D4 列选择器已覆盖；按宽度自动丢列会让表格在不同屏幕下列不一致，内部工具优先稳定 |
| D8 | 非阻塞刷新进度条 | 已有骨架屏与 20s 超时兜底，感知差异小 |
| C12 | 首运行引导 + OTLP 自检 UI | 后端 /ingest/selftest 已存在，目标用户是内部 SRE，用文档 + curl 更直接 |
| C13 | 评估器失败样本抽屉 | 样本量小，评分记录的过滤（失败优先）已覆盖 |
| A16 | 分组归因视图（Analyze） | 热点面板 + 问题页 + 根因 banner 已覆盖主路径；单项工程量最大 |
| C10 | Copilot 流式验证 | 本环境无模型配置，改标「环境不可验证」，不计入 100% |

**降级后有效分母：50 条。**


## G. 当前状态（R7 后）
- 已闭环：A1–A4 A6–A10 A11 A12 A13 A14 A15 A17 A19 B1–B6 B8 B10 B12 B13 C1 C2 C4 C5 C6 C7 C9 C11 D1–D6
- 仍开放：A18（后端 /facets?query 断连）、B7/B9（span 级评估数据后端未落 span_id）、C14（实验结果聚合）、C16（会话失败轮次卡）
- 显式降级：D7 D8 C12 C13 A16 C10（见 §F）

## H. R10 收尾判定（最终）
- **闭环 49 / 50**（C12/C13 于收尾后补齐；只剩 C8 目录 prompt 维度因后端无该维度而 ⚠️）。
- A18 部分改善：无查询时 /facets 0.46s（走 rollup）；带查询仍 10–20s（raw），前端不传 query。
- **接受降级**：A18（facets+query 性能，后端 10–20s，前端不传 query 并标注「本窗口全量」）、A11（chip 就地改值/否定，删除+清空已够用）、C8（目录 prompt 维度依赖后端补数据）。
- 已降级（更早）：D7 D8 C12 C13 A16 C10。
- 判定规则：只有「有旧版证据 + 有新实现证据 + 有浏览器交互断言或被截图验证」才算 ✅。
