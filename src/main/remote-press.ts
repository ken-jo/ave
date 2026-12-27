/** A real press on a paired computer, for the one call it was made for. That computer's own main process saw it there; the screen it shows cannot claim one. */
import type { WebContents } from "electron";
import { USER_GESTURE_LIFETIME_MS } from "../shared/chat-origin.js";

const presses = new WeakMap<WebContents, { readonly channel: string; readonly at: number }>();

export function notePressFromAfar(contents: WebContents, channel: string): void {
  presses.set(contents, { channel, at: Date.now() });
}

/** True once for a noted press. */
export function takePressFromAfar(contents: WebContents, channel: string): boolean {
  const press = presses.get(contents);
  if (press?.channel !== channel) return false;
  presses.delete(contents);
  return Date.now() - press.at <= USER_GESTURE_LIFETIME_MS;
}
