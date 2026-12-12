import { existsSync, mkdtempSync, readdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { configureHostResources } from "../../main/host-resources.js";
import { buildHostShellExecutionPermitBinding, mintHostShellExecutionPermit, recordHostShellPolicyAuthorization } from "../../permissions/host-shell-execution-permit.js";
import { POWERSHELL_PROVIDER_VARIABLE_REASON } from "../../permissions/rules/powershell-exfiltration.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, getHostShellExecutionPlan,
  setShellSandboxRequestedAtBoot } from "../../permissions/sandbox-capability.js";
import * as powerShellExecutable from "../../shared/powershell-executable.js";
import { PowerShellTool } from "../shell-tools.js";

describe.runIf(process.platform === "win32")("provider-qualified PowerShell variables after consent", () => {
  let directory: string | undefined;
  afterEach(async () => {
    vi.restoreAllMocks();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    if (directory !== undefined) await cleanupTmpDir(directory);
  });

  const variable = (target: string) => ["$", "{", target.replaceAll("\\", "/"), "}"].join("");
  it.each(([
    ["an absolute drive path write", (target: string) => `${variable(target)} = 'a'`],
    ["an alias rebinding", () => "$" + "{alias:Get-Content} = 'Remove-Item'; Get-Content .git/config"],
    ["an absolute drive path read", (target: string) => `$x = ${variable(target)}`],
    ["an env drive remap", () => "Remove-PSDrive env; $" + "{env:x} = 'a'"],
  ] as const).flatMap(([label, form]) => [[label, form, true], [label, form, false]] as const))("refuses %s on an approved host plan without running it (trusted installation: %s)", async (_label, form, trusted) => {
      if (!trusted) vi.spyOn(powerShellExecutable, "resolveTrustedPowerShellExecutable").mockReturnValue(null);
      configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
      directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-provider-variable-")));
      const target = join(directory, "x");
      const command = form(target);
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
      expect(existsSync(target)).toBe(false);
      expect(readdirSync(directory)).toEqual([]);
    });
});
