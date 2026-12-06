import type * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils.js";

/**
 * The one keycap. `sm` sits inline in hint rows, menus and buttons; `md` stands on its own in a list of shortcuts or a tour
 * card. `inherit` takes its colour from a tinted host (a button, a status pill) instead of laying the keycap surface over it;
 * `plain` is a bare chord at the end of a row, the way a menu shows its shortcut.
 */
const kbdVariants = cva(
  "inline-flex shrink-0 items-center justify-center whitespace-nowrap rounded-sm border font-mono font-normal leading-none",
  {
    variants: {
      size: {
        sm: "h-4 min-w-4 px-1 text-tiny",
        md: "h-5 min-w-5 px-1.5 text-dense",
      },
      tone: {
        default: "border-kbd-border bg-kbd text-muted-foreground",
        inherit: "border-current/(--opacity-soft) bg-transparent text-current shadow-none",
        plain: "border-transparent bg-transparent px-0 font-sans text-muted-foreground shadow-none",
      },
    },
    defaultVariants: { size: "sm", tone: "default" },
  },
);

interface KbdProps extends React.HTMLAttributes<HTMLElement>, VariantProps<typeof kbdVariants> {}

export function Kbd({ className, size, tone, ...props }: KbdProps) {
  return <kbd className={cn(kbdVariants({ size, tone }), className)} {...props} />;
}
