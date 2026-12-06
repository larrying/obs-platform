# @obs/ui — 原子组件库

Radix Primitives + Tailwind 4 + `cva` 的原子组件。面向「复制 Langfuse / SigNoz 页面」的场景：
API 与 shadcn 同形（`<Select><SelectTrigger>…` 一套），但样式只吃本仓的 token 类。

```tsx
import { Button, ToastProvider, TooltipProvider } from '@obs/ui';

// 应用根部挂一次（提示类组件需要）
<ToastProvider>
  <TooltipProvider>…</TooltipProvider>
</ToastProvider>;
```

## 硬约束（改组件前先读）

- **没有 preflight**：本仓 Tailwind 只引 `theme` + `utilities` 两层，浏览器对 `<button>`/`<input>`/
  `<h2>`/`<p>` 的默认 margin、padding、border、字体、背景**不会**被重置。所以每个组件都自带
  必要的布局类（`m-0`/`p-0`/`border`/`font-sans`/`bg-*`），新组件也必须这样写。
- **颜色只用 token**：`bg-surface` `bg-surface-2` `text-t1` `text-t2` `text-t3` `border-line`
  `border-line-2` `bg-brand` `bg-primary` `text-ok` `text-warn` `text-bad`（以及它们的 `/xx` 透明度
  变体、`bg-line` 这种同源 token 的 1px 分隔线）。深色靠 `dark:`（已配 `@custom-variant`，
  等价 `[data-theme='dark']`）。
- 两个例外（语义上必须写死）：filling 按钮/徽标上的 `text-white`；遮罩 `bg-black/25 dark:bg-black/45`
  （确认框用更重的 `bg-black/50 dark:bg-black/65`，与上游一致）。
- 尺寸/字号/圆角：控件高 `h-ctl`(32px)、字号 `text-ctl`(13px)、小字 `text-note`(12px)、
  标题 `text-card-title`、圆角 `rounded-md`(6px，与 Langfuse 控件一致)、卡片/弹窗 `rounded-lg`(8px)。
  旧的 `rounded-ctl`(4px) 只留给 styles.css 那套老页面。
- 全部具名导出；DOM 组件统一 `forwardRef`；`tsc --noEmit` 必须 0 错（strict，无 `any`）。

## cn

| 导出 | 签名 |
| --- | --- |
| `cn` | `(...inputs: ClassValue[]) => string` — clsx + tailwind-merge |

## 基础控件

| 组件 | props | 说明 |
| --- | --- | --- |
| `Button` | `variant?: 'default' \| 'secondary' \| 'ghost' \| 'outline' \| 'destructive' \| 'link'`（默认 `default`）<br>`size?: 'sm' \| 'md' \| 'lg' \| 'icon' \| 'icon-sm'`（默认 `md`）<br>`asChild?: boolean`<br>`…ButtonHTMLAttributes` | `asChild` 时用 `Slot` 渲染唯一子元素（如 `<Link>`）；默认 `type="button"` |
| `buttonVariants` | `(props?: { variant?, size? }) => string` | 给 `<a>`/自定义元素套按钮外观 |
| `Input` | `…InputHTMLAttributes` | 默认 `type="text"` |
| `Textarea` | `…TextareaHTMLAttributes` | 默认 `min-h-20`（80px） |
| `Label` | `…Radix Label.Root`（`htmlFor`、`onMouseDown`） | 13px / `text-t1`（上游 `block`，我们 `inline-flex`） |
| `Checkbox` | `checked?: boolean \| 'indeterminate'`<br>`defaultChecked?: boolean`（含 `'indeterminate'`）<br>`onCheckedChange?: (v: boolean \| 'indeterminate') => void`<br>`disabled?` | 三态（`indeterminate` 显示减号，纯 CSS，受控/非受控都成立） |
| `Switch` | `checked?` `defaultChecked?` `onCheckedChange?: (v: boolean) => void` `disabled?` | 36×20 滑块 |
| `RadioGroup` | `value?` `defaultValue?` `onValueChange?: (v: string) => void` `orientation?` `disabled?` | `grid gap-2` |
| `RadioGroupItem` | `value: string` `disabled?` | 圆点 16px |
| `Slider` | `value?: number[]` `defaultValue?: number[]` `min?`（默认 0）`max?`（默认 100）`step?` `onValueChange?: (v: number[]) => void` `disabled?` | 单值与区间（`value={[a,b]}`）都支持，每个值渲染一个 thumb |

