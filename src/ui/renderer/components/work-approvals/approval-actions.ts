import type { AveApi } from "../../types.js";
import { reasonText } from "../../hooks/use-work-board-run.js";
import type { WorkApprovalActions } from "./WorkApprovalStack.js";

/**
 * The 확인 필요 stack's actions, one definition for every host of the stack (the work board, the project home). Proposals go
 * through their own accept/dismiss channels; an accepted proposal becomes an ordinary item, and "추가하고 계획" hands its id to
 * the host's plan → approve → execute run (the plugin supplied nothing executable). What differs per host is only where that
 * run starts, where a routine opens, and what re-lists after an accept.
 */
export function workApprovalActions(
  api: Pick<AveApi, "acceptWorkProposal" | "dismissWorkProposal" | "acknowledgeRoutineFailure">,
  host: {
    /** Called after the host accepted a proposal, before the result is read: the board re-lists its items. */
    afterAccept: () => Promise<void>;
    runItem: (itemId: number) => void;
    openRoutine: (routineId: string) => void;
  },
): WorkApprovalActions {
  return {
    acceptProposal: async (proposalId, projectRoot) => {
      if (typeof api.acceptWorkProposal !== "function") return { ok: false, error: "no-store" };
      const result = await api.acceptWorkProposal(proposalId, projectRoot);
      await host.afterAccept();
      if ("status" in result && result.status === "accepted") return { ok: true, itemId: result.itemId };
      // The store's invalid reason is its own sentence (an item limit, a project refusal) or a refusal code with text; a missing proposal has a code of its own.
      if ("status" in result && result.status === "invalid") return { ok: false, error: "proposal-refused", message: reasonText(result.reason) ?? result.reason };
      if ("status" in result) return { ok: false, error: "proposal-not-found" };
      return { ok: false, error: result.error };
    },
    dismissProposal: async (proposalId) => {
      if (typeof api.dismissWorkProposal !== "function") return { ok: false, error: "no-store" };
      const result = await api.dismissWorkProposal(proposalId);
      if ("status" in result && result.status === "dismissed") return { ok: true };
      if ("status" in result) return { ok: false, error: "proposal-not-found" };
      return { ok: false, error: result.error };
    },
    runItem: host.runItem,
    openRoutine: host.openRoutine,
    acknowledgeRoutineFailure: async (routineId, failureFiredAt) => {
      if (typeof api.acknowledgeRoutineFailure !== "function") return { ok: false, error: "no-store" };
      return api.acknowledgeRoutineFailure(routineId, failureFiredAt);
    },
  };
}
