import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { build } from "esbuild";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { windowsPeImageDigest } from "../../../scripts/lib/windows-path-kind-image-digest.mjs";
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
import * as policyPipe from "../../permissions/mxc-policy-pipe.js";
import * as cwdIdentity from "../../permissions/shell-working-directory-identity.js";
import { stopWindowsRuntimePathFacts, withWindowsRuntimePathFacts } from "../../shared/windows-boot-path-facts.js";
import { pinWindowsPaths } from "../../shared/windows-path-facts.js";
import { _setPreCardParseBudgetForTest, findPowerShellAstPathViolation, parsePowerShellAstBeforeCard } from "../shell-tools.js";

// A build ships the warm path-facts worker beside its main bundle; these rows build it from source into their own directory.
const workerHome = vi.hoisted(() => ({ dir: undefined as string | undefined }));
vi.mock("../../main/runtime-paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../main/runtime-paths.js")>();
  return { ...actual, getRuntimePaths: () => ({ ...actual.getRuntimePaths(), ...(workerHome.dir === undefined ? {} : { mainDir: workerHome.dir }) }) };
});

// Every helper process a warm session starts, and every one-shot helper run, across the whole file.
const helperUse = vi.hoisted(() => ({ sessions: [] as unknown[], oneShots: 0 }));
vi.mock("../../shared/windows-boot-path-facts-job.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../shared/windows-boot-path-facts-job.js")>();
  return { ...actual, startWindowsBootPathFactsProcess: (...args: Parameters<typeof actual.startWindowsBootPathFactsProcess>) => {
    const started = actual.startWindowsBootPathFactsProcess(...args);
    if (started !== undefined) helperUse.sessions.push(started);
    return started;
  } };
});
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFileSync = ((file: string, ...rest: unknown[]) => {
    if (/ave-path-kind\.exe$/iu.test(file)) helperUse.oneShots += 1;
    return (actual.execFileSync as (file: string, ...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.execFileSync;
  return { ...actual, execFileSync, default: { ...actual, execFileSync } };
});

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

// Ends this checkout's warm path-facts helpers from outside, as a crash would. The helper is started under an
// intermediate parent, so it is found by its own image path and session flag, not by parent id.
function killSessionHelpers(helper: string): number {
  const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const image = helper.slice(2).replaceAll("'", "''");
  const script = `Get-CimInstance Win32_Process -Filter "Name='ave-path-kind.exe'" | Where-Object { $_.CommandLine.Contains('${image}') -and $_.CommandLine.EndsWith('--boot-path-facts') } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force; $_ } | Measure-Object | ForEach-Object Count`;
  const result = spawnSync(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], { windowsHide: true, encoding: "utf8" });
  if (result.status !== 0) throw new Error(`could not end the session helpers: ${result.stderr}`);
  return Number(result.stdout.trim());
}

describe.runIf(process.platform === "win32")("host-plan PowerShell parse with a warm path-facts session", () => {
  const helper = resolve("resources", "windows-path-kind", process.arch, "ave-path-kind.exe");
  let base: string;
  const enable = async () => {
    workerHome.dir = join(base, "main");
    await build({
      entryPoints: ["src/main/windows-boot-path-facts-worker-main.ts"],
      outfile: join(workerHome.dir, "windows-boot-path-facts-worker.js"), bundle: true, platform: "node", format: "esm", external: ["koffi"],
      banner: { js: `import { createRequire as loadNative } from "node:module"; const require = loadNative(${JSON.stringify(join(process.cwd(), "package.json"))});` },
      logLevel: "error",
    });
    // A build compiles in the helper's image digest; that pin is what turns the warm session on.
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(readFileSync(helper)));
  };
  const containerPlan = async (skip: Parameters<typeof requireMxcCapability>[0]) => {
    const started = await requireMxcCapability(skip);
    vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
    establishMxcRuntimeRoot();
    establishMxcSandboxHomesParent();
    await initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
    const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: started.windowsBuild });
    setWindowsSandboxSubstrate(substrate, mxcShellCapability());
    setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
    setShellSandboxRequestedAtBoot(true);
    return getHostShellExecutionPlan("default");
  };
  const parseAll = async (project: string, plan: ReturnType<typeof getHostShellExecutionPlan>) => {
    const parsed: unknown[] = [];
    for (const command of CONTAINER_ROWS) parsed.push((await parsePowerShellAstBeforeCard(command, project, plan, "pre-card"))?.ast ?? null);
    return parsed;
  };
  beforeEach(() => {
    _setPreCardParseBudgetForTest(TIMEOUT.timeout);
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    base = realpathSync(mkdtempSync(join(tmpdir(), "ave-pre-card-warm-")));
  });
  afterEach(async () => {
    _setPreCardParseBudgetForTest();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    workerHome.dir = undefined;
    await resetOsSandbox();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    __resetWindowsSandboxSubstrateForTest();
    await cleanupTmpDir(base);
  });
  afterAll(() => stopWindowsRuntimePathFacts(AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsAclRequestMs)));

  it("parses exactly as without the session, with the session answering the seal pins", TIMEOUT, async (testContext) => {
    const project = join(base, "project");
    mkdirSync(project);
    const plan = await containerPlan(testContext.skip);
    // Every working-directory check the parse makes, warm or cold.
    const directoryChecks = vi.spyOn(cwdIdentity, "matchesShellWorkingDirectoryIdentity");
    const coldFrom = helperUse.oneShots;
    const cold = await parseAll(project, plan);
    const coldRuns = helperUse.oneShots - coldFrom;
    const coldChecks = directoryChecks.mock.calls.length;
    expect(cold.every(ast => ast !== null)).toBe(true);
    expect(coldRuns).toBeGreaterThan(0);
    expect(coldChecks).toBeGreaterThan(0);
    const sessionsFrom = helperUse.sessions.length;
    await enable();
    const warmFrom = helperUse.oneShots;
    expect(await parseAll(project, plan)).toEqual(cold);
    expect(directoryChecks.mock.calls.length - coldChecks).toBe(coldChecks);
    // Seal, dispatch and working-directory checks all ran in the session: no one-shot helper run is left.
    expect(helperUse.oneShots - warmFrom).toBe(0);
    // One session helper serves all four parses.
    expect(helperUse.sessions.length - sessionsFrom).toBe(1);
  });

  it("parses exactly as without the session when its helper dies in the middle of a parse", TIMEOUT, async (testContext) => {
    const project = join(base, "project");
    mkdirSync(project);
    const plan = await containerPlan(testContext.skip);
    const cold = await parseAll(project, plan);
    await enable();
    let killed = 0;
    const openPipe = policyPipe.openMxcPolicyPipe;
    // After the seal build and its dispatch check, before the verifies at each policy release: end every session helper.
    vi.spyOn(policyPipe, "openMxcPolicyPipe").mockImplementation((...args) => {
      killed += killSessionHelpers(helper);
      return openPipe(...args);
    });
    expect(await parseAll(project, plan)).toEqual(cold);
    expect(killed).toBeGreaterThanOrEqual(CONTAINER_ROWS.length);
    expect(helperUse.sessions.length).toBeGreaterThan(0);
  });

  it("parses exactly as without the session when its helper dies before a working-directory check", TIMEOUT, async (testContext) => {
    const project = join(base, "project");
    mkdirSync(project);
    const plan = await containerPlan(testContext.skip);
    const cold = await parseAll(project, plan);
    await enable();
    let killed = 0;
    const matches = cwdIdentity.matchesShellWorkingDirectoryIdentity;
    vi.spyOn(cwdIdentity, "matchesShellWorkingDirectoryIdentity").mockImplementation((...args) => {
      killed += killSessionHelpers(helper);
      return matches(...args);
    });
    expect(await parseAll(project, plan)).toEqual(cold);
    expect(killed).toBeGreaterThanOrEqual(CONTAINER_ROWS.length);
  });

  it("observes a directory replaced between two checks in one warm session", async () => {
    await enable();
    const directory = join(base, "current");
    mkdirSync(directory);
    const oneShotsFrom = helperUse.oneShots;
    const first = withWindowsRuntimePathFacts(() => pinWindowsPaths([directory])[0]);
    renameSync(directory, join(base, "previous"));
    mkdirSync(directory);
    const second = withWindowsRuntimePathFacts(() => pinWindowsPaths([directory])[0]);
    expect(helperUse.oneShots).toBe(oneShotsFrom);
    expect(first?.fileId).toBeDefined();
    expect(second?.fileId).not.toBe(first?.fileId);
  });

  // Last in the file: a stopped runtime session stays closed for the rest of the process.
  it("refuses to parse once the session is closed, where the cold parse succeeds", TIMEOUT, async (testContext) => {
    const project = join(base, "project");
    mkdirSync(project);
    const plan = await containerPlan(testContext.skip);
    const cold = await parsePowerShellAstBeforeCard(CONTAINER_ROWS[3], project, plan, "pre-card");
    expect(cold?.ast).toBeDefined();
    await enable();
    await stopWindowsRuntimePathFacts(AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsAclRequestMs));
    const oneShotsFrom = helperUse.oneShots;
    expect(await parsePowerShellAstBeforeCard(CONTAINER_ROWS[3], project, plan, "pre-card")).toBeUndefined();
    expect(helperUse.oneShots).toBe(oneShotsFrom);
  });
});

const CONTAINER_ROWS = [
  "$n = Get-ChildItem -Name -Filter *.csv | Select-Object -First 1; Get-Content $n",
  "$n = 's.csv'; Set-Content $n 'x'",
  "Get-ChildItem -Filter *.csv | Select-Object -First 1 | Get-Content",
  "Get-Content 's.csv'",
] as const;