## Select（Radix Select，可选搜索）

| 组件 | props | 说明 |
| --- | --- | --- |
| `Select` | `searchable?: boolean`（默认 `false`）<br>`value?` `defaultValue?` `onValueChange?: (v: string) => void` `open?` `onOpenChange?` `disabled?` `name?` `required?` `dir?` | `searchable` 时面板顶部出现搜索框（挂载后自动聚焦） |
| `SelectTrigger` | `…Radix Select.Trigger` | 32px 高；无值时 `data-[placeholder]` 显示 `text-t3` |
| `SelectValue` | `placeholder?` `…` | Radix 原样导出 |
| `SelectContent` | `position?: 'item-aligned' \| 'popper'`（默认 `popper`）`sideOffset?`（默认 4）`…` | 自动 Portal；宽度跟随 trigger |
| `SelectItem` | `value: string`<br>`textValue?: string` — 搜索匹配用纯文本（默认从 children 抽取）<br>`disabled?` | 不匹配搜索词时 `hidden` + `disabled`（键盘高亮会跳过） |
| `SelectGroup` / `SelectLabel` / `SelectSeparator` | Radix 对应 props | |

搜索是「面板内过滤」而非 combobox：输入框里按 `Enter` 会选中当前高亮项，按方向键进入列表。

## 导航 / 折叠

| 组件 | props | 说明 |
| --- | --- | --- |
| `Tabs` | `value?` `defaultValue?` `onValueChange?` `orientation?` | Radix Root 原样导出 |
| `TabsList` | `…` | 底边 `border-line`，下划线条 |
| `TabsTrigger` | `value: string` `disabled?` | 选中态：`border-brand` + `text-t1` + 加粗 |
| `TabsContent` | `value: string` | `mt-2` |
| `Accordion` | `type: 'single' \| 'multiple'` + `collapsible?` / `value` / `defaultValue` / `onValueChange` | Radix Root 原样导出 |
| `AccordionItem` | `value: string` `disabled?` | `border-b border-line` |
| `AccordionTrigger` | `…` | 右侧 `ChevronDown`，展开时 `rotate-180`（CSS，无 keyframes） |
| `AccordionContent` | `…` | 内容外包一层 `pb-2` |
| `Collapsible` | `open?` `defaultOpen?` `onOpenChange?` `disabled?` | Radix Root 原样导出 |
| `CollapsibleTrigger` / `CollapsibleContent` | `…` | 无动画（本仓没有 keyframes 配置） |
| `Separator` | `orientation?: 'horizontal' \| 'vertical'`（默认 `horizontal`）`decorative?`（默认 `true`） | 1px `bg-line` |
| `ScrollArea` | `…Radix ScrollArea.Root`（`className`/`type`/`scrollHideDelay`） | 自带竖 + 横两条滚动条 |
| `ScrollBar` | `orientation?: 'vertical' \| 'horizontal'` | 只想挂一条时用 |

## 浮层 / 覆盖层

