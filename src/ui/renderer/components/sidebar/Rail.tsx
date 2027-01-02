import { forwardRef, useRef, type ComponentPropsWithoutRef, type ReactNode } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "../../../../components/ui/tooltip.js";
import { RAIL_CONTROL_SIZE_CLASS } from "../../../../shared/shell-geometry.js";
import { useTranslation } from "../../../../i18n/react.js";
import { SelectionPlate, plateRow, useListPlate } from "./SelectionPlate.js";

export interface RailButtonProps extends Omit<ComponentPropsWithoutRef<"button">, "aria-label" | "title" | "children"> {
  /** The name, shown only as the tooltip; it is also the accessible name, so it says which project the button acts in. */
  label: string;
  icon: ReactNode;
  /** The view this button shows is the current page. */
  current?: boolean;
  /** Its place for the rail's selection plate: a button that can be current names the view it shows. */
  plateId?: string;
  /** A dot or count pinned to the icon's corner. */
  badge?: ReactNode;
}

/** One square rail control. The name lives in the tooltip and `aria-label` only (case 03): the rail never shows text. */
export const RailButton = forwardRef<HTMLButtonElement, RailButtonProps>(function RailButton(
  { label, icon, current = false, plateId, badge, className, ...rest },
  ref,
) {
  const button = (
    <button
      ref={ref}
      type="button"
      aria-label={label}
      title={label}
      aria-current={current ? "page" : undefined}
      {...(plateId ? plateRow(plateId) : {})}
      className={[
        `ave-sidebar-label relative ${RAIL_CONTROL_SIZE_CLASS} aspect-square flex shrink-0 items-center justify-center rounded-nested`,
        "transition-colors duration-(--motion-fast) ease-standard",
        "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-50",
        // Current sits on the rail's convex plate (Depth: a selection is convex), so the button itself stays flat.
        current ? "text-foreground" : "text-muted-foreground hover:bg-row-hover hover:text-accent-foreground",
        className ?? "",
      ].join(" ")}
      {...rest}
    >
      {/* At least the 16px glyph box the badges pin to; a larger mark (the project initials) keeps its own size. */}
      <span className="relative flex min-h-4 min-w-4 shrink-0 items-center justify-center">{icon}{badge}</span>
    </button>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
});

export interface RailProps {
  /** The project dropdown: the trigger of `#project-menu`. */
  project: ReactNode;
  /** Open something new in the selected project: chat, web, terminal. */
  launchers: ReactNode;
  /** Places the window shows: the work board and routines, memory, and the extension group until it gets its own launcher. */
  views: ReactNode;
  /** Search and settings, pinned to the bottom. */
  footer: ReactNode;
  /** The `plateId` of the current button, which the selection plate sits under; null when no rail view is current. */
  selectedId: string | null;
}

/**
 * The 46px rail (case 01–03): the project dropdown, the launchers, the views, and search and settings. It stays whenever the
 * sidebar is not hidden; collapsing the sidebar folds only the list beside it (case 21). Its buttons take the md corner of
 * the conversation rows: concentric with the card they would be nearly square, and a selected one would not match the list.
 */
export function Rail({ project, launchers, views, footer, selectedId }: RailProps) {
  const { t } = useTranslation();
  const listRef = useRef<HTMLElement | null>(null);
  const plateRef = useListPlate(listRef, selectedId);
  return (
    <nav
      ref={listRef}
      aria-label={t("sidebar.railAriaLabel")}
      data-testid="sidebar-rail"
      className="ave-glass-tint ave-shell-card relative flex min-h-0 w-(--shell-collapsed-rail-width) shrink-0 flex-col items-center overflow-hidden rounded-(--shell-card-radius) bg-card py-2 shadow-(--depth-plane) [--r-outer:var(--radius-md)] [--r-pad:0px]"
    >
      <SelectionPlate ref={plateRef} className="rounded-nested" />
      <div className="flex flex-col items-center gap-1">{project}</div>
      <div className="mt-2 flex flex-col items-center gap-1" data-testid="sidebar-rail-launchers">{launchers}</div>
      {views ? <div className="my-2 h-px w-6 shrink-0 bg-border" aria-hidden="true" /> : null}
      <div className="flex min-h-0 flex-col items-center gap-1" data-testid="sidebar-rail-views">{views}</div>
      <div className="mt-auto flex flex-col items-center gap-1 pt-2" data-testid="sidebar-rail-footer">{footer}</div>
    </nav>
  );
}
