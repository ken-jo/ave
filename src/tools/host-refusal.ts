import { NO_APPROVER_MESSAGE } from "../permissions/headless-decisions.js";
import { isOwnNetworkHostname } from "../shared/typed-own-address.js";
import { turnExtensionPolicyContext } from "../shared/turn-extension-policy.js";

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

const LOCAL_FETCH_REFUSED = "Web access to this computer is blocked (non-public address). No request was sent. Changing the URL spelling cannot grant access. Ave opens an address of this computer only when the user wrote that exact host and port in a message of this conversation. If no authorized tool can reach the service, report the blocked step.";
export const LOCAL_FETCH_REFUSAL = Object.freeze(markHostRefusal({ output: JSON.stringify({ error: LOCAL_FETCH_REFUSED }), isError: true }));

/** A schedule opens the addresses in its task text once the person has saved that text. */
export const SAVE_SCHEDULE_HINT = "If the task text of this schedule holds this address, the person can open the schedule and save it; its runs may open the address then.";
export const LOCAL_FETCH_REFUSAL_IN_SCHEDULE = Object.freeze(markHostRefusal({ output: JSON.stringify({ error: `${LOCAL_FETCH_REFUSED} ${SAVE_SCHEDULE_HINT}` }), isError: true }));
export const runsSchedule = (): boolean => turnExtensionPolicyContext.getStore()?.scheduleOwnAddresses !== undefined;
export const isOwnAddressInSchedule = (url: unknown): boolean =>
  runsSchedule() && typeof url === "string" && isOwnNetworkHostname(URL.parse(url)?.hostname ?? "");
