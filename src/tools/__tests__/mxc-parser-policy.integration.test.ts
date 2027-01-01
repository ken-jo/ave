import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { isWindowsPathAtOrUnder } from "../../shared/windows-paths/containment.js";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, vi, type TestContext } from "vitest";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { requireMxcCapability } from "../../__tests__/support/mxc-capability.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../boot/steps/windows-sandbox-plan.js";
import { configureHostResources } from "../../main/host-resources.js";
import { initializeOsSandbox, resetOsSandbox } from "../../permissions/os-sandbox.js";
import * as mxcWindows from "../../permissions/mxc-windows.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../permissions/mxc-runtime-root.js";
import { __resetActiveSandboxCapabilityForTest, __resetSandboxRequestedAtBootForTest, __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../permissions/sandbox-capability.js";
import * as policyHome from "../../shared/policy-home.js";
import { resolveTrustedPowerShellExecutable } from "../../shared/powershell-executable.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { parsePowerShellAstBeforeCard, PowerShellTool } from "../shell-tools.js";

interface Launch { discovery: Parameters<typeof mxcWindows.rankMxcFilesystem>[2]; rows: string[]; grants: { readwrite: string[]; readonly: string[]; denied: string[] } }
type Contained = { base: string; project: string; launches: () => Launch[] };

async function inContainer(skip: TestContext["skip"], denyRead: (base: string) => string[], body: (contained: Contained) => Promise<void>): Promise<void> {
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-parser-")));
  const project = join(base, "project");
  mkdirSync(project);
  try {
    const started = await requireMxcCapability(skip);
    vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
    establishMxcRuntimeRoot();
    establishMxcSandboxHomesParent();
    await initializeOsSandbox({ allowedDomains: [], denyRead: denyRead(base), windows: { externalConfinement: true } }, async () => false);
    const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: started.windowsBuild });
    setWindowsSandboxSubstrate(substrate, mxcShellCapability());
    setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
    setShellSandboxRequestedAtBoot(true);
    // Boot warms the same trusted installation proof before interactive parser requests.
    expect(resolveTrustedPowerShellExecutable()?.kind).toBe("windows-powershell");
    const rank = vi.spyOn(mxcWindows, "rankMxcFilesystem");
    const launches = (): Launch[] => rank.mock.calls.map((call, index) => {
      const grants = rank.mock.results[index]?.value as Launch["grants"];
      return { discovery: call[2], rows: call[0].rows.map(row => row.path), grants: { readwrite: [...grants.readwrite], readonly: [...grants.readonly], denied: [...grants.denied] } };
    });
    await body({ base, project, launches });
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

const HOME_FLOOR_NAMES = [
  ".agents", ".ave\\commands", ".ave\\hooks", ".bash_profile", ".bashrc", ".cargo", ".config", ".devcontainer", ".envrc", ".git", ".githooks",
  ".gitconfig", ".husky", ".idea", ".mcp.json", ".mise.toml", ".mvn", ".npmrc", ".pre-commit-config.yaml", ".profile", ".tool-versions",
  ".vscode", ".yarn", ".yarnrc.yml", ".zprofile", ".zshrc", "bunfig.toml", "lefthook.yml", "mise.toml",
];

// The parser works in its own HOME, its one grant.
function expectMinimalParserPolicy(launch: Launch): void {
  expect(launch.discovery).toBeUndefined();
  const [home = ""] = launch.grants.readwrite;
  expect(launch.grants.readwrite).toEqual([home]);
  expect(launch.grants.readonly).toEqual([]);
  expect(launch.grants.denied.map(path => path.slice(home.length + 1)).sort()).toEqual([...HOME_FLOOR_NAMES].sort());
  const related = (path: string) => isWindowsPathAtOrUnder(path, home) || isWindowsPathAtOrUnder(home, path);
  expect(launch.rows.filter(path => !related(path))).toEqual([]);
}

async function parseOnce(project: string): Promise<void> {
  expect(await parsePowerShellAstBeforeCard("git status", project, getHostShellExecutionPlan(), "parser-policy")).toBeDefined();
}

describe.runIf(process.platform === "win32")("MXC pre-card parser policy", () => {
  it("gives the parser only its HOME", TIMEOUT, async (testContext) => {
    await inContainer(testContext.skip, () => [], async ({ project, launches }) => {
      await parseOnce(project);
      const all = launches();
      expect(all.length).toBeGreaterThan(0);
      for (const launch of all) expectMinimalParserPolicy(launch);
    });
  });

  it("keeps the parser's policy minimal under user read denies", TIMEOUT, async (testContext) => {
    await inContainer(testContext.skip, base => [join(base, "project", "secret"), join(base, "policy-home"), join(base, "elsewhere")], async ({ project, launches }) => {
      await parseOnce(project);
      for (const launch of launches()) expectMinimalParserPolicy(launch);
    });
  });

  it("gives the parser after consent the project only for a text that may load from it", TIMEOUT, async (testContext) => {
    await inContainer(testContext.skip, () => [], async ({ project, launches }) => {
      const run = async (command: string) => {
        const before = launches().length;
        const context = { cwd: project, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: getHostShellExecutionPlan() };
        const result = await new PowerShellTool().execute({ command, timeoutSeconds: 60 }, context);
        expect(result.isError, result.output).toBe(false);
        return launches()[before] as Launch;
      };
      expectMinimalParserPolicy(await run("Write-Output first"));
      expectMinimalParserPolicy(await run("Write-Output later"));
      expect((await run("# using\nWrite-Output loading")).grants.readwrite).toContain(project);
    });
  });

  it("keeps a user command's full row set", TIMEOUT, async (testContext) => {
    await inContainer(testContext.skip, base => [join(base, "elsewhere")], async ({ base, project, launches }) => {
      mkdirSync(join(base, "elsewhere"));
      const context = { cwd: project, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: getHostShellExecutionPlan() };
      const result = await new PowerShellTool().execute({ command: "Write-Output ok", timeoutSeconds: 60 }, context);
      expect(result.isError, result.output).toBe(false);
      const command = launches().at(-1);
      expect(command?.grants.readwrite).toContain(project);
      expect(command?.rows).toEqual(expect.arrayContaining([join(base, "elsewhere"), `${join(base, "policy-home", ".ssh")}\\`]));
    });
  });
});
