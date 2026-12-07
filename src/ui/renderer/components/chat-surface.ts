import { cva } from "class-variance-authority";

/**
 * Shared frame for the composer, its notices, and conversation decisions. A raised surface is a plane (docs/DESIGN.md,
 * Depth): shadow only, its edge in the plane's own 1px, with the border slot kept transparent so a focus colour (the
 * composer's `focus-within:border-*`) still has somewhere to land and nothing shifts. Flat and floating surfaces keep
 * their drawn edge.
 */
export const chatSurface = cva(
  "border bg-input-bar transition-colors duration-(--motion-fast) ease-enter motion-reduce:transition-none",
  {
    variants: {
      edge: {
        standard: "",
        quiet: "",
      },
      shape: {
        card: "rounded-xl",
        chip: "rounded-full",
      },
      elevation: {
        raised: "border-transparent shadow-(--depth-plane)",
        floating: "shadow-[var(--elevation-floating)]",
        flat: "shadow-none",
      },
    },
    compoundVariants: [
      { elevation: ["floating", "flat"], edge: "standard", class: "border-input-bar-border" },
      { elevation: ["floating", "flat"], edge: "quiet", class: "border-border-subtle" },
    ],
    defaultVariants: { edge: "standard", shape: "card", elevation: "raised" },
  },
);
