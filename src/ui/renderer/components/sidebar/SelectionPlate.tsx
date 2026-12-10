import { forwardRef, useRef, type HTMLAttributes, type RefObject } from "react";
import { useSelectionPlate } from "../../../../components/ui/motion/reorder.js";
import { cn } from "../../../../lib/utils.js";

/**
 * The convex selection of the rail and the sidebar (docs/DESIGN.md, Depth: a selection is convex). One plate per list
 * slides from the old selected row to the new one (Motion: selection plate); the rows themselves stay flat, so a row on the
 * plate only changes its text colour, at once. The plate's ground is opaque on glass as everywhere: `accent` is a solved ground,
 * so the row's text is measured against a theme colour, never the material below. `selection-plate` is a step from both the
 * card and the glass surface in every scheme (resolve-theme.ts); the raise gradient is not, since in a light scheme its top is
 * the card itself, so a plate drawn with it was a white blob on the glass rail. The raise shadow keeps the plate convex.
 */
const RAISE = "bg-selection-plate shadow-(--depth-raise)";

/** A selected row its list's plate does not draw (a second selection in the same list) carries the same raise itself. */
export const SELECTED_ROW_RAISE = RAISE;

/** Mark a row the plate can sit on. */
export function plateRow(id: string): { "data-plate-id": string } {
  return { "data-plate-id": id };
}

/** The plate itself: render it as the list's first child, with the list `relative` and its rows `relative` above it. */
export const SelectionPlate = forwardRef<HTMLSpanElement, { className?: string }>(function SelectionPlate({ className }, ref) {
  return (
    <span
      ref={ref}
      aria-hidden="true"
      data-selection-plate=""
      className={cn("pointer-events-none invisible absolute rounded-md", RAISE, className)}
    />
  );
});

/** The plate for `listRef`, on the row whose `data-plate-id` is `selectedId` (none when it is null or not rendered). */
export function useListPlate(listRef: RefObject<HTMLElement | null>, selectedId: string | null): RefObject<HTMLSpanElement | null> {
  return useSelectionPlate(listRef, selectedId) as RefObject<HTMLSpanElement | null>;
}

/**
 * A plain list with its own plate: the project home row, the card footer, a nav flyout. `plateClassName` gives the plate
 * the same corner as the list's rows when they do not take the md step.
 */
export function PlateList({ selectedId, className, plateClassName, children, ...rest }: HTMLAttributes<HTMLDivElement> & { selectedId: string | null; plateClassName?: string }) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const plateRef = useListPlate(listRef, selectedId);
  return (
    <div ref={listRef} className={`relative ${className ?? ""}`} {...rest}>
      <SelectionPlate ref={plateRef} {...(plateClassName === undefined ? {} : { className: plateClassName })} />
      {children}
    </div>
  );
}
