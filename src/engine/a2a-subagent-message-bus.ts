import { unreadSettingsPath } from "../data/settings-read-state.js";
import { logPermissionEvent, permissionLogId, permissionLogReasonCode } from "../lib/permission-log.js";
import { randomUUID } from "node:crypto";
import type { SettingsService } from "../data/settings-store.js";
import type { A2AMessage } from "../shared/a2a.js";
import type { ConversationLoop } from "./conversation-loop.js";
import { GUIDE_MAX_CHARS } from "./turn/guidance-limits.js";
import {
  type ParentMailboxEntry,
  type ParentMailboxLoadDiagnostic,
  type SubAgentMessageMailbox,
} from "./subagent-message-mailbox.js";
import {
  canonicalizeAgentMessage,
  isSafeA2AMessageId,
  wrapChildReportForParentJudgment,
} from "./a2a-subagent-message-codec.js";

export { formatAgentMessage } from "./a2a-subagent-message-codec.js";
export interface ResolvedSubAgentAddress {
  parentSessionId: string;
  childSessionId: string;
  childTitle: string;
  /** Current-process fallback lease for an initial metadata write failure. */
  ephemeralMessageId?: string;
}

export interface DeliverToParentInput {
  parentSessionId: string;
  childSessionId: string;
  message: A2AMessage;
  /** The host's record that this report's helper took in nothing but files. */
  onlyFileReads?: true;
}

interface DeliveryAuditInput {
  parentSessionId: unknown;
  childSessionId: unknown;
  messageId?: string;
}

export type DeliverToParentResult =
  | { ok: true; disposition: "queued" | "mailbox" | "wake-requested"; messageId: string }
  | {
      ok: false;
      disposition: "dropped";
      reason:
        | "unknown-child"
        | "cross-origin"
        | "duplicate-message"
        | "invalid-message"
        | "unsupported-part"
        | "message-too-long"
        | "budget-exhausted"
        | "storage-failed"
        | "message-bus-unavailable";
    };

export type ParentWakeHandler = (parentSessionId: string) => Promise<void>;

// Persist before delivery; acknowledge only after injection so dropped guidance remains durable.
// Active guidance and in-flight wakes own delivery; other refusal reasons require an external change.
const SOFT_WAKE_REFUSALS = new Set(["turn-active", "wake-in-flight"]);

export class A2ASubAgentMessageBus {
  private wakeHandler: ParentWakeHandler | null = null;
  private readonly wakeInFlight = new Set<string>();
  // Spend the per-parent dirty token before waking; mailbox contents alone cannot bound retries.
  private readonly wakeDirty = new Map<string, DeliverToParentInput>();
  private readonly ephemeralLeasesByEntryId = new Map<string, {
    parentSessionId: string;
    childSessionId: string;
    messageId: string;
  }>();
  /** Stored reports of helpers that took in nothing but files. Memory only: after a restart a report counts as an agent's message. */
  private readonly fileReadEntryIds = new Set<string>();

  constructor(
    private readonly deps: {
      parentLoop: ConversationLoop;
      mailbox: SubAgentMessageMailbox;
      settingsService: SettingsService;
      resolveChildAddress: (
        parentSessionId: string,
        childSessionId: string,
        messageId: string,
      ) => Promise<ResolvedSubAgentAddress | null>;
      releaseEphemeralChildAddress?: (
        parentSessionId: string,
        childSessionId: string,
        messageId: string,
      ) => void;
    },
  ) {}

  setWakeHandler(handler: ParentWakeHandler | null): void {
    this.wakeHandler = handler;
  }

