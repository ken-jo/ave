import * as React from "react";
import { Slot } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils.js";

/**
 * Buttons press (docs/DESIGN.md, Depth; Motion row 1). The command, secondary and outline buttons stand on the convex
 * press plate (`.ave-press`): it sinks while held and springs back on release. A ghost button is flat until hovered.
 * Danger and caution actions stand on the same plate with their own 1px edge and label in the state colour: the state
 * lives in the edge and the label, never in a hover tint (a tint under the label takes it below 4.5:1). The filled
 * destructive and link buttons keep their own look. Focus is the 2px foreground outline, drawn at once, never a ring:
 * a ring would ride the plate's shadow transition.
 */
const buttonVariants = cva(
  "inline-flex items-center justify-center whitespace-nowrap rounded-md text-body-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 aria-disabled:opacity-50",
  {
    variants: {
      variant: {
        default: "ave-press ave-press-primary text-primary-foreground",
        destructive: "bg-destructive text-destructive-foreground hover:opacity-90",
        outline: "ave-press text-foreground",
        secondary: "ave-press text-secondary-foreground",
        ghost: "ave-press ave-press-ghost hover:text-accent-foreground",
        danger: "ave-press border border-destructive text-destructive",
        caution: "ave-press border border-warning text-warning",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "h-10 px-4 py-2",
        sm: "h-8 rounded-md px-3 text-micro",
        compact: "h-6 gap-1 px-2 text-micro",
        lg: "h-11 rounded-md px-8",
        icon: "h-10 w-10",
        "icon-xs": "h-6 w-6 rounded p-0.5",
        // The composer action row's one control box: command, attach, the context ring, help and send/stop.
        "icon-sm": "h-[26px] w-[26px] shrink-0 p-0",
      },
    },
    compoundVariants: [
      { variant: "secondary", size: "compact", className: "shrink-0 border border-ui-line disabled:border-dashed disabled:opacity-100" },
    ],
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

/** The census marks (docs/DESIGN.md, Depth roles) of each variant at rest; a ghost, danger or link button is flat. */
const DEPTH: Record<NonNullable<VariantProps<typeof buttonVariants>["variant"]>, readonly [string, string] | null> = {
  default: ["primary", "control"],
  secondary: ["raise", "control"],
  outline: ["raise", "control"],
  danger: ["raise", "control"],
  caution: ["raise", "control"],
  ghost: null,
  destructive: null,
  link: null,
};

interface ButtonProps
  extends React.ButtonHTMLAttributes<HTMLButtonElement>,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(
  ({ className, variant, size, asChild = false, ...props }, ref) => {
    const Comp = asChild ? Slot.Root : "button";
    const depth = DEPTH[variant ?? "default"];
    return (
      <Comp
        data-depth={depth?.[0]}
        data-depth-role={depth?.[1]}
        className={cn(buttonVariants({ variant, size, className }))}
        ref={ref}
        {...props}
      />
    );
  },
);
Button.displayName = "Button";

export { Button, buttonVariants };
