# 3 · 底座层分析（组件库 / 布局 / 状态 / 查询语言 / API 契约）

源：`/tmp/refs/signoz/frontend/src`（只读分析）。参考快照只包含 `frontend/package.json` 与 `frontend/src`，**没有** `vite.config.ts` / `tsconfig.json` / `orval.config.ts` / `node_modules`，凡是依赖这些文件才能确认的判断都标为「未验证」。

---

## 0. 结论摘要（先看这一段）

| 主题 | 实际实现 | 对重写的含义 |
|---|---|---|
| UI 库 | **双轨并存**：`antd@5.11.0`（507 个文件 import）+ `@signozhq/ui@0.4.1-rc.2`（904 个文件 import）+ 本地 `periscope/components`（25 个原子件，注释自称 "Drop-in replacement for antd's Flex"） | 底座必须选定「以 @signozhq/ui 为准、antd 兜底」的策略，否则重写会继承两套 token、两套 z-index、两套 overlay。`styles.scss:861` 的 `--dropdown-z-index:1050 / --dialog-z-index:1001` 就是这种混用的补丁 |
| 令牌 | 真值在 npm 包 `@signozhq/design-tokens@2.8.0`（`styles.scss:1-8` import 四份 css），仓库内**没有** token 定义文件 | 重写要么继续依赖该包，要么把 token 值导出成自己的 variables；不可从本仓库「抄」出颜色表 |
| antd 主题 | `hooks/useDarkMode/index.tsx:152 useThemeConfig()` 单点生成 `ThemeConfig`，在 `app/AppShell.tsx:30` 挂 `ConfigProvider` | 主题只有一处注入点，移植成本极低；但里面大量硬编码色值（`#4E74F8` 等），迁移 token 需重写这份映射 |
| 状态 | 三套并存：redux（4 slice，遗留）+ zustand（时间、表格页大小、dashboard views、AI store）+ react-query v3（服务端状态） | **没有 RTK Query**（`@reduxjs/toolkit` 不在依赖里）。API 层是 orval 生成的 react-query hook |
| API 契约 | orval 8.22.0 生成 `api/generated/services/*`（37 个 service，`sigNoz.schemas.ts` 18500 行），统一走 `GeneratedAPIInstance` + axios 拦截器 | 生成器契约（URL、DTO、错误信封 `{error:{code,message,url,errors}}`）是重写最该照抄的部分 |
| 查询语言 | 后端契约是 **v5 `CompositeQuery`**：`queries: QueryEnvelope[]`，每个 `spec` 的过滤是**字符串表达式** `Filter.expression`；前端用 ANTLR 语法 `parser/FilterQuery*.ts` 解析/校验/补全，`components/QueryBuilderV2/utils.ts` 做 TagFilter↔expression 双向转换 | 这是真正的核心资产：DSL 语法 + 转换 + 校验 + 建议，值得整体移植 |
| URL 真源 | 两套机制：`useUrlQuery`/`useUrlQueryData`（读 `useLocation().search`）+ nuqs（`useQueryStates`）；`utils/getUnstableCurrentSearchParams.ts` 专门绕开 nuqs shallow 写入导致的「router location 滞后」 | 对 P1-2 直接有用：SigNoz 踩过的坑（nuqs shallow vs router、compositeQuery 的 `id` 字段导致误判、按 pathname 归属 query 发布）都已写成注释与工具函数 |
| 性能 | `react-virtuoso`（43 个文件）为虚拟化主力，`TanStackTableView` 是 TanStack Table + TableVirtuoso 的新表格；日志单行用 `line-clamp` + `dangerouslySetInnerHTML`（sanitize 后）；请求侧补救靠 debounce + react-query `keepPreviousData`/`cacheTime` + lifecycle `AbortSignal` | 表格/日志列表不要自研虚拟化，直接照搬这两层封装 |

---

## 1. UI 组件库

### 1.1 依赖与版本（`frontend/package.json`）

| 包 | 版本 | 行 | 用途 |
|---|---|---|---|
| `antd` | 5.11.0 | :72 | 老 UI 主力（Table/Form/Select/Modal/Drawer/Popover/Collapse/Tooltip…） |
| `@signozhq/ui` | 0.4.1-rc.2 | :60 | 新设计系统（按子路径引入：`/button`、`/typography`、`/toast`…） |
| `@signozhq/design-tokens` | 2.8.0 | :57 | CSS 变量 + 字体 + `Color`/`Spacing` 常量 |
| `@signozhq/icons` | 0.4.0 | :58 | 图标；菜单/按钮统一 `<X size={16} />` |
| `@signozhq/noz-client` | 1.13.0 | :59 | AI assistant 客户端（产品相关） |
| `@tanstack/react-table` | 8.21.3 | :61 | 新表格核心 |
| `@tanstack/react-virtual` | 3.13.22 | :62 | 声明了但虚拟化主要用 virtuoso（未验证是否仍有直接使用点） |
| `react-virtuoso` | 4.0.3 | :126 | 虚拟列表/虚拟表格（43 个文件） |
| `react-query` | 3.39.3 | :120 | 服务端状态（**不是** TanStack Query v5） |
| `zustand` | 5.0.11 | :142 | 客户端 store（时间、views、表格偏好） |
| `redux` / `react-redux` / `redux-thunk` | ^4.0.5 / ^7.2.2 / ^2.3.0 | :127 :121 :128 | 遗留全局状态 |
| `nuqs` | 2.8.8 | :100 | URL 状态（query params ↔ React state） |
| `react-router` | 7.18.4 | :123 | Data Router（`createBrowserRouter`） |
| `antlr4` | 4.13.2 | :74 | 查询DSL 词法/语法运行时 |
| `uplot` 1.6.31 / `chart.js` 3.9.1 / `@visx/*` | :138 :77 | 图表 |
| `monaco-editor` 0.55.1 (:98) + `@uiw/react-codemirror` 4.23.10 (:65) | | 两种编辑器并存（Monaco：配置/JSON；CodeMirror：查询搜索框、Markdown） |
| `styled-components` ^5.3.11 | :133 | 45 个文件（`styles.ts` 内联样式） |
| `antlr4` 生成的 parser | :74 | `parser/FilterQuery*`、`parser/TraceOperatorParser/*` |
| `orval` 8.22.0（dev） | :205 | OpenAPI → react-query hook 生成器 |

样式体系统计：`*.module.scss` 490 个、普通 `*.scss` 820 个、`styled-components` 45 个文件、`tsx` 2636 个文件 —— **没有单一样式方案**，SCSS Modules + styled-components + 全局 scss 三者混用。

### 1.2 三个层次（重写时需要明确的边界）

1. `@signozhq/ui`（外部设计系统）：原子组件 + 变体 + 尺寸，按子路径导入。使用热度（import 次数）：
   typography 381、button 310、toast 180、input 113、tooltip 102、badge 87、switch 36、dialog 33、callout 33、dropdown 31、drawer 26、toggle-group 24、divider 22、select 20、checkbox 19、combobox 16、popover 13、skeleton 11、alert-dialog 11、radio-group 10、progress 10、tabs 8、pill 6、kbd 5、slider 4、pagination 1、command 1、breadcrumb 1、avatar 1、calendar 1、alert-strip 1、resizable 2、spinner 2、button-group 3。
2. `antd`：表格（老）、Form、部分 Select/Modal/Drawer、`Skeleton`、`Spin`、`Popover`、`Collapse`、`DatePicker`、`Tree`、`ColorPicker`。antd 组件使用热度（import 计数）：`Button` 132、`Tooltip` 95、`Skeleton` 71、`Select` 67、`Form` 49、`Input` 38、`Table` 32、`Card` 32、`Spin` 29、`Modal` 28、`Popover` 26、`TableColumnsType` 17、`Collapse` 16、`Tabs` 11、`Drawer` 8、`ConfigProvider` 6、`DatePicker` 4、`Menu` 3、`message` 3、`Tree` 1、`Upload` 1 → **迁移面集中在 Table/Form/Select 三类**。
3. `periscope/components`（本地 25 个原子件）：`BetaTag, Card, Col, ContextMenu, CopyButton, CopyToClipboard, DataStateRenderer, DataViewer, Empty, ExpandableValue, Flex, FloatingPanel, JsonView, KeyValueLabel, Layout, LineClampedText, List, PaginationInfoText, PrettyView, ResizableBox, Row, SeeMore, Space, Tabs2, TrimmedText`。
   - `periscope/components/Flex/Flex.tsx:5` 注释："Drop-in replacement for antd's `Flex` (5.11)" —— 说明这是**渐进去 antd** 过程中的中间层；`periscope.scss` 同时给 `.periscope-btn`、`.periscope-tab`、`.periscope-input`、`.periscope-input-with-label` 提供皮肤（`periscope.scss:15,126,132,139`）。

### 1.3 `components/` 目录清单（94 个目录 + `Modal.tsx`）

按职责分组（行号 = 代表性文件）。

**布局 / 导航 / 页面骨架**

| 组件 | 职责 | 关键文件 |
|---|---|---|
| `Header` | 17 行的纯布局壳：左槽 + 右槽，无逻辑 | `components/Header/Header.tsx:3` |
| `HeaderRightSection` | 右侧动作组：Noz/AI、announcements、share（`ShareURLModal`）、feedback | `components/HeaderRightSection/HeaderRightSection.tsx:31` |
| `RouteTab` | 基于 `Tabs` 的「路由即 tab」容器（Settings 用 `tabBarStyle: {display:'none'}` 复用） | `components/RouteTab/index.tsx` |
| `BackHeader` / `AuthPageContainer` / `NoAuthBanner` / `NotFound` | 页面壳与空态 | — |
| `DetailsPanel` | 右侧详情抽屉（`DetailsPanelDrawer` + `DetailsHeader` + `useDetailsPanel`） | `components/DetailsPanel/index.ts` |
| `OverlayScrollbar` | 滚动条封装，按 `isVirtuoso` 分流到 `TypicalOverlayScrollbar` / `VirtuosoOverlayScrollbar` | `components/OverlayScrollbar/OverlayScrollbar.tsx:20` |
| `ShiftOverlay` / `cmdKPalette` | 快捷键提示层（Cmd 按住）+ Cmd-K 命令面板（`@signozhq/ui/command`） | `components/cmdKPalette/cmdKPalette.tsx:1` |
| `Spinner` / `AppLoading` / `Loadable` / `ErrorBoundaryHOC` / `ErrorInPlace` / `ErrorModal` / `ErrorPopover` | 加载/错误边界原语（`Loadable` = `lazy + lazyRetry`） | `components/Loadable/index.tsx` |

**表格 / 列表（重点）**

