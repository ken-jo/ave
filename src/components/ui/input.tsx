import * as React from "react";
import { cn } from "../../lib/utils.js";

const Input = React.forwardRef<HTMLInputElement, React.ComponentProps<"input">>(({ className, type, ...props }, ref) => {
  return (
    <input
      type={type}
      className={cn(
        "flex h-8 w-full rounded-md bg-sink px-3 py-1 text-body-sm shadow-(--depth-sink) placeholder:text-muted-foreground aria-invalid:outline aria-invalid:outline-destructive-fill focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-50",
        className,
      )}
      data-depth="sink"
      data-depth-role="input"
      ref={ref}
      {...props}
    />
  );
});
Input.displayName = "Input";

export { Input };
