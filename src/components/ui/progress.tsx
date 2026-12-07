import type * as React from "react";
import { cn } from "../../lib/utils.js";

/**
 * A determinate progress bar (docs/DESIGN.md, Depth: a value track is concave). The track is the recess and the done
 * part is the primary fill; the native element keeps its value, maximum and progress-bar role for assistive technology.
 */
export function Progress({ className, ...props }: Omit<React.ComponentProps<"progress">, "children">) {
  return (
    <progress
      data-depth="sink"
      data-depth-role="track"
      className={cn(
        "block h-1.5 w-full appearance-none overflow-hidden rounded-full bg-sink shadow-(--depth-sink) [&::-webkit-progress-bar]:bg-transparent [&::-webkit-progress-value]:rounded-full [&::-webkit-progress-value]:bg-primary",
        className,
      )}
      {...props}
    />
  );
}
