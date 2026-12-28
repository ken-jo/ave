import { randomUUID } from "node:crypto";
import type { CoreKeyboardProof, CoreTurnRequest } from "../core-protocol/messages.js";
import { sha256Hex } from "../lib/hex-digest-equal.js";
import { sameSurface, type SurfaceRef } from "../permissions/approval-surface-registry.js";
import { hasUserKeyboardIntent, InputAttestationError } from "./chat-origin.js";

export interface VerifiedUserKeyboardIntent {
  readonly kind: "verified-user-keyboard-intent";
}

// Main's issuance. A record lives from the request main sends until the core spends it or that request ends.
const issued = new Map<string, { textDigest: string; surface: SurfaceRef }>();
// The core's proofs. A received one says the user typed the raw text; only a bound one, made where that text is redacted, starts a turn.
const received = new WeakSet<VerifiedUserKeyboardIntent>();
const bound = new WeakSet<VerifiedUserKeyboardIntent>();

function prove(proofs: WeakSet<VerifiedUserKeyboardIntent>): VerifiedUserKeyboardIntent {
  const intent = Object.freeze({ kind: "verified-user-keyboard-intent" as const });
  proofs.add(intent);
  return intent;
}

/** What the user's gesture vouches for in a turn request: the words, or the conversation a click re-runs. */
export function keyboardTextOf(request: CoreTurnRequest): string {
  switch (request.kind) {
    case "send": case "side": return typeof request.payload.input === "string" ? request.payload.input : "";
    case "routine": return request.input;
    case "edit": return request.text;
    case "continue": return request.threadId;
    case "retry": return "";
  }
}

/** The words a queue command carries, if any. */
export function keyboardTextOfCommand(command: unknown): string {
  const { kind, text, draft } = (command ?? {}) as { kind?: unknown; text?: unknown; draft?: { text?: unknown } };
  const words = kind === "interrupt" ? draft?.text : text;
  return typeof words === "string" ? words : "";
}

/** Main only, after its gesture check: issue a single-use record over the text exactly as `send` puts it on the wire. */
export async function sendWithKeyboardProof<T>(
  keyboard: { gesture: unknown; surface: SurfaceRef } | undefined, text: string, send: (proof?: CoreKeyboardProof) => Promise<T>,
): Promise<T> {
  if (!keyboard) return send();
  if (!hasUserKeyboardIntent(keyboard.gesture)) throw new InputAttestationError("keyboard-intent-mismatch");
  const { surface } = keyboard;
  const intentId = randomUUID();
  const textDigest = sha256Hex(text);
  issued.set(intentId, { textDigest, surface });
  try {
    return await send({ intent: { intentId, origin: "user-keyboard", textDigest }, surface });
  } finally {
    issued.delete(intentId);
  }
}

/** The core spends the record before checking it, so a failed handoff cannot be retried. */
export function receiveUserKeyboardIntent(proof: CoreKeyboardProof | undefined, text: string): VerifiedUserKeyboardIntent | undefined {
  if (!proof) return undefined;
  const { intent: { intentId, origin, textDigest }, surface } = proof;
  const record = issued.get(intentId);
  if (!record || !issued.delete(intentId)) throw new InputAttestationError("keyboard-intent-unavailable");
  if (!sameSurface(record.surface, surface)) throw new InputAttestationError("attestation-surface-mismatch");
  if (origin !== "user-keyboard" || record.textDigest !== textDigest || record.textDigest !== sha256Hex(text)) {
    throw new InputAttestationError("keyboard-intent-mismatch");
  }
  return prove(received);
}

function consumeReceived(intent: VerifiedUserKeyboardIntent | undefined): void {
  if (!intent || !received.delete(intent)) throw new InputAttestationError("keyboard-intent-unavailable");
}

/** Consume a correction inside a live terminal turn. This cannot mint a turn-start proof. */
export function consumeTerminalCorrectionIntent(intent: VerifiedUserKeyboardIntent): void {
  consumeReceived(intent);
}

/** Exchange a received proof, once, for the one that starts the turn. Only the step that redacts the text and runs it calls this. */
export function bindUserKeyboardIntent(intent: VerifiedUserKeyboardIntent | undefined): VerifiedUserKeyboardIntent {
  consumeReceived(intent);
  return prove(bound);
}

/** Turn entry spends the bound proof once. */
export function spendUserKeyboardIntent(intent: unknown): boolean {
  return bound.delete(intent as VerifiedUserKeyboardIntent);
}
