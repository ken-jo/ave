import { contentsForSurface, surfaceForContents } from "../main/approval-surfaces.js";
import { takePressFromAfar } from "../main/remote-press.js";
import type { CoreNativeInputAttestation } from "../core-protocol/messages.js";
import { registeredSurface, sameSurface, type SurfaceRef } from "../permissions/approval-surface-registry.js";
import type { WebContents } from "electron";
import { createHash, randomUUID } from "node:crypto";
import { hasUserKeyboardIntent, InputAttestationError, USER_GESTURE_LIFETIME_MS } from "../shared/chat-origin.js";

/** The one security operation a native input may authorize: the IPC channel and the exact request it carries. */
interface SecuritySettingsOperation {
  channel: string;
  payload: unknown;
}

/** Main's receipt that one native input authorized one operation. */
export interface SecuritySettingsGestureProof {
  readonly sequence: number;
  readonly receivedAt: number;
  readonly channel: string;
  readonly payloadDigest: string;
  readonly kind: NativeInputKind;
}

/** The desktop keeps the surface and the receipt. Only this record crosses into the workflow. */
export interface SecuritySettingsDecision {
  readonly epoch: string;
  readonly surface: SurfaceRef;
  readonly attestation: CoreNativeInputAttestation;
}

interface NativeInputDecision {
  readonly surface: WebContents;
  readonly proof: SecuritySettingsGestureProof;
}

type NativeInputKind = "keyboard" | "pointer";

interface NativeInputReceipt {
  kind: NativeInputKind;
  sequence: number;
  receivedAt: number;
  spent: boolean;
  proof?: SecuritySettingsGestureProof;
  redeemed?: boolean;
}

function payloadDigest(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload ?? null)).digest("hex");
}

/**
 * Native input is observed in main; a renderer assertion alone cannot authorize a security change. Each input replaces the
 * previous receipt, so an older input can never be spent once a newer one arrived. The first operation that claims a receipt
 * spends it, and a receipt older than the preload gesture token's lifetime authorizes nothing.
 */