| 组件 | 职责 | 关键文件 |
|---|---|---|
| `TanStackTableView` | **新表格**：TanStack Table + `TableVirtuoso`，列宽拖拽、列 pin、列 DnD、列显隐持久化、自动页大小 | `components/TanStackTableView/index.tsx:17`（注释即规格）；`TanStackTable.tsx:129` |
| `ResizeTable` | **老表格**：antd `Table` 包装 + `react-resizable` 列宽 + `react-drag-listview` 列排序，列宽变更 1000ms debounce 落地 | `components/ResizeTable/ResizeTable.tsx:17,24` |
| `TableRenderer` | antd Table 列的生成/合并工具（`generatorResizeTableColumns`） | `components/TableRenderer/utils.ts:5` |
| `DraggableTableRow` | `react-dnd` 行拖拽 | `components/DraggableTableRow/index.tsx` |
| `FieldsSelector` | 字段选择浮层（`FloatingPanel` + 搜索 debounce + 已选/其它字段分组） | `components/FieldsSelector/FieldsSelector.tsx:1` |
| `ListViews` | **列表视图骨架**：`BuiltinListView`/`BuiltinViewConfig`（含 `clientFilter`）/`SavedListView`/`SavedListViewsApi` + `ViewsRail`（侧栏视图条）+ `ListHeaderZone` + `ListStatusBar` + `ListCommandHeader` | `components/ListViews/types.ts:6,19,29,35` |
| `ListFilter` | 列表过滤器：`FilterZone`（chips）、`SearchBar`、`InvalidQueryState`，**第二套 DSL** 在 `ListFilter/dsl/*`（见 §4.7） | `components/ListFilter/dsl/filterQuery.ts:1` |
| `OrderBy` | 列表排序控件（`ListViewOrderBy`，接 TelemetryFieldKey） | `components/OrderBy/ListViewOrderBy.tsx:5` |
| `PaginationInfoText` / `OverflowBadges` / `OverflowValuesTooltip` / `OverflowInputToolTip` / `TooltipScrollArea` / `TextToolTip` | 溢出/提示原语 | `components/OverflowBadges/OverflowBadges.tsx:5` |

**输入 / 选择 / 表单**

| 组件 | 职责 | 关键文件 |
|---|---|---|
| `NewSelect`（`CustomSelect` + `CustomMultiSelect` + `TruncatedTooltip`） | antd `Select` 的完整封装：远程分页滚动加载、搜索过滤、清空/刷新、`popupContainer`、暗色适配 | `components/NewSelect/CustomSelect.tsx:19`、`CustomMultiSelect.tsx:21` |
| `Input` / `InputWithLabel` | antd `Form.Item + Input` 包装 / 带标签初始值输入 | `components/Input/index.tsx:9` |
| `SignozRadioGroup` | 用 `@signozhq/ui/toggle-group` 实现单选组（**不是** antd Radio） | `components/SignozRadioGroup/SignozRadioGroup.tsx:1` |
| `YAxisUnitSelector` / `CustomTimePicker` / `TimePreferenceDropDown` | 单位、时间范围、时间偏好 | — |
| `TagBadge` / `TagKeyValueInput` / `TagsBadges`(`Badges.tsx`) / `HttpStatusBadge` / `QueryTypeTag` / `PlotTag` / `ChangePercentagePill` / `Badges` | 小型展示原子件 | `components/Badges/Badges.tsx:1` |
| `MarkdownEditor` / `MarkdownRenderer` / `CodeBlock` / `Editor` | 文本域：Markdown（编辑/渲染）、代码块、Monaco 封装 | `components/Editor/index.tsx:1` |

**浮层 / 反馈**

| 组件 | 职责 | 关键文件 |
|---|---|---|
| `Modal.tsx` | antd `Modal` 最薄包装（`isModalVisible` → `open`） | `components/Modal.tsx:3` |
| `SignozModal` | antd `Modal` 统一规格：`centered`、`width=672`、`cancelText="Close"`、`rootClassName="signoz-modal"` | `components/SignozModal/SignozModal.tsx:6` |
| `AppToaster` | `@signozhq/ui/toast` 的 `<Toaster position="top-right">`，带底栏 inset | `components/AppToaster/AppToaster.tsx:1` |
| `DeleteConfirmModal` | `useDeleteConfirm()` hook 化的确认框 | `components/DeleteConfirmModal/useDeleteConfirm.tsx:2` |
| `WarningPopover` / `MessageTip` / `LearnMore` / `NotificationChannelsNotFound` | 提示类 | — |
| `DotGrid` | 装饰性点阵（含彩蛋小游戏） | `components/DotGrid/DotGrid.tsx:1` |

**日志（自研重点）**

| 组件 | 职责 | 关键文件 |
|---|---|---|
| `Logs/RawLogView` | **单行日志渲染**：状态色条 + 选中字段拼接 + `line-clamp` + sanitize 后 `dangerouslySetInnerHTML` | `components/Logs/RawLogView/index.tsx:82,151,194`；`styles.ts:75,83-91` |
| `Logs/ListLogView` | 结构化列表行（字段分隔渲染） | `components/Logs/ListLogView/index.tsx` |
| `Logs/TableView` | 日志表格视图列定义（`useLogsTableColumns`） | `components/Logs/TableView/useLogsTableColumns.tsx` |
| `Logs/LogStateIndicator` | 严重级别色条与行背景色（`getRowBackgroundColor`） | `components/Logs/LogStateIndicator/*` |
| `Logs/AddToQueryHOC` | 把「值」包成可点击加入查询的高阶组件 | `components/Logs/AddToQueryHOC.tsx` |
| `Logs/LogsLoadingFooter` / `Logs/LogLinesActionButtons` | 触底加载指示、行内操作（复制/上下文） | — |
| `LogDetail` | 日志详情面板：Body/Overview、高亮、上下条导航（`useLogNavigation`）、时间戳 | `components/LogDetail/index.tsx`、`LogDetailsHeader/useLogNavigation.ts` |
| `LogsFormatOptionsMenu` | 日志显示格式（字体、每行行数、是否换行） | `components/LogsFormatOptionsMenu/LogsFormatOptionsMenu.tsx:2` |

**图表 / 可视化**

| 组件 | 职责 |
|---|---|
| `Uplot` | uPlot 封装（`components/Uplot/Uplot.tsx`，含 threshold 叠加） |
| `Graph` | Chart.js 封装（`components/Graph/index.tsx`，注册 Bar/Line/Decimation 等） |
| `ValueGraph` | 单值面板（阈值配色） |
| `TimelineV2/utils.ts` / `TimelineV3` | 时间轴刻度计算（V2 只剩 utils，说明旧组件已迁走） |
| `PlotTag` / `QueryCancelledPlaceholder` | 图表角标 / 查询取消占位 |

**查询相关**

| 组件 | 职责 | 关键文件 |
|---|---|---|
| `QueryBuilderV2` | **查询构造器 v2**（96 个文件）：`QueryBuilderField` 枚举声明可暴露的字段 + 每字段 `hidden/disabled(reason)/pinned(placeholder)` 规则 | `components/QueryBuilderV2/queryBuilderFields.types.ts:8,27,39,48` |
| `QueryBuilderV2/QueryV2/QuerySearch` | CodeMirror 查询输入：自动补全、scope chip、校验、最近查询 | `components/QueryBuilderV2/QueryV2/QuerySearch/QuerySearch.tsx:1-31` |
| `QueryBuilderV2/QueryV2/{QueryAggregation,MetricsSelect,QueryAddOns,QueryFooter,TraceOperator,MerticsAggregateSection}` | 聚合/指标/附加子句（group by、having、order by、limit、legend、reduceTo、step） | `components/QueryBuilderV2/QueryV2/*` |
| `QuickFilters` | 左侧快捷筛选（可配置、可拖动、按数据源） | `components/QuickFilters/QuickFilters.tsx:1` |

**云 / 企业 / 商业化（重写可丢）**

`AddCreditCardModal`、`RefreshPaymentStatus`、`CloudIntegrations/CloudServiceDataCollected`、`MembersTable`、`InviteMembers`、`EditMemberDrawer`、`RolesSelect`、`ServiceAccountDrawer`、`ServiceAccountsTable`、`CreateServiceAccountModal`、`ChangelogModal`、`LaunchChatSupport`、`CeleryOverview`、`CeleryTask`、`MessagingQueues/MQCommon`、`MessagingQueueHealthCheck`、`AlertBreadcrumb`、`AlertDetailsFilters`、`Alerts/*`（告警页专用小组件）、`Noz`（AI 吉祥物）、`DownloadOptionsMenu`、`ExportMenu`、`GlobalTimeStoreAdapter`（迁移垫片，见 §3.3）。

### 1.4 antd 封装组件清单（Table / Form / Select / Drawer / Modal）

| 封装 | 底层 | 位置 | 备注 |
|---|---|---|---|
| `ResizeTable` | `antd Table` + `react-resizable` + `react-drag-listview` | `components/ResizeTable/ResizeTable.tsx:11` | 列宽/列序持久化；`lib/query/createTableColumnsFromQuery.ts` 提供列宽算法 |
| `TanStackTable(View)` | `@tanstack/react-table` + `TableVirtuoso` | `components/TanStackTableView/TanStackTable.tsx:13` | **新表格**，仍用 antd 的 `Spin`/`Skeleton`（`:29`、`TanStackRowCell.tsx:5`） |
| `TableRenderer/utils.ts` | `antd` 列类型工具 | `components/TableRenderer/utils.ts:5` | 列合并/宽度生成 |
| `MembersTable` / `ServiceAccountsTable` / `CeleryOverviewTable` / `KeysTab` | 直接 `antd Table` | `components/MembersTable/MembersTable.tsx:3` 等 | 未抽公共层 → 重写时应收敛成一个 |
| `Input`（`InputComponent`） | `antd Form.Item + Input` | `components/Input/index.tsx:9` | 唯一被广泛复用的 **Form** 封装 |
| `NewSelect`（`CustomSelect`/`CustomMultiSelect`） | `antd Select`（`mode="multiple"`） | `components/NewSelect/CustomSelect.tsx:19` | 带 virtuoso 选项列表（`CustomMultiSelect.tsx`） |
| `MultiSelectFilter` / `FilterChips`（ListFilter） | `antd Select` + `ConfigProvider` 局部主题 | `components/ListFilter/FilterZone/MultiSelectFilter.tsx:2` | 需要 popup 内层主题覆盖 |
| `SignozModal` / `Modal.tsx` | `antd Modal` | `components/SignozModal/SignozModal.tsx:1`、`components/Modal.tsx:2` | 两个包装并存 |
| `ErrorModal` / `DeleteConfirmModal` / `MessagingQueueHealthCheck` 等 | `antd Modal` 直接用 | `components/ErrorModal/ErrorModal.tsx:3` | — |
| `ServiceAccountDrawer` / `CeleryTaskDetail` / `EditMemberDrawer` | `antd Drawer` | `components/CeleryTask/CeleryTaskDetail/CeleryTaskDetail.tsx:3` | 无统一 Drawer 封装 |
| `hooks/useNotifications.tsx:34` | `antd notification.useNotification()` | 全局通知上下文（`NotificationProvider` :29） | 与 `@signozhq/ui/toast`（`AppToaster`）**并存两套 toast** |
| `useThemeConfig()` | `antd ThemeConfig` | `hooks/useDarkMode/index.tsx:152` | 唯一主题注入 |

> 判断：**Form 的封装几乎不存在**（`antd Form` 直接用了 49 处，只有 `Input` 一个包装）。若重写要摆脱 antd，Form 是最大的工作量块；`react-hook-form@7.71.2` + `zod@4.6.7` 已在依赖里，且已有少量新代码在用 RHF（`pages/AlertList/NotificationChannels/components/ChannelForm/useChannelFormState.ts:4`、`components/ServiceAccountDrawer/AddKeyModal/index.tsx:2`），说明迁移方向是 RHF，但 antd Form 仍是主流。

