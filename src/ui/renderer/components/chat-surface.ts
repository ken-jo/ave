import { cva } from "class-variance-authority";

/**
 * The decision plate (docs/DESIGN.md, Depth role `decision`): the one item that needs the user now, a plane with the signal
 * halo drawn after it, so it keeps the plane's one drop and has no ring edge. Every decision surface uses this one string:
 * the conversation's signal card, the approval stack's head, the board's waiting card and its plan decision.
 */
export const DECISION_PLATE = "shadow-[var(--depth-plane),var(--signal-halo)]";
/**
 * The decision plate lifted one step under the pointer (owner decision on #876): its own layers, then the raise recipe.
 * Tailwind reads class names as written, so the hover variant is spelled out here, beside the plate it extends; the
 * chat-surface test holds its layers to DECISION_PLATE's.
 */
export const DECISION_PLATE_LIFTED = "hover:shadow-[var(--depth-plane),var(--signal-halo),var(--depth-raise)]";

/**
 * Shared frame for the composer, its notices, and conversation decisions. A raised surface is a plane (docs/DESIGN.md,
 * Depth): shadow only, its edge in the plane's own 1px, with the border slot kept transparent so a focus colour (the
 * composer's `focus-within:border-*`) still has somewhere to land and nothing shifts. A flat surface draws the base
 * hairline (`border`); a floating one leaves its edge to `--elevation-floating`, which ends in an inset hairline. The composer is the one well (`elevation: "well"`): concave, on the sink ground (docs/DESIGN.md,
 * Depth). The card that needs the user's answer now (`elevation: "signal"`) is the plane with the signal halo: a glow with
 * no ring edge and no border, so it can never be taken for the focus ring that composes over it (docs/DESIGN.md, Signal).
 * The colour transition names its properties, so a focus outline is never in it; the composer's focus line turns it off.
 */
export const chatSurface = cva(
  "border transition-[background-color,border-color,color] duration-(--motion-fast) ease-enter motion-reduce:transition-none",
  {
    variants: {
      edge: {
        standard: "",
        quiet: "",
      },
      shape: {
        card: "rounded-xl",
        chip: "rounded-full",
        // The composer box is the container its action row's buttons nest in (src/styles.css, --composer-radius); the
        // question card that stands in its place takes the same corner.
        composer: "rounded-(--r-outer) [--r-outer:var(--composer-radius)] [--r-pad:var(--composer-pad)]",
      },
      elevation: {
        raised: "border-transparent bg-input-bar shadow-(--depth-plane)",
        floating: "border-transparent bg-input-bar shadow-[var(--elevation-floating)]",
        flat: "bg-input-bar shadow-none",
        well: "border-transparent bg-sink shadow-(--depth-sink)",
        signal: `border-transparent bg-input-bar ${DECISION_PLATE}`,
      },
    },
    compoundVariants: [
      { elevation: "flat", edge: "standard", class: "border-border" },
      { elevation: "flat", edge: "quiet", class: "border-border-subtle" },
    ],
    defaultVariants: { edge: "standard", shape: "card", elevation: "raised" },
  },
);
