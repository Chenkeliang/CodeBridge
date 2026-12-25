import * as React from "react";
import { cn } from "@/lib/utils";

const Textarea = React.forwardRef<HTMLTextAreaElement, React.TextareaHTMLAttributes<HTMLTextAreaElement>>(
  ({ className, ...props }, ref) => (
    <textarea data-visual="textarea"
      className={cn(
        "flex min-h-[96px] w-full resize-none rounded-xl border border-line-strong bg-surface px-4 py-3 text-sm leading-6 text-ink outline-none placeholder:text-faint focus:border-muted focus:ring-2 focus:ring-line-strong disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      ref={ref}
      {...props}
    />
  ),
);
Textarea.displayName = "Textarea";

export { Textarea };
