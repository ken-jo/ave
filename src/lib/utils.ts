import { clsx, type ClassValue } from "clsx";
import { extendTailwindMerge } from "tailwind-merge";

/** Register theme size utilities in the font-size conflict group so they cannot remove text colors. */
const TYPE_SCALE = ["body", "body-sm", "caption", "micro", "dense", "tiny"];
/** The elevation steps are shadows, not shadow colours: `shadow-none` must replace them and a shadow colour must not. */
const ELEVATION = ["e1", "e2", "e3", "e4"];
/** Named radius tokens beyond the stock steps, so a later `rounded-*` still replaces them. */
const RADIUS = ["control-sm"];

const twMerge = extendTailwindMerge({
  extend: {
    classGroups: {
      "font-size": [{ text: TYPE_SCALE }],
      shadow: [{ shadow: ELEVATION }],
      rounded: [{ rounded: RADIUS }],
    },
  },
});

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