### 1.5 自研组件小结（去重后的「值得抄」清单）

1. `periscope/components/*`（25 个）—— 与设计系统解耦的布局原语（`Flex/Row/Col/Stack/Space/Layout/FloatingPanel/ResizableBox/Tabs2/TrimmedText/LineClampedText/DataStateRenderer/ExpandableValue/JsonView/PrettyView`）。`DataStateRenderer` + `DataViewer` 是「loading/empty/error/data」四态的统一渲染器，对重写很有价值。
2. `components/Logs/*` + `components/LogDetail` —— 日志渲染（含高亮、上下文、相邻导航）。
3. `components/TanStackTableView` —— 唯一「生产级」虚拟表格封装（列 pin/拖拽/持久化/自动页大小）。
4. `components/NewSelect` —— 远程分页 Select。
5. `components/OverlayScrollbar`（+ `Typical`/`Virtuoso` 两个实现）—— 自定义滚动条统一入口。
6. `components/QueryBuilderV2` —— 见 §4。
7. **`components/Typography` 不存在**：排版统一走 `@signozhq/ui/typography`（381 处引用）。

### 1.6 主题与 token

**真值来源（外部包，仓库内不可见）**

```scss
// styles.scss:1-8
@use './periscope.scss';
@import '@signozhq/design-tokens/dist/fonts/inter.css';
@import '@signozhq/design-tokens/dist/fonts/geist-mono.css';
@import '@signozhq/design-tokens/dist/style.css';
@import 'overlayscrollbars/overlayscrollbars.css';
@import '@signozhq/design-tokens/dist/themes/signoz-tokens.css';
```
`assets/*` 与业务代码里通过 TS 常量使用同一套 token：`import { Color, Spacing } from '@signozhq/design-tokens'`（如 `components/Logs/RawLogView/styles.ts:1`、`pages/Celery/.../CeleryOverviewDetails.tsx:2`）。

**实际被使用的变量清单（按引用次数，来自全仓 `var(--*)` 扫描）**

| 类别 | 变量（次数） |
|---|---|
| 层级色（前景） | `--l1-foreground` 532、`--l2-foreground` 597、`--l3-foreground` 194、`--muted-foreground` 53、`--foreground` 69 |
| 层级色（背景） | `--l1-background` 237、`--l2-background` 333、`--l3-background` 231、`--surface-2` 61、`--input-background` 39、`--l1-background-hover` 19、`--l2-background-hover` 17 |
| 边框 | `--l1-border` 634、`--l2-border` 308、`--l3-border` 41、`--border` 22 |
| 语义色 | `--primary-background` 118（主色 `#4E74F8`）、`--primary-foreground` 19、`--danger-background` 53、`--success/warning-background`、`--secondary-background/foreground/border`、`--destructive` 20、`--accent-primary` 43 |
| 调色板 | `--bg-robin-200/300/400/500`(54/17/48/…)、`--bg-amber-400/500`、`--bg-sakura-500`、`--bg-sienna-400/500`、`--bg-forest-500`、`--bg-cherry-400`、`--bg-vanilla-400`、`--bg-ink-400`（日志/告警配色） |
| 间距 | `--spacing-1,2,3,4,5,6,8,10,12`（270/171/127/…）、`--padding-2,3,4` |
| 圆角 | `--radius`、`--radius-1`、`--radius-2`(57) |
| 字号/字体 | `--paragraph-base-400-font-size`(50)、`--paragraph-base-400-line-height`(39)、`--paragraph-base-500-font-weight`(20)、`--paragraph-small-400-font-size`(22)、`--label-small-400-font-size`(41)、`--label-base-400-font-size`(34)、`--code-base-400-font-family`(47)、`--code-small-400-font-family`(41)、`--code-small-400-font-size`(14)、`--paragraph-base-400-font-family`（`styles.scss:21`） |
| 查询构造器专用（本地定义） | `--query-builder-v2-color` 15、`--query-builder-v2-border-color` 45、`--query-builder-v2-background-color/selection-background-color/chip-decorator-background-color/placeholder-color/selected-background-color/toggle-group-*`（`styles/_query-builder.scss:2-40` 的 mixin `query-builder-on-surface-2`） |
| 输入包装 | `--input-with-label-*`（`periscope.scss:198-212`） |
| z-index 补丁 | `--dropdown-z-index:1050`、`--dialog-z-index:1001`、`--alert-dialog-z-index:1001`（`styles.scss:861-874`） |

**antd 主题（唯一注入点）** `hooks/useDarkMode/index.tsx:152-210`

| token | 值 |
|---|---|
| `algorithm` | `darkAlgorithm` / `defaultAlgorithm` |
| `borderRadius*` | 2 |
| `fontFamily` / `fontSize` | `Inter` / 13 |
| `colorPrimary` / `colorLink` | `#4E74F8` / `#4E74F8` |
| `colorBgBase` | dark `#0B0C0E` / light `#fff` |
| `colorBgContainer` | dark `#121317` / light `#fff` |
| 组件级 | `Dropdown`（dark 用 translucent `rgba(35,38,46,0.6)`）、`Select`、`Button`（paddingInline 12 / fontSize 12、dark 默认半透明底）、`Input`/`InputNumber`/`DatePicker`（dark 走 `DARK_FIELD`）、`Breadcrumb.separatorMargin=4` |

暗色开关：`ThemeProvider` 存 `localStorage THEME`/`THEME_AUTO_SWITCH`，支持跟随系统 `prefers-color-scheme`（`hooks/useDarkMode/index.tsx:67-104`）；`AppLayout` 额外把 `dark/darkMode/lightMode` class 打到 `document.body`（`container/AppLayout/index.tsx:489-500`）。

**字体**：Inter（本地 css）、Geist Mono、外加 CDN 的 Work Sans / Space Mono / Fira Code（`styles.scss:10-14`，其中三处 `@import url(...)` 是渲染阻塞点，重写建议去掉）。

---

## 2. 布局与导航

### 2.1 Provider / 布局层次（这是重写骨架的直接参考）

```
index.tsx:26                    new QueryClient({ refetchOnWindowFocus:false, retry: 4xx→false, 其他 <2 次 })
  └ AppProviders (app/AppProviders.tsx:39-56)
       HelmetProvider
        → NuqsAdapter                     // URL 状态（searchParams 注入点）
        → ThemeProvider                   // 明暗
        → TimezoneProvider                // 时区
        → QueryClientProvider
        → redux Provider (store)
        → GlobalTimeStoreAdapter          // redux globalTime → zustand 单向同步
        → AppProvider                     // 用户/许可/偏好/feature flags 上下文
  └ createAppRouter → createBrowserRouter(createRouteTable(<AppRoutes/>), { basename: getBasePath() })
       root 路由 element = 上面整棵树
  └ AppRoutes (AppRoutes/index.tsx)
       AppShell (app/AppShell.tsx:27-40)
         ConfigProvider(theme=useThemeConfig())
          → CmdKProvider → NotificationProvider → ErrorModalProvider → {overlays}{children}
       → 登录后: AppLayout
            TooltipProvider
             ├ banner 区（trial / workspace restricted / payment failed）
             ├ Flex.app-layout
             │   ├ SideNav (isPinned)                       // AppLayout:820
             │   └ .app-content
             │       ├ Sentry.ErrorBoundary
             │       │   └ LayoutContent → OverlayScrollbar → ChildrenContainer
             │       │        ├ TopNav                     // AppLayout:836（AI 助手页不渲染）
             │       │        └ {page children}
             │       └ BottomStrip                         // AppLayout:844
             ├ AIAssistantPanel/Modal（lazy，仅启用时）
             ├ ChangelogModal（lazy）
             └ AppToaster                                  // AppLayout:865
       → 全屏路由（renderFullScreen）：ONBOARDING / GET_STARTED_WITH_CLOUD / /public/dashboard/* / DASHBOARD_PANEL_EDITOR
                                   // AppLayout:424-429，此时不渲染 SideNav/TopNav/BottomStrip
```
路由层：`createGatedRoutes`（`AppRoutes/routeTable.tsx:17`）为每条路由包一层 `RouteGate`，`RouteGate` 用 root 的 outlet context（`EnabledRouteKeys`）判断「许可/计划/feature flag 是否允许」，不允许就渲染 `NotFound`（`AppRoutes/RouteGate.tsx:26`）。`Private.tsx` 负责「已登录 / setupCompleted / 工作区锁定」等重定向。

> 重写提示：`RouteGate` 的思路（**路由表静态化 + 按 key 开关**）比原来动态 `<Switch>` 更好维护，值得直接照抄；它同时解决了「懒加载 chunk 已缓存但无权限」的落空问题。

### 2.2 `container/AppLayout/index.tsx`（875 行，副作用密集）

职责清单（行号）：

| 行为 | 行 |
|---|---|
| 版本检查 (`getUserVersion` / `getUserLatestVersion` / `getChangelogByVersion` 三查询并行) | `useQueries` :226-241 |
| 版本结果 dispatch 到 redux `app` slice | :312-380 |
| 路由变化时 reset Sentry ErrorBoundary | :407-411 |
| tab 可见时重取 changelog（`useTabVisibility`） | :694-712 |
| changelog 数据落到 context | :735-750 |
| 全屏路由判定（`renderFullScreen`） | :424-429 |
| trial / license / payment 三种 banner 状态机 | :430-487（状态）、:593-700（渲染） |
| 慢 API 警告（`Events.SLOW_API_WARNING` → antd notification + 埋点 + localStorage 抑制） | :502-545 |
| 侧边栏 pin 状态：userPreference 优先、localStorage 兜底（防闪烁） | :681-715 |
| 快捷键注册（`GlobalShortcuts.ToggleSidebar`） | :735-742 |
| 暗色 class 落到 body（`dark/darkMode/lightMode`） | :489-500 |

> 结论：**布局组件承担了太多商业逻辑**。重写时应把「banner/许可/慢请求提示」抽成独立 provider，`AppLayout` 只留 `SideNav + TopNav + content + BottomStrip` 骨架。

### 2.3 `container/SideNav`（1302 行）

结构：

```
SideNav.tsx
 ├ 品牌区（logo + version 更新提示）                       :995-1030
 ├ SHORTCUTS 区（pinned 项，可拖拽排序）                    :1080-1130（"SHORTCUTS" @1093）
 │   └ 「Manage Shortcuts」Modal（dnd-kit arrayMove）      :1240-1302（title @1249）
 ├ MORE 区（未 pin 项，可折叠）                             :1136-1170（"MORE" @1161）
 ├ quick-search / Settings / Help&Support / 用户菜单        :1170-1240
 └ NavItem（container/SideNav/NavItem/NavItem.tsx）
```

数据与行为：

