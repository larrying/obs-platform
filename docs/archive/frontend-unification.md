# 前端技术框架统一方案（AI 可观测 + APM/日志/指标/基础设施）

> 现状：两套栈 —— 我们的 SPA（**React 19 + 自绘 CSS + ECharts + 自写 ui.tsx 1238 行**）与 SigNoz 复制代码（**React 18 + antd 5 + @signozhq/ui + SCSS Modules + react-query v3**）。
> 用户要求：统一为一套框架。

---

## 0. 先认清三个"不统一"的层

| 层 | 我们的 | SigNoz 的 | 统一难度 |
|---|---|---|---|
| **运行时** | React 19 | React 18 | 中（不能同包；必须选一个） |
| **设计系统/组件** | 自绘 `ui.tsx` + CSS 变量 | `antd` 5（449 文件）+ `@signozhq/ui` rc（845 文件）+ SCSS Modules（490 个） | **最大**（这是 754 个待复制文件的直接依赖） |
| **数据层** | 自写 `fetch` 封装 + `hooks.ts` | react-query v3 + axios + orval 生成 | 中（API 契约已由网关收口） |

**关键判断**：`@signozhq/ui` 是**预发布版（0.4.1-rc.2）**，把它当长期底座风险比 antd 更大；antd 反而成熟但会死锁 5.11。

---

## 1. 三条统一路线

| 路线 | 做法 | SigNoz 复制改造 | 我们 AI 页改造 | 终态依赖 | 总工期（含复制 27 + 网关 14.5 + 回归 6） |
|---|---|---|---|---|---|
| **S1 统一到 SigNoz 栈** | React 18 + antd 5 + @signozhq/ui + react-query v3，把我们的 39 个 AI 功能迁到这套 | **0**（原样） | **15–20 人日**（重写页面 + 21 套 UI 断言按新 DOM 改） | 含 **EOL 的 react-query v3** + **rc 设计系统** | 62–67 |
| **S2 统一到我们栈** | React 19 + 自绘 CSS + ECharts，把 SigNoz 754 文件里的 antd/signozhq 组件全部换成我们的 | **+25 人日**（不只 antd，还有 signozhq 845 文件里的 271 个） | 0 | 无 EOL/rc，但组件能力要追平 | 72–78 |
| **S3 统一到"中间栈"**（推荐） | React 19 + **我们自建 `packages/ui`（12 个基础件，token 化）** + TanStack Table + TanStack Query v5 + ECharts + zod/RHF | 机械替换 import（codemod，**+6 人日**） | **+6 人日**（换组件库，视觉不变） | 无 EOL、无 rc、一套 token | **59–62** |

---

## 2. 为什么推荐 S3：把"统一"落在 **workspace 包** 上

```
packages/
├── ui/          ← 我们自己的设计系统（唯一真源）
│   ├── tokens.css        （--t1/--t2/--surface/--line/--primary + 字号/间距/radii）
│   ├── button.tsx  input.tsx  select.tsx  table.tsx  form.tsx
│   ├── modal.tsx  drawer.tsx  tooltip.tsx  tabs.tsx  badge.tsx  toast.tsx  skeleton.tsx  empty.tsx
│   └── index.ts
├── charts/      ← ECharts 封装（TimeSeries/Histogram/Heatmap/Treemap），全站统一
├── data/        ← TanStack Query v5 client + api client（统一信封/错误/重试）+ zod schemas
└── format/      ← 时间/数字/百分比/持续时长（全站唯一）
```

两个"区"（我们的 SPA 与 `/obs/*` SPA）都只依赖 `packages/*`，**不再各自引 antd / @signozhq/ui / 自写 ui.tsx**。

### 复制代码时的替换映射（机械、可 codemod）

| SigNoz 里 | 替换为 |
|---|---|
| `import { Button } from '@signozhq/ui/button'` | `import { Button } from '@obs/ui'` |
| `import { Table } from 'antd'` | `import { Table } from '@obs/ui'`（内部就是 TanStack Table） |
| `import { Form, Input, Select, Modal, Drawer, Tooltip, Tabs } from 'antd'` | `from '@obs/ui'` |
| `useQuery(...)`（react-query v3 签名） | TanStack Query v5（几乎同签名，`keepPreviousData` → `placeholderData`） |
| `@signozhq/design-tokens` 的 CSS 变量 | `@obs/ui/tokens.css`（同名变量做别名，SCSS 不用改） |
| SCSS Modules（490 个） | **保留**（Vite 原生支持），只是把变量指向我们的 token |

