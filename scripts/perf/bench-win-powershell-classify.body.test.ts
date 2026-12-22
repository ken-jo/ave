// Run by bench-win-powershell-classify.ts under the Vitest harness; see that file.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";
import { performance } from "node:perf_hooks";
import { expect, it, vi } from "vitest";
import { requireMxcCapability } from "../../src/__tests__/support/mxc-capability.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability } from "../../src/boot/steps/windows-sandbox-plan.js";
import { logger } from "../../src/lib/logger.js";
import { configureHostResources } from "../../src/main/host-resources.js";
import { openEgressInvocation } from "../../src/permissions/egress-invocations.js";
import { powerShellMxcCommandLine } from "../../src/permissions/mxc-windows.js";
import { establishMxcRuntimeRoot, establishMxcSandboxHomesParent } from "../../src/permissions/mxc-runtime-root.js";
import * as osSandbox from "../../src/permissions/os-sandbox.js";
import { getHostShellExecutionPlan, setActiveSandboxCapability, setShellSandboxRequestedAtBoot, setWindowsSandboxSubstrate } from "../../src/permissions/sandbox-capability.js";
import { getWindowsPathFactsWorkerEntry, stopWindowsRuntimePathFacts } from "../../src/shared/windows-boot-path-facts.js";
import { TOOL_TIMEOUT_POLICY } from "../../src/shared/tool-timeout-policy.js";
import { windowsSystemRoot } from "../../src/shared/windows-system-path.js";
import { createContainedShellLifecycle } from "../../src/tools/contained-shell-lifecycle.js";
import { prepareMxcShellLaunch } from "../../src/tools/mxc-shell-launch.js";
import { containedPowerShellAstParser, POWER_SHELL_AST_PARSER } from "../../src/tools/powershell-ast.js";
import { writePowerShellParserText } from "../../src/tools/powershell-parser-response.js";
import { _setPreCardParseBudgetForTest, parsePowerShellAstBeforeCard, PowerShellTool } from "../../src/tools/shell-tools.js";
import type { BenchResult, BenchRow } from "./bench-win-powershell-classify.js";

declare const __AVE_WINDOWS_PATH_KIND_SHA256__: string | null | undefined;

/** Fixed inputs: a bare cmdlet, a pipeline, script blocks, and every quoting form. */
const COMMANDS = {
  simple: "Get-Location",
  pipeline: "Get-ChildItem -LiteralPath . -Name | Select-Object -First 3",
  "script-block": "Get-ChildItem -LiteralPath . | Where-Object { $_.Length -gt 0 } | ForEach-Object { $_.Name }",
  quoting: "Write-Output 'it''s single' \"say \"\"double\"\"\" `\"escaped`\" @('a', 'b')",
} as const;
const TIMING_MESSAGE = "Windows PowerShell launch timing";
const PARSE_UNAVAILABLE_MESSAGE = "PowerShell pre-card parse unavailable";
// A comment that pushes an empty script's request past the launcher command-line limit, so its policy goes over the pipe.
const PIPE_PADDED_EMPTY_SCRIPT = `# ${"x".repeat(2000)}\n`;