| 关注点 | 实现 | 行 |
|---|---|---|
| 一级菜单（固定 3 项：Home/Alerts/Dashboards） | `primaryMenuItems` | `menuItems.tsx:80` |
| 二级菜单全集（14 项：Services/Logs/Traces/Metrics/Infrastructure/Integrations/Exceptions/External APIs/AI Observability/Cost Meter/Messaging Queues/Service Map…） | `defaultMoreMenuItems`，每项带 `isPinned/isEnabled/isBeta/isNew/itemKey` | `menuItems.tsx:101-194` |
| **分组** | 只有两级：`SHORTCUTS`（个人 pin）与 `MORE`（其余）；**没有**领域分组（Observe/Monitor 之类） | `SideNav.tsx:1088-1161` |
| **"favorites"** | 实际叫 **shortcuts/pin**：`USER_PREFERENCES.NAV_SHORTCUTS`（用户偏好，字符串数组，存 `itemKey`） | `SideNav.tsx:258-300`、`:366-400` |
| 侧栏整体 pin | `USER_PREFERENCES.SIDENAV_PINNED`（写 localStorage 立刻生效 + 后台更新偏好 + context 乐观更新） | `AppLayout:681-742`（`handleToggleSidebar` @705） |
| **权限控制** | SideNav 内部只有 `USER_ROLES` + license 平台判断（`isAdmin/isEditor`、`isCloudUser/isEnterpriseSelfHostedUser`）；**真正的按钮级权限**在 `lib/authz`（`AuthZButton/AuthZGuard/AuthZTooltip/AuthZSelect/AuthZDropdown/withAuthZ` + `useAuthZ`/`useAuthZDisabled`） | `SideNav.tsx:247-250`、`:284-320`；`lib/authz/components/*` |
| 菜单禁用 | `isWorkspaceBlocked` 时除 Billing/Settings 外全禁 | `SideNav.tsx:766-778` |
| 点击导航 | 保留 `routeConfig[key]` 里的 query 白名单参数（目前**每个路由都只剩 `resourceAttribute`**），再 `buildNavUrl` 拼接 | `config.ts:4-50`、`helper.ts:1-26`、`SideNav.tsx:480-518`（`onClickHandler`）、`:620-655`（`handleMenuItemClick`） |
| 激活态 | `getActiveMenuKeyFromPath(pathname)`：取第一段路径 → 映射表 `NEW_ROUTES_MENU_ITEM_KEY_MAP`（`menuItems.tsx:459`） | `sideNav.utils.ts:3-13` |
| 快捷键 | 20+ 个 `GlobalShortcuts.NavigateTo*` 注册 | `SideNav.tsx:655-730` |
| 埋点 | 每次点击 `logEvent('Sidebar V2: Menu clicked', …)` | `SideNav.tsx:648-651` |

Settings 页侧栏（`pages/Settings/Settings.tsx:1-260` + `menuItems.tsx:196+`）：

- `settingsNavSections: SettingsNavSection[]`（`menuItems.tsx:196-299`），共 **4 个 section**：`general`（Workspace/Account/Billing/Integrations/MCP Server）、`identity-access`（标题「Identity & Access」：Roles/Members/Service Accounts/Ingestion）、`authentication`（「Authentication」：Single Sign-on）、`shortcuts`（`hasDivider:true` + Keyboard Shortcuts）。
- 权限矩阵在页面里**硬编码**：`useEffect` 按 `isCloudUser / isEnterpriseSelfHostedUser / 非云` × `isAdmin/isEditor/isViewer` 逐项 `isEnabled`（`pages/Settings/Settings.tsx:50-230`）。重写时这一步应换成「路由/菜单项声明所需 permission，统一求值」。

### 2.4 TopNav / Header / BottomStrip

| 组件 | 职责 | 文件 |
|---|---|---|
| `container/TopNav` | 全局时间选择器（`DateTimeSelectionV2` + `AutoRefreshV2` + `CustomDateTimeModal`）+ `HeaderRightSection`；按 `routesToSkip/routesToDisable` 决定是否渲染（`matchRoute` 精确匹配） | `container/TopNav/index.tsx:14-56` |
| `components/Header` | 纯布局壳（left/right 槽） | `Header.tsx:3` |
| `components/HeaderRightSection` | AI/Noz 入口、announcements、share URL（`ShareURLModal`）、feedback | `HeaderRightSection.tsx:31-60` |
| `container/BottomStrip` | 页面级底栏（24px）：页面通过 `useBottomStrip(items)` 登记左侧内容，高度写入 `--bottom-strip-height`；右侧是版本号/支持按钮 | `container/BottomStrip/index.tsx:14-40`、`useBottomStrip.ts:12` |

---

## 3. 状态与数据层

### 3.1 三套状态容器（并存）

| 层 | 技术 | 存放什么 | 关键文件 |
|---|---|---|---|
| 全局客户端状态 | **redux**（`legacy_createStore` + `redux-thunk`，**无** RTK） | `app`（版本/配置）、`globalTime`（时间！）、`serviceMap`、`metrics`、`usageDate` | `store/index.ts:12-18`、`store/reducers/index.ts:13-19` |
| 全局客户端状态（新） | **zustand**（`createStore` + `useStore`，含 `persist` 中间件） | `globalTime`（新实现）、tanstack 表格页大小、dashboard views（recent/rail）、AI assistant、bottom strip | `store/globalTime/globalTimeStore.ts:35`、`components/TanStackTableView/usePreferredPageSize.store.ts:6`、`pages/DashboardsListPage/store/useDashboardViewsStore.ts:25`、`container/BottomStrip/store/useBottomStripStore` |
| 服务端状态 | **react-query v3** | 所有 HTTP 数据（手写 `useQuery` + orval 生成 hook） | `index.tsx:26`、`api/generated/services/*` |

**迁移垫片**：`components/GlobalTimeStoreAdapter/GlobalTimeStoreAdapter.tsx:19-56` 把 redux 的 `globalTime` reducer 单向同步进 zustand store；同时 `hooks/useTimeSearchParams.ts:6`、`hooks/useLogsData.ts:20` 仍在读 redux（注释写着 "global time still lives in redux"）。→ 重写时**直接只保留 zustand 时间 store**，不要复刻双写。

### 3.2 redux slices（`store/reducers/`）

| slice | 内容 | 文件 |
|---|---|---|
| `app` | `currentVersion/latestVersion/isCurrentVersionError/isLatestVersionError/configs/ee/setupCompleted` | `store/reducers/app.ts:12-19` |
| `globalTime` | `minTime/maxTime/loading/selectedTime/isAutoRefreshDisabled/selectedAutoRefreshInterval`（**纳秒**） | `store/reducers/global.ts:10-18` |
| `serviceMap` | 服务拓扑状态 | `store/reducers/serviceMap.ts` |
| `metrics` | metrics 页遗留状态 | `store/reducers/metric.ts` |
| `usageDate` | usage 页 | `store/reducers/usage.ts` |

actions 目录（`store/actions/*`）里仍有 thunk 风格的 `getService` 等，属遗留（未验证是否还有活跃调用点）。

### 3.3 zustand 时间 store（重写重点）

`store/globalTime/globalTimeStore.ts` 设计要点：

- 状态：`selectedTime`（`'15m' | ... | \`${number}||_||${number}\`` 自定义区间，单位**纳秒**）、`refreshInterval`、`isRefreshEnabled`、`lastComputedMinMax`、`lastRefreshTimestamp`、`parentStore`、`shouldClearUrlParams`。
- 关键动作：`setSelectedTime`（`:53`）、`getMinMaxTime`（`:82`，auto-refresh 时按 5s 对齐 `computeRounded5sMinMax`）、`computeAndStoreMinMax`（`:105`）、`getAutoRefreshQueryKey`（`:125`，`['AUTO_REFRESH_QUERY', name?, ...parts, selectedTime]`）、`resetToParentTime`（`:141`）。
- `createGlobalTimeStore(options)`（`:35`）支持 `name`（多 store 隔离）、`parentStore`（页面级时间覆盖 + 还原）、`enableUrlParams`、`removeQueryParamsOnUnmount`、`localStoragePersistKey`（`store/globalTime/types.ts:19-43`）。
- 便捷 hook：`useGlobalTime` 导出（`store/globalTime/index.ts:544+`）、`useGlobalTimeQueryInvalidate`、`useIsGlobalTimeQueryRefreshing`、`useQueryCacheSync`、`usePersistence`、`useUrlSync`、`useComputedMinMaxSync`。

### 3.4 API 层（orval + 手写 client 混用）

| 组成 | 内容 | 文件 |
|---|---|---|
| 版本前缀 | `/api/v1/`（默认）、`v2/v3/v4/v5`、`/api/alertmanager/` | `api/apiV1.ts:1-7` |
| axios 实例 | `instance`(v1)、`ApiV2Instance`、`ApiV4Instance`、`ApiV5Instance`、`AxiosAlertManagerInstance`、`LogEventAxiosInstance`、orval 用 `generatedAPIAxiosInstance` | `api/index.ts:174-241`、`api/generatedAPIInstance.ts:9-13` |
| 请求拦截 | 附加 `Authorization: Bearer <localStorage AUTH_TOKEN>` + 请求开始时间 metadata（超时告警） | `api/index.ts:54-79`、`:31-52` |
| base path 改写 | `interceptorsRequestBasePath` 支持部署在 `/signoz/` 前缀（相对/绝对/空 baseURL 三种分支） | `api/index.ts:81-103` |
| 401 处理 | 用 `react-query.fetchQuery` 去重刷新 token（`/sessions/rotate`），成功后重放原请求；白名单外的 `/sessions`、`/authz/check` 等不重试 | `api/index.ts:105-172` |
| 错误信封 | `ErrorV2Resp = { error: { code, message, url, errors } }` → `APIError` 类（`getHttpStatusCode/getErrorMessage/getErrorCode`）；`ErrorResponseHandlerV2` 校验形状，非法则降级成 `UPSTREAM_UNAVAILABLE` | `api/ErrorResponseHandlerV2.ts:12-40`、`types/api/error.ts:5-28` |
| 生成代码 | `pnpm generate:api` → `orval`（配置**不在**快照内，未验证）；产物：37 个 service + `sigNoz.schemas.ts`（18500 行）。每个 service 导出 `xxx`（fetcher）、`getXxxQueryKey`、`getXxxQueryOptions`、`useXxx`（react-query），mutation 还导出 `getXxxMutationOptions` 与 invalidation 辅助 | `api/generated/services/saved-view/index.ts:56-146` |
| 手写 client | 仍在用：`api/v5/queryRange/getQueryRange.ts`（**已标记 `@deprecated`**，指向生成的 `useQueryRangeV5`）、`api/v1/*`（user/org preferences、version）、`api/v2/sessions/*`、`api/querySuggestions/*` | `api/v5/queryRange/getQueryRange.ts:16` |

### 3.5 请求缓存 / 失效策略（现状，作为重写基线）

