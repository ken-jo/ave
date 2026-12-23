// A conversation's "This session" choices end with it (owner 2026-10-25, five-choice cards): its session `Bash(<command>)` rules, its session exact approvals and its egress "This session" hosts. Quitting the app ends them too, since all three live only in memory.
// Session choices are independent. A root closes the tree; a child closes only its own choices.
import type { PermissionManager } from "./permission-manager.js";
import { approvalConversationRoot, dropSessionApprovals } from "./user-approval-store.js";
import { releaseEgressSessions } from "./egress-runtime.js";
import { releaseAgentTerminalObservationSessions } from "../tools/agent-terminal-observation.js";
import { endAgentBrowserObservationSessions } from "../tools/agent-browser-observation.js";
import { endBrowserCodeStandbySessions } from "../main/browser/browser-code-standby.js";
import { endDocumentEngineStandby } from "../main/document-engine-standby.js";

export function endSessionScopedPermissions(sessionId: string, permissionManager: PermissionManager | undefined): void {
  const root = approvalConversationRoot(sessionId);
  endAgentBrowserObservationSessions((held) => held === sessionId
    || (root === sessionId && approvalConversationRoot(held) === root));
  endBrowserCodeStandbySessions((held) => held === sessionId
    || (root === sessionId && approvalConversationRoot(held) === root));
  endDocumentEngineStandby((held) => held === sessionId);
  permissionManager?.endSession(sessionId);
  dropSessionApprovals(sessionId);
  if (root !== sessionId) {
    releaseAgentTerminalObservationSessions((held) => held === sessionId);
    releaseEgressSessions((held) => held === sessionId);
    return;
  }
  releaseAgentTerminalObservationSessions((held) => held === root || approvalConversationRoot(held) === root);
  releaseEgressSessions((held) => held === root || approvalConversationRoot(held) === root);
}