| 组件 | props | 说明 |
| --- | --- | --- |
| `Dialog` | `open?` `defaultOpen?` `onOpenChange?` `modal?` | Radix Root |
| `DialogTrigger` / `DialogClose` / `DialogPortal` | Radix 对应 props | |
| `DialogOverlay` | `…` | 单独用遮罩时 |
| `DialogContent` | `hideClose?: boolean`（默认 `false`）`onOpenAutoFocus?` `…` | 自带 Portal + Overlay + 右上角关闭按钮；`max-w-lg`，`max-h-[85vh]` 内滚 |
| `DialogHeader` / `DialogFooter` | `…HTMLAttributes<div>` | 头 `gap-1 pr-6`，脚右对齐 `gap-2` |
| `DialogTitle` | `…Radix Title` | `m-0`，`text-card-title` 加粗 |
| `DialogDescription` | `…Radix Description` | `m-0`，`text-note text-t2` |
| `Drawer` | 同 `Dialog`（同一套 Radix Dialog Root） | |
| `DrawerTrigger` / `DrawerClose` | Radix Trigger / Close | |
| `DrawerContent` | `side?: 'right' \| 'left'`（默认 `right`）`…` | 自带遮罩 + 关闭按钮；`max-w-md`，`h-full`；**flex 列**：`DrawerHeader` / `DrawerBody` / `DrawerFooter` |
| `DrawerHeader` | `…HTMLAttributes<div>` | `shrink-0`，底边 |
| `DrawerBody` | `…HTMLAttributes<div>` | `flex-1 min-h-0 overflow-y-auto`（详情抽屉的正文） |
| `DrawerFooter` | `…HTMLAttributes<div>` | `shrink-0`，右边按钮组 |
| `DrawerTitle` / `DrawerDescription` | `…Radix Title/Description` | 同 Dialog |
| `Popover` / `PopoverTrigger` / `PopoverAnchor` | Radix 对应 props | |
| `PopoverContent` | `align?`（默认 `center`）`sideOffset?`（默认 4）`…` | `min-w-72`、`p-3`、可用高度上限内滚，自动 Portal |
| `TooltipProvider` | `delayDuration?`（Radix 默认 700，按需传 150） | 根部包一层 |
| `Tooltip` | `open?` `defaultOpen?` `onOpenChange?` `delayDuration?` | |
| `TooltipTrigger` | `asChild?` | |
| `TooltipContent` | `sideOffset?`（默认 4）`side?` `align?` | 浅色浮层：`bg-popover` + `border-line` + `shadow-md`（与上游一致） |
| `DropdownMenu` | `open?` `defaultOpen?` `onOpenChange?` `modal?` | Radix Root |
| `DropdownMenuTrigger` / `DropdownMenuGroup` / `DropdownMenuPortal` / `DropdownMenuSub` / `DropdownMenuRadioGroup` | Radix 对应 props | |
| `DropdownMenuContent` | `sideOffset?`（默认 4）`align?` `…` | `min-w-[10rem]`，自动 Portal |
| `DropdownMenuItem` | `inset?: boolean` `disabled?` `onSelect?` | |
| `DropdownMenuCheckboxItem` | `checked?: boolean \| 'indeterminate'` `onCheckedChange?` | 左侧 `Check` |
| `DropdownMenuRadioItem` | `value: string` | 左侧实心圆 |
| `DropdownMenuLabel` | `inset?: boolean` | 12px `text-t3` |
| `DropdownMenuSeparator` | `…` | `-mx-1 h-px bg-line` |
| `DropdownMenuShortcut` | `…HTMLAttributes<span>` | 右侧快捷键提示 |
| `DropdownMenuSubTrigger` | `inset?: boolean` | 右侧 `ChevronRight` |
| `DropdownMenuSubContent` | `…` | |
| `AlertDialog` | `open?` `defaultOpen?` `onOpenChange?` | Radix Root（无关闭 X，必须显式选按钮） |
| `AlertDialogTrigger` / `AlertDialogContent` | Radix 对应 props | |
| `AlertDialogHeader` / `AlertDialogFooter` | `…HTMLAttributes<div>` | |
| `AlertDialogTitle` / `AlertDialogDescription` | `…Radix Title/Description` | |
| `AlertDialogAction` | `…Radix Action` | 默认套 `buttonVariants()`；危险操作用 `<AlertDialogAction className={buttonVariants({ variant: 'destructive' })}>` |
| `AlertDialogCancel` | `…Radix Cancel` | 套 `buttonVariants({ variant: 'outline' })` |

## 展示

