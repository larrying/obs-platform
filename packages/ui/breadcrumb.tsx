import { forwardRef, type ComponentPropsWithoutRef, type ReactNode } from 'react';
import { Slot } from '@radix-ui/react-slot';
import { ChevronRight } from 'lucide-react';
import { cn } from './cn';

export type BreadcrumbProps = ComponentPropsWithoutRef<'nav'>;

/** 面包屑导航：`<BreadcrumbList>` 里放 `BreadcrumbItem`，当前页用 `BreadcrumbPage`。 */
export const Breadcrumb = forwardRef<HTMLElement, BreadcrumbProps>(({ className, ...props }, ref) => (
  <nav ref={ref} aria-label="breadcrumb" className={className} {...props} />
));
Breadcrumb.displayName = 'Breadcrumb';

export type BreadcrumbListProps = ComponentPropsWithoutRef<'ol'>;

export const BreadcrumbList = forwardRef<HTMLOListElement, BreadcrumbListProps>(({ className, ...props }, ref) => (
  // 本仓没有 preflight：<ol>/<li> 的默认 margin、padding、list-style 必须自己清掉。
  <ol
    ref={ref}
    className={cn(
      'm-0 flex list-none flex-wrap items-center gap-1.5 p-0 text-ctl break-words text-muted-foreground',
      className,
    )}
    {...props}
  />
));
BreadcrumbList.displayName = 'BreadcrumbList';

export type BreadcrumbItemProps = ComponentPropsWithoutRef<'li'>;

export const BreadcrumbItem = forwardRef<HTMLLIElement, BreadcrumbItemProps>(({ className, ...props }, ref) => (
  <li ref={ref} className={cn('m-0 inline-flex items-center gap-1.5', className)} {...props} />
));
BreadcrumbItem.displayName = 'BreadcrumbItem';

export type BreadcrumbLinkProps = ComponentPropsWithoutRef<'a'> & { asChild?: boolean };

export const BreadcrumbLink = forwardRef<HTMLAnchorElement, BreadcrumbLinkProps>(
  ({ asChild = false, className, ...props }, ref) => {
    const Comp = asChild ? Slot : 'a';
    return <Comp ref={ref} className={cn('transition-colors hover:text-t1', className)} {...props} />;
  },
);
BreadcrumbLink.displayName = 'BreadcrumbLink';

export type BreadcrumbPageProps = ComponentPropsWithoutRef<'span'>;

export const BreadcrumbPage = forwardRef<HTMLSpanElement, BreadcrumbPageProps>(({ className, ...props }, ref) => (
  <span
    ref={ref}
    role="link"
    aria-disabled="true"
    aria-current="page"
    className={cn('font-normal text-t1', className)}
    {...props}
  />
));
BreadcrumbPage.displayName = 'BreadcrumbPage';

export type BreadcrumbSeparatorProps = ComponentPropsWithoutRef<'li'> & { children?: ReactNode };

export const BreadcrumbSeparator = ({ children, className, ...props }: BreadcrumbSeparatorProps) => (
  <li role="presentation" aria-hidden="true" className={cn('m-0 inline-flex items-center', className)} {...props}>
    {children ?? <ChevronRight className="h-3.5 w-3.5" aria-hidden />}
  </li>
);
BreadcrumbSeparator.displayName = 'BreadcrumbSeparator';
