import {
  createContext,
  forwardRef,
  isValidElement,
  useEffect,
  useContext,
  useRef,
  useState,
  type ComponentProps,
  type ComponentPropsWithoutRef,
  type ComponentRef,
  type ReactNode,
} from 'react';
import * as SelectPrimitive from '@radix-ui/react-select';
import { Check, ChevronDown, ChevronUp, Search } from 'lucide-react';
import { cn } from './cn';

/** 从 children 里抽取纯文本，供 searchable 过滤匹配（不依赖 DOM）。 */
function nodeText(node: ReactNode): string {
  if (node === null || node === undefined || typeof node === 'boolean') return '';
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(nodeText).join(' ');
  if (isValidElement<{ children?: ReactNode }>(node)) return nodeText(node.props.children);
  return '';
}

const SearchableContext = createContext(false);
/** 当前搜索词，由 SelectContent 写入、SelectItem 读取。 */
const QueryContext = createContext('');

export interface SelectProps extends ComponentProps<typeof SelectPrimitive.Root> {
  /** 在选项面板顶部渲染搜索框，按选项文本（或 textValue）实时过滤；不匹配项被置灰并隐藏。 */
  searchable?: boolean;
}

export function Select({ searchable = false, ...props }: SelectProps) {
  return (
    <SearchableContext.Provider value={searchable}>
      <SelectPrimitive.Root {...props} />
    </SearchableContext.Provider>
  );
}

export const SelectGroup = SelectPrimitive.Group;
export const SelectValue = SelectPrimitive.Value;

export const SelectTrigger = forwardRef<
  ComponentRef<typeof SelectPrimitive.Trigger>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Trigger>
>(({ className, children, ...props }, ref) => (
  <SelectPrimitive.Trigger
    ref={ref}
    className={cn(
      'flex h-ctl w-full min-w-0 items-center justify-between gap-1 rounded-md border border-input bg-background px-3 py-2 font-sans text-ctl text-t1 data-[placeholder]:text-t3 focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-primary/30 focus-visible:outline-none disabled:cursor-not-allowed disabled:bg-muted/50 disabled:opacity-50',
      className,
    )}
    {...props}
  >
    {children}
    <SelectPrimitive.Icon asChild>
      <ChevronDown className="h-3.5 w-3.5 shrink-0 text-t3" />
    </SelectPrimitive.Icon>
  </SelectPrimitive.Trigger>
));
SelectTrigger.displayName = 'SelectTrigger';

export const SelectContent = forwardRef<
  ComponentRef<typeof SelectPrimitive.Content>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Content>
>(({ className, children, position = 'popper', ...props }, ref) => {
  const searchable = useContext(SearchableContext);
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);

  // Radix 打开时会把焦点放到当前选中项；searchable 时改为聚焦搜索框（等一拍，避开其 FocusScope）。
  useEffect(() => {
    if (!searchable) return;
    const frame = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(frame);
  }, [searchable]);

  return (
    <SelectPrimitive.Portal>
      <SelectPrimitive.Content
        ref={ref}
        position={position}
        sideOffset={4}
        className={cn(
          'relative z-50 max-h-[min(24rem,var(--radix-select-content-available-height))] min-w-[var(--radix-select-trigger-width)] overflow-hidden rounded-md border border-line bg-popover text-popover-foreground shadow-md',
          className,
        )}
        {...props}
      >
        <QueryContext.Provider value={query}>
          {searchable ? (
            <div className="flex items-center gap-1.5 border-b border-line px-2 py-1.5">
              <Search className="h-3.5 w-3.5 shrink-0 text-t3" aria-hidden />
              <input
                ref={inputRef}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="搜索…"
                aria-label="搜索选项"
                className="h-6 w-full min-w-0 border-0 bg-transparent font-sans text-ctl text-t1 outline-none placeholder:text-t3"
              />
            </div>
          ) : null}
          <SelectPrimitive.ScrollUpButton className="flex h-5 items-center justify-center bg-surface text-t3">
            <ChevronUp className="h-3.5 w-3.5" />
          </SelectPrimitive.ScrollUpButton>
          <SelectPrimitive.Viewport
            className={cn('p-1', position === 'popper' && 'w-full min-w-[var(--radix-select-trigger-width)]')}
          >
            {children}
          </SelectPrimitive.Viewport>
          <SelectPrimitive.ScrollDownButton className="flex h-5 items-center justify-center bg-surface text-t3">
            <ChevronDown className="h-3.5 w-3.5" />
          </SelectPrimitive.ScrollDownButton>
        </QueryContext.Provider>
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
});
SelectContent.displayName = 'SelectContent';

export interface SelectItemProps extends ComponentPropsWithoutRef<typeof SelectPrimitive.Item> {
  /** 搜索匹配用的纯文本；默认从 children 抽取。 */
  textValue?: string;
}

export const SelectItem = forwardRef<ComponentRef<typeof SelectPrimitive.Item>, SelectItemProps>(
  ({ className, children, textValue, disabled, ...props }, ref) => {
    const query = useContext(QueryContext).trim().toLowerCase();
    const label = (textValue ?? nodeText(children)).toLowerCase();
    const filteredOut = query.length > 0 && !label.includes(query);

    return (
      <SelectPrimitive.Item
        ref={ref}
        disabled={disabled === true || filteredOut}
        textValue={textValue}
        className={cn(
          'relative flex w-full cursor-pointer select-none items-center rounded-sm py-1.5 pr-2 pl-8 font-sans text-ctl outline-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[disabled]:pointer-events-none data-[disabled]:opacity-50',
          filteredOut && 'hidden',
          className,
        )}
        {...props}
      >
        <span className="absolute left-2 flex h-3.5 w-3.5 items-center justify-center">
          <SelectPrimitive.ItemIndicator>
            <Check className="h-3.5 w-3.5 text-primary" />
          </SelectPrimitive.ItemIndicator>
        </span>
        <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      </SelectPrimitive.Item>
    );
  },
);
SelectItem.displayName = 'SelectItem';

export const SelectLabel = forwardRef<
  ComponentRef<typeof SelectPrimitive.Label>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Label>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Label
    ref={ref}
    className={cn('py-1.5 pr-2 pl-8 font-sans text-ctl font-medium text-t3', className)}
    {...props}
  />
));
SelectLabel.displayName = 'SelectLabel';

export const SelectSeparator = forwardRef<
  ComponentRef<typeof SelectPrimitive.Separator>,
  ComponentPropsWithoutRef<typeof SelectPrimitive.Separator>
>(({ className, ...props }, ref) => (
  <SelectPrimitive.Separator ref={ref} className={cn('-mx-1 my-1 h-px bg-line', className)} {...props} />
));
SelectSeparator.displayName = 'SelectSeparator';
