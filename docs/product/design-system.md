# 设计系统与页面规格（融合体）

> 结论先行：**一套 token + 两档密度**。视觉基调取 Langfuse（Radix + Tailwind），
> 数据密集页采用 SigNoz 的密度与布局习惯。不引 SigNoz 的 490 个 SCSS Modules。

---

## 1. 为什么是"一套皮肤 + 两种密度"

| 做法 | 结果 | 取舍 |
|---|---|---|
| 全站 SigNoz 皮肤 | APM 区 1:1 像 SigNoz | 要引 490 个 SCSS + `@signozhq/ui`(rc)，与现有 Tailwind token 冲突；AI 区的可读性被压没 |
| 全站 Langfuse 皮肤 | 统一、干净 | APM 数据密集页留白过多，一屏看不完 30 行 |
| **两档密度（采用）** | 一个产品两种场景 | 需要定义密度档位，实现成本低 |

---

## 2. 两档密度

| token | 紧凑（dense） | 舒适（cozy） | 用在哪 |
|---|---|---|---|
| 行高 | 28px | 36px | 表格/列表 |
| 正文字号 | 13px | 13.5px | — |
| 单元格内边距 | 6px 8px | 10px 12px | — |
| 表头 | 12px / 不加粗 / 不放大写 | 12px / 半粗 | — |
| 数字 | 等宽（tabular-nums） | 同 | 所有指标列 |
| 卡片圆角 | 6px | 8px | — |
| 区域间距 | 8px | 16px | — |
| 适用页面 | APM / 日志 / 指标 / 基础设施 | AI 可观测 / 概览 / 平台 | — |

实现：`@obs/ui` 的 `Table`/`List` 增加 `density="dense|cozy"`（默认 dense），
页面级通过 `data-density` 继承，不做全局开关（避免用户看到"两种密度混在一页"）。

---

## 3. 页面骨架（数据类页面统一）

```
┌ 顶栏（全局：命名空间 / 时间范围 / 主题 / AI 助手）───────────────────────┐
├ 条件栏：signal 芯片 · 时间 · 表达式 · 运行 · 视图切换 · 刷新 ────────────┤
├──────────┬──────────────────────────────────────────────────────┤
│ facets   │ 结果区（List / Table / Chart / Live）                    │
│ 侧栏     │   · 命中数 N（取自接口，可手算）                          │
│ 240px    │   · 空态 / 骨架 / 错误块                                 │
│ 可收起    │                                                      │
└──────────┴──────────────────────────────────────────────────────┘
         点行 → 右侧抽屉（480~640px，不跳页，URL 带 activeId）
```

### 3.1 条件栏规格
- 高度 48px；表达式输入可换行（Shift+Enter），回车提交；
- 非法表达式：**输入框下方就地报错，保留上一次结果**（不清空、不弹 toast）；
- 视图切换不改 `filter/from/to`；视图写进 URL（`?panel=`）。

### 3.2 facets 侧栏规格
- 宽 240px（对齐 SigNoz SideNav），可收起（`?facets=0` + `localStorage['obs:facets']`）；
- 字段白名单（每信号固定）：
  - 日志：`severity / service / host / pod / http.status_code`
  - 链路：`service / status / namespace / agent / app`（按后端真实支持的字段；
    文档曾写 operation/peer.service，但 traces 的过滤白名单没有它们，点了会 400＝假过滤）
  - 错误：`service / type / severity`
- 每个字段默认 Top5，其余合并为「其余 N」；同一字段内不出现空值（空值计入"其余"）；
- 点击值 = 叠加/取消该条件（复用 chips 的同一路径，不另写一套）；
- 生效中的值 `aria-pressed="true"` 且高亮；
- 计数随 filter 重算，受查询 debounce 约束（不在每次击键时发请求）；
- 接口不可用时显示「分类统计不可用」，**不允许用假数字占位**。

一个请求拿全部字段：`POST /api/v1/facets`（多字段一次聚合），不是 N 次请求。

### 3.3 详情抽屉规格
- 宽度：普通 560px，宽内容（prompt/IO）720px；
- 结构：标题（实体芯片 + 时间）→ Tabs（概要 / 字段 / 关联）→ 底部动作（复制链接 / 问 AI）；
- `Esc` 关闭；`j/k` 切换上一条/下一条；URL `?activeId=`；
- 关联区统一用实体芯片（P4），点芯片跳转并保留 namespace/时间窗。

