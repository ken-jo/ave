// Files closed for a command in the Windows container: made-up files in a made-up project, no network.
import { existsSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi, type TestContext } from "vitest";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import * as osSandbox from "../../permissions/os-sandbox.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate,
} from "../../permissions/sandbox-capability.js";
import * as policyHome from "../../shared/policy-home.js";
import { PowerShellTool } from "../shell-tools.js";

const MINUTE = 60_000;
const CLOSED = "made-up-closed-content";
const OPEN = "made-up-open-content";
const bases: string[] = [];

/** A project in `parent`, and one container route for the commands that run in it. */
async function projectIn(parent: string, skip: TestContext["skip"]) {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const started = await requireMxcCapability(skip);
  const base = realpathSync.native(mkdtempSync(join(parent, "ave-closed-files-"))), project = join(base, "project");
  bases.push(base);
  mkdirSync(project);
  writeFileSync(join(project, "open.txt"), OPEN);
  vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
  establishMxcRuntimeRoot();
  establishMxcSandboxHomesParent();
  await osSandbox.initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
  const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: started.windowsBuild });
  setWindowsSandboxSubstrate(substrate, mxcShellCapability());
  setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
  setShellSandboxRequestedAtBoot(true);
  const plan = getHostShellExecutionPlan();
  expect(plan.mode).toBe("os-sandbox");
  /** From a script file: a command line that names a closed file is refused before it starts. */
  const run = (script: string) => {
    writeFileSync(join(project, "work.ps1"), script);
    return new PowerShellTool().execute({ command: ".\\work.ps1", timeoutSeconds: 90 },
      { cwd: project, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: plan });
  };
  return { base, project, run };
}

afterEach(async () => {
  vi.restoreAllMocks();
  await osSandbox.resetOsSandbox();
  __resetActiveSandboxCapabilityForTest();
  __resetSandboxRequestedAtBootForTest();
  __resetWindowsSandboxSubstrateForTest();
  for (const base of bases.splice(0)) await cleanupTmpDir(base);
});

const read = (path: string) => `try { [IO.File]::ReadAllText((Join-Path $PWD '${path}')) } catch { 'refused' }`;

describe.runIf(process.platform === "win32")("closed files in the Windows container", () => {
  it("starts a command with up to 1,000 closed files", { timeout: 20 * MINUTE }, async ({ skip }) => {
    const { project, run } = await projectIn(tmpdir(), skip);
    const files = Array.from({ length: 1_000 }, (_, index) => `packages\\part-${index % 100}\\config\\made-up-${index}.txt`);
    for (const file of files) {
      mkdirSync(dirname(join(project, file)), { recursive: true });
      writeFileSync(join(project, file), CLOSED);
    }
    const denies = vi.spyOn(osSandbox, "getUserReadDenies");
    await run(read("open.txt"));
    const lines: string[] = [];
    for (let round = 1; round <= 3; round++) {
      for (const count of [0, 100, 400, 1_000]) {
        denies.mockReturnValue(files.slice(0, count).map(file => join(project, file)));
        const start = performance.now();
        const { output, isError } = await run(`${read("open.txt")}; ${read(files[Math.max(count, 1) - 1] ?? "")}`);
        lines.push(`round ${round}, ${count} closed files: ${Math.round(performance.now() - start)} ms${isError ? `, failed: ${output.slice(0, 200)}` : ""}`);
        expect.soft(output).toContain(OPEN);
        if (count === 0) expect.soft(output).toContain(CLOSED);
        else expect.soft(output).not.toContain(CLOSED);
      }
    }
    console.log(lines.join("\n"));
  });

  // The temporary folder is a write folder of every command, so only a project beside it shows what an ordinary project allows.
  it("keeps the name of the project folder", { timeout: 5 * MINUTE }, async ({ skip }) => {
    const { base, project, run } = await projectIn(dirname(resolve(".")), skip);
    mkdirSync(join(project, "sub"));
    // A process keeps its own working directory in place, whatever the isolation allows. The code tells that (80070020) from no access (80070005).
    const rename = (from: string, to: string) => `try { [IO.Directory]::Move('${from}', '${to}'); 'renamed it' } catch { $e = $_.Exception.GetBaseException(); `
      + "'refused: {0} {1:X8}' -f $e.GetType().Name, $e.HResult }";
    const { output } = await run([read("open.txt"), "Set-Location $env:SystemRoot", "[Environment]::CurrentDirectory = $env:SystemRoot",
      rename(join(project, "sub"), join(project, "sub2")), rename(project, join(base, "renamed"))].join("\n"));
    console.log(output);
    expect(output).toContain(OPEN);
    expect(existsSync(join(project, "sub2")), "an open folder inside the project can be renamed the same way").toBe(true);
    expect(existsSync(project)).toBe(true);
    expect(existsSync(join(base, "renamed"))).toBe(false);
  });
});