  async peekParentMailbox(parentSessionId: string): Promise<ParentMailboxEntry[]> {
    const mailboxResult = typeof this.deps.mailbox.peekWithDiagnostics === "function"
      ? await this.deps.mailbox.peekWithDiagnostics(parentSessionId)
      : {
          entries: await this.deps.mailbox.peek(parentSessionId),
          diagnostics: [],
          cleanupFailed: false,
        };
    for (const diagnostic of mailboxResult.diagnostics) {
      this.auditPersistedDiagnostic(
        diagnostic,
        "dropped", diagnostic.reason,
      );
      if (!mailboxResult.cleanupFailed) {
        this.releaseEphemeralAddress(diagnostic);
      }
    }
    if (mailboxResult.cleanupFailed) {
      this.auditPersistedDiagnostic(
        undefined,
        "drop-cleanup-failed",
      );
    }

    const entries = mailboxResult.entries;
    const accepted: ParentMailboxEntry[] = [];
    const rejected: ParentMailboxEntry[] = [];

    for (const entry of entries) {
      const input: DeliverToParentInput = {
        parentSessionId,
        childSessionId: entry.childSessionId,
        message: entry.message,
      };
      let address: ResolvedSubAgentAddress | null;
      try {
        address = await this.deps.resolveChildAddress(
          parentSessionId,
          entry.childSessionId,
          entry.message.messageId,
        );
      } catch {
        // Lookup failures may be transient; retain the durable entry without injecting it.
        this.audit("warn", input, "dropped", "storage-failed");
        continue;
      }

      if (!address) {
        this.audit("warn", input, "dropped", "unknown-child");
        rejected.push(entry);
        continue;
      }
      if (
        entry.parentSessionId !== parentSessionId
        || address.parentSessionId !== parentSessionId
      ) {
        this.audit("warn", input, "dropped", "cross-origin");
        rejected.push(entry);
        continue;
      }

      const canonical = canonicalizeAgentMessage(address, entry.message);
      let sameMessage = false;
      if (canonical.ok) {
        try {
          sameMessage = JSON.stringify(canonical.message) === JSON.stringify(entry.message);
        } catch {
          sameMessage = false;
        }
      }
      if (
        address.childSessionId !== entry.childSessionId
        || (address.ephemeralMessageId !== undefined
          && address.ephemeralMessageId !== entry.message.messageId)
        || !canonical.ok
        || canonical.detectionCount !== 0
        || !sameMessage
        || canonical.childTitle !== entry.childTitle
        || canonical.formattedText !== entry.formattedText
        || canonical.approvalLabel !== entry.approvalLabel
      ) {
        this.audit("warn", input, "dropped", "invalid-message");
        rejected.push(entry);
        continue;
      }

      accepted.push({
        ...entry,
        childTitle: canonical.childTitle,
        message: canonical.message,
        formattedText: canonical.formattedText,
        approvalLabel: canonical.approvalLabel,
      });
    }

    if (rejected.length > 0) {
      const rejectedIds = rejected.map((entry) => entry.id);
      let removed = 0;
      try {
        removed = await this.deps.mailbox.acknowledge(parentSessionId, rejectedIds);
      } catch {
        // Failed copy-on-write persistence leaves rejected entries durable and quarantined.
      }
      if (removed !== rejectedIds.length) {
        for (const entry of rejected) {
          this.audit("warn", {
            parentSessionId,
            childSessionId: entry.childSessionId,
          }, "drop-ack-failed");
        }
        return [];
      }
      for (const entry of rejected) {
        this.releaseEphemeralAddress(entry);
      }
    }

    return accepted;
  }

  holdsOnlyFileReads(entryIds: readonly string[]): boolean {
    return entryIds.length > 0 && entryIds.every((id) => this.fileReadEntryIds.has(id));
  }

  async acknowledgeParentMailbox(
    parentSessionId: string,
    ids: readonly string[],
  ): Promise<number> {
    const removed = await this.deps.mailbox.acknowledge(parentSessionId, ids);
    if (removed === ids.length) {
      for (const id of ids) {
        this.fileReadEntryIds.delete(id);
        const lease = this.ephemeralLeasesByEntryId.get(id);
        if (!lease) continue;
        this.deps.releaseEphemeralChildAddress?.(
          lease.parentSessionId,
          lease.childSessionId,
          lease.messageId,
        );
        this.ephemeralLeasesByEntryId.delete(id);
      }
    }
    return removed;
  }

