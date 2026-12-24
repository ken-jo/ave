import type { WebContents } from "electron";
import type { RemoteControllerAuthority } from "../shared/chat-origin.js";
import { isRemoteSurface, registeredSurface, sameSurface, type SurfaceRef, updateApprovalSurface } from "../permissions/approval-surface-registry.js";

const references = new WeakMap<WebContents, SurfaceRef>();
const recipients = new Map<string, WebContents>();
let generation = 0;

/** Lookup never registers a sender. Only the host that owns a window can attach it. */
export function surfaceForContents(contents: WebContents | null | undefined): SurfaceRef | null {
  if (!contents) return null;
  const surface = references.get(contents);
  return surface && !contents.isDestroyed() ? surface : null;
}

/** Capture the immutable registration before the keyboard action can change any conversation state. */
export function captureKeyboardSurface(sender: WebContents): SurfaceRef | null {
  // Whoever works from another computer is not at this keyboard.
  const surface = surfaceForContents(sender);
  return isRemoteSurface(surface) ? null : registeredSurface(surface, true);
}

/** The window whose person answers its cards: at this keyboard, or on the paired computer that shows them. */
export function captureAnsweringSurface(sender: WebContents): SurfaceRef | null {
  return registeredSurface(surfaceForContents(sender), true);
}

export function contentsForSurface(surface: SurfaceRef): WebContents | undefined {
  const contents = recipients.get(surface.surfaceId);
  return contents && sameSurface(surface, references.get(contents)) && !contents.isDestroyed() ? contents : undefined;
}

export function attachApprovalSurface(contents: WebContents, windowId: number, { connection }: { connection?: RemoteControllerAuthority } = {}) {
  const surface = Object.freeze({ surfaceId: String(windowId), generation: ++generation });
  if (references.has(contents)) throw new Error("approval-surface: duplicate recipient");
  const processState = () => contents.isDestroyed() ? "destroyed"
    : contents.isCrashed?.() || contents.getOSProcessId?.() === 0 ? "offline" : "running";
  updateApprovalSurface({ kind: "surface/attached", surface, state: processState(), ...(connection && { connection }) });
  references.set(contents, surface);
  recipients.set(surface.surfaceId, contents);
  const onHung = () => updateApprovalSurface({ kind: "surface/unresponsive", surface });
  const onRecovery = () => updateApprovalSurface({ kind: "surface/responsive", surface });
  const onGone = () => updateApprovalSurface({ kind: "surface/process", surface, state: "offline" });
  const onLoad = () => updateApprovalSurface({ kind: "surface/process", surface, state: processState() });
  contents.on?.("unresponsive", onHung);
  contents.on?.("responsive", onRecovery);
  contents.on?.("render-process-gone", onGone);
  contents.on?.("did-start-loading", onLoad);
  contents.on?.("did-navigate", onLoad);
  contents.on?.("dom-ready", onLoad);
  return {
    surface,
    detach() {
      if (references.get(contents) !== surface) return;
      contents.off?.("unresponsive", onHung);
      contents.off?.("responsive", onRecovery);
      contents.off?.("render-process-gone", onGone);
      contents.off?.("did-start-loading", onLoad);
      contents.off?.("did-navigate", onLoad);
      contents.off?.("dom-ready", onLoad);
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
