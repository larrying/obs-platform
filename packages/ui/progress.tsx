import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef } from 'react';
import * as ProgressPrimitive from '@radix-ui/react-progress';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from './cn';

const progressIndicatorVariants = cva('h-full w-full flex-1 transition-transform', {
  variants: {
    tone: {
      primary: 'bg-primary',
      ok: 'bg-ok',
      warn: 'bg-warn',
      bad: 'bg-bad',
    },
  },
  defaultVariants: { tone: 'primary' },
});

export interface ProgressProps
  extends ComponentPropsWithoutRef<typeof ProgressPrimitive.Root>,
    VariantProps<typeof progressIndicatorVariants> {}

export const Progress = forwardRef<ComponentRef<typeof ProgressPrimitive.Root>, ProgressProps>(
  ({ className, value, max = 100, tone, ...props }, ref) => {
    const ratio = Math.min(1, Math.max(0, (value ?? 0) / max));
    return (
      <ProgressPrimitive.Root
        ref={ref}
        value={value}
        max={max}
        className={cn('relative h-1.5 w-full overflow-hidden rounded-full bg-surface-2', className)}
        {...props}
      >
        <ProgressPrimitive.Indicator
          className={cn(progressIndicatorVariants({ tone }))}
          style={{ transform: `translateX(-${(1 - ratio) * 100}%)` }}
        />
      </ProgressPrimitive.Root>
    );
  },
);
Progress.displayName = 'Progress';