  async deliverToParent(input: DeliverToParentInput): Promise<DeliverToParentResult> {
    const rawMessage = input.message as unknown;
    if (
      rawMessage === null
      || typeof rawMessage !== "object"
      || !isSafeA2AMessageId((rawMessage as { messageId?: unknown }).messageId)
    ) {
      return this.drop(input, "invalid-message");
    }

    let address: ResolvedSubAgentAddress | null;
    try {
      address = await this.deps.resolveChildAddress(
        input.parentSessionId,
        input.childSessionId,
        input.message.messageId,
      );
    } catch {
      return this.drop(input, "storage-failed");
    }
    if (!address) return this.drop(input, "unknown-child");
    if (address.parentSessionId !== input.parentSessionId) {
      return this.drop(input, "cross-origin");
    }
    if (
      address.childSessionId !== input.childSessionId
      || (address.ephemeralMessageId !== undefined
        && address.ephemeralMessageId !== input.message.messageId)
    ) {
      return this.drop(input, "invalid-message");
    }
    const canonical = canonicalizeAgentMessage(address, input.message);
    if (!canonical.ok) return this.drop(input, canonical.reason);

    let serializedMessage: string;
    try {
      serializedMessage = JSON.stringify(canonical.message);
    } catch {
      return this.drop(input, "invalid-message");
    }
    if (serializedMessage.length > GUIDE_MAX_CHARS) {
      return this.drop(input, "message-too-long");
    }
    if (canonical.formattedText.length > GUIDE_MAX_CHARS) {
      return this.drop(input, "message-too-long");
    }
    const deliveryInput: DeliverToParentInput = {
      ...input,
      message: canonical.message,
    };

    const entry: ParentMailboxEntry = {
      id: randomUUID(),
      parentSessionId: input.parentSessionId,
      childSessionId: input.childSessionId,
      childTitle: canonical.childTitle,
      createdAt: new Date().toISOString(),
      message: canonical.message,
      formattedText: canonical.formattedText,
      approvalLabel: canonical.approvalLabel,
    };
    let stored;
    try {
      stored = await this.deps.mailbox.enqueue(entry);
    } catch {
      return this.drop(input, "storage-failed");
    }
    if (!stored.ok) {
      const reason = stored.reason === "message-too-long"
        ? "message-too-long"
        : stored.reason === "duplicate-message"
          ? "duplicate-message"
          : "budget-exhausted";
      return this.drop(input, reason);
    }
    if (input.onlyFileReads) this.fileReadEntryIds.add(entry.id);
    this.auditDelivery("info", deliveryInput, "stored");
    if (canonical.emptyBody) {
      // Audit empty producer reports even when the codec supplies a host-composed body.
      this.auditDelivery("warn", deliveryInput, "empty-body-fallback");
    }

    if (address.ephemeralMessageId !== undefined) {
      this.ephemeralLeasesByEntryId.set(entry.id, {
        parentSessionId: entry.parentSessionId,
        childSessionId: entry.childSessionId,
        messageId: address.ephemeralMessageId,
      });
    }

    // Mark durable delivery dirty before branching so every path owes one delivery attempt.
    this.wakeDirty.set(input.parentSessionId, deliveryInput);

    if (
      this.deps.parentLoop.getSessionId() === input.parentSessionId
      && this.deps.parentLoop.hasActiveTurn()
    ) {
      const queued = this.deps.parentLoop.queueGuidanceWithDisposition(
        wrapChildReportForParentJudgment(entry.formattedText),
        {
          ...(input.onlyFileReads ? { onlyFileReads: true as const } : { approvalReasonPrefix: entry.approvalLabel }),
          source: { kind: "sub-agent", title: entry.childTitle },
          displayText: entry.formattedText,
          onInjected: () => this.acknowledgeParentMailbox(
            entry.parentSessionId,
            [entry.id],
          )
            .then((removed) => {
              if (removed === 1) {
                // Clear only the acknowledged token; a newer delivery may already own the parent slot.
                if (this.wakeDirty.get(entry.parentSessionId) === deliveryInput) {
                  this.wakeDirty.delete(entry.parentSessionId);
                }
              }
              this.auditDelivery(
                removed === 1 ? "info" : "warn",
                deliveryInput,
                removed === 1 ? "injected" : "ack-failed",
              );
            })
            .catch(() => this.auditDelivery("warn", deliveryInput, "ack-failed")),
          onDropped: (reason) => {
            this.auditDelivery("warn", deliveryInput, "deferred", reason);
            // Turn cleanup will drain this token through its settlement notification.
            if (reason === "joined-limit") {
              // Undeliverable queued guidance must spend its token through the lease-aware wake handler.
              this.drain(entry.parentSessionId);
            }
          },
        },
      );
      if (queued === "queued") {
        return { ok: true, disposition: "queued", messageId: canonical.message.messageId };
      }
      this.auditDelivery("warn", deliveryInput, "deferred", queued);
    }

    return this.drain(input.parentSessionId)
      ? { ok: true, disposition: "wake-requested", messageId: canonical.message.messageId }
      : { ok: true, disposition: "mailbox", messageId: canonical.message.messageId };
  }

  // Turn settlement retries owed delivery after the loop releases its lease.
  notifyTurnSettled(parentSessionId: string): void {
    this.drain(parentSessionId);
  }

