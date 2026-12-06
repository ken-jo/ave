/**
 * The work panel's docked column: how a pane's side panel opens beside its content, pushing it aside when the tile has
 * room (docked) or floating over it when it does not (overlay), with one slide-and-fade transition either way. Every pane
 * that has a work panel — a conversation or a terminal — draws it through this, so the panel is one surface everywhere.
 */
import { forwardRef, useEffect, useState, type ReactNode, type RefObject } from "react";
import { usePrefersReducedMotion } from "../hooks/use-prefers-reduced-motion.js";
import { MOTION_MS } from "../theme/design-tokens.js";
import { useTranslation } from "../../../i18n/react.js";
import { SIDE_PANEL_DEFAULT_WIDTH } from "../../../shared/side-panel.js";
import { EdgeResizeBar } from "./EdgeResizeBar.js";

/** How long the open and close transition runs; a close without a transition end settles after it. */
const SIDE_PANEL_LAYOUT_TRANSITION_MS = MOTION_MS.slow;

export interface DockedPanelMotion {
  /** Mounted: from the first open until the close transition has finished. */
  present: boolean;
  /** At full width and interactive. Starts collapsed so the opening transition can run. */
  expanded: boolean;
  /** The close transition ended; the panel leaves the layout. */
  settleClosed: () => void;
}

export function useDockedPanelMotion(shouldOpen: boolean): DockedPanelMotion {
  const [present, setPresent] = useState(shouldOpen);
  const [expanded, setExpanded] = useState(false);
  const reduceMotion = usePrefersReducedMotion();
  useEffect(() => {
    if (shouldOpen) {
      setPresent(true);
      if (reduceMotion) {
        setExpanded(true);
        return;
      }
      setExpanded(false);
      // Two animation frames ensure the collapsed state paints; one may coalesce with mount.
      let expansionFrame = 0;
      const mountFrame = window.requestAnimationFrame(() => {
        expansionFrame = window.requestAnimationFrame(() => setExpanded(true));
      });
      return () => {
        window.cancelAnimationFrame(mountFrame);
        if (expansionFrame) window.cancelAnimationFrame(expansionFrame);
      };
    }
    setExpanded(false);
    if (reduceMotion) {
      setPresent(false);
      return;
    }
    const timer = window.setTimeout(() => setPresent(false), SIDE_PANEL_LAYOUT_TRANSITION_MS);
    return () => window.clearTimeout(timer);
  }, [shouldOpen, reduceMotion]);
  return { present, expanded, settleClosed: () => setPresent(false) };
}

/** The column the panel card sits in. `keepMounted` keeps a closed panel's content alive, out of the layout. */
export const DockedPanelColumn = forwardRef<HTMLDivElement, {
  motion: DockedPanelMotion;
  shouldOpen: boolean;
  width: number;
  mode: "docked" | "overlay";
  overlayBottom?: number;
  resizing: boolean;
  /**
   * How the content beside a docked panel gets its width. Without it the content is pushed by the panel as it grows and shrinks, one width per
   * frame. With it the content takes its final width at once and the panel grows into, or shrinks over, the room. A surface pane asks for
   * it: what it shows is laid out by something outside the page (a terminal tells its shell every width it is given, a web page is a native
   * view resized to its box), and must not be given widths nobody chose.
   */
  settledReserve?: boolean;
  id?: string;
  testId: string;
  children: ReactNode;
}>(function DockedPanelColumn({ motion, shouldOpen, width, mode, overlayBottom = 0, resizing, settledReserve = false, id, testId, children }, ref) {
  const floating = mode === "overlay" || settledReserve;
  const column = (
    <div
      ref={ref}
      {...(id ? { id } : {})}
      data-testid={testId}
      data-panel-mode={mode}
      aria-hidden={!motion.expanded}
      inert={!motion.expanded}
      style={{
        ...(settledReserve ? {} : { order: 2 }),
        width: motion.expanded ? `${width}px` : "0px",
        maxWidth: shouldOpen ? width : 0,
        ...(mode === "overlay" ? { bottom: overlayBottom } : {}),
        // Closed and settled, but kept for what it holds: out of the layout entirely, not a collapsed sliver of padding.
        ...(motion.present ? {} : { display: "none" }),
      }}
      className={[
        // Docked, the panel is part of the pane and shares its edge: no air, no card of its own (see WorkPanelCard). Floating over
        // the conversation, it is a card with the inter-card gap around it rather than the window inset.
        "group/dock z-40 flex min-w-0 shrink-0 origin-right justify-end will-change-[width,opacity,transform]",
        mode === "docked" ? "" : "p-(--shell-card-gap)",
        floating ? "absolute inset-y-0 right-0" : "relative self-stretch",
        resizing
          ? "transition-none"
          : "transition-[width,opacity,transform] duration-(--motion-slow) ease-enter motion-reduce:transition-none",
        motion.expanded
          ? "pointer-events-auto translate-x-0 overflow-visible opacity-100"
          : `pointer-events-none translate-x-2 overflow-hidden ${mode === "overlay" ? "opacity-100" : "opacity-0"}`,
      ].join(" ")}
      onTransitionEnd={(event) => {
        if (event.target === event.currentTarget && event.propertyName === "width" && !shouldOpen) motion.settleClosed();
      }}
      onTransitionCancel={() => {
        if (!shouldOpen) motion.settleClosed();
      }}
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
        "ave-surface-raised h-full w-full min-h-0 min-w-0 overflow-hidden rounded-(--shell-card-radius) bg-card backdrop-blur",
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
