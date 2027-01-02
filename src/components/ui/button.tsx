import * as React from "react";
import { Slot } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";
import { cn } from "../../lib/utils.js";

/**
 * Buttons press (docs/DESIGN.md, Depth; Motion row 1). The command and outline buttons stand on the convex
 * press plate (`.ave-press`): it sinks while held and springs back on release. A ghost button is flat until hovered.
 * Danger and caution actions stand on the same plate with their own 1px edge in the meaning's mark colour and the label
 * in ink (docs/DESIGN.md, Meaning colours): the state lives in the edge and the word, never in a hover tint. The filled
 * destructive and link buttons keep their own look. Focus is the 2px foreground outline, drawn at once, never a ring:
 * a ring would ride the plate's shadow transition.
 *
 * The call site passes `variant` and `size` and nothing that changes the box (docs/DESIGN.md, Controls;
 * scripts/check-control-tokens.mjs).
 */
const buttonVariants = cva(
  "inline-flex items-center justify-center whitespace-nowrap rounded-md text-body-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-50 aria-disabled:opacity-50",
  {
    variants: {
      variant: {
        default: "ave-press ave-press-primary text-primary-foreground",
        destructive: "bg-destructive text-destructive-foreground hover:opacity-90",
        outline: "ave-press text-foreground",
        ghost: "ave-press ave-press-ghost hover:text-accent-foreground",
        danger: "ave-press border border-destructive-fill text-foreground [&>svg]:text-destructive-fill",
        caution: "ave-press border border-warning-fill text-foreground [&>svg]:text-warning-fill",
        link: "text-primary underline-offset-4 hover:underline",
      },
      // One ladder of three heights, in rem so it follows the font-size setting (docs/DESIGN.md, Controls). The icon sizes are the
      // same boxes, square. The smallest keeps 24 CSS px at every font size: that is the least a pointer target may be.
      // A glyph has one size per button size, whatever the call site wrote on the icon: 14px in the 28px and taller boxes, 12.25px in
      // the 24.5px one. A drawing that is not a glyph (a progress ring) opts out with `data-own-size`.
      size: {
        // The labelled command of a page, a dialog or a card; as tall as a field.
        default: "h-8 px-3 [&_svg:not([data-own-size])]:size-4",
        // A control inside a dense row, a toolbar or a tool card.
        sm: "h-7 min-h-[24px] px-2 text-micro [&_svg:not([data-own-size])]:size-3.5",
        // The decision row of a card that parks a turn.
        lg: "h-9 px-4 [&_svg:not([data-own-size])]:size-4",
        icon: "size-8 shrink-0 p-0 [&_svg:not([data-own-size])]:size-4",
        "icon-sm": "size-7 min-h-[24px] min-w-[24px] shrink-0 p-0 [&_svg:not([data-own-size])]:size-3.5",
      },
    },
    // A link is a word in a line of text: it has no box of its own, whatever size it is given for its type step.
    compoundVariants: [{ variant: "link", class: "h-auto min-h-0 p-0" }],
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

/** The census marks (docs/DESIGN.md, Depth roles) of each variant at rest; a ghost, danger or link button is flat. */
const DEPTH: Record<NonNullable<VariantProps<typeof buttonVariants>["variant"]>, readonly [string, string] | null> = {
  default: ["primary", "control"],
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
