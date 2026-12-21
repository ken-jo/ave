import { randomUUID } from "node:crypto";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { hasUserKeyboardIntent } from "./chat-origin.js";

export interface KeyboardIntentRecord {
  readonly intentId: string;
  readonly origin: "user-keyboard";
  readonly textDigest: string;
}

export interface VerifiedUserKeyboardIntent {
  readonly kind: "verified-user-keyboard-intent";
}

// The in-process channel admits only outstanding sends. The id travels with the
// message, while the session binding stays on the authenticated side.
let pending: Map<string, { sessionId: string; textDigest: string }> | undefined;
let verified: WeakSet<VerifiedUserKeyboardIntent> | undefined;

/** Main issues the record after expansion and redaction, immediately before forwarding. */
export function mintUserKeyboardIntent(payload: unknown, sessionId: string, input: string): KeyboardIntentRecord | undefined {
  if (!hasUserKeyboardIntent(payload)) return undefined;
  const intentId = randomUUID();
  const textDigest = sha256Hex(input);
  pending ??= new Map();
  const sends = pending;
  sends.set(intentId, { sessionId, textDigest });
  // The handoff is synchronous. Discard an abandoned send without timing out a pending branch click.
  queueMicrotask(() => sends.delete(intentId));
  return { intentId, origin: payload.inputOrigin, textDigest };
}

/** Only the core receives records. Neither object identity nor a renderer's origin claim authenticates one. */
export function receiveUserKeyboardIntent(value: unknown, sessionId: string, input: string): VerifiedUserKeyboardIntent | undefined {
  if (!value || typeof value !== "object") return undefined;
  const { intentId, origin, textDigest } = value as Partial<KeyboardIntentRecord>;
  if (typeof intentId !== "string" || !pending) return undefined;
  const issued = pending.get(intentId);
  if (!issued) return undefined;
  pending.delete(intentId);
  if (issued.sessionId !== sessionId || origin !== "user-keyboard"
    || issued.textDigest !== textDigest || textDigest !== sha256Hex(input)) return undefined;
  const intent = Object.freeze({ kind: "verified-user-keyboard-intent" as const });
  verified ??= new WeakSet();
  verified.add(intent);
  return intent;
}

/** Turn entry spends the core-local proof once. */
export function spendUserKeyboardIntent(intent: unknown): boolean {
  return verified?.delete(intent as VerifiedUserKeyboardIntent) ?? false;
}
