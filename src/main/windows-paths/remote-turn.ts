// The profile owner receives only a binding digest. A new connection must not
// inherit a running turn, even when its numeric tickets start over.
import { createHash } from "node:crypto";
import type { ConversationPublicTurnControl, RemoteTurnLease } from "../../engine/conversation-turn-registry.js";
import { retainedWindowsProfileReader } from "../../shared/ave-home-configuration-access.js";
import { windowsQueryCore } from "./query-core.js";

export function bindRemoteTurn(control: ConversationPublicTurnControl): RemoteTurnLease | undefined {
  const core = windowsQueryCore();
  if (!core) return;
  const profile = core.profileSignal;
  const binding = createHash("sha256").update(JSON.stringify([control.actorId, control.turnId])).digest("hex");
  let finished = false;
  let signal: AbortSignal;
  try {
    signal = AbortSignal.any([profile, retainedWindowsProfileReader()]);
  } catch {
    signal = AbortSignal.abort();
  }
  // submit may immediately give the local reservation back to queue this
  // message. Never take a native slot until the activity reservation sticks.
  const ticket = Promise.resolve().then(() => finished || signal.aborted || control.abortController.signal.aborted
    ? null
    : core.remoteTurn("register", binding, 0, profile)).catch(() => null);
  return {
    signal,
    admitted: ticket.then(id => id !== null && !finished && !signal.aborted),
    async cancel() {
      const id = await ticket;
      if (id === null || finished || signal.aborted) return false;
      const receipt = await core.remoteTurn("cancel", binding, id, profile).catch(() => null);
      return receipt === id && !finished && !signal.aborted;
    },
    async finish() {
      finished = true;
      const id = await ticket;
      if (id !== null && !profile.aborted) await core.remoteTurn("finish", binding, id, profile).catch(() => null);
    },
  };
}
