import { CoreProtocolError } from "./errors.js";

/**
 * The core protocol version: an integer written as a string.
 *
 * Main and core ship in one bundle, so both ends require an exact match.
 * Additive changes go through capabilities; a breaking change bumps this.
 */
export const CORE_PROTOCOL_VERSION = "1";

/**
 * Refuse any version but {@link CORE_PROTOCOL_VERSION}, including the number
 * `1`: a peer that spells the version differently disagrees about the wire,
 * and there is no fallback or shim to absorb that.
 *
 * `where` names the field being checked, for the error message.
 */
export function assertCoreProtocolVersion(received: unknown, where: string): void {
  if (received === CORE_PROTOCOL_VERSION) return;
  const shown = typeof received === "string" ? `"${received}"` : `${typeof received} ${String(received)}`;
  throw new CoreProtocolError(
    "protocol-version-mismatch",
    `${where} is ${shown}; this end speaks core protocol "${CORE_PROTOCOL_VERSION}" and requires an exact match`,
  );
}
