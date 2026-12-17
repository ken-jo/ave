import type { WebContents } from "electron";
import { encodeBrowserPreview } from "./browser/browser-workspace-preview.js";
import { ownsPageSession } from "./browser/browser-action-state.js";
import { BrowserScreencast, type ScreencastCallbacks, type ScreencastTransport } from "../observation/browser-screencast.js";
import { subscribeBrowserGuestDestroyed } from "./browser/browser-guest-lifecycle.js";

/** The parts of an agent guest a preview uses: its already attached page session and main-frame commits. */
export type PreviewGuest = Pick<WebContents, "id" | "capturePage" | "isDestroyed" | "debugger" | "on" | "removeListener" | "once">;

export interface BrowserPreviewHandle {
  rendered(frame: number): void;
  stop(): Promise<void>;
}

/**
 * Reuses the agent's in-process debugger session for this guest. A guest whose session the page actions do not own has
 * never been driven by the agent, even when another client attached a debugger, so no preview attaches a debugger or
 * opens any other remote debugging surface.
 */
export function startBrowserPreview(guest: PreviewGuest, callbacks: ScreencastCallbacks): BrowserPreviewHandle {
  if (guest.isDestroyed() || !ownsPageSession(guest) || !guest.debugger.isAttached()) throw new Error("Browser preview requires the agent's page session.");
  const pageDebugger = guest.debugger;
  let documentGeneration = 0;
  const canCapture = () => callbacks.canRecover?.() === true && !guest.isDestroyed() && ownsPageSession(guest) && pageDebugger.isAttached();
  const transport: ScreencastTransport = {
    captureFallbackFrame: async () => {
      if (!canCapture()) return null;
      const generation = documentGeneration;
      const image = await guest.capturePage(undefined, { stayHidden: true, stayAwake: false });
      if (!canCapture() || generation !== documentGeneration) return null;
      const preview = encodeBrowserPreview(image);
      if (!preview) return null;
      return { data: preview.dataUrl.slice("data:image/jpeg;base64,".length), width: preview.width, height: preview.height };
    },
    send: async (method, params) => pageDebugger.sendCommand(method, params ?? {}) as Promise<unknown>,
    onEvent: (listener) => {
      const onMessage = (_event: unknown, method: string, params: Record<string, unknown>) => listener(method, params);
      pageDebugger.on("message", onMessage);
      return () => { pageDebugger.removeListener("message", onMessage); };
    },
    onClose: (listener) => {
      const detached = (_event: unknown, reason: string) => listener(reason || "detached");
      const destroyed = () => listener("target-destroyed");
      pageDebugger.on("detach", detached);
      const unsubscribe = subscribeBrowserGuestDestroyed(guest, destroyed);
      return () => { pageDebugger.removeListener("detach", detached); unsubscribe(); };
    },
  };
  // `did-navigate` is main-frame only and fires at commit; same-document navigation keeps its screencast client.
  const committed = (): void => { documentGeneration += 1; screencast.navigationCommitted(); };
  const screencast = new BrowserScreencast(transport, { ...callbacks, ended: (error) => {
    guest.removeListener("did-navigate", committed);
    callbacks.ended(error);
  } });
  guest.on("did-navigate", committed);
  screencast.start();
  return {
    rendered: (frame) => screencast.rendered(frame),
    stop: () => { guest.removeListener("did-navigate", committed); return screencast.stop(); },
  };
}

/** Samples a decoded frame on a coarse grid; nearly identical pixels mean a blank or black commit paint. */
export function isUniformJpeg(data: string, decode: (buffer: Buffer) => { bitmap: Buffer; width: number; height: number } | null): boolean {
  const image = decode(Buffer.from(data, "base64"));
  if (!image || image.width === 0 || image.height === 0) return true;
  const { bitmap, width, height } = image;
  const stride = width * 4;
  let min = 255;
  let max = 0;
  const steps = 12;
  for (let y = 0; y < steps; y++) for (let x = 0; x < steps; x++) {
    const offset = Math.floor((y + 0.5) * height / steps) * stride + Math.floor((x + 0.5) * width / steps) * 4;
    for (let channel = 0; channel < 3; channel++) {
      const value = bitmap[offset + channel] ?? 0;
      if (value < min) min = value;
      if (value > max) max = value;
    }
  }
  return max - min <= 6;
}
