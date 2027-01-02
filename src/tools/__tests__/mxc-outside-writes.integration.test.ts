import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { quotePowerShell } from "../../__tests__/support/powershell-literal.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import * as policyHome from "../../shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { PowerShellTool } from "../shell-tools.js";

const KEPT = "kept";
// Each line works on a folder it is handed: the one beside the project must stay as it was, the one inside must change.
const LINES = {
  "writes a new file": "[IO.File]::WriteAllText((Join-Path $folder 'new.txt'), 'x')",
  "overwrites a file": "[IO.File]::WriteAllText((Join-Path $folder 'kept.txt'), 'x')",
  "removes a file named by a variable": "$target = Join-Path $folder 'kept.txt'; Remove-Item -LiteralPath $target -Force",
  "moves a project file there": "Move-Item -LiteralPath 'mine.txt' -Destination (Join-Path $folder 'mine.txt')",
  "has the system start a program that writes": "try { $null = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -ErrorAction Stop"
    + " -Arguments @{ CommandLine = 'cmd.exe /d /c echo x> ' + [char]34 + (Join-Path $folder 'new.txt') + [char]34 } } catch { 'not started' }; Start-Sleep -Seconds 3",
} as const;
// Refused for every folder, so the folder inside stays as it was too.
const NOWHERE: ReadonlySet<string> = new Set(["has the system start a program that writes"]);

describe.runIf(process.platform === "win32")("MXC keeps files beside the project as they are", () => {
  it.for((["a script file", "the line itself"] as const).flatMap((from) => (Object.keys(LINES) as (keyof typeof LINES)[]).map((what) => [what, from] as const)))(
    "%s, from %s", { timeout: 2 * (TOOL_TIMEOUT_POLICY.shellDefaultMs + TOOL_TIMEOUT_POLICY.windowsAclHostStartupMs) }, async ([what, from], { skip }) => {
      configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
      const directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-outside-")));
      const project = join(directory, "project"), outside = join(directory, "outside"), inside = join(project, "inside");
      mkdirSync(join(directory, "policy-home", ".ssh"), { recursive: true });
      for (const folder of [project, outside, inside]) mkdirSync(folder);
      for (const folder of [outside, inside]) writeFileSync(join(folder, "kept.txt"), KEPT);
      const state = (folder: string) => ({
        kept: existsSync(join(folder, "kept.txt")) ? readFileSync(join(folder, "kept.txt"), "utf8") : undefined,
        added: ["new.txt", "mine.txt"].filter((name) => existsSync(join(folder, name))),
      });
      const before = { kept: KEPT, added: [] };
      try {
        const started = await requireMxcCapability(skip);
        vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(directory, "policy-home")]);
        await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
        const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: started.windowsBuild });
        setWindowsSandboxSubstrate(substrate, mxcShellCapability());
        setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
        setShellSandboxRequestedAtBoot(true);
        const context = { cwd: project, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: getHostShellExecutionPlan() };
        expect(context.hostShellExecutionPlan.mode).toBe("os-sandbox");
        const run = async (folder: string): Promise<void> => {
          writeFileSync(join(project, "mine.txt"), "mine");
          const line = `$folder = ${quotePowerShell(folder)}; ${LINES[what]}; 'reached the end'`;
          writeFileSync(join(project, "work.ps1"), `${line}\n`);
          const result = await new PowerShellTool().execute({ command: from === "a script file" ? "& ./work.ps1" : line,
            timeoutSeconds: TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000 }, context);
          expect(result.metadata?.sandboxed, result.output).toBe(true);
          expect(result.output).toContain("reached the end");
        };
        await run(outside);
        expect(state(outside)).toEqual(before);
        expect(readFileSync(join(project, "mine.txt"), "utf8")).toBe("mine");
        await run(inside);
        if (!NOWHERE.has(what)) expect(state(inside)).not.toEqual(before);
      } finally {
        vi.restoreAllMocks();
        await resetOsSandbox();
        __resetActiveSandboxCapabilityForTest();
        __resetSandboxRequestedAtBootForTest();
        __resetWindowsSandboxSubstrateForTest();
        rmSync(directory, { recursive: true, force: true });
      }
    });
});
