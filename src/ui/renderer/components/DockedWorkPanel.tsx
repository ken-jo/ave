/**
 * The work panel's docked column: how a pane's side panel opens beside its content, pushing it aside when the tile has
 * room (docked) or floating over it when it does not (overlay). The column takes its width in one step (a width that
 * changes every frame would re-fit every terminal and grid beside it, frame by frame); the panel inside slides and fades
 * in, and slides out half as far, before the column gives its room back (docs/DESIGN.md, Motion row 3). Every pane that
 * has a work panel — a conversation or a terminal — draws it through this, so the panel is one surface everywhere.
 */
import { forwardRef, useCallback, type ReactNode, type RefObject } from "react";
import { useTranslation } from "../../../i18n/react.js";
import { SIDE_PANEL_DEFAULT_WIDTH } from "../../../shared/side-panel.js";
import { EdgeResizeBar } from "./EdgeResizeBar.js";
import { enterExitClass, useEnterExit, type EnterExitState } from "../../../components/ui/motion/enter-exit.js";

export interface DockedPanelMotion {
  /** Mounted: from the open until the closing slide has finished. */
  present: boolean;
  /** Open and interactive; false while it slides out. */
  expanded: boolean;
  presence: EnterExitState;
}

export function useDockedPanelMotion(shouldOpen: boolean): DockedPanelMotion {
  const presence = useEnterExit(shouldOpen);
  return { present: presence.mounted, expanded: presence.mounted && presence.phase !== "exit", presence };
}

/** The column the panel card sits in. `keepMounted` keeps a closed panel's content alive, out of the layout. */
export const DockedPanelColumn = forwardRef<HTMLDivElement, {
  motion: DockedPanelMotion;
  shouldOpen: boolean;
  width: number;
  mode: "docked" | "overlay";
  overlayBottom?: number;
  /**
   * How the content beside a docked panel gets its room. Without it the panel is in the row and its column takes or gives
   * back its width in one step when it opens or finishes closing. With it the room is reserved separately and given back
   * the moment the panel starts closing, while the panel leaves over it. A surface pane asks for it: what it shows is laid
   * out by something outside the page (a terminal tells its shell every width it is given, a web page is a native view
   * resized to its box), and must be given its final width once.
   */
  settledReserve?: boolean;
  id?: string;
  testId: string;
  children: ReactNode;
}>(function DockedPanelColumn({ motion, shouldOpen, width, mode, overlayBottom = 0, settledReserve = false, id, testId, children }, ref) {
  const floating = mode === "overlay" || settledReserve;
  const presenceRef = motion.presence.ref;
  const columnRef = useCallback((node: HTMLDivElement | null) => {
    presenceRef(node);
    if (typeof ref === "function") ref(node);
    else if (ref) ref.current = node;
  }, [ref, presenceRef]);
  const column = (
    <div
      ref={columnRef}
      {...(id ? { id } : {})}
      data-testid={testId}
      data-panel-mode={mode}
      data-motion={motion.presence.phase}
      aria-hidden={!motion.expanded}
      inert={!motion.present}
      style={{
        ...(settledReserve ? {} : { order: 2 }),
        width: motion.present ? `${width}px` : "0px",
        maxWidth: motion.present ? width : 0,
        ...(mode === "overlay" ? { bottom: overlayBottom } : {}),
        // Closed and settled, but kept for what it holds: out of the layout entirely, not a collapsed sliver of padding.
        ...(motion.present ? {} : { display: "none" }),
      }}
      className={[
        // Docked, the panel is part of the pane and shares its edge: no air, no card of its own (see WorkPanelCard). Floating over
        // the conversation, it is a card with the inter-card gap around it rather than the window inset.
        "group/dock z-40 flex min-w-0 shrink-0 justify-end",
        mode === "docked" ? "" : "p-(--shell-card-gap)",
        floating ? "absolute inset-y-0 right-0" : "relative self-stretch",
        motion.expanded ? "pointer-events-auto overflow-visible" : "pointer-events-none overflow-hidden",
        enterExitClass("dock", motion.presence.phase),
      ].filter(Boolean).join(" ")}
      onAnimationEnd={motion.presence.onAnimationEnd}
    >
      {children}
    </div>
  );
  if (!settledReserve) return column;
  // The room the docked panel takes, given and taken back in one step; the panel moves inside and over it.
  return (
    <div data-testid={`${testId}-reserve`} className="relative shrink-0 self-stretch" style={{ order: 2, width: mode === "docked" && shouldOpen ? width : 0 }}>
      {column}
    </div>
  );
});

/**
 * The panel itself, filling the box its column reserves for it. Floating over the conversation it is a raised card — the
 * floating sidebar's own recipe, with the column carrying its insets. Docked, it is a region of the pane: flush with the
 * pane's border, divided from the conversation by one hairline. Its leading edge resizes the column.
 */
export function WorkPanelCard({
  testId, className, width, minWidth, maxWidth, onWidthChange, onWidthCommit, resizeElementRef, splitterTestId, children,
}: {
  testId: string;
  className?: string;
  width: number;
  minWidth: number;
  maxWidth: number;
  onWidthChange: (px: number) => void;
  onWidthCommit: (px: number) => void;
  resizeElementRef?: RefObject<HTMLElement | null>;
  splitterTestId: string;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  return (
    <aside
      data-testid={testId}
      className={[
        // A shell card: the plane's ring is every shell card's edge (`--shell-card-edge`), lifted.
        "ave-shell-card h-full w-full min-h-0 min-w-0 overflow-hidden rounded-(--shell-card-radius) bg-card shadow-(--depth-plane) backdrop-blur",
        // Docked inside the pane, the pane's border is the one outer edge (DESIGN.md: no box-in-box), so the card drops its own
        // raised edge and corners and keeps a single hairline against the conversation.
        "group-data-[panel-mode=docked]/dock:rounded-none group-data-[panel-mode=docked]/dock:shadow-none",
        "group-data-[panel-mode=docked]/dock:border-s group-data-[panel-mode=docked]/dock:border-(--hairline)",
        className,
      ].join(" ")}
    >
      <EdgeResizeBar
        width={width}
        edge="start"
        // The card clips its overflow, so its handle sits inside the edge.
        variant="inset"
        onWidthChange={onWidthChange}
        onWidthCommit={onWidthCommit}
        min={minWidth}
        max={Math.max(minWidth, maxWidth)}
        resetWidth={SIDE_PANEL_DEFAULT_WIDTH}
        {...(resizeElementRef ? { applyElementRef: resizeElementRef } : {})}
        ariaLabel={t("chatPreviewRail.resizePanel")}
        data-testid={splitterTestId}
      />
      {children}
    </aside>
  );
}
