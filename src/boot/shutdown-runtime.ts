import { beginToolInvocationShutdown, drainToolInvocationsForExit, pendingToolInvocationCount, sealToolInvocations, unsettledTerminalTools } from "../tools/invocation-ledger.js";
import { stopSubscriptionRuntimes } from "../main/subscription-runtime-service.js";
import { stopHostDocumentEngineSessions } from "../observation/document-engine-host.js";
import { backgroundShellManager } from "../tools/shell-tools.js";
import { interruptRunningTurnsForExit } from "../engine/turn/turn-journal.js";
import { saveFinishedCheckpointSteps } from "../memory/code-checkpoints.js";

export const shutdownRuntime = {
  backgroundShellManager,
  beginToolInvocationShutdown,
  drainToolInvocationsForExit,
  pendingToolInvocationCount,
  sealToolInvocations,
  unsettledTerminalTools,
  interruptRunningTurnsForExit,
  saveFinishedCheckpointSteps,
  stopHostDocumentEngineSessions,
  stopSubscriptionRuntimes,
};
