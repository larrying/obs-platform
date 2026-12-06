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
- 两个例外（语义上必须写死）：filling 按钮/徽标上的 `text-white`；遮罩 `bg-black/40 dark:bg-black/60`。
- 尺寸/字号/圆角：控件高 `h-ctl`(32px)、字号 `text-ctl`(13px)、小字 `text-note`(12px)、
  标题 `text-card-title`、圆角 `rounded-ctl`(4px)。
- 全部具名导出；DOM 组件统一 `forwardRef`；`tsc --noEmit` 必须 0 错（strict，无 `any`）。

## cn

| 导出 | 签名 |
| --- | --- |
| `cn` | `(...inputs: ClassValue[]) => string` — clsx + tailwind-merge |

## 基础控件

| 组件 | props | 说明 |
| --- | --- | --- |
| `Button` | `variant?: 'default' \| 'secondary' \| 'ghost' \| 'outline' \| 'destructive'`（默认 `default`）<br>`size?: 'sm' \| 'md' \| 'icon'`（默认 `md`）<br>`asChild?: boolean`<br>`…ButtonHTMLAttributes` | `asChild` 时用 `Slot` 渲染唯一子元素（如 `<Link>`）；默认 `type="button"` |
| `buttonVariants` | `(props?: { variant?, size? }) => string` | 给 `<a>`/自定义元素套按钮外观 |
| `Input` | `…InputHTMLAttributes` | 默认 `type="text"` |
| `Textarea` | `…TextareaHTMLAttributes` | 默认 `min-h-[72px]` |
| `Label` | `…Radix Label.Root`（`htmlFor`、`onMouseDown`） | 12px / `text-t2` |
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
| `PopoverContent` | `align?`（默认 `center`）`sideOffset?`（默认 4）`…` | `w-72`，`p-3`，自动 Portal |
| `TooltipProvider` | `delayDuration?`（Radix 默认 700，按需传 150） | 根部包一层 |
| `Tooltip` | `open?` `defaultOpen?` `onOpenChange?` `delayDuration?` | |
| `TooltipTrigger` | `asChild?` | |
| `TooltipContent` | `sideOffset?`（默认 4）`side?` `align?` | 反色：`bg-t1` + `text-surface`（深浅主题自动反相） |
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
| `Skeleton` | `…HTMLAttributes<div>` | `animate-pulse` + `bg-surface-2`，宽高用 className 传 |
| `Empty` | `icon?: ReactNode` `title: string` `desc?: string` `action?: ReactNode`<br>`…HTMLAttributes<div>` | 空态：居中图标 / 标题 / 说明 / 操作 |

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
