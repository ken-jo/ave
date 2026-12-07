import { useLayoutEffect, type RefObject } from "react";

/**
 * Size a textarea to its content (its CSS `max-height` caps it; past the cap it scrolls). The first height is set at once,
 * so the first paint never moves; after that each change starts from the height the field had, so a height transition on
 * the field (`.ave-composer-grow`, Motion row 13) runs from there. The field is measured collapsed to `auto` with its
 * transition off, then put back where it was before the new height is set, so the measure pass never animates.
 */
export function useTextareaGrow(ref: RefObject<HTMLTextAreaElement | null>, text: string): void {
  // biome-ignore lint/correctness/useExhaustiveDependencies: the effect reads the DOM, not `text`; a new text is what makes it re-measure.
  useLayoutEffect(() => {
    const field = ref.current;
    if (!field) return;
    const from = field.style.height;
    field.style.transition = "none";
    field.style.height = "auto";
    const target = `${field.scrollHeight}px`;
    if (from && from !== target) {
      field.style.height = from;
      // Commit the old height while the transition is off, so the new one transitions from it.
      void field.offsetHeight;
    }
    field.style.transition = "";
    field.style.height = target;
  }, [ref, text]);
}
