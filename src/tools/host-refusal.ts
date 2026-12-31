import { NO_APPROVER_MESSAGE } from "../permissions/headless-decisions.js";

/** Evidence from a host validation or scope check inside a tool. The executor
 * accepts it by identity so external tool results cannot claim a host refusal. */
const hostRefusals = new WeakSet<object>();

export function markHostRefusal<T extends object>(value: T): T {
  hostRefusals.add(value);
  return value;
}

export function isHostRefusal(value: object): boolean {
  return hostRefusals.has(value);
}

// The host declined activation before any external body reached the turn.
// Both the object's identity and its unchanged output must survive execution.
export const UNANSWERED_ACTIVATION = Object.freeze(markHostRefusal({
  output: JSON.stringify({ error: NO_APPROVER_MESSAGE }),
  isError: true,
}));

export const LOCAL_FETCH_REFUSAL = Object.freeze(markHostRefusal({
  output: JSON.stringify({ error: "Web access to this computer is blocked (non-public address). No request was sent. Changing the URL spelling cannot grant access. Ave opens an address of this computer only when the user wrote that exact host and port in a message of this conversation. If no authorized tool can reach the service, report the blocked step." }),
  isError: true,
}));
