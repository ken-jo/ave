/** Bind live cancellation to the exact actor/share and, when present, the profile owner.
 * Durable receipts survive restart; model calls are never revived. */

import { interruptionSource } from "../shared/host-exit-abort.js";

type ConversationTurnCancelResult =
  | "cancel-requested"
  | "not-active"
  | "not-owner";

export interface ConversationPublicTurnControl {
  /** Opaque host-minted identifier; never a persisted session or stream id. */
  readonly turnId: string;
  /** Exact host-minted actor plus share-binding key, never sent over the wire. */
  readonly actorId: string;
  readonly abortController: AbortController;
  /** Re-evaluates the backing paired-share binding after a durable change. */
  readonly isCurrent: () => boolean;
}

export interface RemoteTurnLease {
  readonly signal: AbortSignal;
  readonly admitted: Promise<boolean>;
  cancel(): Promise<boolean>;
  finish(): Promise<void>;
}

interface ConversationTurnRegistration {
  readonly admitted?: Promise<boolean>;
  complete(): void | Promise<void>;
}

export interface ConversationTurnRegistry {
  // This registry owns cancellation identity; the activity coordinator owns execution exclusivity.
  register(control: ConversationPublicTurnControl, lease?: () => RemoteTurnLease | undefined): ConversationTurnRegistration | null;
  cancelOwned(actorId: string, turnId: string): ConversationTurnCancelResult | Promise<ConversationTurnCancelResult>;
  invalidateStale(): void;
  /** The running turn of exactly this owner. */
  ownedTurn(actorId: string): string | undefined;
  /** Read-only test/lifecycle visibility; it never exposes actor identity. */
  hasActiveTurn(turnId: string): boolean;
}

interface ActiveTurn {
  readonly turnId: string;
  readonly actorId: string;
  readonly abortController: AbortController;
  readonly isCurrent: () => boolean;
  readonly lease?: RemoteTurnLease;
  cancelling?: Promise<ConversationTurnCancelResult>;
  cancelled: boolean;
}

export function createConversationTurnRegistry(): ConversationTurnRegistry {
  let active: ActiveTurn | null = null;

  const requestAbort = (entry: ActiveTurn, reason: string | Error): void => {
    if (entry.cancelled) return;
    entry.cancelled = true;
    entry.abortController.abort(reason instanceof Error ? reason : new Error(reason));
  };

  const register = (control: ConversationPublicTurnControl, bind?: () => RemoteTurnLease | undefined): ConversationTurnRegistration | null => {
    if (!isValidControl(control) || active !== null) return null;
    const entry: ActiveTurn = {
      turnId: control.turnId,
      actorId: control.actorId,
      abortController: control.abortController,
      isCurrent: control.isCurrent,
      lease: bind?.(),
      cancelled: false,
    };
    active = entry;
    const lease = entry.lease;
    const lost = () => {
      const reason: unknown = lease?.signal.reason;
      requestAbort(entry, reason instanceof Error && interruptionSource(reason) ? reason : "remote turn owner lost");
    };
    if (lease?.signal.aborted) lost();
    else lease?.signal.addEventListener("abort", lost, { once: true });
    return Object.freeze({
      admitted: lease?.admitted.then(async (accepted) => {
        if (entry.cancelling) await entry.cancelling;
        return accepted && active === entry && !entry.abortController.signal.aborted && current(entry);
      }),
      complete() {
        if (active !== entry) return;
        active = null;
        lease?.signal.removeEventListener("abort", lost);
        return lease?.finish();
      },
    });
  };

  return Object.freeze({
    register,
    cancelOwned(actorId: string, turnId: string) {
      const entry = active;
      if (entry === null || entry.turnId !== turnId) return "not-active";
      if (entry.actorId !== actorId) return "not-owner";
      if (!entry.lease) {
        requestAbort(entry, "remote owner cancelled turn");
        return "cancel-requested" as const;
      }
      if (!current(entry) || entry.lease.signal.aborted) return "not-active";
      // A late reply must never interrupt a replacement, even with the same public id.
      entry.cancelling ??= entry.lease.cancel().then((accepted): ConversationTurnCancelResult => {
        if (!accepted || active !== entry || entry.lease?.signal.aborted || !current(entry)) {
          delete entry.cancelling;
          return "not-active";
        }
        requestAbort(entry, "remote owner cancelled turn");
        return "cancel-requested";
      });
      return entry.cancelling;
    },
    invalidateStale(): void {
      const entry = active;
      if (entry === null) return;
      if (!current(entry)) requestAbort(entry, "remote paired share revoked");
    },
    ownedTurn: (actorId: string) => active?.actorId === actorId ? active.turnId : undefined,
    hasActiveTurn(turnId: string): boolean {
      return active?.turnId === turnId;
    },
  });
}

function current(entry: ActiveTurn): boolean {
  try { return entry.isCurrent() === true; } catch { return false; }
}

function isValidControl(value: ConversationPublicTurnControl): boolean {
  return typeof value.turnId === "string"
    && value.turnId.length > 0
    && value.turnId.length <= 256
    && typeof value.actorId === "string"
    && value.actorId.length > 0
    && value.actorId.length <= 512
    && value.abortController instanceof AbortController
    && typeof value.isCurrent === "function";
}
