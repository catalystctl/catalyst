import * as React from "react"

import { cn } from "@/lib/utils"

const Textarea = ({ ref, className, ...props }: React.ComponentProps<"textarea"> & { ref?: React.Ref<HTMLTextAreaElement> }) => {
    return (
      <textarea
        className={cn(
          "flex min-h-[80px] w-full resize-y rounded-sm border border-border/50 bg-card px-3 py-2 text-sm ring-offset-background transition-colors duration-normal ease-standard placeholder:text-muted-foreground/80 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:border-primary disabled:cursor-not-allowed disabled:opacity-50",
          className
        )}
        ref={ref}
        {...props}
      />
    )
  }

Textarea.displayName = "Textarea"

export { Textarea }
