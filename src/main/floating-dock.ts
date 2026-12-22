// One host-framed dock and capped geometry prevent plugin approval impersonation and screen coverage.
// Cards use their declared surfaces and existing bridge; the public plugin contract owns these shapes.
import type { DockSlotUpdate, DockSurfaceDeclaration } from "../core-protocol/messages.js";
import type { DetachReason } from "../plugins/public-contract.js";

export type { DetachReason };

// Dock width, in device-independent pixels. The host's, not a parameter.
export const DOCK_WIDTH = 360;

// Height of the host's own header + activity line, above every slot.
export const DOCK_CHROME_HEIGHT = 76;

// Floor for a slot. Below this a card cannot paint anything.
export const MIN_SLOT_HEIGHT = 72;

// Absolute ceiling for one slot, independent of display size.
export const MAX_SLOT_HEIGHT = 480;

// Ceiling for the WHOLE dock, as a fraction of the primary work area. The bound that matters. Per-slot caps alone would let four attachments add up to a
// full-screen overlay, so the dock's total height is capped here and each slot is admitted against the room that remains.
const MAX_DOCK_WORK_AREA_RATIO = 0.6;

// Gap between the dock and the work-area edges it is anchored to.
export const DOCK_MARGIN = 16;

// Why an attach, resize or detach was refused.
export type FloatingDockErrorCode =
  | "unknown-plugin"
  | "surface-not-declared"
  | "surface-not-floating"
  | "surface-has-no-entry"
  | "surface-entry-rejected"
  | "invalid-height"
  | "dock-full"
  | "slot-detached"
  | "dock-unavailable";

// Return stable refusal codes so plugins can distinguish undeclared surfaces from retryable dock capacity.
export class FloatingDockError extends Error {
  readonly code: FloatingDockErrorCode;

  constructor(code: FloatingDockErrorCode, message: string) {
    super(`[floating-dock] ${message}`);
    this.name = "FloatingDockError";
    this.code = code;
  }
}

// What the host resolved about a surface, before any slot exists.
export type ResolvedFloatingSurface = DockSurfaceDeclaration;

