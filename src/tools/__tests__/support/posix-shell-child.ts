import { spawn } from "node:child_process";
import type { LinuxContainerShellExit } from "../../../sandbox/linux-container-shell.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetContainerShellSubstrateForTest, __resetSandboxRequestedAtBootForTest,
  getHostShellExecutionPlan, posixContainerOnlyCapability, setActiveSandboxCapability,
  setContainerShellSubstrate, setShellSandboxRequestedAtBoot,
} from "../../../permissions/sandbox-capability.js";
import { onTestFinished, vi } from "vitest";
import { prepareMxcPosixShellLaunch } from "../../mxc-posix-shell-launch.js";

// Exercise real child output and close events behind the container transport's completion contract.
export function mockPosixShellChild(onChildClose?: (code: number | null, signal: NodeJS.Signals | null) => void) {
  const platform = process.platform;
  if (platform !== "linux" && platform !== "darwin") throw new Error("Expected a POSIX shell host");
  setActiveSandboxCapability(posixContainerOnlyCapability(platform));
  setShellSandboxRequestedAtBoot(true);
  setContainerShellSubstrate(platform, { state: "available" });
  const prepare = vi.mocked(prepareMxcPosixShellLaunch);
  onTestFinished(() => {
    prepare.mockReset();
    __resetActiveSandboxCapabilityForTest();
    __resetContainerShellSubstrateForTest();
    __resetSandboxRequestedAtBootForTest();
  });
  prepare.mockImplementationOnce(async (input, lifecycle) => ({
    narrowedWriteRoots: [],
    unheldRules: [],
    carvedReadLimitedAt: undefined,
    heldFolders: undefined,
    fromWaiting: false, waits: undefined, proxyPort: 1,
    holdsHostGit: false,
    retryStop: async () => false,
    checkBackend: () => {},
    spendsPermitAtGrant: false,
    start(_label, _authorize, authorizeEnvironmentRelease) {
      if (!authorizeEnvironmentRelease()) throw new Error("Fixture shell plan was revoked");
      const child = spawn("/bin/bash", ["-c", input.commandLine], {
        cwd: input.cwd, env: input.env, stdio: ["ignore", "pipe", "pipe"], signal: lifecycle.signal,
      });
      const completion = new Promise<LinuxContainerShellExit>((resolve, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => {
          onChildClose?.(code, signal);
          resolve({
            code: code ?? -1, timedOut: false, cancelled: false, rejected: false, cleanupUnverified: false,
            runFailed: false, environmentFailed: false,
          });
        });
      });
      lifecycle.jobStarted(completion);
      return { child, completion, readiness: Promise.resolve(true) };
    },
  }));
  return getHostShellExecutionPlan();
}
