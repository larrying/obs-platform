import { forwardRef, type HTMLAttributes, type ReactNode } from 'react';
import { cn } from './cn';

export interface EmptyProps extends HTMLAttributes<HTMLDivElement> {
  icon?: ReactNode;
  title: string;
  desc?: string;
  action?: ReactNode;
}

/** 空态：图标 + 标题 + 说明 + 可选操作，居中占位。 */
export const Empty = forwardRef<HTMLDivElement, EmptyProps>(({ icon, title, desc, action, className, ...props }, ref) => {
  return (
    <div
      ref={ref}
      className={cn('flex flex-col items-center justify-center gap-2 px-4 py-10 text-center', className)}
      {...props}
    >
      {icon ? <div className="flex h-8 w-8 items-center justify-center text-t3">{icon}</div> : null}
      <div className="font-sans text-ctl font-medium text-t1">{title}</div>
      {desc ? <div className="max-w-sm font-sans text-note leading-relaxed text-t3">{desc}</div> : null}
      {action ? <div className="mt-1">{action}</div> : null}
    </div>
  );
});
Empty.displayName = 'Empty';