| 机制 | 实现 | 位置 |
|---|---|---|
| 全局默认 | `refetchOnWindowFocus:false`；4xx 不重试、其他最多 2 次重试 | `index.tsx:26-45` |
| 自动刷新 | 所有可刷新查询的 key 以 `REACT_QUERY_KEY.AUTO_REFRESH_QUERY` 开头（`constants/reactQueryKeys.ts:1-8`）；刷新按钮/定时器调用 `useGlobalTimeQueryInvalidate()` → 先 `computeAndStoreMinMax()` 再 `invalidateQueries({queryKey:['AUTO_REFRESH_QUERY', name?]})`（保证同一轮所有查询共享同一 min/max） | `store/globalTime/useGlobalTimeQueryInvalidate.ts:20-36` |
| 刷新中的状态回写 | 监听 queryCache 的 `queryUpdated/success` 事件更新 `lastRefreshTimestamp`（给"刷新中"指示器用） | `store/globalTime/useQueryCacheSync.ts:13-50` |
| 缓存时长 | 常量集中：`DASHBOARD_CACHE_TIME=30_000`、`DASHBOARD_CACHE_TIME_ON_REFRESH_ENABLED=0`（注释：否则自动刷新时 OOM）、`FIELD_API_CACHE_TIME=60_000`、`INFRA_MONITORING_DETAILS_CACHE_TIME=1_000` | `constants/queryCacheTime.ts:1-10` |
| 分页保持 | `keepPreviousData: true` + `cacheTime` 随是否自动刷新切换（列表面板换页不闪空） | `pages/DashboardPage/DashboardContainer/hooks/usePanelQuery.ts:255-270` |
| 建议/字段值 | `keepPreviousData: true` + `FIELD_API_CACHE_TIME`，key = `[FIELD_VALUES_SUGGESTION, builderQueryType, config]`，`select` 归一化 | `hooks/querySuggestions/useFieldValuesSuggestion.ts:32-50` |
| 变更失效 | 手写 `queryClient.invalidateQueries([KEY])`（全仓 136 处，非生成）；orval mutation options 里也内置 `setQueryData/getQueryKey` 失效模板 | `container/RoutingPolicies/useRoutingPolicies.ts:174`、`api/generated/services/saved-view/index.ts:144` |
| 去重/取消 | orval fetcher 全部带 `signal?: AbortSignal`；`getQueryRangeV5(props, signal, headers)` | `api/generatedAPIInstance.ts`、`api/v5/queryRange/getQueryRange.ts:17` |
| 慢请求告警 | 响应拦截器统计耗时 >5000ms 发 `SLOW_API_WARNING` → AppLayout 通知 | `api/index.ts:31-52` |

### 3.6 `api/` 目录清单（「query 定义文件」在哪）

| 目录 | 文件数 | 职责（是否 orval 生成） |
|---|---|---|
| `api/generated/services/*` | 37 个 service + `sigNoz.schemas.ts` | **生成**：所有 OpenAPI 端点（`logs/querier/dashboard/saved-view/fields/preferences/users/rules/channels/downtimeschedules/quick-filter/routepolicies/role/serviceaccount/inframonitoring/spanmapper/tracedetail/stats/gateway/zeus/...`） |
| `api/v5/` | 7 | **手写**：`queryRange/{getQueryRange,prepareQueryRangePayloadV5,convertV5Response,constants}` + `v5.ts` —— 查询请求/响应转换核心 |
| `api/v1/` | 11 | 手写：`user/preferences/{list,get,update}`、`org/preferences/{list,update}`、`version/{get,getLatestVersion}`、`features/list`、`register/post`、`download/downloadExportData` |
| `api/v2/` | 4 | 手写：`sessions/{context/get,delete,email_password/post,rotate/post}`（刷新令牌链路） |
| `api/querySuggestions/` | 6 | 手写：字段键/字段值/键建议（被 `hooks/querySuggestions/*` 包一层 react-query） |
| `api/dynamicVariables/` | 4 | 手写：dashboard 变量的键/值 |
| `api/browser/` | 8 | `localstorage/{get,set,remove}` 等浏览器能力 |
| 其它 | — | `alerts/`(patchRulePartial)、`dashboard/`(substitute_vars)、`errors/`(5)、`Integrations/`(5)、`messagingQueues/`(7)、`metrics/`(5)、`pipeline/`(3)、`routingPolicies/`(4)、`settings/`(5)、`trace/`(2)、`traceFunnels/`、`changelog/`、`common/logEvent`、`disks/`、`thirdPartyApis/`、`ai-assistant/`（SSE） |

根级文件：`api/index.ts`（axios 实例与拦截器）、`api/generatedAPIInstance.ts`（orval 用）、`api/ErrorResponseHandler{,V2,ForGeneratedAPIs}.ts`（错误归一）、`api/utils.ts`（`Logout`）、`api/interceptors.test.ts`。

### 3.7 `providers/` 清单

| Provider | 职责 | 文件 |
|---|---|---|
| `AppProvider` | 用户、角色（由 authz 推导）、`activeLicense`/`trialInfo`、feature flags、org/user preferences、`changelog`；预检 `getGlobalConfig` 判定 impersonation(no-auth) 模式 | `providers/App/App.tsx:60-360` |
| `TimezoneProvider` | 时区格式化（`formatTimezoneAdjustedTimestamp`） | `providers/Timezone.tsx` |
| `QueryBuilderProvider` | **查询构造器状态机**：`currentQuery/supersetQuery/stagedQuery`、`redirectWithQueryBuilderData`（URL 写入）、`handleRunQuery`、`handleSetConfig` | `providers/QueryBuilder.tsx:972` |
| `EventSourceProvider` | Live tail（`EventSourcePolyfill`，心跳超时、断线重连、401 刷新） | `providers/EventSource.tsx:36-60` |
| `ErrorModalProvider` / `cmdKProvider` / `Alert` | 全局错误弹窗、命令面板、告警上下文 | `providers/ErrorModalProvider.tsx`、`providers/cmdKProvider.tsx`、`providers/Alert.tsx` |
| `preferences/*` | 面板偏好（logs/traces/ai observability）的 loader + sync + updater 三段式，按 `allowedScopes` 校验 | `providers/preferences/{loader,sync,updater,configs}/*` |
| `Dashboard/store/dynamicVariableSuggestions` | dashboard 变量建议（供查询构造器补全） | `providers/Dashboard/store/dynamicVariableSuggestions.ts` |

---

## 4. 查询语言（DSL / AST / 后端请求）

### 4.1 后端契约：v5 `CompositeQuery`（AST 根）

`types/api/v5/queryRange.ts`：

```ts
QueryRangeRequestV5 {                       // :325
  schemaVersion: string
  start: number                             // epoch ms
  end: number
  requestType: 'scalar'|'time_series'|'trace'|'raw'|'distribution'|''
  compositeQuery: { queries: QueryEnvelope[] }   // CompositeQuery :319
  variables?: Record<string, { type: 'query'|'dynamic'|'custom'|'text', value: any }>
  formatOptions?: { formatTableResultForUI: boolean; fillGaps?: boolean }
}

QueryEnvelope {                             // :309
  type: 'builder_query'|'builder_ai_query'|'builder_trace_operator'|'builder_formula'
      | 'builder_sub_query'|'builder_join'|'clickhouse_sql'|'promql'
  spec: BuilderQuery | QueryBuilderFormula | QueryBuilderJoin | PromQuery | ClickHouseQuery
}
```

`BuilderQuery` 分为 `TraceBuilderQuery | LogBuilderQuery | AuditBuilderQuery | MetricBuilderQuery | MeterBuilderQuery`（`:227-254`），共享 `BaseBuilderQuery`（`:206-225`）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `filter` / `having` | `{ expression: string }`（`:138`、`:142`） | **过滤条件是字符串 DSL**，不是结构化 JSON |
| `groupBy` / `order` | `TelemetryFieldKey[]` / `OrderBy[]`（`key`+`direction`） | 字段带 `fieldContext/fieldDataType/signal/isIndexed` 元数据（`:126`） |
| `aggregations` | 按信号不同：`TraceAggregation{expression,alias}`、`LogAggregation` 同形、`MetricAggregation{metricName,temporality,timeAggregation,spaceAggregation,reduceTo}` | 聚合本身也是**字符串表达式**（`count()`、`sum(x) as 'y'`） |
| `selectFields` / `limit` / `limitBy` / `offset` / `cursor` | 分页与列选择 | `raw` 类型用 cursor 分页 |
| `secondaryAggregations` / `functions` / `stepInterval` / `legend` / `bucketOptions` | 二次聚合、函数管道（`cutOffMin`…`anomaly`）、步长、图例、heatmap 桶 | `FunctionName` 枚举 `:67-84` |

> 判断：重写时**不要**自定义一套查询模型，直接按 v5 契约建模。后端接收的就是这份 JSON（`/api/v5/query_range`）。

### 4.2 过滤表达式语法（ANTLR）

- 运行时：`antlr4@4.13.2`；生成的 Lexer/Parser/Listener/Visitor 在 `parser/FilterQuery{Lexer,Parser,Listener,Visitor}.ts` + `parser/FilterQuery.interp`（token 表：`LPAREN/RPAREN/LBRACK/RBRACK/COMMA/EQUALS/NOT_EQUALS/NEQ/LT/LE/GT/GE/LIKE/ILIKE/BETWEEN/EXISTS/REGEXP/CONTAINS/IN/NOT/AND/OR`，`parser/FilterQuery.interp:1-40`）。
- 原始语法文件（`.g4`）**不在快照内**（未验证），只能从 `.interp` 与 parser 推断。
- 操作符白名单在 `constants/antlrQueryConstants.ts`：`OPERATORS`（`IN/LIKE/ILIKE/REGEXP/EXISTS/CONTAINS/BETWEEN/NOT/=/!=/>=/>/<=/<`，`:1-16`）、`QUERY_BUILDER_FUNCTIONS`（`has/hasAny/hasAll/hasToken/search`，`:47-53`）、`DEPRECATED_OPERATORS`（`regex/nin/nregex/nlike/nilike/nexists/ncontains/nhas…` 需映射回新写法，`:63-74`）、`negateOperator()`。
- 校验：`utils/queryValidationUtils.ts:1` 用 Lexer+Parser + 自定义 `QueryErrorListener` 收集 `{message,line,column,offendingSymbol,expectedTokens}`，供错误下划线与"expecting …"提示。
- 补全：`utils/queryContextUtils.ts`（1728 行）在光标处判定「当前是 key / operator / value / 逗号后」，`components/QueryBuilderV2/QueryV2/QuerySearch/QuerySearch.tsx` 用 CodeMirror `autocompletion` 把字段/值/操作符/最近查询塞进候选。
- 词法工具：`utils/tokenUtils.ts`（`isOperatorToken/isFunctionOperator/isNonValueOperator`）、`utils/stringUtils.ts`（`isQuoted/unquote`）。

**Trace operator 子语言**（父子关系算子）：`parser/TraceOperatorParser/TraceOperatorGrammar*.ts` + `constants/antlrQueryConstants.ts:18-38`：`&&`、`||`、`NOT`、`=>`（直接后代）、`->`（间接后代），并带优先级表。

### 4.3 TagFilter ↔ expression（双向）

`components/QueryBuilderV2/utils.ts`：

