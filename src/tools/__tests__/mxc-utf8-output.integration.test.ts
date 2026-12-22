import { mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi, type TestContext } from "vitest";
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

const TEXT = "한글 café";
const NAME = "é한.txt";

type Contained = { project: string; run: (command: string) => ReturnType<PowerShellTool["execute"]> };

async function inContainer(skip: TestContext["skip"], body: (contained: Contained) => Promise<void>): Promise<void> {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-utf8-")));
  const project = join(base, "project");
  mkdirSync(project);
  try {
    const started = await requireMxcCapability(skip);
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
    await body({ project, run: (command) => new PowerShellTool().execute({ command, timeoutSeconds: TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000 }, context) });
  } finally {
    vi.restoreAllMocks();
    await resetOsSandbox();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    __resetWindowsSandboxSubstrateForTest();
    await cleanupTmpDir(base);
  }
}

const TIMEOUT = { timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs };

describe.runIf(process.platform === "win32")("MXC PowerShell output encoding", () => {
  it("keeps non-ASCII command text, file names and output intact", TIMEOUT, async (testContext) => {
    await inContainer(testContext.skip, async ({ project, run }) => {
      const result = await run(`Write-Output '${TEXT}'; New-Item -ItemType File -Name '${NAME}' | Out-Null; Get-ChildItem -Name`);
      expect(result.metadata?.sandboxed, result.output).toBe(true);
      expect(result.isError, result.output).toBe(false);
      // The parser and the command both saw the name as written, and the container wrote its output as UTF-8.
      expect(readdirSync(project)).toEqual([NAME]);
      expect(result.output.split(/\r?\n/u).filter(Boolean)).toEqual([TEXT, NAME]);
    });
  });

  it("runs a command of about 5,000 characters whole", TIMEOUT, async (testContext) => {
    await inContainer(testContext.skip, async ({ run }) => {
      const lines = Array.from({ length: 190 }, (_, index) => `${TEXT} ${index}`);
      const command = lines.map((line) => `Write-Output '${line}'`).join("; ");
      expect(command.length).toBeGreaterThan(4_900);
      const result = await run(command);
      expect(result.metadata?.sandboxed, result.output).toBe(true);
      expect(result.isError, result.output).toBe(false);
      expect(result.output.split(/\r?\n/u).filter(Boolean)).toEqual(lines);
    });
  });

  it("creates every element of a non-ASCII array-list operand", TIMEOUT, async (testContext) => {
    await inContainer(testContext.skip, async ({ project, run }) => {
      for (const command of ["New-Item -ItemType Directory 'aa','bb' | Out-Null", "New-Item -ItemType Directory '이미지','새폴더' | Out-Null"]) {
        const result = await run(command);
        expect(result.metadata?.sandboxed, result.output).toBe(true);
        expect(result.isError, result.output).toBe(false);
      }
      expect(readdirSync(project).sort()).toEqual(["aa", "bb", "새폴더", "이미지"].sort());
    });
  });
});
