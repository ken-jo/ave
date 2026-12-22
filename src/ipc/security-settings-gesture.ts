import { contentsForSurface, surfaceForContents } from "../main/approval-surfaces.js";
import type { SurfaceRef } from "../permissions/approval-surface-registry.js";
import type { WebContents } from "electron";
import { createHash, randomUUID } from "node:crypto";
import { USER_GESTURE_LIFETIME_MS } from "../shared/chat-origin.js";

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
  readonly attestation: {
    readonly kind: "native-input";
    readonly inputSeq: number;
    readonly receivedAt: number;
  };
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
  const now = () => Date.now();
  const generations = new WeakMap<WebContents, number>();
  let latest: WeakMap<WebContents, NativeInputReceipt> | undefined;
  let epoch: string | undefined;
  let pending: Map<number, NativeInputDecision & { recipient: SurfaceRef | null }> | undefined;
  const invalidate = (contents: WebContents) => {
    const receipt = latest?.get(contents);
    if (receipt) pending?.delete(receipt.sequence);
    latest?.delete(contents);
  };
  let sequence = 0;
  const record = (contents: WebContents, kind: NativeInputKind) => {
    invalidate(contents);
    latest ??= new WeakMap();
    latest.set(contents, { kind, sequence: ++sequence, receivedAt: now(), spent: false });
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
      const age = now() - receipt.receivedAt;
      if (age < 0 || age > USER_GESTURE_LIFETIME_MS) return null;
      receipt.proof = Object.freeze({ sequence: receipt.sequence, receivedAt: receipt.receivedAt,
        channel: operation.channel, payloadDigest: payloadDigest(operation.payload), kind: receipt.kind });
      return receipt.proof;
    },
    matches(contents: WebContents, proof: SecuritySettingsGestureProof, operation: SecuritySettingsOperation): boolean {
      const age = now() - proof.receivedAt;
      return latest?.get(contents)?.proof === proof && age >= 0 && age <= USER_GESTURE_LIFETIME_MS
        && proof.channel === operation.channel && proof.payloadDigest === payloadDigest(operation.payload);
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
      epoch ??= randomUUID();
      pending ??= new Map();
      pending.set(proof.sequence, { surface, proof, recipient: surfaceForContents(surface) });
      return { epoch, attestation: { kind: "native-input", inputSeq: proof.sequence, receivedAt: proof.receivedAt } };
    },
    /** Bind an output approval to the generation registered when the desktop attested it. */
    redeemSurface(record: SecuritySettingsDecision, operation: SecuritySettingsOperation): SurfaceRef | null {
      const recipient = pending?.get(record?.attestation?.inputSeq)?.recipient;
      const contents = this.redeemAttestation(record, operation);
      return recipient && contents && contentsForSurface(recipient) === contents ? recipient : null;
    },
    /** The core spends an outstanding (epoch, inputSeq) once. Recovery can outlast the receipt
     * or its surface, so keep the original live operation check at the point of use. */
    redeemAttestation(record: SecuritySettingsDecision | undefined, operation: SecuritySettingsOperation): WebContents | null {
      if (!pending || !epoch || record?.epoch !== epoch || record.attestation?.kind !== "native-input") return null;
      const { inputSeq, receivedAt } = record.attestation;
      const decision = pending.get(inputSeq);
      if (!decision || decision.proof.receivedAt !== receivedAt) return null;
      const { surface, proof } = decision;
      if (!this.matches(surface, proof, operation) || !pending.delete(inputSeq)) return null;
      return surface;
    },
  };
}

export const securitySettingsGestures = createSecuritySettingsGestureTracker();