| 函数 | 行 | 作用 |
|---|---|---|
| `convertFiltersToExpression(TagFilter) → {expression}` | :104 | chips → DSL 字符串；负责加引号/转义单引号、数组字面量 `[...]`、`$var` 原样输出 |
| `convertExpressionToFilters(expression) → TagFilter` | :199 | DSL → chips（用 ANTLR 解析后按 `AND/OR` 与比较节点还原） |
| `convertFiltersToExpressionWithExistingQuery`、`appendAndClause`、`removeKeysFromExpression`、`removeVariableFromExpression` | :243 :813 :574 :783 | 增量编辑（QuerySearch 的"点选即插入"） |
| `convertHavingToExpression`、`convertAggregationToExpression`、`sanitizeLimit/parseLimit` | :854 :907 :840 :844 | 其他子句的字符串化 |

聚合表达式解析：`lib/query/aggregationExpression.ts:1-46`（`ALIAS`、`DISTRIBUTION_FIELD`、`parseAggregations()` 用正则拆 `fn(args) as 'alias'`）。

### 4.4 表单模型 → 后端请求（管线）

```
UI（components/QueryBuilderV2/*）
  → providers/QueryBuilder.tsx         currentQuery（v1 形态 Query{queryType,builder,promql,clickhouse_sql,id,unit}）
  → hooks/queryBuilder/useGetQueryRange / useGetExplorerQueryRange / lib/dashboard/getQueryResults.ts
  → api/v5/queryRange/prepareQueryRangePayloadV5.ts
        mapPanelTypeToRequestType(panelType)                 :52   // PANEL_TYPES → requestType
        getFilter(queryData)                                 :128  // 用 convertFiltersToExpression 生成 expression
        createBaseSpec / createAggregation                   :160 :246
        convertBuilderQueriesToV5                            :317
        convertTraceOperatorToV5 / convertPromQueriesToV5 / convertClickHouseQueriesToV5   :435 :477 :498
        prepareQueryRangePayloadV5(...)                      :541  // 返回 { queryPayload, legendMap }
  → api/generated/services/querier（useQueryRangeV5）或 api/v5/queryRange/getQueryRange.ts（legacy）
  → api/v5/queryRange/convertV5Response.ts   // 新响应 → 旧图表消费结构（convertNewDataToOld / convertV5ResponseToLegacy）
```

同时存在**双模型**：`types/api/v5/queryRange.ts`（v5 原生）与 `types/api/queryBuilder/queryBuilderData.ts`（v1 的 `IBuilderQuery{ filters: TagFilter, aggregateAttribute, aggregateOperator, groupBy, orderBy, expression }`，`:63-92`）。转换器分别位于 `lib/newQueryBuilder/queryBuilderMappers/mapQueryDataFromApi.ts`、`mapQueryDataToApi.ts`、`mapCompositeQueryFromQuery.ts`、`lib/newQueryBuilder/transformQueryBuilderDataModel.ts`、`utils/compositeQueryToQueryEnvelope.ts`、`utils/convertNewToOldQueryBuilder.ts`。

> 重写建议：**只保留 v5 模型 + 一层 UI 表单模型**，不要迁移两套 mapper。`prepareQueryRangePayloadV5.ts`（686 行）是唯一需要保真的模块。

### 4.5 查询构造器 UI 的可配置面（重写要保留的抽象）

`components/QueryBuilderV2/queryBuilderFields.types.ts`：

- `QueryBuilderField`（`:8-24`）：`aggregation, step_interval, functions, group_by, having, order_by, limit, legend_format, reduce_to, bucket_options, formula, additional_queries, trace_operator`（枚举值同时是 `data-testid="query-add-on-<value>"`，属 DOM 契约）。
- 调用方只能**收窄**：`QueryBuilderFieldsConfig = { [field]: {state:'hidden'} | {state:'disabled', reason} | {state:'pinned', placeholder?} }`（`:39-50`）；`resolveQueryBuilderField`（`queryBuilderFields.utils.ts:40`）合成。
- `SyncedQueryBuilderField`（`:27`）：面板内多查询共享同值（groupBy/orderBy/having/limit/step/reduceTo）。

`QueryBuilderV2` 入参（`components/QueryBuilderV2/QueryBuilderV2.tsx:36-49`）：`config`（`queryVariant:'static'|'dynamic'`）、`panelType`、`fieldsConfig`、`allowedDataSources`、`isRawQuery`、`showOnlyWhereClause`、`showTraceOperator`、`signalSourceChangeEnabled`、`savePreviousQuery`。

### 4.6 第二套 DSL：列表过滤（后端 `list_filter`）

`components/ListFilter/dsl/*`（1600 行，纯函数、无 React）：语法如
`name CONTAINS 'text' | created_by = 'a@b.com' | created_by IN ['a','b'] | updated_at >= '2026-06-01T00:00:00.000Z' | locked = true`，任何非保留键都被当作动态标签键。文件职责：`dslGrammar.ts`（字段表/操作符表，注释要求与后端 `pkg/types/dashboardtypes/list_filter.go` 同步）、`dslTokenizer.ts`、`dslSuggestions.ts`、`filterQuery.ts`（`clause/compose/parse/splice`，注释强调「query string 是唯一真源」）。使用方：`pages/DashboardsListPage/list.config.ts`（内置视图 mine/pinned/recent/all）、saved views。

> 这是一个**可以照抄的范式**：DSL 字符串作为 URL/接口真源 + 纯函数构建 + 独立建议器。

### 4.7 v1 遗留（需注意但不建议移植）

`container/QueryBuilder/`（只剩 `components/{DataSourceDropdown,Formula,QBEntityOptions,QueryFunctions,RunQueryBtn,SpaceAggregationOptions,ToolbarActions}` + `filters/*` + `rawQueryEditors`）、`hooks/queryBuilder/*`（23 个 hook，多数是 v1 语义）、`lib/newQueryBuilder/queryBuilderMappers/*`。v1 的 `IBuilderQuery.filters`（`TagFilter{items: TagFilterItem[], op}`）仍是 chips 的内部形态，因此**它作为"UI 中间模型"还需要保留**。

---

## 5. URL / 状态同步（对 P1-2「URL 真源」最有参考价值）

### 5.1 三套读法，各有历史包袱

| 机制 | 位置 | 特点 |
|---|---|---|
| `useUrlQuery()` | `hooks/useUrlQuery.ts:4` | `useMemo(() => new URLSearchParams(useLocation().search))` —— 依赖 router 的 location，nuqs shallow 写入后**会滞后** |
| `useUrlQueryData<T>(key, default)` | `hooks/useUrlQueryData.ts:7-58` | 读 `JSON.parse` + 写回时**新建** `URLSearchParams(window.location.search)` 再 `safeNavigate`（避免基于过期 location 拼接） |
| nuqs | `store/globalTime/useUrlSync.ts:46`（`useQueryStates`）、`hooks/useUrlSearchState.ts:25`、`pages/UnAuthorized`、`VariablesBar`、`NotificationChannels` | 声明式 parser + `history: 'replace'/'push'`；默认 `shallow: true` → 只 `history.replaceState`，**router 不知道自己变了** |

### 5.2 关键坑与已有解法（可直接复用）

1. `utils/getUnstableCurrentSearchParams.ts:1-40`：整段注释解释 nuqs shallow 写入导致 `useLocation().search` 滞后，提供「读 `window.location.search` 的即时快照」函数，并要求**不要**把它当 hook 依赖（"DO NOT USE IT FOR useEffect/useCallback dependencies"）。
2. `hooks/useSafeNavigate.ts:17-104`：同 URL 抑制（`areUrlsEffectivelySame`:17 对 `compositeQuery` 做**归一化比较**——`JSON.parse` 后删掉 `id` 字段再 `isEqual`），避免查询每次 `uuid()` 变化触发无意义导航；另有 `isDefaultNavigation` 判断「是否只是补默认参数」；hook 本体在 `:93`。
3. `providers/QueryBuilder.tsx:972-1055 redirectWithQueryBuilderData`：把整棵查询树 `encodeURIComponent(JSON.stringify(query))` 塞进 `compositeQuery`，同时重置 `pagination.offset=0`、删除 `activeLogId`，可选 `replace/newTab`。
4. 页面归属保护：`hooks/queryBuilder/useShareBuilderUrl.ts:14-40` 用 `ownerPathname` ref，防止「tab 切换瞬间旧页面把查询写到新路由的 URL 上」。
5. 归一化 + 回写：`providers/QueryBuilder.tsx:1130-1150` 在 URL 里的 compositeQuery 被 normalize（补字段/清理未知字段）时，用 `replace: true` 回写修好的版本。
6. 时间参数：`useUrlSync` 用 `relativeTime` 或 `startTime/endTime`（**秒**，内部纳秒）二选一，`history:'replace'`，并在 unmount 时可选清除；`resetToParentTime` 通过 `shouldClearUrlParams` 标志让 URL 侧清空而不是同步。

### 5.3 参数表

`constants/query.ts:QueryParams`：`interval, startTime, endTime, service, error, operation, kind, latencyMin/Max, selectedTags, aggregationOption, entity, resourceAttribute, graphType, widgetId, order, q, activeLogId, timeRange, compositeQuery, panelTypes, pageSize, viewMode, selectedFields, linesPerRow, viewName, viewKey, expandedWidgetId, integration, pagination, relativeTime, alertType, ruleId, consumerGrp, topic, partition, selectedTimelineQuery, ruleType, configDetail…`（`:1-40+`）。

时间 URL 序列化：`utils/timeUrlParams.ts:timeParamsFromGlobalTime()`（供需要手动拼时间的跳转用，`hooks/useTimeSearchParams.ts:11`）。

---

## 6. 性能手段

| 手段 | 实现 | 位置 |
|---|---|---|
| 虚拟化表格 | `TanStackTableView`：TanStack Table（core row model）+ `TableVirtuoso`；列宽/列 pin/列 DnD/列显隐、`useResetScroll`、`useRecoverFromEmptyPage`、`useRowKeyData`、`chromePerformanceMeasureTanstackTable` 打点 | `components/TanStackTableView/index.tsx:17`、`TanStackTable.tsx:129,308-360` |
| 虚拟化列表 | `react-virtuoso`（43 文件）：日志、trace 列表、通知渠道、告警列表等；`OverlayScrollbar isVirtuoso` 分支接入自定义滚动条 | `container/LogsExplorerList/index.tsx:4,120+`、`components/OverlayScrollbar/OverlayScrollbar.tsx:20-45` |
| 自动页大小 | `useCalculatedPageSize`（按容器高度算行数，常量 36/36/62、范围 5–100）+ `usePreferredPageSize.store`（zustand 持久化到 localStorage） | `components/TanStackTableView/useCalculatedPageSize.ts:6-10`、`usePreferredPageSize.store.ts:6` |
| 大日志行 | 单行 `-webkit-line-clamp: ${linesPerRow}`（可选 `white-space: nowrap`），文本先 sanitize 再 `dangerouslySetInnerHTML`；`memo(RawLogView)`；属性拼接全部 `useMemo` | `components/Logs/RawLogView/index.tsx:82,151,194,215`、`styles.ts:83-91` |
| 日志分页 | 触底加载：`useLogsData` 累积 `logs`、`handleEndReached(index)`（`:172`）；`LogsLoadingFooter` 骨架；`useScrollToLog` 定位 | `hooks/useLogsData.ts:36,172`、`container/LogsExplorerList/index.tsx` |
| 请求去抖 | `useDebounce(value, delay)`（默认 500ms，`hooks/useDebounce.tsx:3`）；`useDebouncedFn(fn, wait=100, {leading,trailing})`（lodash debounce 包装，`hooks/useDebouncedFunction.ts:23`）；用于字段搜索、指标搜索、筛选输入（75 处引用） | 同上 |
| 输入侧去抖 | `QuerySearch` 内部：字段/值建议各用一个 `debounce(fn, SUGGESTION_FETCH_DEBOUNCE_MS)`，指标名用 `useDebounce` | `components/QueryBuilderV2/QueryV2/QuerySearch/QuerySearch.tsx:318,410,655` |
| 请求取消 | 生成 client 全量支持 `AbortSignal`；`ErrorResponseHandler` 忽略取消错误 | `api/generated/services/*` |
| 缓存/分页保持 | 见 §3.5（`keepPreviousData`、`cacheTime`、`staleTime: Infinity` for dashboard 定义） | `pages/DashboardPage/DashboardContainer/hooks/useDashboardFetch.ts:40` |
| 渲染削减 | 大量 `memo()`（`RawLogView`、`QueryBuilderV2`、`TanStackTable`…）、`useMemo` 生成 queryKey（避免深比较失效） | `components/QueryBuilderV2/QueryBuilderV2.tsx:36` |
| 代码分割 | `lazyRetry(() => import(...))`（`utils/lazyWithRetries.ts`）+ `components/Loadable`；AI 助手/changelog 按需加载 | `container/AppLayout/index.tsx:104-115`、`components/Loadable/index.tsx` |
| 长任务监测 | `lib/chromePerformanceDevTools.ts`（`chromePerformanceNow/Measure`）用于表格渲染打点 | `components/TanStackTableView/perfDevtools.ts` |

