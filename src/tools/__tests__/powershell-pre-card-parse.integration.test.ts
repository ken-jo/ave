import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { createRequire } from "node:module";
import type * as Ffi from "koffi";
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
import { _retireWindowsRuntimePathFactsForTest, stopWindowsRuntimePathFacts, withWindowsRuntimePathFacts } from "../../shared/windows-boot-path-facts.js";
import { pinWindowsPaths } from "../../shared/windows-path-facts.js";
import * as localFacts from "../../shared/windows-paths/local-facts.js";
import { _setPreCardParseBudgetForTest, findPowerShellAstPathViolation, parsePowerShellAstBeforeCard } from "../shell-tools.js";

// A build ships the warm path-facts worker beside its main bundle; these rows build it from source into their own directory.
const workerHome = vi.hoisted(() => ({ dir: undefined as string | undefined }));
vi.mock("../../main/runtime-paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../main/runtime-paths.js")>();
  return { ...actual, getRuntimePaths: () => ({ ...actual.getRuntimePaths(), ...(workerHome.dir === undefined ? {} : { mainDir: workerHome.dir }) }) };
});

// Count runtime inventory sessions separately from blocking one-shot launches.
const helperUse = vi.hoisted(() => ({ sessions: [] as Array<{ handles: { process: number | bigint }; exited(deadline: number): boolean }>, oneShots: 0 }));
vi.mock("../../main/windows-paths/path-facts-job.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../main/windows-paths/path-facts-job.js")>();
  return { ...actual, startWindowsBootPathFactsProcess: (...args: Parameters<typeof actual.startWindowsBootPathFactsProcess>) => {
    const started = actual.startWindowsBootPathFactsProcess(...args);
    // Path-facts sessions only; a drive session serves another purpose.
    if (started !== undefined && args[4] !== "drive") helperUse.sessions.push(started);
    return started;
  } };
});
vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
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

// Ends the live session helper this file started, as a crash would, through the process handle its session holds.
// A new session starts only after the previous one failed, so the newest recorded one is the live one.
const killedSessions = new Set<unknown>();
function killSessionHelper(): number {
  const session = helperUse.sessions.at(-1);
  // An exited helper's handle may already be closed and its value reused.
  if (session === undefined || killedSessions.has(session) || session.exited(0)) return 0;
  killedSessions.add(session);
  const ffi: typeof Ffi = createRequire(import.meta.url)("koffi");
  const terminate = ffi.load("kernel32.dll").func("bool __stdcall TerminateProcess(uintptr_t process, uint32 code)");
  if (!terminate(session.handles.process, 9)) throw new Error("could not end the session helper");
  return 1;
}

describe.runIf(process.platform === "win32")("host-plan PowerShell parse with a warm path-facts session", () => {
  const native = resolve("resources", "windows-path-kind", process.arch);
  let base: string;
  const enable = async () => {
    workerHome.dir = join(base, "main");
    await build({
      entryPoints: ["src/main/windows-boot-path-facts-worker-main.ts"],
      outfile: join(workerHome.dir, "windows-boot-path-facts-worker.js"), bundle: true, platform: "node", format: "esm", external: ["koffi"],
      banner: { js: `import { createRequire as loadNative } from "node:module"; const require = loadNative(${JSON.stringify(join(process.cwd(), "package.json"))});` },
      logLevel: "error",
    });
    vi.stubGlobal("__AVE_WINDOWS_PATH_KIND_SHA256__", windowsPeImageDigest(readFileSync(join(native, "ave-path-kind.exe"))));
    vi.stubGlobal("__AVE_WINDOWS_PATH_FACTS_SHA256__", windowsPeImageDigest(readFileSync(join(native, "ave_path_facts.dll"))));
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
    // The worker entry belongs to this test's temporary build. Retire its
    // generation before removing the executable and its source directory.
    await _retireWindowsRuntimePathFactsForTest(AbortSignal.timeout(TOOL_TIMEOUT_POLICY.windowsAclRequestMs));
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

  it("parses identically with async inventory and live native seal checks", TIMEOUT, async (testContext) => {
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
    const local = vi.spyOn(localFacts, "readLocalWindowsFacts");
    const warmFrom = helperUse.oneShots;
    expect(await parseAll(project, plan)).toEqual(cold);
    expect(directoryChecks.mock.calls.length - coldChecks).toBe(coldChecks);
    expect(local).toHaveBeenCalled();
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
      killed += killSessionHelper();
      return openPipe(...args);
    });
    const oneShotsFrom = helperUse.oneShots;
    expect(await parseAll(project, plan)).toEqual(cold);
    expect(killed).toBeGreaterThanOrEqual(CONTAINER_ROWS.length);
    // The launch checks are independent of the dead inventory process.
    expect(helperUse.oneShots).toBe(oneShotsFrom);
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
      killed += killSessionHelper();
      return matches(...args);
    });
    const oneShotsFrom = helperUse.oneShots;
    expect(await parseAll(project, plan)).toEqual(cold);
    expect(killed).toBeGreaterThanOrEqual(CONTAINER_ROWS.length);
    expect(helperUse.oneShots).toBe(oneShotsFrom);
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