| 组件 | props | 说明 |
| --- | --- | --- |
| `Badge` | `variant?: 'default' \| 'ok' \| 'warn' \| 'bad' \| 'muted'`（默认 `default`） | 圆角胶囊，12px；`badgeVariants()` 可单独取类名 |
| `Avatar` | `…Radix Avatar.Root` | 默认 24px 圆形，`bg-surface-2` |
| `AvatarImage` | `src` `alt` `…` | 加载失败自动回退 |
| `AvatarFallback` | `delayMs?` | 居中 initials |
| `Progress` | `value?: number` `max?: number`（默认 100）`tone?: 'primary' \| 'ok' \| 'warn' \| 'bad'` | 6px 高，`translateX` 由 `value/max` 推导 |
| `Skeleton` | `…HTMLAttributes<div>` | `animate-pulse` + `bg-skeleton`，宽高用 className 传 |
| `Empty` | `icon?: ReactNode` `title: string` `desc?: string` `action?: ReactNode`<br>`…HTMLAttributes<div>` | 空态：居中图标 / 标题 / 说明 / 操作 |
| `Card` | `…HTMLAttributes<div>` | 卡片壳：`rounded-lg` + `border-line` + `bg-card` + `shadow-xs` |
| `CardHeader` / `CardContent` / `CardFooter` | `…HTMLAttributes<div>` | 头 `p-4`、体 `p-4 pt-0`、脚 `p-4 pt-0` |
| `CardTitle` | `…HTMLAttributes<h3>` | `m-0` + `text-2xl`，字号与上游一致 |
| `CardDescription` | `…HTMLAttributes<div>` | `text-ctl text-muted-foreground` |
| `Table` | `…HTMLAttributes<table>` | `w-full table-fixed` + `border-separate border-spacing-0` |
| `TableHeader` / `TableBody` / `TableRow` | `…HTMLAttributes<thead/tbody/tr>` | 行 hover `bg-muted/50`，选中态 `data-[state=selected]` |
| `TableHead` | `…ThHTMLAttributes<th>` | 40px 高，`text-muted-foreground`，不换行 |
| `TableCell` | `…TdHTMLAttributes<td>` + `density?: 'compact' \| 'comfortable'`（默认 `compact`） | compact 只给左右 `px-2`，comfortable 四边 `p-2` |
| `Breadcrumb` | `…<nav>` | 自带 `aria-label="breadcrumb"` |
| `BreadcrumbList` / `BreadcrumbItem` | `…<ol>` / `…<li>` | 已清掉 `ol/li` 默认 margin/padding/list-style（无 preflight） |
| `BreadcrumbLink` | `…<a>` + `asChild?: boolean` | 只加 hover 变色，颜色沿用全局 `a` |
| `BreadcrumbPage` | `…<span>` | `aria-current="page"` + `text-t1` |
| `BreadcrumbSeparator` | `…<li>` + `children?: ReactNode` | 不传时渲染 `ChevronRight` |

## Toast

| 导出 | 签名 |
| --- | --- |
| `ToastProvider` | `{ children: ReactNode; max?: number }`（`max` 默认 4，超出丢最旧） |
| `useToast` | `() => { toasts: ToastItem[]; toast(o: ToastOptions): number; dismiss(id: number): void }`，Provider 外调用会抛错 |
| `ToastOptions` | `{ title: string; description?: string; variant?: 'default' \| 'ok' \| 'warn' \| 'bad'; duration?: number }`（`duration` 默认 3000ms，`0` = 不自动关） |
| `ToastItem` | `ToastOptions` 的 `title/variant/duration` 必填 + `id: number` |
| `ToastApi` | 上面 `useToast()` 的返回类型 |

行为：右上角 `fixed` 堆叠（新 toast 在下），3s 自动消失，右侧 `×` 手动关，`aria-live="polite"`。
Provider 卸载时清空所有定时器。

```tsx
const { toast } = useToast();
toast({ title: '已保存', variant: 'ok', description: '3 秒后自动关闭' });
```

## 与 Langfuse 的对应关系

上游源码：`/tmp/refs/langfuse/web/src/components/ui/`（86 个文件）。我们只承接**原子件**——
`command`/`form`/`resizable`/`sheet`/`side-panel`/`markdown*`/`json*`/`TimePicker` 这类业务件不搬。

### 别名 token（`src/tw.css`）

复制上游页面时**不必改类名**：上游用的变量名/类名已经别名到我们的语义 token。