// Every path-facts helper request: a one-shot helper run, or a request answered by the warm session (which may itself
// replay as a one-shot run; that run is part of the request, not a second one).
const helperRuns = vi.hoisted(() => ({
  runs: [] as Array<{ at: number; ms: number; spawned: boolean; warm: boolean }>, sessionDepth: 0, sessionSpawned: false,
  // Whole pinWindowsPaths calls from other modules: helper request plus the helper lock and image check around it.
  pins: [] as Array<{ at: number; ms: number }>, pinDepth: 0,
}));
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  const execFileSync = ((file: string, ...rest: unknown[]) => {
    const started = performance.now();
    try {
      return (actual.execFileSync as (file: string, ...args: unknown[]) => unknown)(file, ...rest);
    } finally {
      if (/ave-path-kind\.exe$/iu.test(file)) {
        if (helperRuns.sessionDepth > 0) helperRuns.sessionSpawned = true;
        else helperRuns.runs.push({ at: started, ms: performance.now() - started, spawned: true, warm: false });
      }
    }
  }) as typeof actual.execFileSync;
  return { ...actual, execFileSync, default: { ...actual, execFileSync } };
});
vi.mock("../../src/shared/windows-boot-path-facts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/shared/windows-boot-path-facts.js")>();
  const readWindowsBootPathFacts: typeof actual.readWindowsBootPathFacts = (...args) => {
    const started = performance.now();
    helperRuns.sessionDepth += 1;
    helperRuns.sessionSpawned = false;
    let answered = false;
    try {
      const result = actual.readWindowsBootPathFacts(...args);
      answered = result !== undefined;
      return result;
    } finally {
      helperRuns.sessionDepth -= 1;
      if (answered || helperRuns.sessionSpawned) {
        helperRuns.runs.push({ at: started, ms: performance.now() - started, spawned: helperRuns.sessionSpawned, warm: !helperRuns.sessionSpawned });
      }
    }
  };
  return { ...actual, readWindowsBootPathFacts };
});
vi.mock("../../src/shared/windows-path-facts.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/shared/windows-path-facts.js")>();
  const pinWindowsPaths: typeof actual.pinWindowsPaths = (...args) => {
    const started = performance.now();
    helperRuns.pinDepth += 1;
    try {
      return actual.pinWindowsPaths(...args);
    } finally {
      helperRuns.pinDepth -= 1;
      if (helperRuns.pinDepth === 0) helperRuns.pins.push({ at: started, ms: performance.now() - started });
    }
  };
  return { ...actual, pinWindowsPaths };
});
// The policy home anchors sit under the bench directory once it exists.
const benchPolicyHome = vi.hoisted(() => ({ anchor: undefined as string | undefined }));
vi.mock("../../src/shared/policy-home.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/shared/policy-home.js")>();
  return { ...actual, policyHomeAnchors: (...args: Parameters<typeof actual.policyHomeAnchors>) =>
    benchPolicyHome.anchor === undefined ? actual.policyHomeAnchors(...args) : [benchPolicyHome.anchor] };
});
// The warm path-facts worker is a built file beside the main bundle; under the source tree the bench builds it.
const benchMain = vi.hoisted(() => ({ dir: undefined as string | undefined }));
vi.mock("../../src/main/runtime-paths.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/main/runtime-paths.js")>();
  return { ...actual, getRuntimePaths: () => ({ ...actual.getRuntimePaths(), ...(benchMain.dir === undefined ? {} : { mainDir: benchMain.dir }) }) };
});

// Lets the real launch path run a stand-in script, so the launch-to-exit split is measured on that path itself.
const parserOverride = vi.hoisted(() => ({ script: undefined as string | undefined }));
vi.mock("../../src/tools/powershell-ast.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/powershell-ast.js")>();
  return { ...actual, containedPowerShellAstParser: () => parserOverride.script ?? actual.containedPowerShellAstParser() };
});

const warmup = Number(process.env.AVE_BENCH_WARMUP ?? "1");
const iterations = Number(process.env.AVE_BENCH_ITERATIONS ?? "7");

function quantile(values: readonly number[], q: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)] ?? Number.NaN;
}

function row(metric: string, samples: number[]): BenchRow {
  return { metric, median: quantile(samples, 0.5), p90: quantile(samples, 0.9), samples };
}

/** Each stage's elapsed time since the previous recorded stage, for one timed call. */
function stageDeltas(marks: ReadonlyArray<{ stage: string; elapsedMs: number }>): Map<string, number> {
  const deltas = new Map<string, number>();
  let previous = 0;
  for (const { stage, elapsedMs } of marks) {
    deltas.set(stage, elapsedMs - previous);
    previous = elapsedMs;
  }
  return deltas;
}

async function sampled(run: () => Promise<number>): Promise<number[]> {
  for (let index = 0; index < warmup; index += 1) await run();
  const samples: number[] = [];
  for (let index = 0; index < iterations; index += 1) samples.push(await run());
  return samples;
}

function runToExit(executable: string, args: readonly string[], cwd: string, bind?: (child: ReturnType<typeof execFile>) => void): Promise<number> {
  return new Promise((resolveRun, reject) => {
    const started = performance.now();
    const child = execFile(executable, args, { cwd, windowsHide: true, timeout: TOOL_TIMEOUT_POLICY.shellDefaultMs }, (error, _stdout, stderr) => {
      if (error) reject(new Error(`${error.message}\n${stderr}`));
      else resolveRun(performance.now() - started);
    });
    bind?.(child);
  });
}

