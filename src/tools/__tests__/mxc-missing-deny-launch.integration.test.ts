import { existsSync, mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { MxcContainerRequest, MxcShellRequestInput } from "../../permissions/mxc-windows.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import * as policyHome from "../../shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { PowerShellTool } from "../shell-tools.js";

const launches = vi.hoisted(() => [] as Array<{ request: MxcContainerRequest; present: (path: string) => boolean }>);
vi.mock("../../permissions/mxc-windows.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../permissions/mxc-windows.js")>();
  const { existsSync: present } = await import("node:fs");
  const seen = new Map<string, boolean>();
  return { ...original, buildMxcShellRequest: (input: MxcShellRequestInput) => {
    const request = original.buildMxcShellRequest(input);
    const home = request.filesystem.readwritePaths.find(path => /ave-sandbox-home-/u.test(path));
    // What existed when the request left the host.
    for (const name of HOME_DENY_NAMES) if (home !== undefined) seen.set(`${home}\\${name}`, present(`${home}\\${name}`));
    launches.push({ request, present: path => seen.get(path) === true });
    return request;
  } };
});
const HOME_DENY_NAMES = [".vscode", ".git", ".agents", ".bashrc", ".gitconfig", ".config\\git", ".ave\\hooks", ".ave\\commands"];

describe.runIf(process.platform === "win32")("MXC PowerShell in a fresh project", () => {
  // Every control name the policy denies is missing from the project and from the invocation's own private HOME.
  it("starts a contained command whose policy denies missing names", {
    timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs,
  }, async (testContext) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-missing-deny-")));
    const project = join(base, "project");
    mkdirSync(project);
    try {
      const started = await requireMxcCapability(testContext.skip);
      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
      establishMxcRuntimeRoot();
      establishMxcSandboxHomesParent();
      await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
      const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false,
        mxc: { state: "available" }, windowsBuild: started.windowsBuild });
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
      setShellSandboxRequestedAtBoot(true);
      const context = { cwd: project, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: getHostShellExecutionPlan() };
      expect(context.hostShellExecutionPlan.mode).toBe("os-sandbox");
      const result = await new PowerShellTool().execute({ command: "Write-Output ready", timeoutSeconds: TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000 }, context);
      expect(result.metadata?.sandboxed, result.output).toBe(true);
      expect(result.isError, result.output).toBe(false);
      expect(result.output.trim()).toBe("ready");
      const launch = launches.findLast(({ request }) => request.filesystem.readwritePaths.some(path => path.startsWith(project)));
      const home = launch?.request.filesystem.readwritePaths.find(path => /ave-sandbox-home-/u.test(path));
      expect(home).toBeDefined();
      const { deniedPaths, readonlyPaths, readwritePaths } = launch?.request.filesystem ?? { deniedPaths: [], readonlyPaths: [], readwritePaths: [] };
      for (const name of HOME_DENY_NAMES) {
        const target = `${home}\\${name}`;
        // Each deny names a missing path inside the HOME: nothing is created for it, and nothing re-opens it for writing.
        expect(launch?.present(target), target).toBe(false);
        expect([...deniedPaths, ...readonlyPaths].some(path => target === path || target.startsWith(`${path}\\`)), target).toBe(true);
        expect(readwritePaths).not.toContain(target);
      }
      expect(existsSync(join(project, ".vscode"))).toBe(false);
      // The HOME belonged to this invocation alone.
      await vi.waitFor(() => expect(existsSync(home ?? "")).toBe(false), { timeout: 10_000 });
    } finally {
      vi.restoreAllMocks();
      await resetOsSandbox();
      __resetActiveSandboxCapabilityForTest();
      __resetSandboxRequestedAtBootForTest();
      __resetWindowsSandboxSubstrateForTest();
      await cleanupTmpDir(base);
    }
  });
});
