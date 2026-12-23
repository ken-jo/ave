import type { AppServices } from "../boot/types.js";
import { runWithSkillMemoryOwnerInput } from "../memory/skill-memory-service.js";
import { readAllStdin, runExecTurn, waitForExecRelease } from "./exec-mode.js";
import { isAuthorizedWorkspaceProjectRoot } from "./project-root-authorization.js";

/** Runs one `--exec` / `--set-secret` request on a booted service graph, the same way in every host. */
export function runCoreExec(
  services: AppServices,
  request: Parameters<typeof runExecTurn>[1],
  waitForRelease: () => Promise<void> = waitForExecRelease,
): Promise<number> {
  return runExecTurn({
    conversationLoop: services.conversationLoop,
    runWithSkillMemoryOwnerInput,
    permissionManager: services.conversationLoop.permissionManager,
    approvalGate: services.approvalGate,
    settingsService: services.settingsService,
    stdout: process.stdout,
    stderr: process.stderr,
    readStdin: readAllStdin,
    isAuthorizedProjectRoot: isAuthorizedWorkspaceProjectRoot,
    waitForRelease,
    flushTelemetry: services.flushTracing,
  }, request);
}
