import { createWriteStream, fstatSync } from "node:fs";
import type { AppServices } from "../boot/types.js";
import { runWithSkillMemoryOwnerInput } from "../memory/skill-memory-service.js";
import { readAllStdin, runExecTurn, waitForExecRelease } from "./exec-mode.js";
import { isAuthorizedWorkspaceProjectRoot } from "./project-root-authorization.js";

/**
 * Events for a regular file, written in order off the main thread. Node writes a file `process.stdout` synchronously, and each of
 * the several short events around a tool call can hold the turn for milliseconds. Undefined when `fd` is a pipe, a terminal or not
 * open (a desktop process without a console).
 */
export function openFileOutput(fd: number): { stream: NodeJS.WritableStream; finish: () => Promise<void> } | undefined {
  try { if (!fstatSync(fd).isFile()) return undefined; }
  catch { return undefined; }
  const stream = createWriteStream("", { fd, autoClose: false });
  return {
    stream,
    finish: () => new Promise((resolve, reject) => {
      stream.end((error?: Error | null) => { if (error) reject(error); else resolve(); });
    }),
  };
}

/** Runs one `--exec` / `--set-secret` request on a booted service graph, the same way in every host. */
export async function runCoreExec(
  services: AppServices,
  request: Parameters<typeof runExecTurn>[1],
  waitForRelease: () => Promise<void> = waitForExecRelease,
): Promise<number> {
  const file = openFileOutput(process.stdout.fd);
  const code = await runExecTurn({
    conversationLoop: services.conversationLoop,
    runWithSkillMemoryOwnerInput,
    permissionManager: services.conversationLoop.permissionManager,
    approvalGate: services.approvalGate,
    settingsService: services.settingsService,
    stdout: file?.stream ?? process.stdout,
    stderr: process.stderr,
    readStdin: readAllStdin,
    isAuthorizedProjectRoot: isAuthorizedWorkspaceProjectRoot,
    waitForRelease,
    flushTelemetry: services.flushTracing,
  }, request);
  // The process may exit as soon as this returns.
  await file?.finish();
  return code;
}
