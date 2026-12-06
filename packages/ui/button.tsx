import { forwardRef, type ButtonHTMLAttributes } from 'react';
import { Slot } from '@radix-ui/react-slot';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from './cn';

/**
 * 按钮外观。本仓未引入 Tailwind preflight，浏览器对 <button> 的默认
 * 背景/边框/字号/字体不会继承页面的样式，因此基线类里显式给全。
 */
export const buttonVariants = cva(
  'inline-flex shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-ctl border font-sans text-ctl font-medium transition-colors select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 disabled:pointer-events-none disabled:opacity-50',
  {
    variants: {
      variant: {
        default: 'border-transparent bg-primary text-white hover:bg-primary/90',
        secondary: 'border-line-2 bg-surface-2 text-t1 hover:border-line-2 hover:bg-surface-2/70',
        ghost: 'border-transparent bg-transparent text-t2 hover:bg-surface-2 hover:text-t1',
        outline: 'border-line-2 bg-surface text-t1 hover:bg-surface-2',
        destructive: 'border-transparent bg-bad text-white hover:bg-bad/90',
      },
      size: {
        sm: 'h-7 px-2 text-note',
        md: 'h-ctl px-3',
        icon: 'h-ctl w-ctl p-0',
      },
    },
    defaultVariants: { variant: 'default', size: 'md' },
  },
);

export interface ButtonProps
  extends ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  /** 渲染为唯一子元素（如 <Link>），样式保持不变。 */
  asChild?: boolean;
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, type = 'button', ...props }, ref) => {
    if (asChild) {
      return <Slot ref={ref} className={cn(buttonVariants({ variant, size }), className)} {...props} />;
    }
    return (
      <button
        ref={ref}
        type={type}
        className={cn(buttonVariants({ variant, size }), className)}
        {...props}
      />
    );
  },
);
Button.displayName = 'Button';
