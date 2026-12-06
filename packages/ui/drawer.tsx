import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef, type HTMLAttributes } from 'react';
import * as DialogPrimitive from '@radix-ui/react-dialog';
import { cva, type VariantProps } from 'class-variance-authority';
import { X } from 'lucide-react';
import { cn } from './cn';

export const Drawer = DialogPrimitive.Root;
export const DrawerTrigger = DialogPrimitive.Trigger;
export const DrawerClose = DialogPrimitive.Close;

const drawerVariants = cva(
  'fixed top-0 z-50 flex h-full w-full max-w-md flex-col border-line bg-modal font-sans text-t1 shadow-lg focus-visible:outline-none',
  {
    variants: {
      side: {
        right: 'right-0 rounded-l-lg border-l',
        left: 'left-0 rounded-r-lg border-r',
      },
    },
    defaultVariants: { side: 'right' },
  },
);

export interface DrawerContentProps
  extends ComponentPropsWithoutRef<typeof DialogPrimitive.Content>,
    VariantProps<typeof drawerVariants> {}

export const DrawerContent = forwardRef<ComponentRef<typeof DialogPrimitive.Content>, DrawerContentProps>(
  ({ className, children, side, ...props }, ref) => (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay className="fixed inset-0 z-50 bg-black/25 dark:bg-black/45" />
      <DialogPrimitive.Content ref={ref} className={cn(drawerVariants({ side }), className)} {...props}>
        {children}
        <DialogPrimitive.Close
          aria-label="关闭"
          className="absolute top-3 right-3 flex h-6 w-6 items-center justify-center rounded-sm text-t3 opacity-70 transition-opacity hover:bg-accent hover:opacity-100 focus-visible:ring-3 focus-visible:ring-primary/30 focus-visible:outline-none"
        >
          <X className="h-4 w-4" />
        </DialogPrimitive.Close>
      </DialogPrimitive.Content>
    </DialogPrimitive.Portal>
  ),
);
DrawerContent.displayName = 'DrawerContent';

export const DrawerHeader = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn('flex shrink-0 flex-col gap-1 border-b border-line px-4 py-3 pr-10', className)}
    {...props}
  />
));
DrawerHeader.displayName = 'DrawerHeader';

/** 抽屉正文：占满剩余高度并独立滚动，页头/页脚固定。 */
export const DrawerBody = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(({ className, ...props }, ref) => (
  <div ref={ref} className={cn('min-h-0 flex-1 overflow-y-auto px-4 py-3', className)} {...props} />
));
DrawerBody.displayName = 'DrawerBody';

export const DrawerFooter = forwardRef<HTMLDivElement, HTMLAttributes<HTMLDivElement>>(({ className, ...props }, ref) => (
  <div
    ref={ref}
    className={cn('flex shrink-0 items-center justify-end gap-2 border-t border-line px-4 py-3', className)}
    {...props}
  />
));
DrawerFooter.displayName = 'DrawerFooter';

export const DrawerTitle = forwardRef<
  ComponentRef<typeof DialogPrimitive.Title>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn('m-0 font-sans text-xl leading-none font-medium tracking-tight text-t1', className)}
    {...props}
  />
));
DrawerTitle.displayName = 'DrawerTitle';

export const DrawerDescription = forwardRef<
  ComponentRef<typeof DialogPrimitive.Description>,
  ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description ref={ref} className={cn('m-0 font-sans text-ctl text-t2', className)} {...props} />
));
DrawerDescription.displayName = 'DrawerDescription';