**没有的东西**（重写时可考虑补）：Web Worker（全仓无 `new Worker` 业务用法）、日志正文的增量 diff 渲染、`@tanstack/react-virtual` 的直接使用（依赖在但主要用 virtuoso）。

---

## 7. 清单①：必须移植的底座能力

### 7.1 设计系统与主题

1. `@signozhq/design-tokens` 的 CSS 变量接入方式（`styles.scss:1-8`）+ `Color`/`Spacing` TS 常量。
2. `useThemeConfig()` 的 antd 主题映射（`hooks/useDarkMode/index.tsx:152`）——若重写仍用 antd，否则把它翻译成新库的 theme。
3. `ThemeProvider`（含 `prefers-color-scheme` 跟随 + localStorage 持久化 + body class 切换）。
4. `periscope/components` 25 个布局/展示原语（尤其 `Flex/Row/Col/Layout/FloatingPanel/ResizableBox/DataStateRenderer/DataViewer/JsonView/TrimmedText/LineClampedText`）。
5. z-index 契约（`styles.scss:861-874`）：dropdown 1050 / dialog 1001，两套库并存时的唯一解法。

### 7.2 应用骨架

6. Provider 层次（`app/AppProviders.tsx` + `app/AppShell.tsx` 的分层原则，注释已写明"哪些能放这里"）。
7. Data Router + `createGatedRoutes` + `RouteGate`（按 route key 开关 + 静态路由表）。
8. `AppLayout` 骨架（SideNav / TopNav / OverlayScrollbar / BottomStrip / 全屏路由判定），但**剥离商业 banner**。
9. `OverlayScrollbar` + `TypicalOverlayScrollbar` / `VirtuosoOverlayScrollbar`。
10. `useKeyboardHotkeys` + `GlobalShortcuts` 常量 + `ShiftOverlay`/`cmdKPalette`。
11. Toast/通知：二选一（推荐 `@signozhq/ui/toast` + `AppToaster`），但 `useNotifications` 的接口形状要保留。

### 7.3 状态与数据

12. `store/globalTime`（zustand）：`selectedTime`/纳秒约定/`getMinMaxTime` 5s 对齐/`getAutoRefreshQueryKey`/`createGlobalTimeStore` 的 `name`+`parentStore` 能力。
13. `useGlobalTimeQueryInvalidate` + `useQueryCacheSync`（刷新语义：先算时间再失效 + 监听成功回写时间戳）。
14. `constants/reactQueryKeys.ts` + `constants/queryCacheTime.ts` + QueryClient 默认值（`index.tsx:26`）。
15. orval 生成管线（`pnpm generate:api`）+ `GeneratedAPIInstance` + 统一错误信封 `ErrorV2Resp` → `APIError`。
16. axios 拦截器三件套：token 注入、base path 前缀改写、401 → rotate → 重放。
17. `providers/App` 的「登录态 + 角色 + 许可 + feature flag + 用户偏好」聚合上下文（去掉 billing/host 部分）。
18. `providers/preferences` 的 loader/sync/updater 三段式（面板偏好持久化）。

### 7.4 查询语言（核心资产）

19. v5 契约类型 `types/api/v5/queryRange.ts`（全 451 行）。
20. `parser/FilterQuery*` + `parser/TraceOperatorParser/*`（ANTLR 生成物）+ `constants/antlrQueryConstants.ts`。
21. `utils/queryValidationUtils.ts`、`utils/queryContextUtils.ts`（1728 行，光标上下文判定）、`utils/tokenUtils.ts`、`utils/stringUtils.ts`。
22. `components/QueryBuilderV2/utils.ts` 的 expression ↔ filters 双向转换（973 行）。
23. `api/v5/queryRange/prepareQueryRangePayloadV5.ts`（686 行）+ `convertV5Response.ts`。
24. `components/QueryBuilderV2/QueryBuilderV2.tsx` + `queryBuilderFields.types.ts`（字段声明/收窄模型）+ `QuerySearch`（CodeMirror 补全）。
25. `components/QueryBuilderV2/QueryV2/*` 各子句编辑器（aggregation/groupBy/having/orderBy/limit/legend/reduceTo/step/traceOperator）。
26. `lib/query/builderSlot.ts`（QUERY_BUILDER / AI_QUERY_BUILDER 双槽位 + `foldAISlot`）。
27. `components/ListFilter/dsl/*`（列表过滤 DSL，纯函数 + 建议器）。
28. `hooks/querySuggestions/*`（字段键/字段值/键建议，带 `keepPreviousData` 与 60s 缓存）。

### 7.5 URL 真源（P1-2 直接相关）

29. `utils/getUnstableCurrentSearchParams.ts`（nuqs shallow 的即时快照）。
30. `hooks/useSafeNavigate.ts`（同 URL 抑制 + `compositeQuery` 归一化比较）。
31. `hooks/useUrlQueryData.ts`（JSON 编解码 + 基于 window.location 重建 URL）。
32. `store/globalTime/useUrlSync.ts`（relativeTime / startTime-endTime 二选一 + replace + unmount 清理 + `shouldClearUrlParams`）。
33. `providers/QueryBuilder.redirectWithQueryBuilderData`（查询树 ↔ `compositeQuery` 编码、分页重置、`activeLogId` 清理）。
34. `hooks/queryBuilder/useShareBuilderUrl.ts`（ownerPathname 归属保护）。
35. `constants/query.ts:QueryParams`（参数名单一真源）。

### 7.6 表格与日志

36. `TanStackTableView`（含 `useColumnState/useColumnDnd/useFlatItems/useEffectiveData/useResetScroll/useRecoverFromEmptyPage/useCalculatedPageSize/usePreferredPageSize.store`）。
37. `OverflowBadges` / `TooltipScrollArea` / `TextToolTip` / `OverflowValuesTooltip`。
38. `components/Logs/*`（RawLogView/ListLogView/TableView/LogStateIndicator/AddToQueryHOC/LogsLoadingFooter）。
39. `components/LogDetail`（含 `useLogNavigation`、高亮、上下文查询）。
40. `hooks/useLogsData.ts` + `container/LogsExplorerList`（虚拟化 + 触底加载）作为列表页范式。
41. `providers/EventSource`（Live tail）。
42. `components/FieldsSelector` + `components/QuickFilters`（字段/筛选交互）。
43. `components/ListViews` + `container/SavedViews`（列表视图/保存视图骨架，含 `clientFilter` 内置视图）。
44. `hooks/useDebounce` / `useDebouncedFunction` / `useIntersectionObserver`（若沿用触底加载方式）。
45. `components/Editor`(Monaco) / `CodeBlock` / `MarkdownRenderer` / `MarkdownEditor`。
46. `components/RouteTab`、`components/DetailsPanel`、`components/Header`/`HeaderRightSection`（share URL）。

---

## 8. 清单②：可以不移植（Cloud / SaaS / 多租户 / 付费 / 增长）

| 类别 | 组件/模块 | 依据 |
|---|---|---|
| 付费与账单 | `container/BillingContainer/*`、`components/AddCreditCardModal`、`components/RefreshPaymentStatus`、`pages/License/*`、`container/Licenses/*`、`GeneralSettingsCloud`、`SubscriptionManagePermissions`、`api/generated/services/{subscriptions,licenses}`、`providers/App` 中的 `activeLicense/trialInfo` 状态机 | 全部围绕订阅/试用/许可 |
| 多租户组织 | `container/MembersSettings`、`container/OrganizationSettings`、`components/{MembersTable,InviteMembers,EditMemberDrawer,CreateServiceAccountModal,ServiceAccountsTable,ServiceAccountDrawer,RolesSelect}`、`pages/{MembersSettings,ServiceAccountsSettings}` | 组织成员与服务账号管理 |
| 企业 RBAC | `lib/authz/**`（含 devtools 浮窗）、`container/RolesSettings`、`RolePermissions` 配置、`AuthDomain` 相关（`api/generated/services/{authdomains,authz,role}`） | 企业版权限系统；重写若保持单角色可整体丢弃（保留 `AuthZGuard` 空实现以维持组件签名即可） |
| Cloud-only 基础设施 | `container/CustomDomainSettings`、`components/CloudIntegrations`、`api/generated/services/{cloudintegration,gateway,zeus,hosts}`、`useGetHosts` 多实例切换（`utils/signozInstanceUrl`） | 云控制面 / 多实例 |
| 增长与运营 | `ChangelogModal` + `api/changelog/*`、`container/OnboardingQuestionaire`、`launchChatSupport`(Pylon)、`Container/Home` 的 strip 指标、`posthog-js`、`@sentry/*`（可视需要保留 Sentry 错误上报） | 增长/客服/埋点 |
| 商业化告警横幅 | `trial-expiry-banner` / `payment-failed-banner` / `workspace-restricted-banner` / 慢 API 升级提示（`AppLayout:430-487` 状态 + `:502-545` 慢请求 + `:593-816` 渲染） | 付费转化 |
| 产品特定（非底座） | `components/Noz`、`container/AIAssistant/*` + `@signozhq/noz-client`、`container/{CeleryOverview,CeleryTask,MessagingQueues,MessagingQueueHealthCheck}`、`TraceFunnels`、`LLMObservability`、`MeterExplorer`、`AuditLogs`（企业特性）、`MCPServerSettings` | 属于业务页面，不属于底座 |
| 遗留可弃 | redux 的 `store/{index.ts,reducers,actions}`（除 `app` 版本信息外）、`components/GlobalTimeStoreAdapter`、`api/v5/queryRange/getQueryRange.ts`（已 deprecated）、`lib/newQueryBuilder/queryBuilderMappers/*`（若只保留 v5）、`container/ResourceAttributesFilter`（被 V2 取代）、`container/QueryBuilder/components/*`（v1 UI 残留） | 双写/过渡代码 |
| 双设计系统其一 | 若重写选定 `@signozhq/ui`，则 `antd` 的 `ResizeTable`/`MembersTable`/`SignozModal`/`NewSelect` 等可整体替换为 `TanStackTableView` + `@signozhq/ui/{dialog,select,combobox}` | 消除双轨 |