function createSecuritySettingsGestureTracker() {
  const generations = new WeakMap<WebContents, number>();
  const isFresh = (receivedAt: number) => {
    const age = Date.now() - receivedAt;
    return age >= 0 && age <= USER_GESTURE_LIFETIME_MS;
  };
  let latest: WeakMap<WebContents, NativeInputReceipt> | undefined;
  let epoch: string | undefined;
  let pending: Map<number, { recipient: SurfaceRef; proof: SecuritySettingsGestureProof }> | undefined;
  const matchesOperation = (contents: WebContents, proof: SecuritySettingsGestureProof, operation: SecuritySettingsOperation) =>
    latest?.get(contents)?.proof === proof && proof.channel === operation.channel && proof.payloadDigest === payloadDigest(operation.payload);
  const invalidate = (contents: WebContents) => {
    const receipt = latest?.get(contents);
    if (receipt) pending?.delete(receipt.sequence);
    latest?.delete(contents);
  };
  let sequence = 0;
  const record = (contents: WebContents, kind: NativeInputKind) => {
    invalidate(contents);
    latest ??= new WeakMap();
    latest.set(contents, { kind, sequence: ++sequence, receivedAt: Date.now(), spent: false });
  };
  return {
    observe(contents: WebContents): void {
      if (generations.has(contents)) return;
      let generation = 0;
      generations.set(contents, generation);
      const leave = () => {
        invalidate(contents);
        generations.set(contents, ++generation);
      };
      contents.on("before-input-event", (_event, input) => {
        if (input.type === "keyDown" && !input.isAutoRepeat) record(contents, "keyboard");
      });
      contents.on("before-mouse-event", (_event, input) => {
        if (input.type === "mouseDown" || input.type === "mouseUp") record(contents, "pointer");
      });
      contents.on("blur", leave);
      contents.on("did-start-navigation", leave);
      contents.on("render-process-gone", leave);
      contents.on("destroyed", leave);
    },
    /** A review may span inputs, but never a change of document or a loss of focus. */
    bindSurface(contents: WebContents): () => boolean {
      const generation = generations.get(contents);
      return () => generation !== undefined && generations.get(contents) === generation;
    },
    /** Spend the latest native input on `operation` if it is fresh, unspent and of the required kind. */
    consume(contents: WebContents, operation: SecuritySettingsOperation, requiredKind?: NativeInputKind): SecuritySettingsGestureProof | null {
      const receipt = latest?.get(contents);
      if (!receipt || receipt.spent || (requiredKind !== undefined && receipt.kind !== requiredKind)) return null;
      receipt.spent = true;
      if (!isFresh(receipt.receivedAt) || !registeredSurface(surfaceForContents(contents), true)) return null;
      receipt.proof = Object.freeze({ sequence: receipt.sequence, receivedAt: receipt.receivedAt,
        channel: operation.channel, payloadDigest: payloadDigest(operation.payload), kind: receipt.kind });
      return receipt.proof;
    },
    /** For a window that shows another computer and is no surface of this one: true once for each fresh input. */
    spend(contents: WebContents): boolean {
      const receipt = latest?.get(contents);
      if (!receipt || receipt.spent) return false;
      receipt.spent = true;
      return isFresh(receipt.receivedAt);
    },
    /** The press that a paired computer's own main process saw, as an input of the window that is shown there. */
    consumeFromAfar(contents: WebContents, operation: SecuritySettingsOperation): SecuritySettingsGestureProof | null {
      if (!takePressFromAfar(contents, operation.channel)) return null;
      record(contents, "pointer");
      return this.consume(contents, operation);
    },
    matches(contents: WebContents, proof: SecuritySettingsGestureProof, operation: SecuritySettingsOperation): boolean {
      return registeredSurface(surfaceForContents(contents), true) !== null
        && isFresh(proof.receivedAt) && matchesOperation(contents, proof, operation);
    },
    redeem(decision: NativeInputDecision | undefined, operation: SecuritySettingsOperation, requiredKind?: NativeInputKind): WebContents | null {
      if (!decision) return null;
      const { surface, proof } = decision;
      const receipt = latest?.get(surface);
      if (!receipt || receipt.redeemed || (requiredKind !== undefined && proof.kind !== requiredKind) || !this.matches(surface, proof, operation)) return null;
      receipt.redeemed = true;
      return surface;
    },
    /** Main redeems the native receipt before forwarding a decision. */
    attest(decision: NativeInputDecision | undefined, operation: SecuritySettingsOperation): SecuritySettingsDecision | undefined {
      if (!decision || !this.redeem(decision, operation)) return undefined;
      const { surface, proof } = decision;
      const recipient = surfaceForContents(surface);
      if (!recipient) return undefined;
      epoch ??= randomUUID();
      pending ??= new Map();
      pending.set(proof.sequence, { recipient, proof });
      return { epoch, surface: recipient, attestation: { kind: "native-input", inputSeq: proof.sequence, receivedAt: proof.receivedAt } };
    },
    /** Recovery can outlast the native receipt or its window. Recheck both before spending the sequence. */
    redeemSurface(record: SecuritySettingsDecision | undefined, operation: SecuritySettingsOperation): SurfaceRef | InputAttestationError {
      if (!pending || !epoch || record?.epoch !== epoch || record.attestation?.kind !== "native-input") {
        return new InputAttestationError("native-input-unavailable");
      }
      const { inputSeq, receivedAt } = record.attestation;
      const decision = pending.get(inputSeq);
      if (!decision) return new InputAttestationError("native-input-unavailable");
      const { recipient, proof } = decision;
      const contents = contentsForSurface(recipient);
      if (!contents || !sameSurface(registeredSurface(recipient, true), record.surface)) return new InputAttestationError("attestation-surface-mismatch");
      if (!isFresh(proof.receivedAt)) {
        pending.delete(inputSeq);
        return new InputAttestationError("native-input-expired");
      }
      if (proof.receivedAt !== receivedAt || !matchesOperation(contents, proof, operation) || !pending.delete(inputSeq)) {
        return new InputAttestationError("native-input-mismatch");
      }
      return recipient;
    },
    /** The core asks again, up to the effect itself, whether the window still stands behind the input it spent. */
    stands(record: SecuritySettingsDecision, operation: SecuritySettingsOperation): boolean {
      const contents = contentsForSurface(record.surface);
      const proof = contents && latest?.get(contents)?.proof;
      return !!proof && record.epoch === epoch && proof.sequence === record.attestation.inputSeq
        && contents.isFocused() && this.matches(contents, proof, operation);
    },
  };
}

export const securitySettingsGestures = createSecuritySettingsGestureTracker();

/** Main's half of a security change: spend the window's latest native input on exactly this operation. The core redeems the record. */
export function attestNativeInput(contents: WebContents, intent: unknown, operation: SecuritySettingsOperation): SecuritySettingsDecision | undefined {
  const proof = hasUserKeyboardIntent(intent)
    ? securitySettingsGestures.consume(contents, operation) ?? securitySettingsGestures.consumeFromAfar(contents, operation) : null;
  return proof ? securitySettingsGestures.attest({ surface: contents, proof }, operation) : undefined;
}
