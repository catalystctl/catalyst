import type { ReactNode, RefObject } from 'react';
import { cn } from '@/lib/utils';

/**
 * F25/F31 — shared list shell for the admin list views.
 *
 * The seven list pages repeated the same scroll container, virtual-window
 * sizing, header strip and ARIA scaffolding (`role="list"` + `role="listitem"`
 * rows, never a bare `role="row"` with no table/grid ancestor). Pages compose
 * these primitives with their own grid template and row content.
 */

export interface DataListProps {
  /** Scroll container ref (virtualizer `getScrollElement`). */
  listRef?: RefObject<HTMLDivElement | null>;
  /** Accessible name for the list container. */
  label?: string;
  /** Height of the virtualised inner window (totalSize). */
  totalSize?: number;
  className?: string;
  children: ReactNode;
}

export function DataList({ listRef, label, totalSize, className, children }: DataListProps) {
  return (
    <div
      ref={listRef}
      className={cn(
        'max-h-[min(32rem,50dvh)] min-w-0 overflow-y-auto bg-background/25',
        className,
      )}
    >
      <div
        role="list"
        aria-label={label}
        className="relative"
        style={totalSize !== undefined ? { height: totalSize } : undefined}
      >
        {children}
      </div>
    </div>
  );
}

export interface DataListHeaderProps {
  /** The shared grid template class the rows also use. */
  gridClass: string;
  className?: string;
  children: ReactNode;
}

/** Column header strip that lines up with the rows' shared grid template. */
export function DataListHeader({ gridClass, className, children }: DataListHeaderProps) {
  return (
    <div
      className={cn(
        gridClass,
        'sticky top-0 z-10 border-b border-border/50 bg-surface-1 py-1.5 pl-3 pr-3 text-muted-foreground/70',
        className,
      )}
    >
      {children}
    </div>
  );
}
