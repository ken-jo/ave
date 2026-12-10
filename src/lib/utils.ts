import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** Register theme size utilities in the font-size conflict group so they cannot remove text colors. */
const TYPE_SCALE = ["body", "body-sm", "caption", "micro", "dense", "tiny"];
/**
 * The elevation steps and the depth tokens are shadows, not shadow colours: `shadow-none` must replace them and a
 * shadow colour must not.
 */
const ELEVATION = ["e1", "e2", "e3", "e4", "depth-plane", "depth-raise", "depth-sink", "depth-sink-soft", "depth-primary"];
/**
 * `shadow-[var(--elevation-*)]` reads a whole shadow token; by default it would be taken for a shadow colour and kept
 * beside a later step. `shadow-(--x)` is already a shadow. Shadow colours here are named (`shadow-black/20`), so a bare
 * var in brackets is a shadow.
 */
const isShadowTokenVar = (value: string) => /^\[var\(--[A-Za-z0-9_-]+\)\]$/.test(value);
/** Named radius tokens beyond the stock steps, so a later `rounded-*` still replaces them. */
const RADIUS = ["control-sm", "nested", "chrome-control"];

const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: TYPE_SCALE }],
      shadow: [{ shadow: [...ELEVATION, isShadowTokenVar] }],
      rounded: [{ rounded: RADIUS }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
