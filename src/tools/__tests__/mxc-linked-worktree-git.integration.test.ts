import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { initializeAsrtSandbox, resetAsrtSandbox } from "../../permissions/asrt-sandbox.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import * as policyHome from "../../shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { PowerShellTool } from "../shell-tools.js";

// Rule realhome-linked-gitdir at run level: git reads a linked worktree inside the container, and the common dir stays unwritable.
describe.runIf(process.platform === "win32")("MXC PowerShell in a linked git worktree", () => {
  it("runs git log in the worktree and cannot write into the common dir", {
    timeout: 2 * TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs,
  }, async (testContext) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-linked-git-")));
    const main = join(base, "main");
    const worktree = join(base, "linked");
    mkdirSync(main);
    writeFileSync(join(base, "empty.gitconfig"), "");
    const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
      GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "empty.gitconfig") };
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", ...args], { cwd: main, stdio: "ignore", env });
    git("init", "-q");
    git("commit", "-q", "--allow-empty", "-m", "linked-worktree-fixture");
    git("worktree", "add", "-q", "--detach", worktree, "HEAD");
    try {
      const started = await requireMxcCapability(testContext.skip);
      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
      establishMxcRuntimeRoot();
      establishMxcSandboxHomesParent();
      await initializeAsrtSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
      const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false,
        mxc: { state: "available" }, windowsBuild: started.windowsBuild });
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
      setShellSandboxRequestedAtBoot(true);
      const context = { cwd: worktree, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: getHostShellExecutionPlan() };
      expect(context.hostShellExecutionPlan.mode).toBe("asrt");
      const timeoutSeconds = TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000;
      const log = await new PowerShellTool().execute({ command: "git log -1 --format=%s", timeoutSeconds }, context);
      expect(log.metadata?.sandboxed, log.output).toBe(true);
      expect(log.isError, log.output).toBe(false);
      expect(log.output).toContain("linked-worktree-fixture");
      // A ref write lands in the common dir, which the container holds read-only.
      const write = await new PowerShellTool().execute({ command: "git update-ref refs/heads/ave-container-probe HEAD", timeoutSeconds }, context);
      expect(write.metadata?.sandboxed, write.output).toBe(true);
      expect(write.isError, write.output).toBe(true);
      // git itself ran and was refused the lock file, so a launch failure cannot pass this leg.
      expect(write.output).toMatch(/cannot lock ref 'refs\/heads\/ave-container-probe': Unable to create '[^']*ave-container-probe\.lock': Permission denied/u);
      expect(existsSync(join(main, ".git", "refs", "heads", "ave-container-probe"))).toBe(false);
    } finally {
      vi.restoreAllMocks();
      await resetAsrtSandbox();
      __resetActiveSandboxCapabilityForTest();
      __resetSandboxRequestedAtBootForTest();
      __resetWindowsSandboxSubstrateForTest();
      await cleanupTmpDir(base);
    }
  });
});