**为什么可行**：SigNoz 的 12 个基础件 API 都很薄（Button/Input/Select/Table/Modal/Drawer/Tooltip/Tabs/Badge/Toast/Skeleton/Empty），我们已有 8 个（`ui.tsx` 里 Button/Table/Modal/Drawer/Tooltip/Tabs/Badge/Empty/Skeleton），补齐 4 个（Select 虚拟化、Form、Toast 增强、DatePicker）即可。

### 工期拆解（S3）

| 阶段 | 内容 | 人日 |
|---|---|---|
| U0 | `packages/ui` 骨架 + tokens 提取（把现有 `styles.css` 的变量抽出来）+ 8 个已有件迁移 | 2 |
| U1 | 补 4 个缺件：Select（虚拟化/搜索/多选）、Form（RHF + 校验）、DatePicker（复用现有 TimeRange）、Toast | 4 |
| U2 | `packages/data`（TanStack Query v5 + 统一信封 + zod）+ `packages/charts`（ECharts 封装）+ `format` | 3 |
| U3 | codemod：把复制过来的 754 文件里的 antd/@signozhq/ui import 改成 `@obs/ui`（脚本 + 手工兜底 40 处） | 4 |
| U4 | 我们 39 个 AI 页从 `ui.tsx` 迁到 `@obs/ui`（同 API，主要是改 import + 删旧文件） | 3 |
| U5 | 断依赖：`package.json` 移除 antd / @signozhq/ui / react-query v3；ESLint 禁入 | 1 |
| **小计** | | **17** |

> 注：这 17 人日里，U0–U2（9 天）是**任何路线都躲不掉**的（要做 Table/Form/Select 就一定要有底座），U3–U5（8 天）是"统一"的净成本。

---

## 3. S3 的取舍（诚实版）

| 收益 | 代价 |
|---|---|
| 一套 React 19、一套 token、一套数据层；两个区视觉天然一致 | 自建 12 个基础件，长期要自己修 bug（尤其 Select/Table 的边界） |
| 无 EOL（react-query v3）、无 rc（@signozhq/ui）依赖 | 复制 SigNoz 页面时**不能零改造**，要跑 codemod，个别复杂页面（Dashboard 的 Panel 编辑器）可能要手工适配 |
| 包体：无 antd（-400KB） | 前期多 8 天（U3–U5） |
| 未来抄 SigNoz 新组件（它已转向 TanStack + signozhq 原子件）时，映射简单 | 上游若继续用 antd 老页面，每次复制要多一步替换 |

---

## 4. 如果选 S1（统一到 SigNoz 栈），要接受的硬约束

1. **React 降到 18**（我们 39 个 AI 页 + 21 套 UI 测试都要回归）；
2. **永久依赖 `react-query v3`（已停止维护）** 与 **`@signozhq/ui` 0.4.1-rc**；
3. 我们的 `ui.tsx`（1238 行）与 `styles.css` 全部作废，视觉要重新对齐（约 15–20 人日）；
4. 好处只有一个：**复制代码零改造**。

---

## 5. 结论与建议

**推荐 S3（统一到我们自建的 `packages/ui` + TanStack + ECharts，React 19 单一运行时）**，分期：

```
第 1 步（9 天）  U0–U2 建 packages/{ui,data,charts,format}     ← 任何路线都要做
第 2 步（27 天） 复制 SigNoz 六模块 + 同时跑 codemod 替换 import
第 3 步（14.5 天）SigNoz 兼容网关 15 端点
第 4 步（8 天）  U3–U5 去 antd/signozhq、我们 AI 页改 import、断依赖 + ESLint
第 5 步（6 天）  联调 + 回归 + 删旧 mock + 文档
合计 ≈ 64.5 人日（比 S1 的 62–67 相近，但终态干净得多）
```

**一句话**：S1 省的是"复制时的改造"，付的是"永久的技术债 + 我们的页面重写"；S3 多花 8 天，换来**一套 React 19 + 一套 token + 无 EOL/rc 依赖**，长期维护成本最低。

---

## 6. 追加约束（用户 2026-12-05）：AI 可观测后续也要复制 Langfuse