  /** Spend a dirty token before waking; never re-arm from unconsumed mailbox contents.
   * Refused entries wait for a new delivery or the next manual turn. */
  private drain(parentSessionId: string): boolean {
    const input = this.wakeDirty.get(parentSessionId);
    if (input === undefined) return false;

    const refusals = this.wakeRefusalReasons(parentSessionId);
    // Active turns do not block lease-aware dispatch; every other refusal does.
    const blocking = refusals.filter((reason) => reason !== "turn-active");
    if (blocking.length > 0) {
      // Audit hard refusals; retain their token for re-evaluation on the next trigger.
      this.auditDelivery(
        blocking.every((reason) => SOFT_WAKE_REFUSALS.has(reason)) ? "info" : "warn",
        input,
        "refused", refusals.join(":"), "wake",
      );
      return false;
    }
    const handler = this.wakeHandler;
    if (handler === null) return false;

    // Spend before dispatch; deliveries arriving during the wake mint the next token.
    this.wakeDirty.delete(parentSessionId);
    this.wakeInFlight.add(parentSessionId);
    try {
      void handler(parentSessionId)
        .then(() => this.auditDelivery("info", input, "finished", undefined, "wake"))
        .catch(() => this.auditDelivery("warn", input, "failed", undefined, "wake"))
        .finally(() => {
          this.wakeInFlight.delete(parentSessionId);
          this.drain(parentSessionId);
        });
    } catch {
      // Synchronous handler throws must clear in-flight state or every future drain is blocked.
      this.wakeInFlight.delete(parentSessionId);
      this.wakeDirty.set(parentSessionId, input);
      this.auditDelivery("warn", input, "failed", undefined, "wake");
      return false;
    }
    return true;
  }

  private releaseEphemeralAddress(
    entry: Pick<ParentMailboxEntry, "parentSessionId" | "childSessionId" | "message">
      | ParentMailboxLoadDiagnostic,
  ): void {
    const parentSessionId = entry.parentSessionId;
    const childSessionId = entry.childSessionId;
    const messageId = "message" in entry ? entry.message.messageId : entry.messageId;
    if (!parentSessionId || !childSessionId || !messageId) return;
    this.deps.releaseEphemeralChildAddress?.(
      parentSessionId,
      childSessionId,
      messageId,
    );
    for (const [entryId, lease] of this.ephemeralLeasesByEntryId) {
      if (
        lease.parentSessionId === parentSessionId
        && lease.childSessionId === childSessionId
        && lease.messageId === messageId
      ) {
        this.ephemeralLeasesByEntryId.delete(entryId);
      }
    }
  }

  private wakeFlagEnabled(): boolean {
    // Settings materialize features; the default guards only its optional type.
    return unreadSettingsPath() === undefined && (this.deps.settingsService.get("features")?.subAgentAutonomousWake ?? false);
  }

  /** Report every wake refusal so durable messages cannot stall without an audit reason. */
  private wakeRefusalReasons(parentSessionId: string): string[] {
    const reasons: string[] = [];
    if (!this.wakeFlagEnabled()) {
      reasons.push("flag-off");
    }
    if (this.deps.parentLoop.getSessionId() !== parentSessionId) {
      reasons.push("session-mismatch");
    }
    if (this.wakeHandler === null) reasons.push("handler-unregistered");
    if (this.deps.parentLoop.hasActiveTurn()) reasons.push("turn-active");
    if (this.wakeInFlight.has(parentSessionId)) reasons.push("wake-in-flight");
    return reasons;
  }

  private drop(
    input: DeliverToParentInput,
    reason: Exclude<DeliverToParentResult, { ok: true }>["reason"],
  ): DeliverToParentResult {
    this.audit("warn", input, "dropped", reason);
    return { ok: false, disposition: "dropped", reason };
  }

  private auditPersistedDiagnostic(
    diagnostic: ParentMailboxLoadDiagnostic | undefined,
    outcome: string,
    reasonCode?: string,
  ): void {
    this.audit("warn", {
      parentSessionId: diagnostic?.parentSessionId ?? "unknown",
      childSessionId: diagnostic?.childSessionId,
      ...(diagnostic?.messageId === undefined ? {} : { messageId: diagnostic.messageId }),
    }, outcome, reasonCode);
  }

  private auditDelivery(
    type: "info" | "warn", input: DeliverToParentInput, outcome: string, reasonCode?: string, operation: "delivery" | "wake" = "delivery",
  ): void {
    this.audit(type, {
      parentSessionId: input.parentSessionId,
      childSessionId: input.childSessionId,
      messageId: input.message.messageId,
    }, outcome, reasonCode, operation, "bound");
  }

  private audit(
    type: "info" | "warn", input: DeliveryAuditInput, outcome: string, reasonCode?: string, operation: "delivery" | "wake" = "delivery", identity?: "bound",
  ): void {
    const sessionFormat = identity === "bound" ? "session" : undefined;
    logPermissionEvent("subagent_message_delivery", {
      sessionId: permissionLogId(input.parentSessionId, sessionFormat),
      childSessionId: permissionLogId(input.childSessionId, sessionFormat),
      operation, outcome,
      ...(input.messageId === undefined ? {} : { messageId: permissionLogId(input.messageId, identity === "bound" ? "uuid" : undefined) }),
      ...(reasonCode === undefined ? {} : { reasonCode: permissionLogReasonCode(reasonCode) }),
    }, type);
  }

}
