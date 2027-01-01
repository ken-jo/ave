import { useContext, useRef } from "react";
import { DropdownMenuItem } from "../../../components/ui/dropdown-menu.js";
import { ToolbarStatusMenuContext } from "./toolbar-status-menu.js";
import type { LucideIcon } from "lucide-react";
import { Button } from "../../../components/ui/button.js";
import { Loader } from "../../../components/ui/loader.js";
import { Popover, PopoverContent, PopoverTrigger } from "../../../components/ui/popover.js";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../components/ui/tooltip.js";

/** Lifecycle subjects share one pill shape and height; tones come from semantic theme tokens. */
export type ToolbarStatusPillTone = "info" | "muted" | "success" | "warning" | "destructive";

/** Full class strings per tone rather than an interpolated token name: the stylesheet build scans source text for
 * utilities, and a name assembled at runtime is not there to be found. */
const TONE_CLASS: Record<ToolbarStatusPillTone, string> = {
  info: "text-foreground border-info-fill bg-info-wash hover:bg-info-wash",
  muted: "text-muted-foreground border-border bg-muted/(--opacity-medium)",
  success: "text-foreground border-success-fill bg-success-wash hover:bg-success-wash",
  warning: "text-foreground border-warning-fill bg-warning-wash hover:bg-warning-wash",
  destructive:
    "text-foreground border-destructive-fill bg-destructive-wash hover:bg-destructive-wash",
};

/** The pill's words are ink; its icon is the mark that carries the meaning (docs/DESIGN.md, Meaning colours). */
const TONE_MARK_CLASS: Record<ToolbarStatusPillTone, string> = {
  info: "text-info-fill",
  muted: "",
  success: "text-success-fill",
  warning: "text-warning-fill",
  destructive: "text-destructive-fill",
};

/** Use aria-disabled to keep tooltip progress reachable by pointer and keyboard; explicitly suppress hover tint for inert
 * pills. */
const TONE_INERT_CLASS: Record<ToolbarStatusPillTone, string> = {
  info: "aria-disabled:hover:bg-info-wash aria-disabled:hover:text-foreground",
  muted: "aria-disabled:hover:bg-muted/(--opacity-medium) aria-disabled:hover:text-muted-foreground",
  success: "aria-disabled:hover:bg-success-wash aria-disabled:hover:text-foreground",
  warning: "aria-disabled:hover:bg-warning-wash aria-disabled:hover:text-foreground",
  destructive:
    "aria-disabled:hover:bg-destructive-wash aria-disabled:hover:text-foreground",
};

export interface ToolbarStatusPillProps {
  tone: ToolbarStatusPillTone;
  icon: LucideIcon;
  /** The pill's visible text. Short — it shares the band with everything else. */
  label: string;
  /** Hover text and tooltip body. The place the long form goes. */
  title: string;
  ariaLabel: string;
  /** Rendered inside the pill after the label — a keyboard hint, a count; dropped with the label. It is decoration on top of `label`, not a second
   * label: `ariaLabel` already carries everything a reader needs, so the pill reads the same without it. */
  trailing?: React.ReactNode;
  /** Work is in flight: the icon spins and the cursor reads as progress. */
  busy?: boolean;
  onClick?: () => void;
  /** Present but not actionable. The pill stays hoverable and focusable so the tooltip — where the long form lives — can
   * still be reached. */
  disabled?: boolean;
  testId: string;
  /** Drop the visible label where the band is narrow; `ariaLabel` and `title` still carry it. */
  iconOnly?: boolean;
  /** A click opens this explanation instead of acting. */
  popover?: {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    label: string;
    content: React.ReactNode;
    onCloseAutoFocus?: () => void;
  };
  onFocusChange?: (focused: boolean) => void;
}

export function ToolbarStatusPill({
  tone,
  icon: Icon,
  label,
  title,
  ariaLabel,
  trailing,
  busy = false,
  onClick,
  disabled = false,
  testId,
  iconOnly = false,
  popover,
  onFocusChange,
}: ToolbarStatusPillProps) {
  const inMenu = useContext(ToolbarStatusMenuContext);
  const returningFocus = useRef(false);
  if (inMenu) {
    return (
      <DropdownMenuItem onSelect={onClick} disabled={disabled} aria-label={ariaLabel} title={title} data-testid={testId}>
        <Icon className="mr-2 h-3.5 w-3.5 shrink-0" />
        {ariaLabel}
      </DropdownMenuItem>
    );
  }
  const button = (
    <Button
      variant="ghost"
      size="sm"
      className={`h-(--chrome-control-height) gap-1 border text-dense font-medium aria-disabled:opacity-60 ${iconOnly ? "w-(--chrome-control-height) px-0" : "px-2"} ${TONE_CLASS[tone]} ${TONE_INERT_CLASS[tone]}${busy ? " cursor-progress" : ""}`}
      onClick={disabled ? undefined : onClick}
      onFocus={onFocusChange && (() => onFocusChange(true))}
      onBlur={onFocusChange && (() => onFocusChange(false))}
      aria-disabled={disabled}
      title={title}
      aria-label={ariaLabel}
      data-testid={testId}
    >
      {busy ? <Loader size={12} icon={Icon} /> : <Icon className={`h-3 w-3 ${TONE_MARK_CLASS[tone]}`} />}
      {!iconOnly && <><span>{label}</span>{trailing}</>}
    </Button>
  );
  const tooltip = (
    <Tooltip>
      <TooltipTrigger asChild onFocus={(event) => { if (returningFocus.current) event.preventDefault(); }}>{popover ? <PopoverTrigger asChild>{button}</PopoverTrigger> : button}</TooltipTrigger>
      <TooltipContent>{title}</TooltipContent>
    </Tooltip>
  );
  if (!popover) return tooltip;
  return (
    <Popover open={popover.open} onOpenChange={popover.onOpenChange}>
      {tooltip}
      <PopoverContent align="end" aria-label={popover.label} data-testid={`${testId}-popover`} onFocus={onFocusChange && (() => onFocusChange(true))} onBlur={onFocusChange && (() => onFocusChange(false))}
        onCloseAutoFocus={() => {
          // Focus comes back in this same task; it is a return, not a visit that asks for the tooltip.
          returningFocus.current = true;
          queueMicrotask(() => { returningFocus.current = false; });
          popover.onCloseAutoFocus?.();
        }}
        className="w-80 max-w-[calc(100vw-1rem)] max-h-(--radix-popover-content-available-height) overflow-y-auto p-0">
        {popover.content}
      </PopoverContent>
    </Popover>
  );
}