it("measures PowerShell classification on the contained route", { timeout: 3_600_000 }, async ({ skip }) => {
  const out = process.env.AVE_BENCH_OUT;
  if (out === undefined) throw new Error("AVE_BENCH_OUT is required; run bench-win-powershell-classify.ts");
  configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-bench-ps-")));
  const loggerDebug = logger.debug;
  try {
    const profile = join(base, "profile");
    const project = join(base, "project");
    mkdirSync(profile);
    mkdirSync(project);
    for (let index = 0; index < 5; index += 1) writeFileSync(join(project, `file${index}.txt`), "fixed input\n");
    vi.stubEnv("USERPROFILE", profile);
    vi.stubEnv("HOME", profile);
    benchPolicyHome.anchor = join(base, "policy-home");
    // The helper pin the bench config compiles in, as a build does; the warm worker is built from source beside it.
    if (typeof __AVE_WINDOWS_PATH_KIND_SHA256__ !== "string") throw new Error("Run the bench with its config, which pins the built helper");
    benchMain.dir = join(base, "main");
    await build({
      entryPoints: ["src/main/windows-boot-path-facts-worker-main.ts"],
      outfile: join(benchMain.dir, "windows-boot-path-facts-worker.js"), bundle: true, platform: "node", format: "esm", external: ["koffi"],
      banner: { js: `import { createRequire as loadNative } from "node:module"; const require = loadNative(${JSON.stringify(join(process.cwd(), "package.json"))});` },
      logLevel: "error",
    });
    expect(getWindowsPathFactsWorkerEntry()).toBe(join(benchMain.dir, "windows-boot-path-facts-worker.js"));
    const capability = await requireMxcCapability(skip);
    establishMxcRuntimeRoot();
    establishMxcSandboxHomesParent();
    await osSandbox.initializeOsSandbox({ allowedDomains: [], windows: { externalConfinement: true } }, async () => false);
    const { substrate } = planWindowsSandbox({ shellRequested: true, workerRequested: false, mxc: { state: "available" }, windowsBuild: capability.windowsBuild });
    setWindowsSandboxSubstrate(substrate, mxcShellCapability());
    setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
    setShellSandboxRequestedAtBoot(true);
    // A parse past the pre-card budget is dropped; the bench measures every parse to completion.
    _setPreCardParseBudgetForTest(TOOL_TIMEOUT_POLICY.shellDefaultMs);
    const plan = getHostShellExecutionPlan();
    expect(plan.mode).toBe("os-sandbox");

    let marks: Array<{ stage: string; elapsedMs: number; at: number }> = [];
    let unavailable: string[] = [];
    logger.level = "debug";
    logger.debug = ((fields: unknown, message?: string) => {
      if (message === TIMING_MESSAGE && typeof fields === "object" && fields !== null) {
        const { stage, elapsedMs } = fields as { stage: string; elapsedMs: number };
        marks.push({ stage, elapsedMs, at: performance.now() });
      }
      if (message === PARSE_UNAVAILABLE_MESSAGE && typeof fields === "object" && fields !== null) {
        unavailable.push(String((fields as { reason?: unknown }).reason));
      }
    }) as typeof logger.debug;

    const rows: BenchRow[] = [];
    const transports: Record<string, string[]> = {};
    const transportOf = (): string => marks.some((mark) => mark.stage === "parser-policy-pipe-ready") ? "pipe"
      : marks.some((mark) => mark.stage === "parser-inline-policy-ready") ? "inline" : "unrecorded";
    const noteTransport = (metric: string, seen: Set<string>): void => { transports[metric] = [...seen].sort(); };
    // Helper runs and their summed time for one call, up to `until` (performance.now() scale) when given.
    const helperCost = (since: number, until = Number.POSITIVE_INFINITY) => {
      const runs = helperRuns.runs.filter((run) => run.at >= since && run.at <= until);
      const warm = runs.filter((run) => run.warm);
      const pins = helperRuns.pins.filter((pin) => pin.at >= since && pin.at <= until);
      return {
        count: runs.length, spawns: runs.filter((run) => run.spawned).length, ms: runs.reduce((sum, run) => sum + run.ms, 0),
        warm: warm.length, warmMs: warm.reduce((sum, run) => sum + run.ms, 0), pinMs: pins.reduce((sum, pin) => sum + pin.ms, 0),
      };
    };
    const stages: Record<string, BenchRow[]> = {};
    const stageSamples = (key: string, perCall: Array<Map<string, number>>): void => {
      const names = [...new Set(perCall.flatMap((deltas) => [...deltas.keys()]))];
      stages[key] = names.map((name) => row(name, perCall.map((deltas) => deltas.get(name) ?? 0)));
    };

    const firstStarted = performance.now();
    expect(await parsePowerShellAstBeforeCard(COMMANDS.simple, project, plan, undefined)).toBeDefined();
    const firstCallMs = performance.now() - firstStarted;

    for (const [name, command] of Object.entries(COMMANDS)) {
      const perCall: Array<Map<string, number>> = [];
      const helper: Array<ReturnType<typeof helperCost>> = [];
      const seen = new Set<string>();
      const metric = `pre-card classify ms (${name})`;
      rows.push(row(metric, await sampled(async () => {
        marks = [];
        const started = performance.now();
        const parsed = await parsePowerShellAstBeforeCard(command, project, plan, undefined);
        const elapsed = performance.now() - started;
        expect(parsed, command).toBeDefined();
        perCall.push(stageDeltas(marks));
        helper.push(helperCost(started));
        seen.add(transportOf());
        return elapsed;
      })));
      noteTransport(metric, seen);
      rows.push(row(`pre-card path-facts helper requests (${name})`, helper.slice(warmup).map((cost) => cost.count)));
      rows.push(row(`pre-card path-facts helper spawns (${name})`, helper.slice(warmup).map((cost) => cost.spawns)));
      rows.push(row(`pre-card path-facts helper ms (${name})`, helper.slice(warmup).map((cost) => cost.ms)));
      rows.push(row(`pre-card path-facts warm-session requests (${name})`, helper.slice(warmup).map((cost) => cost.warm)));
      rows.push(row(`pre-card path-facts warm-session ms (${name})`, helper.slice(warmup).map((cost) => cost.warmMs)));
      rows.push(row(`pre-card path-facts pin calls ms incl. helper lock and image check (${name})`, helper.slice(warmup).map((cost) => cost.pinMs)));
      stageSamples(`pre-card (${name})`, perCall.slice(warmup));
    }

    for (const [name, command] of Object.entries(COMMANDS)) {
      const perCall: Array<Map<string, number>> = [];
      const helper: Array<ReturnType<typeof helperCost>> = [];
      const seen = new Set<string>();
      const metric = `execute-time classify ms (${name})`;
      rows.push(row(metric, await sampled(async () => {
        marks = [];
        const started = performance.now();
        const result = await new PowerShellTool().execute({ command, timeoutSeconds: TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000 },
          { cwd: project, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: plan });
        expect(result.isError, result.output).toBeFalsy();
        const done = marks.find((mark) => mark.stage === "ast-checks-done");
        if (done === undefined) throw new Error("execute-time classification recorded no ast-checks-done stage");
        const classified = marks.filter((mark) => mark.elapsedMs <= done.elapsedMs);
        perCall.push(stageDeltas(classified));
        // The timing marks count from the command's own start, which follows `started` by the call's setup only.
        helper.push(helperCost(started, started + done.elapsedMs));
        seen.add(classified.some((mark) => mark.stage === "parser-policy-pipe-ready") ? "pipe"
          : classified.some((mark) => mark.stage === "parser-inline-policy-ready") ? "inline" : "unrecorded");
        return done.elapsedMs;
      })));
      noteTransport(metric, seen);
      rows.push(row(`execute-time path-facts helper requests (${name})`, helper.slice(warmup).map((cost) => cost.count)));
      rows.push(row(`execute-time path-facts helper spawns (${name})`, helper.slice(warmup).map((cost) => cost.spawns)));
      rows.push(row(`execute-time path-facts helper ms (${name})`, helper.slice(warmup).map((cost) => cost.ms)));
      rows.push(row(`execute-time path-facts warm-session requests (${name})`, helper.slice(warmup).map((cost) => cost.warm)));
      rows.push(row(`execute-time path-facts warm-session ms (${name})`, helper.slice(warmup).map((cost) => cost.warmMs)));
      rows.push(row(`execute-time path-facts pin calls ms incl. helper lock and image check (${name})`, helper.slice(warmup).map((cost) => cost.pinMs)));
      stageSamples(`execute-time (${name})`, perCall.slice(warmup));
    }

    if (process.env.AVE_BENCH_CLASSIFY_ONLY === "1") {
      const pathEntries = (process.env.PATH ?? "").split(";").filter(Boolean).length;
      const result: BenchResult = { host: `${process.platform}-${process.arch} node ${process.versions.node}`, warmup, iterations, firstCallMs, pathEntries, rows, stages, transports };
      writeFileSync(out, JSON.stringify(result));
      return;
    }

    // The same split on the real pre-card path: launch to exit with a stand-in script, then with the parser.
    const realLaunch = async (script: string | undefined, helper: number[], seen: Set<string>): Promise<number> => {
      parserOverride.script = script;
      try {
        marks = [];
        unavailable = [];
        const parsed = await parsePowerShellAstBeforeCard(COMMANDS.pipeline, project, plan, undefined);
        // A stand-in script prints nothing, so a clean run ends at decoding its empty reply, never at a failed launch.
        if (script === undefined) expect(parsed).toBeDefined();
        else expect(unavailable.join("\n")).toMatch(/JSON/u);
        const launched = marks.find((mark) => mark.stage === "parser-launch");
        const exited = marks.find((mark) => mark.stage === "parser-exit");
        if (launched === undefined || exited === undefined) throw new Error("real launch recorded no launch or exit stage");
        helper.push(helperCost(launched.at, exited.at).ms);
        seen.add(transportOf());
        return exited.elapsedMs - launched.elapsedMs;
      } finally {
        parserOverride.script = undefined;
      }
    };
    const realLaunches: Record<string, string | undefined> = {
      "empty script": "",
      "empty script padded past the inline limit": PIPE_PADDED_EMPTY_SCRIPT,
      "global variable scan only": "$initialVariables = @(Get-Variable -Scope Global | ForEach-Object Name)",
      "parser, pipeline": undefined,
    };
    for (const [name, script] of Object.entries(realLaunches)) {
      const helper: number[] = [];
      const seen = new Set<string>();
      const metric = `real-path launch to exit ms (${name})`;
      rows.push(row(metric, await sampled(() => realLaunch(script, helper, seen))));
      noteTransport(metric, seen);
      rows.push(row(`real-path path-facts helper ms inside launch to exit (${name})`, helper.slice(warmup)));
    }

    // The launch-to-exit split, by subtraction on the same route: a container that runs nothing, then PowerShell
    // that runs nothing, then the parser.
    const systemRoot = windowsSystemRoot();
    const launchCwd = join(base, "launch");
    mkdirSync(launchCwd);
    // These launches use their folder as HOME.
    writePowerShellParserText(launchCwd, COMMANDS.pipeline);
    const launches = {
      "container start and exit (cmd /c exit)": `"${join(systemRoot, "System32", "cmd.exe")}" /d /c exit 0`,
      "container PowerShell start and exit": powerShellMxcCommandLine(systemRoot, "exit 0", launchCwd),
      "container parser run (pipeline)": powerShellMxcCommandLine(systemRoot, containedPowerShellAstParser(), launchCwd),
    };
    for (const [name, commandLine] of Object.entries(launches)) {
      rows.push(row(`${name} ms`, await sampled(async () => {
        const egress = openEgressInvocation({ kind: "shell", toolName: "powershell", toolUseId: undefined, requiresListener: true,
          context: { sessionId: undefined, workspaceRoot: launchCwd, approvalSurface: "unavailable" } });
        const lifecycle = createContainedShellLifecycle();
        let elapsed: number;
        let failures: readonly unknown[];
        try {
          const launch = await prepareMxcShellLaunch({
            egressToken: egress.token, cwd: launchCwd, commandLine,
            filesystem: { allowWrite: [launchCwd], allowRead: [], denyRead: [], denyWrite: [] },
            env: { SYSTEMROOT: systemRoot, LOCALAPPDATA: launchCwd, HOME: launchCwd, USERPROFILE: launchCwd },
            timeoutMs: TOOL_TIMEOUT_POLICY.shellDefaultMs, exists: existsSync, rowScope: [launchCwd],
          }, lifecycle);
          const [executable, ...args] = launch.argv;
          if (executable === undefined) throw new Error("Native launcher was not prepared");
          launch.activate();
          elapsed = await runToExit(executable, args, dirname(executable), (child) => launch.bindChild(child));
        } finally {
          failures = await lifecycle.dispose();
          egress.release();
        }
        if (failures.length > 0) throw new AggregateError(failures, "launch release failed");
        return elapsed;
      })));
    }

    // Host cross-check only: the same interpreter outside a container.
    const powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const encoded = (script: string) => Buffer.from(script, "utf16le").toString("base64");
    rows.push(row("host PowerShell start and exit ms (cross-check)", await sampled(() =>
      runToExit(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded("exit 0")], base))));
    rows.push(row("host parser run ms (pipeline, cross-check)", await sampled(() =>
      runToExit(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(POWER_SHELL_AST_PARSER)], base, (child) => { child.stdin?.end(COMMANDS.pipeline); }))));

    const pathEntries = (process.env.PATH ?? "").split(";").filter(Boolean).length;
    const result: BenchResult = { host: `${process.platform}-${process.arch} node ${process.versions.node}`, warmup, iterations, firstCallMs, pathEntries, rows, stages, transports };
    writeFileSync(out, JSON.stringify(result));
  } finally {
    logger.debug = loggerDebug;
    benchPolicyHome.anchor = undefined;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    _setPreCardParseBudgetForTest();
    await stopWindowsRuntimePathFacts(AbortSignal.timeout(TOOL_TIMEOUT_POLICY.shellDefaultMs));
    await osSandbox.resetOsSandbox();
    rmSync(base, { recursive: true, force: true });
  }
});