### 6.1 三方技术栈对照（源码实证）

| 层 | 我们（现状） | SigNoz `main` | Langfuse `web` v4.94 | 交集 |
|---|---|---|---|---|
| React | **19.3** | 18.2 | **19.3** | 19（SigNoz 代码可跑在 19，antd 需 patch——S3 里已不引 antd） |
| 样式 | 自绘 CSS 1300 行 | SCSS Modules 490 + Tailwind（signozhq/ui 内） | **Tailwind 4**（`globals.css` 的 `@import "tailwindcss"`，无 config 文件） | **Tailwind** |
| 原子组件 | 自绘 `ui.tsx` | antd 5（449）+ `@signozhq/ui` rc（845） | **20 个 `@radix-ui/*`** + `clsx` + `tailwind-merge` + `cva` | **Radix + cva（shadcn 模式）** |
| 服务端状态 | 自写 fetch | react-query **v3**（EOL） | **TanStack Query v5** | TanStack Query v5 |
| 表格 | 自绘 Table | TanStack Table 8.21 + virtuoso | **TanStack Table 8.20 + TanStack Virtual 3.13** | **TanStack Table** |
| 校验/表单 | 手写 | antd Form | **zod 4 + react-hook-form 7.72** | **zod + RHF** |
| 客户端状态 | hooks | zustand + redux | **zustand 5** | zustand（可选） |
| 图表 | ECharts | uPlot + chart.js + visx | recharts（仅少量） | **保留 ECharts**（两侧都可替换） |
| 路由 | hash router | react-router 7 | **Next.js App Router** | react-router（Langfuse 需换） |
| API | REST `/api/v1` | REST `/api/v5` | **tRPC 11** | REST + 我们自己的契约层 |

**结论**：目标栈取 **Langfuse 那一套**（Tailwind 4 + Radix + cva + TanStack Query v5 + TanStack Table + zod + RHF + zustand），因为：
- 它是 2026 年的现代主流（shadcn 生态），也是 Langfuse（v4.94，最新）的原生栈；
- SigNoz 的**新代码**（`TanStackTableView`、`@signozhq/ui` 原子件）同样基于 Tailwind + Radix，迁移只需替换 import；
- 我们现有页面**不必重写**：把 `styles.css` 转成 Tailwind `@layer components`（保留 `.btn/.card/.tbl` 等类名），现有 JSX 一行不改。

### 6.2 目标栈（最终定稿建议）

```
React 19 · Vite · TypeScript
Tailwind 4（CSS-first，无 config 文件）+ 我们的 token 变量
Radix UI（20 个 primitives）+ cva + clsx + tailwind-merge   ← shadcn 模式的原子件
TanStack Query v5（数据层）· TanStack Table 8 + TanStack Virtual（表格/列表）
zod 4（契约校验）· react-hook-form 7 + zod resolver（表单）
zustand 5（少量跨页状态：时间窗/视图偏好已由 URL 承担）
ECharts（图表，保留我们现有封装）
```

### 6.3 复制三方的适配映射（全部机械可替换）

| 来源 | 原写法 | 替换为 | 难度 |
|---|---|---|---|
| SigNoz | `import { Button } from '@signozhq/ui/button'` | `@obs/ui`（Radix + Tailwind 同构） | 机械 |
| SigNoz | `import { Table, Form, Select, Modal } from 'antd'` | `@obs/ui`（TanStack Table + RHF） | 机械（Form 49 处需注意 name 路径） |
| SigNoz | `useQuery`（react-query v3） | TanStack Query v5（`keepPreviousData`→`placeholderData`） | 机械 |
| SigNoz | `@signozhq/design-tokens` CSS 变量 | `@obs/ui/tokens.css`（同名别名） | 配置 |
| SigNoz | SCSS Modules | 保留（Vite 支持），变量指向我们的 token | 0 |
| Langfuse | `@radix-ui/react-*` + Tailwind 类 | **直接用**（同一套 Radix + Tailwind） | **0（最大收益）** |
| Langfuse | `@langfuse/ui` / `@langfuse/icons` | `@obs/ui` / `lucide-react` | 机械 |
| Langfuse | `@trpc/react-query` 的 `api.x.useQuery()` | `@obs/data` 的 `useQuery({queryKey, queryFn})` | 每页 ~3 处 |
| Langfuse | `next/navigation`（`useRouter/useSearchParams`） | `react-router` 等价 API | 机械 |
| Langfuse | `'use client'` 指令 / RSC | 删除指令（纯 SPA） | 机械 |
| Langfuse | `next-themes` | `@obs/theme`（我们已有 `obs:theme`） | 配置 |
| Langfuse | `recharts` | 我们 ECharts 封装 | 少量 |

