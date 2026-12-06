import type { TailnetPairingShareBinding } from "../shared/chat-origin.js";
import { isPositiveSafeInteger } from "../shared/safe-integer.js";
import { UUID_PATTERN } from "../shared/uuid.js";

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_PATTERN.test(value);
}

// The five binding values; callers decide which record shape to accept.
export function hasValidBindingValues(value: Record<string, unknown>): boolean {
  return isUuid(value.pairingId)
    && isPositiveSafeInteger(value.pairingEpoch)
    && isUuid(value.shareId)
    && isPositiveSafeInteger(value.shareEpoch)
    && isUuid(value.scope);
}

export function sameBinding(left: TailnetPairingShareBinding, right: TailnetPairingShareBinding): boolean {
  return left.pairingId === right.pairingId
    && left.pairingEpoch === right.pairingEpoch
    && left.shareId === right.shareId
    && left.shareEpoch === right.shareEpoch
    && left.scope === right.scope;
}
