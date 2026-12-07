import { useRef, type HTMLAttributes, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import { cn } from "../../lib/utils.js";
import { useSelectionPlate } from "./motion/reorder.js";

export interface SegmentedOption<V extends string> {
  value: V;
  label: ReactNode;
  testId?: string;
  disabled?: boolean;
  title?: string;
  /** Overrides the visible label for assistive technology. */
  "aria-label"?: string;
}

interface SegmentedProps<V extends string> extends Omit<HTMLAttributes<HTMLDivElement>, "onChange" | "role" | "children"> {
  value: V;
  onValueChange: (value: V) => void;
  options: readonly SegmentedOption<V>[];
  "aria-label": string;
  size?: "sm" | "default";
  /** Stretch the track to its container and share the width evenly between the options. */
  fill?: boolean;
  /** Extra classes for every option, such as a taller option for a two-line label. */
  optionClassName?: string;
  /** Let the options flow onto more rows when the track runs out of width (a list of languages). */
  wrap?: boolean;
}

const SIZE = {
  sm: "h-6 px-2 text-micro",
  default: "h-7 px-3 text-body-sm",
} as const;

/**
 * A value track (docs/DESIGN.md, Depth): pick one of a few values in place. The track is a recess, the chosen option sits
 * on one raised plate that slides between options (Motion row 16), and the other options are flat. It is a radio group:
 * one tab stop on the chosen option (the first enabled one when the value is missing or disabled), the arrow keys move
 * and choose, Home and End jump. A disabled option is `aria-disabled`, not `disabled`: it stays focusable, so disabling
 * the options while one has focus (a save in flight) never drops focus to the page. A control that swaps a panel is a
 * tab list (`tabs.tsx`), not this.
 */
export function Segmented<V extends string>({
  value, onValueChange, options, size = "default", fill = false, wrap = false, optionClassName, className, onKeyDown, ...rest
}: SegmentedProps<V>) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const plateRef = useSelectionPlate(listRef, value, "x");
  const chosen = options.find((option) => option.value === value && !option.disabled);
  const tabStop = chosen?.value ?? options.find((option) => !option.disabled)?.value ?? value;
  const choose = (next: SegmentedOption<V>) => {
    if (next.disabled) return;
    if (next.value !== value) onValueChange(next.value);
    listRef.current?.querySelector<HTMLElement>(`[data-plate-id="${CSS.escape(next.value)}"]`)?.focus();
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    onKeyDown?.(event);
    if (event.defaultPrevented) return;
    const enabled = options.filter((option) => !option.disabled);
    if (enabled.length === 0) return;
    // Move from the focused option (focus can rest on an unchosen one), else from the chosen one.
    const focused = (event.target as HTMLElement).closest?.("[data-plate-id]")?.getAttribute("data-plate-id");
    const from = enabled.findIndex((option) => option.value === focused);
    const at = from >= 0 ? from : Math.max(0, enabled.findIndex((option) => option.value === value));
    const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[event.key];
    let target: SegmentedOption<V> | undefined;
    if (step !== undefined) target = enabled[(at + step + enabled.length) % enabled.length];
    else if (event.key === "Home") target = enabled[0];
    else if (event.key === "End") target = enabled[enabled.length - 1];
    if (!target) return;
    event.preventDefault();
    choose(target);
  };
  return (
    <div
      ref={listRef}
      role="radiogroup"
      data-depth="sink"
      data-depth-role="track"
      className={cn("relative inline-flex items-center gap-0.5 rounded-md bg-sink p-0.5 shadow-(--depth-sink)", fill ? "flex w-full" : "w-fit", wrap && "max-w-full flex-wrap", className)}
      onKeyDown={handleKeyDown}
      {...rest}
    >
      <span
        ref={plateRef as RefObject<HTMLSpanElement | null>}
        aria-hidden="true"
        data-selection-plate=""
        data-depth="raise"
        data-depth-role="selected"
        className="pointer-events-none invisible absolute rounded-control-sm bg-linear-to-b from-raise-top to-raise-bottom shadow-(--depth-raise)"
      />
      {options.map((option) => {
        const checked = option.value === value;
        return (
          // biome-ignore lint/a11y/useSemanticElements: button radios carry the roving focus, the arrow keys and the plate.
          <button
            key={option.value}
            type="button"
            role="radio"
            aria-checked={checked}
            aria-label={option["aria-label"]}
            title={option.title}
            tabIndex={option.value === tabStop ? 0 : -1}
            aria-disabled={option.disabled || undefined}
            data-plate-id={option.value}
            data-value={option.value}
            data-state={checked ? "on" : "off"}
            data-testid={option.testId}
            onClick={() => choose(option)}
            className={cn(
              "relative inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-control-sm font-medium focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring aria-disabled:cursor-not-allowed aria-disabled:opacity-50",
              SIZE[size],
              fill && "min-w-0 flex-1 overflow-hidden",
              optionClassName,
              checked ? "text-foreground" : "text-muted-foreground hover:text-foreground",
            )}
          >
            {option.label}
          </button>
        );
      })}
    </div>
  );
}