// A rectangle of usable screen — Electron's `Display.workArea`, narrowed.
export interface WorkArea {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

// Where the dock sits, computed entirely by the host.
export interface DockBounds {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

// What the host shows in its own line, above every plugin slot.
export interface DockActivity {
  // Always label activity with its conversation title or explicit window-work identity; one dock line serves multiple conversations.
  readonly conversation: string;
  // One line: what the app is doing right now.
  readonly summary: string;
  // `null` when the work has no measurable progress.
  readonly progress?: number | null;
  // Optional second line — the task's own title, a file name, a step.
  readonly detail?: string;
}

// Something the window told the service about, rather than the other way.
export type DockSurfaceEvent =
  | { readonly kind: "dock-closed" }
  | { readonly kind: "slot-gone"; readonly panelId: string; readonly reason: DetachReason };

// The window operations the dock needs, behind an interface so the policy in this module is testable without an Electron display attached.
export interface FloatingDockSurface {
  // The primary display's usable rectangle.
  workArea(): WorkArea;
  show(bounds: DockBounds): void;
  // Re-lay the dock after its total height changes.
  setBounds(bounds: DockBounds): void;
  // Hide and destroy the dock window.
  hide(): void;
  // Put a plugin card into a slot.
  mountSlot(panelId: string, surface: ResolvedFloatingSurface, height: number): void;
  // Change one slot's height.
  resizeSlot(panelId: string, height: number): void;
  // Replace one slot's header title (the UI language changed).
  retitleSlot(panelId: string, title: string): void;
  unmountSlot(panelId: string): void;
  // Push the host's own activity line.
  setActivity(activity: DockActivity | null): void;
  // The user closed the dock, or a slot's renderer died. Registered once by the service at construction.
  onSurfaceEvent(listener: (event: DockSurfaceEvent) => void): void;
}

// Resolve a plugin's declared floating surface. Supplied by the caller because the manifest lives in the plugin runtime, which this module deliberately
// does not import — the runtime is a large graph and this policy is small.
// The most a dock may occupy on a given display.
export function maxDockHeight(workArea: WorkArea): number {
  return Math.floor(workArea.height * MAX_DOCK_WORK_AREA_RATIO);
}

// Bound slot size by remaining host capacity; reject nonfinite or nonpositive requests rather than hiding plugin errors with a default.
export function clampSlotHeight(requested: number | undefined, available: number): number {
  const wanted = requested ?? MIN_SLOT_HEIGHT;
  if (!Number.isFinite(wanted) || wanted <= 0) {
    throw new FloatingDockError(
      "invalid-height",
      `height must be a positive finite number, got ${JSON.stringify(requested)}`,
    );
  }
  if (available < MIN_SLOT_HEIGHT) {
    // Not a clamp — a refusal. Squeezing a card into less than its floor produces a slot the user can see but cannot read, which is worse than telling the
    // plugin there is no room.
    throw new FloatingDockError(
      "dock-full",
      `no room for another panel: ${available}px left, ${MIN_SLOT_HEIGHT}px needed`,
    );
  }
  const ceiling = Math.min(MAX_SLOT_HEIGHT, available);
  return Math.min(ceiling, Math.max(MIN_SLOT_HEIGHT, Math.round(wanted)));
}

// Bottom-right of the work area, inset by {@link DOCK_MARGIN}. Pure, so the anchor is asserted directly. A dock that drifted off the bottom of a short
// display would be a dock the user cannot close.
export function dockBounds(height: number, workArea: WorkArea): DockBounds {
  const x = workArea.x + Math.max(0, workArea.width - DOCK_WIDTH - DOCK_MARGIN);
  const y = workArea.y + Math.max(0, workArea.height - height - DOCK_MARGIN);
  return { x, y, width: DOCK_WIDTH, height };
}

let nextPanelSeq = 0;

interface Slot {
  readonly panelId: string;
  readonly pluginId: string;
  readonly extensionId: string;
  // The header text last sent to the dock.
  title: string;
  height: number;
  readonly generationId: string;
}

// Create the single dock lazily and destroy it when empty so an unused always-on-top window cannot remain.
export class FloatingDock {
  readonly #surface: FloatingDockSurface;
  // Insertion-ordered; the dock renders slots in this order.
  readonly #slots = new Map<string, Slot>();
  #activity: DockActivity | null = null;
  #visible = false;

  constructor(surface: FloatingDockSurface, private readonly publish: (update: DockSlotUpdate) => void) {
    this.#surface = surface;
    this.#surface.onSurfaceEvent((event) => this.#onSurfaceEvent(event));
  }

  get attachedCount(): number {
    return this.#slots.size;
  }

  get visible(): boolean {
    return this.#visible;
  }

