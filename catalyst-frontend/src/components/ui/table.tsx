import * as React from "react"

import { cn } from "@/lib/utils"

const Table = ({ ref, className, ...props }: React.HTMLAttributes<HTMLTableElement> & { ref?: React.Ref<HTMLTableElement> }) => (
 <div className="relative w-full overflow-auto">
 <table
 ref={ref}
 className={cn("w-full caption-bottom text-sm", className)}
 {...props}
 />
 </div>
)
Table.displayName = "Table"

const TableHeader = ({ ref, className, ...props }: React.HTMLAttributes<HTMLTableSectionElement> & { ref?: React.Ref<HTMLTableSectionElement> }) => (
 <thead
 ref={ref}
 className={cn("[&_tr]:border-b [&_tr]:border-border/50", className)}
 {...props}
 />
)
TableHeader.displayName = "TableHeader"

const TableBody = ({ ref, className, ...props }: React.HTMLAttributes<HTMLTableSectionElement> & { ref?: React.Ref<HTMLTableSectionElement> }) => (
 <tbody
 ref={ref}
 className={cn("[&_tr:last-child]:border-0", className)}
 {...props}
 />
)
TableBody.displayName = "TableBody"

const TableFooter = ({ ref, className, ...props }: React.HTMLAttributes<HTMLTableSectionElement> & { ref?: React.Ref<HTMLTableSectionElement> }) => (
 <tfoot
 ref={ref}
 className={cn(
 "border-t border-border/50 bg-surface-2/50 font-medium [&>tr]:last:border-b-0",
 className
 )}
 {...props}
 />
)
TableFooter.displayName = "TableFooter"

const TableRow = ({ ref, className, ...props }: React.HTMLAttributes<HTMLTableRowElement> & { ref?: React.Ref<HTMLTableRowElement> }) => (
 <tr
 ref={ref}
 className={cn(
 "border-b border-border/50 transition-colors hover:bg-primary/[0.06] data-[state=selected]:bg-primary/10",
 className
 )}
 {...props}
 />
)
TableRow.displayName = "TableRow"

// Deck rule: standalone tables keep px-4 cells; tables inside px-3 cards
// override to px-3 at the call site (TableHead/TableCell className) so cell
// text aligns with the card header.
const TableHead = ({ ref, className, ...props }: React.ThHTMLAttributes<HTMLTableCellElement> & { ref?: React.Ref<HTMLTableCellElement> }) => (
 <th
 ref={ref}
 className={cn(
 "type-overline h-9 px-4 text-left align-middle [&:has([role=checkbox])]:pr-0",
 className
 )}
 {...props}
 />
)
TableHead.displayName = "TableHead"

const TableCell = ({ ref, className, ...props }: React.TdHTMLAttributes<HTMLTableCellElement> & { ref?: React.Ref<HTMLTableCellElement> }) => (
 <td
 ref={ref}
 className={cn("px-4 py-2.5 align-middle tabular-nums [&:has([role=checkbox])]:pr-0", className)}
 {...props}
 />
)
TableCell.displayName = "TableCell"

const TableCaption = ({ ref, className, ...props }: React.HTMLAttributes<HTMLTableCaptionElement> & { ref?: React.Ref<HTMLTableCaptionElement> }) => (
 <caption
 ref={ref}
 className={cn("mt-4 text-sm text-muted-foreground", className)}
 {...props}
 />
)
TableCaption.displayName = "TableCaption"

export {
 Table,
 TableHeader,
 TableBody,
 TableFooter,
 TableHead,
 TableRow,
 TableCell,
 TableCaption,
}