| 上游类 / 变量 | 指向我们的 token | 说明 |
| --- | --- | --- |
| `bg-background` `text-foreground` | `--page` `--t1` | 页面底 / 正文 |
| `bg-card` `bg-popover` `bg-modal` | `--surface` | 卡片、浮层、弹窗统一吃同一个面 |
| `text-card-foreground` `text-popover-foreground` | `--t1` | |
| `bg-secondary` `bg-muted` | `--surface-2` | 次要按钮、弱化块 |
| `bg-accent` `text-accent-foreground` | `--surface-3` / `--t1` | hover 底 |
| `text-muted-foreground` | `--t2` | 次要文字（我们的 placeholder 仍走 `t3`） |
| `bg-primary` / `bg-destructive` | `--primary` / `--bad` | 上游 primary 是近黑，我们是 Datadog 蓝：语义同、色相不同 |
| `text-primary-foreground` `text-destructive-foreground` | `#fff` | 填充色上的字，深浅主题都是白 |
| `border-border` `border-input` `border-border-contrast` | `--line` / `--line-2` / `--line-2` | 分栏 / 控件边 |
| `bg-skeleton` | `--surface-2` | |
| `--radius` → `rounded-sm/md/lg` | 由 `--r`(4px) 推导 4/6/8px | 三档数值与上游完全相同 |
| `text-sm` `text-xl` | 13px / 18px | 覆盖 Tailwind 默认的 14/20，与上游字号档一致 |
| SigNoz `--bg-robin-500`…、`--l1/l2/l3-*` | 见 `src/tw.css` 的 `:root` 块 | 只别名 grep 到实际出现的档位；同一色系深浅档收敛成一个 token |

色值全部是 `var()` 引用：深色主题由 styles.css 的 `[data-theme='dark']` 换 token 值，别名层没有第二套色值。
**没做别名**：SigNoz `--surface-1/2/3`（与我们 `--surface-2/3` 撞名）、`neutral-*`/`base-*`（上游极少用）。

### 逐个组件

共同的状态词汇（所有交互件一致）：focus-visible 用 `ring-3 ring-primary/30`（上游是 `ring-3` + `ring-foreground/20`，
宽度对齐、色相用我们的主色）、disabled `opacity-50`、hover 用 `bg-accent`（= `--surface-3`）。

