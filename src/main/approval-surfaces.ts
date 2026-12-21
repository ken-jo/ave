import type { WebContents } from "electron";
import { sameSurface, type SurfaceRef, updateApprovalSurface } from "../permissions/approval-surface-registry.js";

const references = new WeakMap<WebContents, SurfaceRef>();
const recipients = new Map<string, WebContents>();
let generation = 0;

/** Lookup never registers a sender. Only the host that owns a window can attach it. */
export function surfaceForContents(contents: WebContents | null | undefined): SurfaceRef | null {
  return contents && !contents.isDestroyed() ? references.get(contents) ?? null : null;
}

export function contentsForSurface(surface: SurfaceRef): WebContents | undefined {
  const contents = recipients.get(surface.surfaceId);
  return contents && sameSurface(surface, references.get(contents)) && !contents.isDestroyed() ? contents : undefined;
}

export function attachApprovalSurface(contents: WebContents, windowId: number) {
  const surface = Object.freeze({ surfaceId: String(windowId), generation: ++generation });
  if (references.has(contents)) throw new Error("approval-surface: duplicate recipient");
  updateApprovalSurface({
    kind: "surface/attached", surface,
    // The process can exit and recover while its window remains attached.
    available: checkProcess => !contents.isDestroyed() && (!checkProcess || (!contents.isCrashed?.() && contents.getOSProcessId?.() !== 0)),
  });
  references.set(contents, surface);
  recipients.set(surface.surfaceId, contents);
  const onHung = () => updateApprovalSurface({ kind: "surface/unresponsive", surface });
  const onRecovery = () => updateApprovalSurface({ kind: "surface/responsive", surface });
  contents.on?.("unresponsive", onHung);
  contents.on?.("responsive", onRecovery);
  return {
    surface,
    detach() {
      if (references.get(contents) !== surface) return;
      contents.off?.("unresponsive", onHung);
      contents.off?.("responsive", onRecovery);
      // Keep the address until the previous copy has been retired during hand-off.
      try {
        updateApprovalSurface({ kind: "surface/detached", surface });
      } finally {
        references.delete(contents);
        recipients.delete(surface.surfaceId);
      }
    },
  };
}
