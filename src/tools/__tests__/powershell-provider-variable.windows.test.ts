import { mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { buildHostShellExecutionPermitBinding, mintHostShellExecutionPermit, recordHostShellPolicyAuthorization } from "../../permissions/host-shell-execution-permit.js";
import { POWERSHELL_PROVIDER_VARIABLE_REASON } from "../../permissions/rules/powershell-exfiltration.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, getHostShellExecutionPlan,
  setShellSandboxRequestedAtBoot } from "../../permissions/sandbox-capability.js";
import { PowerShellTool } from "../shell-tools.js";

describe.runIf(process.platform === "win32")("provider-qualified PowerShell variables after consent", () => {
  let directory: string | undefined;
  afterEach(async () => {
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    if (directory !== undefined) await cleanupTmpDir(directory);
  });

  it.each(["$" + "{C:x} = 'a'", "$" + "{alias:Get-Content} = 'Remove-Item'; Get-Content .git/config", "$x = $" + "{C:x}", "Remove-PSDrive env; $" + "{env:x} = 'a'"])(
    "refuses %s on an approved host plan without running it", async (command) => {
      configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
      directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-provider-variable-")));
      __resetActiveSandboxCapabilityForTest();
      setShellSandboxRequestedAtBoot(false);
      const plan = getHostShellExecutionPlan();
      expect(plan.mode).toBe("plain");
      const input = { command, timeoutSeconds: 30 };
      const binding = buildHostShellExecutionPermitBinding({
        plan, toolName: "powershell", toolUseId: "provider-variable", rawInput: input, executionCwd: directory, extraAllowedDirectories: [],
      });
      if (binding === undefined) throw new Error("no permit binding for the host plan");
      recordHostShellPolicyAuthorization(binding, undefined);
      const permit = mintHostShellExecutionPermit({ plan, binding, answer: undefined });
      expect(permit).toBeDefined();
      const result = await new PowerShellTool().execute(input, { cwd: directory, extraAllowedDirectories: [], metadata: { toolUseId: "provider-variable" },
        hostShellExecutionPlan: plan, hostShellExecutionPermit: permit });
      expect(result.isError).toBe(true);
      expect(result.output).toContain(POWERSHELL_PROVIDER_VARIABLE_REASON);
      expect(readdirSync(directory)).toEqual([]);
    });
});
