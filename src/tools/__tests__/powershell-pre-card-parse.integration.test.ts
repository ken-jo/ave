import { mkdirSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import { _setPreCardParseBudgetForTest, findPowerShellAstPathViolation, parsePowerShellAstBeforeCard } from "../shell-tools.js";

const TIMEOUT = { timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs };

describe.runIf(process.platform === "win32")("host-plan PowerShell parse before the card", () => {
  // These rows check what a completed parse sees; a cold container start may outlast the product budget.
  beforeEach(() => _setPreCardParseBudgetForTest(TIMEOUT.timeout));
  afterEach(() => _setPreCardParseBudgetForTest());
  it("parses in the container from an empty directory of its own", TIMEOUT, async (testContext) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-pre-card-")));
    const project = join(base, "project");
    mkdirSync(project);
    try {
      const started = await requireMxcCapability(testContext.skip);
      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
      establishMxcRuntimeRoot();
      establishMxcSandboxHomesParent();
      await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
      const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: started.windowsBuild });
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
      setShellSandboxRequestedAtBoot(true);
      const plan = getHostShellExecutionPlan("host");
      expect(plan.mode).toBe("plain");
      const before = new Set(readdirSync(tmpdir()));
      const command = String.raw`Remove-Item -Path '..\outside' -Recurse`;
      const parsed = await parsePowerShellAstBeforeCard(command, project, plan, "pre-card");
      expect(parsed?.command).toBe(command);
      expect(parsed?.ast.commands[0]?.arguments.map((argument) => argument.text)).toEqual(["Remove-Item", "-Path", String.raw`'..\outside'`, "-Recurse"]);
      if (parsed === undefined) throw new Error("the contained parse returned nothing");
      expect(findPowerShellAstPathViolation(parsed.ast, project, project, [], false, command)).not.toBeNull();
      expect(readdirSync(tmpdir()).filter((name) => name.startsWith("ave-ps-parse-") && !before.has(name))).toEqual([]);
    } finally {
      vi.restoreAllMocks();
      await resetOsSandbox();
      __resetActiveSandboxCapabilityForTest();
      __resetSandboxRequestedAtBootForTest();
      __resetWindowsSandboxSubstrateForTest();
      await cleanupTmpDir(base);
    }
  });

  it("finds a variable path operand before the card on the container plan and admits the pipe and literal forms", TIMEOUT, async (testContext) => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-pre-card-")));
    const project = join(base, "project");
    mkdirSync(project);
    try {
      const started = await requireMxcCapability(testContext.skip);
      vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
      establishMxcRuntimeRoot();
      establishMxcSandboxHomesParent();
      await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
      const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: started.windowsBuild });
      setWindowsSandboxSubstrate(substrate, mxcShellCapability());
      setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
      setShellSandboxRequestedAtBoot(true);
      const plan = getHostShellExecutionPlan("default");
      expect(plan).toMatchObject({ platform: "win32", substrate: "mxc" });
      const verdicts: Record<string, string | null> = {};
      for (const command of CONTAINER_ROWS) {
        const parsed = await parsePowerShellAstBeforeCard(command, project, plan, "pre-card");
        if (parsed === undefined) throw new Error("the contained parse returned nothing");
        const violation = findPowerShellAstPathViolation(parsed.ast, project, project, [], false, command);
        verdicts[command] = violation === null ? null : `${violation.kind}: ${violation.reason}`;
      }
      expect(verdicts).toEqual({
        [CONTAINER_ROWS[0]]: "dynamic-path: PowerShell command blocked: dynamic path argument is not allowed: $n",
        [CONTAINER_ROWS[1]]: "dynamic-path: PowerShell command blocked: dynamic path argument is not allowed: $n",
        [CONTAINER_ROWS[2]]: null,
        [CONTAINER_ROWS[3]]: null,
      });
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

const CONTAINER_ROWS = [
  "$n = Get-ChildItem -Name -Filter *.csv | Select-Object -First 1; Get-Content $n",
  "$n = 's.csv'; Set-Content $n 'x'",
  "Get-ChildItem -Filter *.csv | Select-Object -First 1 | Get-Content",
  "Get-Content 's.csv'",
] as const;