| 我们的组件 | 上游文件 | 差异 |
| --- | --- | --- |
| `Button` / `buttonVariants` | `button.tsx` | 已有 variant `default/secondary/ghost/outline/destructive`，新增 `link`；size `md`(=上游 `default`)/`sm`/`icon`，新增 `lg`/`icon-sm`。**未实现**：variant `destructive-secondary`/`outline-success`/`tertiary`/`errorNotification`，size `xs`/`icon-xs`，以及 `loading`/`loadingText`（会引入 Spinner 依赖） |
| `Input` | `input.tsx` | **未实现** `allowPasswordManager`（上游用它给 1Password 挂 `data-1p-ignore`）；placeholder 用 `t3` 而不是 `muted-foreground`，否则占位文字会和正文一样黑 |
| `Textarea` | `textarea.tsx` | 一致（`min-h-20` = 上游 `min-h-[80px]`） |
| `Label` | `label.tsx` | 上游是 `block`；我们保持 `inline-flex`（既有行内 label + 控件依赖它），字号/字重/`peer-disabled` 对齐 |
| `Select` 系列 | `select.tsx` | 我们的触发器和面板已按上游尺度对齐；**多出** `searchable`（上游搜索走 `command`/`input-command`，不在这个文件）；**未实现** `hideDownIcon`/`disableValueLineClamp`、`selectTriggerClassName`/`selectTriggerButtonClassName` 导出，也未导出 `SelectScrollUpButton`/`SelectScrollDownButton`（我们在 Content 内部渲染） |
| `Checkbox` / `Switch` / `RadioGroup` | 上游无同名文件 | 上游这几件直接用 shadcn 默认件；我们自建（含三态 checkbox） |
| `Slider` | `Slider.tsx`（大写 S） | 只有 Radix Root 的 props；**未实现** `showInput`/`displayAsPercentage`/`decimalPlaces` |
| `Tabs` 系列 | 上游无同名文件 | 上游用 SegmentedControl；我们保留 `TabsList`/`TabsTrigger`（下划线）/`TabsContent` |
| `Accordion` 系列 | 上游无同名文件 | 上游折叠用裸 `collapsible`；我们的 Trigger 自带 Chevron 与展开旋转（纯 CSS） |
| `Collapsible` 系列 | `collapsible.tsx` | 上游是裸 Radix 三件套（零样式）；我们给 Trigger/Content 补了排版类，同名同 props |
| `Separator` | `separator.tsx` | 一致（1px `bg-line`） |
| `ScrollArea` / `ScrollBar` | `scroll-area.tsx` | 上游只导出 `ScrollArea`（bar 内部渲染），我们额外导出 `ScrollBar`；滚动条 10px、thumb `bg-line-2`（上游 `bg-border`，太淡） |
| `Dialog` 系列 | `dialog.tsx` | **未实现** `size`(default/md/lg/xl/xxl)/`overlayMode`/`closeOnInteractionOutside`/`confirmCloseOnEscape`/`showCloseButton`/`stopPropagationOnEnterSpace`，也没有 `DialogBody`/`DialogController`；我们只有 `hideClose`，结构差异是内容区自己 `p-4` 内滚（上游 header/body/footer 三段各自内边距） |
| `Drawer` 系列 | `drawer.tsx` | 上游基于 vaul（`direction`=right/left/bottom、`size` 档、`height`）；我们用 Radix Dialog，只有 `side`=right/left、宽度固定 `max-w-md`、圆角 `rounded-l-lg`/`rounded-r-lg` |
| `Popover` 系列 | `popover.tsx` | **未实现** `portalContainer`/`forceMount` 透传与 `PopoverClose`/`PopoverController`；内容区 `min-w-72` + 可用高度上限 |
| `Tooltip` 系列 | `tooltip.tsx` | 视觉已对齐（浅色浮层 + border，不再是反色黑框）；**未实现**上游的 `CustomTooltip` |
| `DropdownMenu` 系列 | `dropdown-menu.tsx` | 命名与上游一致（含 Checkbox/Radio/Shortcut）；**未实现** `header`/`maxHeight`/滚动渐变/`hasCustomIcon` |
| `AlertDialog` 系列 | `alert-dialog.tsx` | 一致：`max-w-lg` + `p-6`，Action/Cancel 套 `buttonVariants` |
| `Badge` | 上游无同名（状态用 `StatusBadge/`） | 我们保留胶囊圆角 + 5 个语义 variant；搬 `StatusBadge` 时它会用自己的类名（`rounded-md px-2 py-1 text-xs`），不需要 Badge |
| `Avatar` / `Progress` / `Empty` | 上游无同名文件 | 自建，未对齐 |
| `Skeleton` | `skeleton-group.tsx` | 上游是容器（延迟 150ms 出现、`inert`、不 pulse）；我们是单块 `animate-pulse` + `bg-skeleton`，宽高由 className 传 |
| `Toast` 系列 | `Toaster.tsx`（sonner） | 保留自建 `ToastProvider`/`useToast`，不引入 sonner 依赖 |
| `Card` 系列 | `card.tsx` | 一致：外壳 `rounded-lg border shadow-xs`、`p-4` 三段；`CardTitle` 是 `<h3>`（带 `m-0`，因为本仓没有 preflight） |
| `Table` 系列 | `table.tsx` | 实现了 `Table/TableHeader/TableBody/TableRow/TableHead/TableCell`；**未实现** `TableFooter`/`TableCaption`；`TableCell` 多一个可选 `density` |
| `Breadcrumb` 系列 | `breadcrumb.tsx` | 实现了 `Breadcrumb/BreadcrumbList/BreadcrumbItem/BreadcrumbLink/BreadcrumbPage/BreadcrumbSeparator`；**未实现** `BreadcrumbEllipsis`（上游定义了但没导出），`<nav>` 上的 `separator` prop 也没实现（上游自己也没用） |
