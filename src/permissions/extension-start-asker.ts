/** The card and the notice for extension starts that nothing confines. */
import { randomUUID } from "node:crypto";
import type { ExtensionStartApprovalRow, ExtensionStartChoice } from "../shared/permissions-events.js";
import { admitApprovalAnswer, approvalFailureKind, type AnsweredRecord, type ApprovalGate } from "./approval-gate.js";
import { boundedPathDisplay } from "./bounded-path-display.js";
import type { ExtensionStartAsker, PendingExtensionStart } from "./extension-start-consent.js";

export function createExtensionStartAsker(deps: {
  approvalGate: Pick<ApprovalGate, "requestAndWait">;
  /** The localized question on the card, for every start it lists. */
  reason: (starts: readonly PendingExtensionStart[]) => string;
  notify: ExtensionStartAsker["notify"];
  record?: ExtensionStartAsker["record"];
  recordLaunchOutcome?: ExtensionStartAsker["recordLaunchOutcome"];
}): ExtensionStartAsker {
  return {
    async ask(starts, session) {
      if (session.abortSignal?.aborted) return "cancelled";
      if (starts.length === 0) return "unavailable";
      // A row id names one start on this card only. What it stands for stays here, so an answer can only name a start that was shown.
      const shown = starts.map((start) => {
        const conflict = start.mxc?.conflict;
        const row: ExtensionStartApprovalRow = { id: randomUUID(), label: start.label, kind: start.kind, cause: start.cause,
          ...(conflict === undefined ? {} : { conflict: {
            denied: boundedPathDisplay(conflict.denied, 120),
            grant: boundedPathDisplay(conflict.grant, 120),
            additional: conflict.additional,
          } }),
        };
        return { start, row };
      });
      const requestId = randomUUID();
      const decision = await deps.approvalGate.requestAndWait({
        id: requestId,
        category: "tool",
        kind: "extension-start",
        toolName: "extension_start",
        args: { isolation: "none", starts: shown.map(({ row }) => row) },
        reason: deps.reason(starts),
        createdAt: Date.now(),
        sessionId: session.sessionId,
        // One answer for each start: never remembered, never a rule, always a person.
        allowedChoices: ["allow-once", "deny-once"],
        durableApprovalRecordAllowed: false,
        forceExplicit: true,
        ...(session.abortSignal ? { abortSignal: session.abortSignal } : {}),
      });
      let admitted: AnsweredRecord | undefined;
      try {
        admitted = admitApprovalAnswer(decision, { requestId, toolName: "extension_start", toolUseId: undefined });
      } catch {
        return "rejected";
      }
      const failure = approvalFailureKind(decision);
      if (admitted === undefined || failure === "rejected") return failure ?? "rejected";
      if (session.abortSignal?.aborted) return "cancelled";
      if (admitted.choice !== "allow-once" && admitted.choice !== "deny-once") return "rejected";
      const choices: Readonly<Record<string, unknown>> | undefined = decision.extensionStartChoices;
      const answers = new Map<string, ExtensionStartChoice>();
      for (const { start, row } of shown) {
        if (choices !== undefined) {
          const choice = Object.hasOwn(choices, row.id) ? choices[row.id] : undefined;
          if (choice === "yes" || choice === "no") answers.set(start.key, choice);
        } else if (admitted.decision === "deny") answers.set(start.key, "no");
        // An allow that names no start speaks for a start only when it was the only one on the card.
        else if (shown.length === 1 && start.cause !== "writable-deny-ancestor") answers.set(start.key, "yes");
      }
      return answers;
    },
    notify: deps.notify,
    ...(deps.record ? { record: deps.record } : {}),
    ...(deps.recordLaunchOutcome ? { recordLaunchOutcome: deps.recordLaunchOutcome } : {}),
  };
}