### 3.4 空态 / 骨架 / 错误
| 场景 | 规格 |
|---|---|
| 空态 | 一句解释 + **一个可执行动作**（调整时间 / 清除筛选 / 查看接入指南） |
| 骨架 | >800ms 才出现，保持布局高度 |
| 错误 | 原地错误块：状态码 + 中文原因 + 重试；**保留上一次成功结果** |
| 未接入 | 501 文案明确"未接入"，不给假空表 |

---

## 4. KPI 放哪

| 页面 | KPI |
|---|---|
| 概览 | 保留 KPI 卡（6 个以内） |
| 服务列表 | **不放 KPI 卡**（行内已有 RPS/错误率/P95） |
| 日志 / 链路 / 指标 / 错误 | 不放（命中数在结果区计数即可） |

理由：KPI 卡会把"一屏 30 行"压到 20 行，排查时反而更慢；概览页没有列表，不存在这个问题。

---

## 5. 与既有规范的衔接

- **时间范围**：顶栏唯一入口（`?win=`），页面内控件可覆盖并写回；
- **namespace**：请求层叠加，不出现在 facets 字段里（避免与顶栏重复入口）；
- **env**：记录的数据维度，通过查询/分面过滤，不做顶栏门户切换；
- **主题**：跟随 `[data-theme]`，token 双向别名（Langfuse shadcn / SigNoz ink → 我们的语义 token）；
- **禁止**：新引入 antd / @signozhq/ui / react-query v3 / i18next（ESLint 拦截）。

---

## 6. 落地顺序

1. `@obs/ui` 的 `density` 变体 + token（1 天）
2. facets 后端 + 前端侧栏（日志页先接，1 + 1.5 天）
3. 链路页四视图（复用同一条件栏与 facets，2 天）
4. 服务页 / 服务详情（2 天）
5. 地图 / 错误追踪（2 天）


---

## 6. SigNoz 皮肤层（`src/sig.css`，2026-12-07）

从 SigNoz 源码取值固化的一套 `sg-*` 类，**只改几何与密度，不换 token**（颜色仍走
`--page/--surface/--line/--t1/--t3/--brand/--primary`，深浅色自动跟随）。

依据（源码路径）：
- `components/TanStackTableView/TanStackTable.module.scss`：`border-collapse: separate; border-spacing: 0; table-layout: fixed`，
  cell padding `0.3rem`，`letter-spacing: -0.07px`，单元格 `overflow:hidden; text-overflow: ellipsis`
- `components/TanStackTableView/TanStackHeaderRow.module.scss`：表头 `position: sticky; top: 0`
- `container/ServiceApplication/ServiceApplication.styles.scss`：服务名用 `--bg-robin-500`、`font-weight: 600`、`cursor: pointer`

类名契约（新页面必须复用，不要另造）：

| 类 | 用途 |
|---|---|
| `.sg-page` `.sg-toolbar` `.sg-title` `.sg-sub` | 页面容器 / 顶部工具条 / 标题 / 副标题 |
| `.sg-table` `.sg-th` `.sg-td` `.sg-row` | 表格（sticky 表头、紧凑行、省略号） |
| `.sg-num` `.sg-mono` | 右对齐等宽数字 / 等宽文本 |
| `.sg-chip` `.sg-chip.on` | 过滤芯片（22px、3px 圆角） |
| `.sg-tab` `.sg-tab.on` | 下划线 tab（2px `--brand`） |
| `.sg-split` `.sg-left` | 左查询/facets 栏（240px）+ 右内容 |
| `.sg-panel` `.sg-panel-h` | 面板与面板头（32px） |
| `.sg-badge` `.sg-badge.ok/.warn/.bad` | 状态徽标（11px） |
| `.sg-btn` `.sg-btn.primary` | 小按钮（28px、3px 圆角） |
| `.sg-link` | 可点文本（`--primary`） |

应用进度：服务列表 / 基础设施四页（皮肤车道）；日志 / 指标（logs 车道）。
APM 链路页四视图沿用已有 class，下一轮切换为 `sg-*`。
