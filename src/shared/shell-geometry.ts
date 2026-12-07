/** Main and renderer share device-pixel geometry; controls aligned to OS window buttons must not scale with user type size. */

/** Opening size and minimum size remain independently settable even when equal; renderer docking and collapse thresholds share these bounds. */
export const MAIN_WINDOW_WIDTH = 1243;
export const MAIN_WINDOW_HEIGHT = 768;
export const MAIN_WINDOW_MIN_WIDTH = 360;
export const MAIN_WINDOW_MIN_HEIGHT = 600;

/** Native space around the main app document that preserves edge resize cursors on macOS. */
export const MAIN_WINDOW_RESIZE_INSET = 4;

/** The window band every Ave window draws at its top; px, mirrored by `--chrome-band-height`. */
export const CHROME_BAND_HEIGHT = 36;

/** Keep button position aligned with the chrome band and control centers. */
export const TRAFFIC_LIGHT_POSITION = { x: 18, y: 12 } as const;

const TRAFFIC_LIGHT_CLUSTER_RUN = 58;

const TRAFFIC_LIGHT_RIGHT_EDGE = TRAFFIC_LIGHT_POSITION.x + TRAFFIC_LIGHT_CLUSTER_RUN;

/** px value of `--chrome-gap-tight` in src/styles.css. */
export const CHROME_GAP_TIGHT = 4;

/** Share the card/content gutter with --chrome-gap and --shell-card-inset in CSS. */
export const SHELL_GUTTER = 8;

/** Surface floors and responsive thresholds are shared with the CSS container variants. */
export const PANE_MIN_WIDTH = 448;
export const MIN_DOCKED_TRANSCRIPT_WIDTH = 320;
export const NARROW_DEAD_BAND_PX = 60;
export const DOCK_ENTER_WIDTH = 776;
/**
 * The side panel's own hysteresis, narrower than `NARROW_DEAD_BAND_PX`. Since the rail took 60px of the window (Sidebar E),
 * a 1100px window with a 200px list leaves an 812px tile: wide enough to dock, but under a 60px band's exit, so a
 * window widened to 1100 would keep the panel floating. 24px still stops a resize jitter from flapping it.
 */
const DOCK_DEAD_BAND_PX = 24;
export const DOCK_EXIT_WIDTH = DOCK_ENTER_WIDTH + DOCK_DEAD_BAND_PX;
export const SINGLE_TILE_ENTER_WIDTH = 904;
export const SINGLE_TILE_EXIT_WIDTH = SINGLE_TILE_ENTER_WIDTH + NARROW_DEAD_BAND_PX;
export const SETTINGS_NARROW_ENTER_WIDTH = 640;
export const SETTINGS_NARROW_EXIT_WIDTH = SETTINGS_NARROW_ENTER_WIDTH + NARROW_DEAD_BAND_PX;

/** Expanded navigation overlays when the rail, the list and a readable content column do not all fit. */
export function sidebarPushThreshold(sidebarWidth: number): number {
  return COLLAPSED_RAIL_RESERVE + sidebarWidth + MIN_DOCKED_TRANSCRIPT_WIDTH;
}

/** Files need readable tree and detail columns; narrower workspaces use tree-to-detail navigation. */
export const FILE_WORKSPACE_COLUMNS_MIN_WIDTH = 520;

/**
 * Where a window's minimize / maximize / close sit. macOS draws its own lights (`native`); the renderer draws the buttons
 * elsewhere — trailing on Windows, leading on Linux in the GNOME/macOS order (close, minimize, maximize).
 */
export type WindowControlsPlacement = "native" | "trailing" | "leading";

export function windowControlsPlacement(platform: NodeJS.Platform): WindowControlsPlacement {
  if (platform === "darwin") return "native";
  return platform === "linux" ? "leading" : "trailing";
}

/** One renderer-drawn window button; px like the band, mirrored by `--chrome-window-button-width`. */
export const WINDOW_CONTROL_BUTTON_WIDTH = 44;

const WINDOW_CONTROLS_RUN = WINDOW_CONTROL_BUTTON_WIDTH * 3;

/** The band's pad on the side away from renderer-drawn buttons, and on both sides of macOS's trailing edge. Buttons sit flush. */
export const BAND_EDGE_PAD = 12;

/** Measured from the window edge, past the native buttons and their gap. */
export const BAND_LEAD_PAD_DARWIN = TRAFFIC_LIGHT_RIGHT_EDGE + CHROME_GAP_TIGHT;

/** Linux mirrors macOS: measured from the window edge, past the renderer's leading buttons and the same gap. */
export const BAND_LEAD_PAD_LINUX = WINDOW_CONTROLS_RUN + CHROME_GAP_TIGHT;

/** Where a pane header's content (its glyph, then the title) starts, measured from the navigation card's trailing edge: the inter-card gutter
 * (`--shell-card-gap`) plus the pane header's inline padding (`px-(--chrome-gap)` in PaneFrame). The band path starts here too. */
export const CONTENT_TITLE_INSET = CHROME_GAP_TIGHT + SHELL_GUTTER;

/** What the content reserves on its leading edge for the rail: the card inset, the 46px rail card and one gutter. Keep the CSS
 * mirror aligned; the literal is consumed by the source-reading gate. The card leaves about 7px beside a control at the default 0.875 type
 * scale (31.5px), and is the narrowest card that still holds the control and its 2px focus ring at the largest (1.125). */
export const COLLAPSED_RAIL_RESERVE = 58;

/** The rail card's trailing edge (card inset + rail width), mirrored by `--shell-collapsed-rail-edge`. Rail-only content pads to
 * it plus a half-gap, and the cell supplies the other half. */
export const COLLAPSED_RAIL_EDGE = COLLAPSED_RAIL_RESERVE - CHROME_GAP_TIGHT;

/** The band's lead while only the rail shows: the content title's line past the rail's trailing edge. CustomTitleBar never pads
 * less than the platform's own floor, so on macOS (`BAND_LEAD_PAD_DARWIN`) and Linux (`BAND_LEAD_PAD_LINUX`) the window buttons win. */
export const RAIL_BAND_LEAD = COLLAPSED_RAIL_EDGE + CONTENT_TITLE_INSET;

/** Every rail control, the project button included, is this square; the widest must fit the reserve at the largest supported
 * font scale, focus ring and all. */
export const RAIL_CONTROL_REM = 2.25;

/** Keep the literal utility classes in source so the CSS scanner discovers them. */
export const RAIL_CONTROL_SIZE_CLASS = "h-9 w-9";
