import type * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils.js";

/**
 * The one keycap. `sm` sits inline in hint rows, menus and buttons; `md` stands on its own in a list of shortcuts or a tour
 * card. A keycap is flat (docs/DESIGN.md, Depth): its ground and a faint lip under it, no drawn side edge. `inherit` takes its colour from a tinted host (a button, a status pill) instead of laying the keycap surface over it;
 * `plain` is a bare chord at the end of a row, the way a menu shows its shortcut.
 */
const kbdVariants = cva(
  "inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-sm font-mono font-normal leading-none",
  {
    variants: {
      size: {
        sm: "h-4 min-w-4 px-1 text-tiny",
        md: "h-5 min-w-5 px-1.5 text-dense",
      },
      tone: {
        default: "bg-kbd text-muted-foreground shadow-(--kbd-lip)",
        inherit: "bg-transparent text-current shadow-none",
        plain: "bg-transparent px-0 font-sans text-muted-foreground shadow-none",
      },
    },
    defaultVariants: { size: "sm", tone: "default" },
  },
);

interface KbdProps extends React.HTMLAttributes<HTMLElement>, VariantProps<typeof kbdVariants> {}

export function Kbd({ className, size, tone, ...props }: KbdProps) {
  return <kbd className={cn(kbdVariants({ size, tone }), className)} {...props} />;
}