---

## 9. 未验证 / 无法从本快照确认

1. **构建配置**：`vite.config.ts`、`tsconfig.json`、路径别名（源码中出现 `@/assets/...`、`@/storybook/...`，别名规则未验证）、code-splitting 策略、`orval.config.ts`（生成器 input/output/openapi 源）。
2. **`@signozhq/*` 包内容**：token 的**具体色值**、`@signozhq/ui` 组件的 props/变体、`icons` 的完整集合都只能通过使用点反推。
3. **ANTLR `.g4` 语法源文件**未包含（只有生成物与 `.interp`）；`parser/FilterQuery.interp` 是推断依据。
4. **后端 bounded context**：`list_filter.go`、`pkg/querybuilder` 等后端代码不在快照内，DSL「前端语法 ↔ 后端允许集」的同步关系按注释推断。
5. **redux 遗留 slice 的活跃度**：`store/actions/*` 的 thunk 是否仍被调用未逐一核对（未验证）。
6. **`@tanstack/react-virtual`** 是否仍有直接使用点：只确认依赖存在，未找到明确 import（未验证）。
7. **测试基线**：`*.test.ts(x)` 1222 个、stories 144 个存在，但 jest/storybook 配置不在快照内，无法运行验证（按要求也未运行）。
8. `DASHBOARD_PANEL_EDITOR`、部分 `ROUTES` 常量的完整列表未逐一展开（`constants/routes.ts` 未全量阅读）。

---

## 附录 A：`components/` 全量索引（94 目录 + 1 文件，字母序）

> 「层」列：**D**=设计原语/通用控件，**T**=表格列表，**L**=日志，**Q**=查询构造器，**V**=可视化，**C**=云/商业化，**P**=产品页面专用件。

| 目录 | 层 | 一句话职责 |
|---|---|---|
| `AddCreditCardModal` | C | 添加信用卡弹窗（Stripe 跳转前） |
| `AlertBreadcrumb` | P | 告警详情面包屑 + `BreadcrumbItem` |
| `AlertDetailsFilters` | P | 告警详情页过滤器条 |
| `Alerts` | P | 告警页小组件集合：`constants.ts`（严重级→Badge 颜色）、`LabelColumn`（标签列/标签徽章）、`ErrorEmptyState`、`NoResultsEmptyState` |
| `AppLoading` | D | 全屏启动 loading |
| `AppToaster` | D | `@signozhq/ui/toast` 的 `<Toaster>` 单例 |
| `AuthError` | D | 认证错误占位页 |
| `AuthPageContainer` | D | 登录/注册页外壳（`AuthHeader`/`AuthFooter`） |
| `BackHeader` | D | 返回按钮 + 标题行 |
| `Badges` | D | 可增删的标签输入（antd Tag 风格） |
| `CeleryOverview` | C | Celery 概览表 + 配置项 |
| `CeleryTask` | C | Celery 任务详情（Drawer + 图表 + 配置） |
| `ChangelogModal` | C | 版本更新说明弹窗 |
| `ChangePercentagePill` | D | 环比涨跌药丸 |
| `CloudIntegrations` | C | 云服务数据采集配置（`CloudServiceDataCollected`） |
| `cmdKPalette` | D | Cmd-K 命令面板（`@signozhq/ui/command`） |
| `CodeBlock` | D | 代码块（语法高亮 + 复制） |
| `CreateServiceAccountModal` | C | 创建服务账号 |
| `CustomTimePicker` | D | 自定义时间范围选择（含时区选择器） |
| `DeleteConfirmModal` | D | `useDeleteConfirm()` 确认删除 |
| `DetailsPanel` | D | 右侧详情抽屉（`DetailsHeader` + `DetailsPanelDrawer` + `useDetailsPanel`） |
| `DotGrid` | D | 装饰点阵背景（含彩蛋） |
| `DownloadOptionsMenu` | T | 下载/导出选项（格式、列范围） |
| `DraggableTableRow` | T | `react-dnd` 表格行拖拽 |
| `EditMemberDrawer` | C | 编辑组织成员 |
| `Editor` | D | Monaco 编辑器封装（主题跟随明暗） |
| `ErrorBoundaryHOC` | D | `withErrorBoundary()` 高阶组件 |
| `ErrorInPlace` | D | 局部错误占位（不打断整页） |
| `ErrorModal` | D | 全局错误弹窗（`ErrorContent`） |
| `ErrorPopover` | D | 错误气泡 |
| `ExportMenu` | D | 面板/图表导出（CSV/PNG/复制，`hooks/useExportData`） |
| `FieldsSelector` | Q/T | 字段选择浮层（已选/其它，带搜索去抖） |
| `GlobalTimeStoreAdapter` | D | redux→zustand 时间迁移垫片（重写可删） |
| `Graph` | V | Chart.js 封装 |
| `Header` | D | 页面头布局壳（左/右槽） |
| `HeaderRightSection` | D | 头部右侧动作：AI、公告、分享、反馈 |
| `HttpStatusBadge` | D | HTTP 状态码徽章（按 2xx/3xx/4xx/5xx 着色） |
| `Input` | D | `antd Form.Item + Input` 包装（size=small 默认） |
| `InputWithLabel` | D | 带标签 + 初始值的输入 |
| `InviteMembers` | C | 批量邀请成员表单 |
| `LaunchChatSupport` | C | Pylon 客服唤起按钮 |
| `LearnMore` | D | 外链「了解更多」 |
| `ListFilter` | T | 列表过滤器（`FilterZone` chips、`SearchBar`、`InvalidQueryState`、`dsl/*` 纯函数 DSL） |
| `ListViews` | T | 列表视图骨架（`types.ts` 契约 + `ViewsRail` 视图条 + `ListHeaderZone`/`ListStatusBar`/`ListCommandHeader`） |
| `Loadable` | D | `lazy + lazyRetry` 包装 |
| `LogDetail` | L | 日志详情面板（Body/Overview、高亮、上下条导航） |
| `Logs` | L | 日志渲染集合（`RawLogView`/`ListLogView`/`TableView`/`LogStateIndicator`/`AddToQueryHOC`/`LogsLoadingFooter`/`LogLinesActionButtons`） |
| `LogsFormatOptionsMenu` | L | 日志显示格式（字体/行数/换行） |
| `MarkdownEditor` | D | Markdown 编辑（CodeMirror） |
| `MarkdownRenderer` | D | Markdown 渲染（`react-markdown` + `rehype-raw` + `remark-gfm`，`rehypeRaw` 前需 sanitize） |
| `MembersTable` | C | 组织成员表（antd Table） |
| `MessageTip` | D | 行内消息条（带操作） |
| `MessagingQueueHealthCheck` | P | 消息队列健康检查（antd Tree/Modal/Select） |
| `MessagingQueues` | P | 消息队列页专用组件（`MQCommon`） |
| `NewSelect` | D | antd Select 深度封装（`CustomSelect`/`CustomMultiSelect`/远程分页/搜索/清空） |
| `NoAuthBanner` | D | 无认证模式提示条 |
| `NotFound` | D | 404 页（`RouteGate` 兜底） |
| `NotificationChannelsNotFound` | P | 无通知渠道空态（带创建权限判定） |
| `Noz` | C/P | AI 助手吉祥物 SVG（含 tooltip 文案） |
| `OrderBy` | T | 列表排序控件（`ListViewOrderBy`，接 `TelemetryFieldKey`） |
| `OverflowBadges` | D | 宽度内尽量多显示徽章，其余悬停展开 |
| `OverflowInputToolTip` | D | 输入溢出提示 |
| `OverflowValuesTooltip` | D | 多值溢出提示 |
| `OverlayScrollbar` | D | 自定义滚动条统一入口（按 `isVirtuoso` 分流） |
| `PlotTag` | V | 图表角标（queryType + panelType） |
| `QueryBuilderV2` | Q | 查询构造器 v2（字段声明/收窄模型 + `QueryV2/*` 子句编辑器 + CodeMirror 搜索） |
| `QueryCancelledPlaceholder` | Q | 查询被取消的占位 |
| `QueryTypeTag` | Q | 查询类型标签（Query Builder / PromQL / ClickHouse…） |
| `QuickFilters` | Q | 左侧快捷筛选（可配置/可拖拽/按数据源） |
| `RefreshPaymentStatus` | C | 支付状态轮询刷新 |
| `ResizeTable` | T | antd Table + 列宽拖拽 + 列排序（老表格） |
| `RolesSelect` | C | 角色选择 |
| `RouteTab` | D | 路由即 tab 的容器（Settings 借它做子路由） |
| `ServiceAccountDrawer` | C | 服务账号抽屉（`Overview`/`Keys` 两 tab，tab 状态写在 URL：`useQueryState`） |
| `ServiceAccountsTable` | C | 服务账号表（antd Table） |
| `ShiftOverlay` | D | 按住修饰键时的快捷键提示层（`CmdAction`） |
| `SignozModal` | D | antd Modal 统一规格（centered / 672 / "Close"） |
| `SignozRadioGroup` | D | `@signozhq/ui/toggle-group` 实现的单选组 |
| `Spinner` | D | 加载指示（size/tip/height） |
| `TableRenderer` | T | antd Table 列生成/合并工具 |
| `TagBadge` | D | 带最大宽度的标签徽章 |
| `TagKeyValueInput` | D | `key:value` 标签输入 |
| `TanStackTableView` | T | 虚拟化表格（TanStack Table + TableVirtuoso + 列 pin/DnD/持久化/自动页大小） |
| `TextToolTip` | D | 文本溢出 tooltip |
| `TimelineV2` | V | 旧时间轴（现只剩 `utils.ts` 刻度计算） |
| `TimelineV3` | V | 时间轴刻度/区间计算组件 |
| `TimePreferenceDropDown` | D | 时间偏好下拉（自定义/相对） |
| `TooltipScrollArea` | D | 长列表 tooltip 的滚动容器 |
| `TypicalOverlayScrollbar` | D | `overlayscrollbars-react` 普通滚动容器 |
| `Uplot` | V | uPlot 封装（threshold 叠加） |
| `ValueGraph` | V | 单值面板（阈值配色） |
| `VirtuosoOverlayScrollbar` | D | virtuoso + 自定义滚动条桥接 |
| `WarningPopover` | D | 告警/警告气泡 |
| `YAxisUnitSelector` | D | Y 轴单位选择 |
| `Modal.tsx`（文件） | D | antd Modal 最薄包装（`isModalVisible` → `open`） |

**计数核对**：目录 94 个（`ls -d components/*/ | wc -l` = 94）+ 根级 `Modal.tsx`；上表 94 行 + `Modal.tsx` 1 行 = 95，与 `ls components | wc -l` = 95 一致。
