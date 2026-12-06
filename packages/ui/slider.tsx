import { forwardRef, type ComponentPropsWithoutRef, type ComponentRef } from 'react';
import * as SliderPrimitive from '@radix-ui/react-slider';
import { cn } from './cn';

export const Slider = forwardRef<
  ComponentRef<typeof SliderPrimitive.Root>,
  ComponentPropsWithoutRef<typeof SliderPrimitive.Root>
>(({ className, value, defaultValue, min = 0, ...props }, ref) => {
  // 单值 [v] 与区间 [a,b] 都用同一套外观：每档 value 渲染一个 thumb。
  const thumbs = value ?? defaultValue ?? [min];
  return (
    <SliderPrimitive.Root
      ref={ref}
      value={value}
      defaultValue={defaultValue}
      min={min}
      className={cn('relative flex h-5 w-full touch-none items-center select-none data-[disabled]:opacity-50', className)}
      {...props}
    >
      <SliderPrimitive.Track className="relative h-1 w-full grow overflow-hidden rounded-full bg-surface-2">
        <SliderPrimitive.Range className="absolute h-full bg-primary" />
      </SliderPrimitive.Track>
      {thumbs.map((_, index) => (
        <SliderPrimitive.Thumb
          key={index}
          aria-label={thumbs.length > 1 ? `数值 ${index + 1}` : '数值'}
          className="block h-3.5 w-3.5 rounded-full border border-line-2 bg-surface shadow focus-visible:ring-3 focus-visible:ring-primary/30 focus-visible:outline-none"
        />
      ))}
    </SliderPrimitive.Root>
  );
});
Slider.displayName = 'Slider';
