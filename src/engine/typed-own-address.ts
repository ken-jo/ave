// Rule "An address of this computer that the user wrote" (docs/architecture/permission-decision-tree.md, owner decision 2026-12-31): where the
// addresses are kept. The row of the message carries them, so they last exactly as long as the message.
import { ownAddressesIn } from "../shared/typed-own-address.js";
import type { GenericMessage, MessageMeta } from "./llm/types.js";

const meta = (sessionId: string, addresses: string[]): Pick<MessageMeta, "typedOwnAddresses"> =>
  addresses.length === 0 ? {} : { typedOwnAddresses: { sessionId, addresses } };

/** What the row of a message carries: its addresses that were typed, or all of them where the whole text is the user's. */
export function typedOwnAddressMeta(sessionId: string, text: string, typed: readonly string[] | "all"): Pick<MessageMeta, "typedOwnAddresses"> {
  if (typed !== "all" && typed.length === 0) return {};
  return meta(sessionId, ownAddressesIn(text).filter((address) => typed === "all" || typed.includes(address)));
}

/** The addresses that messages of this conversation hold. A copy of the messages in another conversation holds none there. */
export function typedOwnAddressesIn(messages: readonly GenericMessage[], sessionId: string): string[] {
  return [...new Set(messages.flatMap(({ role, meta: row }) =>
    role === "user" && row?.typedOwnAddresses?.sessionId === sessionId ? row.typedOwnAddresses.addresses : []))];
}

/** What a summary row carries for the messages it stands for. */
export function carriedOwnAddressMeta(messages: readonly GenericMessage[], sessionId: string): Pick<MessageMeta, "typedOwnAddresses"> {
  return meta(sessionId, typedOwnAddressesIn(messages, sessionId));
}