### 6.4 工期修正（S3 → S3+，目标栈含 Langfuse 兼容）

| 阶段 | 内容 | 人日 |
|---|---|---|
| U0 | `packages/ui` 骨架 + tokens + **Tailwind 4 接入** + 把现有 `styles.css` 转成 `@layer components`（类名不变） | 3 |
| U1 | Radix 原子件 20 个（shadcn 风格）+ 4 个复合件（虚拟 Select / Form+RHF / DatePicker / Toast） | 5 |
| U2 | `packages/{data,charts,format}`（TanStack Query v5 + ECharts 封装 + 格式化） | 3 |
| U3 | codemod：SigNoz 754 文件 import 替换（antd/signozhq → @obs/ui；rq v3 → v5） | 4 |
| U4 | Langfuse 页面的四类替换（tRPC→data、next router→react-router、去 'use client'、@langfuse/ui→@obs/ui） | 每模块 1–2 天（按复制范围另计） |
| U5 | 我们 39 个 AI 页**零改动**（靠 @layer 保留类名）+ 断依赖 + ESLint 禁入 | 2 |
| **小计** | | **17（不含后续 Langfuse 复制）** |

**关键收益**：
- 我们现有页面视觉与实现**不动**（`@layer` 保留 `.btn/.card/.tbl` 类名）；
- SigNoz 复制：antd/signozhq → `@obs/ui`，机械替换；
- Langfuse 复制：**Radix + Tailwind 直接可用**，只换 UI 品牌件、tRPC、路由三处；
- 终态：**一套 React 19、一套 Tailwind token、一套 Radix 原子件、一套 TanStack 数据层**，三方代码进来都只需改 import。

### 6.5 修订后的总账

| 路线 | 说明 | 人日 |
|---|---|---|
| S1 统一到 SigNoz 栈 | 复制零改造，但我们 AI 页重写 + 永久 EOL/rc | 62–67 |
| S2 统一到我们现有栈 | 我们不动，SigNoz/Langfuse 都要大改 | 78–85 |
| **S3+ 统一到 Tailwind+Radix 目标栈** | U0–U5（17）+ SigNoz 复制（27）+ 网关（14.5）+ 回归（6） | **64.5** |
| S3+ 追加 Langfuse 复制 | 按 Langfuse 缺口 24 人日（赛道 A 剩余项） | **+24** |

**一句话**：既然两边都要抄，就抄到**它们共同的现代底座**（Tailwind + Radix + TanStack）上；我们现有页面靠 `@layer` 零改动，SigNoz 与 Langfuse 的代码进来都只改 import。


---

## 7. 最终结论（2026-12-06 定稿）

| 项 | 决定 |
|---|---|
| 应用形态 | **单 SPA、单 Vite 构建**；`/obs/` 双 SPA 与 `/api/v5/*` 兼容网关**取消** |
| 运行时 | React 19（不降 18） |
| 样式 | Tailwind 4（CSS-first、无 preflight）+ 我们的 token；**允许 SigNoz 的 SCSS Modules 原样保留**（Vite 原生支持） |
| 组件 | `@obs/ui` = **搬 Langfuse 的 `components/ui/*`（Radix + cva + Tailwind）**，而不是自建 |
| 数据 | TanStack Query v5 + `packages/data` + `POST /api/v1/query` |
| 表格/表单 | TanStack Table 8 + Virtual / RHF 7 + zod 4 |
| 图表 | ECharts 6（统一封装） |
| 明确不要 | antd、@signozhq/ui、react-query v3、Next.js、tRPC、i18next、redux、orval、ANTLR |

视觉一致靠 token 双向别名（Langfuse 的 shadcn 变量 + SigNoz 的 ink/slate 变量 → 我们的语义 token）；
交互一致靠 `docs/product/interaction-design.md` 的 6 个模式 + 三档决策（照搬 / 改造 / 超越）。

**接入不在本平台范围**：日志与指标由公司采集系统负责，本平台只查询。
