import { randomUUID } from "node:crypto";
import type { JsonObject } from "../core-protocol/json.js";
import type { CoreTurnAttachments, CoreTurnLoop } from "../core-protocol/messages.js";
import { wireObject } from "../boot/desktop-loopback.js";

/** Attachments on their way to the core. The bytes stay where they are; only references travel in the request. */
const held = new Map<string, { part: unknown; senderId: number; loop: CoreTurnLoop }>();

/** Main: send `payload` with its attachments as references. What the core has not taken when the request ends is dropped. */
export async function sendWithAttachments<T>(
  senderId: number, loop: CoreTurnLoop, payload: object, send: (payload: JsonObject, attachments?: CoreTurnAttachments) => Promise<T>,
): Promise<T> {
  const { attachments, ...rest } = payload as { attachments?: unknown };
  if (!Array.isArray(attachments) || attachments.length === 0) return send(wireObject(rest));
  const refs = Array.from(attachments, (part: unknown) => {
    const artifactId = randomUUID();
    held.set(artifactId, { part, senderId, loop });
    return { artifactId };
  });
  try {
    return await send(wireObject(rest), { senderId, refs });
  } finally {
    for (const { artifactId } of refs) held.delete(artifactId);
  }
}

/** Core: the payload with its attachments. Each reference resolves once, for the window and the loop it was sent from. */
export function takeAttachments(loop: CoreTurnLoop, payload: JsonObject, attachments: CoreTurnAttachments | undefined): object {
  if (!attachments) return payload;
  const parts = attachments.refs.map(({ artifactId }) => {
    const entry = held.get(artifactId);
    held.delete(artifactId);
    if (!entry || entry.senderId !== attachments.senderId || entry.loop !== loop) throw new Error("attachment-unavailable");
    return entry.part;
  });
  return { ...payload, attachments: parts };
}
