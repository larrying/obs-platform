import { forwardRef, type InputHTMLAttributes } from 'react';
import { cn } from './cn';

export type InputProps = InputHTMLAttributes<HTMLInputElement>;

export const Input = forwardRef<HTMLInputElement, InputProps>(({ className, type = 'text', ...props }, ref) => (
  <input
    ref={ref}
    type={type}
    className={cn(
      'h-ctl w-full min-w-0 rounded-md border border-input bg-background px-2 py-1 font-sans text-ctl text-t1 placeholder:text-t3 focus-visible:border-primary focus-visible:ring-3 focus-visible:ring-primary/30 focus-visible:outline-none disabled:cursor-not-allowed disabled:bg-muted/50 disabled:opacity-50',
      className,
    )}
    {...props}
  />
));
Input.displayName = 'Input';
