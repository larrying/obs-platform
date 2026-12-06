import { forwardRef, type HTMLAttributes, type TdHTMLAttributes, type ThHTMLAttributes } from 'react';
import { cn } from './cn';

/** 单元格密度：compact 只给左右内边距（行高交给内容），comfortable 四边 p-2。 */
export type TableCellDensity = 'compact' | 'comfortable';

export type TableProps = HTMLAttributes<HTMLTableElement>;

export const Table = forwardRef<HTMLTableElement, TableProps>(({ className, ...props }, ref) => (
  <table
    ref={ref}
    className={cn(
      'w-full table-fixed caption-bottom border-separate border-spacing-0 font-sans text-ctl text-t1',
      className,
    )}
    {...props}
  />
));
Table.displayName = 'Table';

export type TableHeaderProps = HTMLAttributes<HTMLTableSectionElement>;

export const TableHeader = forwardRef<HTMLTableSectionElement, TableHeaderProps>(({ className, ...props }, ref) => (
  <thead ref={ref} className={cn('[&_tr]:border-b', className)} {...props} />
));
TableHeader.displayName = 'TableHeader';

export type TableBodyProps = HTMLAttributes<HTMLTableSectionElement>;

export const TableBody = forwardRef<HTMLTableSectionElement, TableBodyProps>(({ className, ...props }, ref) => (
  <tbody ref={ref} className={cn('text-note [&_tr:last-child]:border-0', className)} {...props} />
));
TableBody.displayName = 'TableBody';

export type TableRowProps = HTMLAttributes<HTMLTableRowElement>;

export const TableRow = forwardRef<HTMLTableRowElement, TableRowProps>(({ className, ...props }, ref) => (
  <tr
    ref={ref}
    className={cn(
      'border-b border-line transition-colors hover:bg-muted/50 data-[state=selected]:bg-muted',
      className,
    )}
    {...props}
  />
));
TableRow.displayName = 'TableRow';

export type TableHeadProps = ThHTMLAttributes<HTMLTableCellElement>;

export const TableHead = forwardRef<HTMLTableCellElement, TableHeadProps>(({ className, ...props }, ref) => (
  <th
    ref={ref}
    className={cn(
      'relative h-10 border-b border-line bg-surface px-2 text-left align-middle font-medium text-muted-foreground [&:has([role=checkbox])]:pr-0',
      className,
    )}
    {...props}
  />
));
TableHead.displayName = 'TableHead';

export interface TableCellProps extends TdHTMLAttributes<HTMLTableCellElement> {
  /** 默认 compact（与上游一致）。 */
  density?: TableCellDensity;
}

export const TableCell = forwardRef<HTMLTableCellElement, TableCellProps>(
  ({ className, density = 'compact', ...props }, ref) => (
    <td
      ref={ref}
      className={cn(
        'h-full border-b border-line align-middle [&:has([role=checkbox])]:pr-0',
        density === 'comfortable' ? 'p-2' : 'px-2 py-0',
        className,
      )}
      {...props}
    />
  ),
);
TableCell.displayName = 'TableCell';