  // Total height the dock currently wants: chrome plus every live slot.
  get height(): number {
    let total = DOCK_CHROME_HEIGHT;
    for (const slot of this.#slots.values()) total += slot.height;
    return total;
  }

  // Publish what the app is doing. `null` clears the line. The host's own content, and the reason the dock is useful with no plugin attached at all.
  setActivity(activity: DockActivity | null): void {
    this.#activity = activity;
    if (activity === null && this.#slots.size === 0) {
      this.#teardown();
      return;
    }
    this.#ensureVisible();
    this.#surface.setActivity(activity);
  }

  attach(resolved: ResolvedFloatingSurface, requestedHeight?: number): { panelId: string; height: number } {
    const existing = this.#findSlot(resolved);
    if (existing) return { panelId: existing.panelId, height: existing.height };

    const workArea = this.#surface.workArea();
    // Clamped BEFORE anything is mounted. A slot mounted at the requested size and corrected afterwards would have painted at that size for at least one
    // frame, which on an always-on-top surface is exactly long enough.
    const height = clampSlotHeight(requestedHeight, maxDockHeight(workArea) - this.height);

    const panelId = `dock-panel-${++nextPanelSeq}`;
    const slot: Slot = {
      panelId,
      pluginId: resolved.pluginId,
      extensionId: resolved.extensionId,
      generationId: resolved.payload.generationId,
      title: resolved.title,
      height,
    };
    this.#slots.set(panelId, slot);
    this.#ensureVisible();
    this.#surface.mountSlot(panelId, resolved, height);
    this.#relayout();
    return { panelId, height };
  }

  // Take pluginId from the trusted caller binding; foreign and stale slots both report slot-detached to avoid disclosing other plugins’ slots.
  resizeByPanelId(pluginId: string, panelId: string, height: number): number {
    const slot = this.#slots.get(panelId);
    if (!slot || slot.pluginId !== pluginId) {
      throw new FloatingDockError("slot-detached", `panel ${panelId} is not an open slot of '${pluginId}'`);
    }
    return this.#applyResize(slot, height);
  }

  retitle(panelId: string, title: string): void {
    const slot = this.#slots.get(panelId);
    if (!slot || slot.title === title) return;
    slot.title = title;
    this.#surface.retitleSlot(panelId, title);
  }

  detach(panelId: string, reason: DetachReason): void {
    const slot = this.#slots.get(panelId);
    if (slot) this.#settle(slot, reason);
  }

  // Detach everything and take the window down. App shutdown.
  shutdown(): void {
    for (const slot of [...this.#slots.values()]) this.#settle(slot, "host-shutdown");
    this.#activity = null;
    this.#teardown();
  }

  #applyResize(slot: Slot, next: number): number {
    // Measured against the room left EXCLUDING this slot's own current height, so a resize is not refused because of the space it is already using.
    const available = maxDockHeight(this.#surface.workArea()) - (this.height - slot.height);
    slot.height = clampSlotHeight(next, available);
    this.#surface.resizeSlot(slot.panelId, slot.height);
    this.#relayout();
    this.publish({ panelId: slot.panelId, height: slot.height });
    return slot.height;
  }

  #findSlot(surface: ResolvedFloatingSurface): Slot | undefined {
    for (const slot of this.#slots.values()) {
      if (slot.pluginId === surface.pluginId && slot.extensionId === surface.extensionId
        && slot.generationId === surface.payload.generationId) return slot;
    }
    return undefined;
  }

  #settle(slot: Slot, reason: DetachReason): void {
    this.#slots.delete(slot.panelId);
    this.#surface.unmountSlot(slot.panelId);
    this.publish({ panelId: slot.panelId, reason });
    if (this.#slots.size === 0 && this.#activity === null) {
      this.#teardown();
      return;
    }
    this.#relayout();
  }

  #onSurfaceEvent(event: DockSurfaceEvent): void {
    if (event.kind === "dock-closed") {
      // The user dismissed the whole dock. Every attachment goes with it, and each plugin hears why — a recorder whose window vanished has an orphaned session to clean up.
      for (const slot of [...this.#slots.values()]) this.#settle(slot, "user-closed");
      this.#activity = null;
      this.#teardown();
      return;
    }
    const slot = this.#slots.get(event.panelId);
    if (slot) this.#settle(slot, event.reason);
  }

  #ensureVisible(): void {
    if (this.#visible) return;
    this.#visible = true;
    this.#surface.show(dockBounds(this.height, this.#surface.workArea()));
  }

  #relayout(): void {
    if (!this.#visible) return;
    this.#surface.setBounds(dockBounds(this.height, this.#surface.workArea()));
  }

  #teardown(): void {
    if (!this.#visible) return;
    this.#visible = false;
    this.#surface.hide();
  }
}

// @internal — test-only, so panel ids are predictable across files.
export function __resetPanelSeqForTests(): void {
  nextPanelSeq = 0;
}
