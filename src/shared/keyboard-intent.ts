import { randomUUID } from "node:crypto";
import type { CoreKeyboardIntent } from "../core-protocol/messages.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { registeredSurface, sameSurface, type SurfaceRef } from "../permissions/approval-surface-registry.js";
import { hasUserKeyboardIntent, InputAttestationError } from "./chat-origin.js";

export interface VerifiedUserKeyboardIntent {
  readonly kind: "verified-user-keyboard-intent";
}

// Only the record travels with the send. Match the caller independently against main's issuance.
let pending: Map<string, { sessionId: string; textDigest: string; surface: SurfaceRef }> | undefined;
let verified: WeakSet<VerifiedUserKeyboardIntent> | undefined;

/** Main issues the record after expansion and redaction, immediately before forwarding. */
export function mintUserKeyboardIntent(
  payload: unknown, sessionId: string, input: string, caller: SurfaceRef | null | undefined,
): CoreKeyboardIntent | undefined {
  if (!hasUserKeyboardIntent(payload)) return undefined;
  const surface = registeredSurface(caller, true);
  if (!surface) throw new InputAttestationError("attestation-surface-mismatch");
  const intentId = randomUUID();
  const textDigest = sha256Hex(input);
  pending ??= new Map();
  const sends = pending;
  sends.set(intentId, { sessionId, textDigest, surface });
  // The handoff is synchronous. Discard an abandoned send without timing out a pending branch click.
  queueMicrotask(() => sends.delete(intentId));
  return { intentId, origin: payload.inputOrigin, textDigest };
}

/** The core spends the id before checking its binding. A failed handoff cannot be retried. */
export function receiveUserKeyboardIntent(
  value: unknown, sessionId: string, input: string, caller: SurfaceRef | null | undefined,
): VerifiedUserKeyboardIntent {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new InputAttestationError("keyboard-intent-mismatch");
  const { intentId, origin, textDigest } = value as Partial<CoreKeyboardIntent>;
  if (typeof intentId !== "string" || !pending) throw new InputAttestationError("keyboard-intent-unavailable");
  const issued = pending.get(intentId);
  if (!issued || !pending.delete(intentId)) throw new InputAttestationError("keyboard-intent-unavailable");
  if (!sameSurface(issued.surface, registeredSurface(caller, true))) throw new InputAttestationError("attestation-surface-mismatch");
  if (issued.sessionId !== sessionId || origin !== "user-keyboard"
    || issued.textDigest !== textDigest || issued.textDigest !== sha256Hex(input)) {
    throw new InputAttestationError("keyboard-intent-mismatch");
  }
  const intent = Object.freeze({ kind: "verified-user-keyboard-intent" as const });
  verified ??= new WeakSet();
  verified.add(intent);
  return intent;
}

/** Turn entry spends the core-local proof once. */
export function spendUserKeyboardIntent(intent: unknown): boolean {
  return verified?.delete(intent as VerifiedUserKeyboardIntent) ?? false;
}
