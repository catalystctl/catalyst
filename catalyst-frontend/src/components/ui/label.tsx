import * as React from "react"

import { cn } from "@/lib/utils"

const Label = ({ ref, className, compact, ...props }: React.LabelHTMLAttributes<HTMLLabelElement> & { compact?: boolean } & { ref?: React.Ref<HTMLLabelElement> }) => (
  <label
    ref={ref}
    className={cn(
      compact
        ? "type-overline"
        : "text-sm font-medium leading-none text-foreground",
      "peer-disabled:cursor-not-allowed peer-disabled:opacity-70",
      className
    )}
    {...props}
  />
)
Label.displayName = "Label"

export { Label }

