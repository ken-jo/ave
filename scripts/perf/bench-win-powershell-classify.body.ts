// Run by bench-win-powershell-classify.ts under the Vitest harness; see that file.
import { execFile } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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
import * as policyHome from "../../src/shared/policy-home.js";
import { TOOL_TIMEOUT_POLICY } from "../../src/shared/tool-timeout-policy.js";
import { windowsSystemRoot } from "../../src/shared/windows-system-path.js";
import { createContainedShellLifecycle } from "../../src/tools/contained-shell-lifecycle.js";
import { prepareMxcShellLaunch } from "../../src/tools/mxc-shell-launch.js";
import { powerShellAstParserFor } from "../../src/tools/powershell-ast.js";
import { _setPreCardParseBudgetForTest, parsePowerShellAstBeforeCard, PowerShellTool } from "../../src/tools/shell-tools.js";
import type { BenchResult, BenchRow } from "./bench-win-powershell-classify.js";


/** Fixed inputs: a bare cmdlet, a pipeline, script blocks, and every quoting form. */
const COMMANDS = {
  simple: "Get-Location",
  pipeline: "Get-ChildItem -LiteralPath . -Name | Select-Object -First 3",
  "script-block": "Get-ChildItem -LiteralPath . | Where-Object { $_.Length -gt 0 } | ForEach-Object { $_.Name }",
  quoting: "Write-Output 'it''s single' \"say \"\"double\"\"\" `\"escaped`\" @('a', 'b')",
} as const;
const TIMING_MESSAGE = "Windows PowerShell launch timing";

// Lets the real launch path run a stand-in script, so the launch-to-exit split is measured on that path itself.
const parserOverride = vi.hoisted(() => ({ script: undefined as string | undefined }));
vi.mock("../../src/tools/powershell-ast.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../src/tools/powershell-ast.js")>();
  return { ...actual, powerShellAstParserFor: (command: string) => parserOverride.script ?? actual.powerShellAstParserFor(command) };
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
  try {
    const profile = join(base, "profile");
    const project = join(base, "project");
    mkdirSync(profile);
    mkdirSync(project);
    for (let index = 0; index < 5; index += 1) writeFileSync(join(project, `file${index}.txt`), "fixed input\n");
    vi.stubEnv("USERPROFILE", profile);
    vi.stubEnv("HOME", profile);
    vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([join(base, "policy-home")]);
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

    let marks: Array<{ stage: string; elapsedMs: number }> = [];
    logger.level = "debug";
    vi.spyOn(logger, "debug").mockImplementation(((fields: unknown, message?: string) => {
      if (message === TIMING_MESSAGE && typeof fields === "object" && fields !== null) {
        const { stage, elapsedMs } = fields as { stage: string; elapsedMs: number };
        marks.push({ stage, elapsedMs });
      }
    }) as typeof logger.debug);

    const rows: BenchRow[] = [];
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
      rows.push(row(`pre-card classify ms (${name})`, await sampled(async () => {
        marks = [];
        const started = performance.now();
        const parsed = await parsePowerShellAstBeforeCard(command, project, plan, undefined);
        const elapsed = performance.now() - started;
        expect(parsed, command).toBeDefined();
        perCall.push(stageDeltas(marks));
        return elapsed;
      })));
      stageSamples(`pre-card (${name})`, perCall.slice(warmup));
    }

    for (const [name, command] of Object.entries(COMMANDS)) {
      const perCall: Array<Map<string, number>> = [];
      rows.push(row(`execute-time classify ms (${name})`, await sampled(async () => {
        marks = [];
        const result = await new PowerShellTool().execute({ command, timeoutSeconds: TOOL_TIMEOUT_POLICY.shellDefaultMs / 1000 },
          { cwd: project, extraAllowedDirectories: [], metadata: {}, hostShellExecutionPlan: plan });
        expect(result.isError, result.output).toBeFalsy();
        const done = marks.find((mark) => mark.stage === "ast-checks-done");
        if (done === undefined) throw new Error("execute-time classification recorded no ast-checks-done stage");
        perCall.push(stageDeltas(marks.filter((mark) => mark.elapsedMs <= done.elapsedMs)));
        return done.elapsedMs;
      })));
      stageSamples(`execute-time (${name})`, perCall.slice(warmup));
    }

    // The same split on the real pre-card path: launch to exit with a stand-in script, then with the parser.
    const realLaunch = async (script: string | undefined): Promise<number> => {
      parserOverride.script = script;
      try {
        marks = [];
        await parsePowerShellAstBeforeCard(COMMANDS.pipeline, project, plan, undefined);
        const launched = marks.find((mark) => mark.stage === "parser-launch");
        const exited = marks.find((mark) => mark.stage === "parser-exit");
        if (launched === undefined || exited === undefined) throw new Error("real launch recorded no launch or exit stage");
        return exited.elapsedMs - launched.elapsedMs;
      } finally {
        parserOverride.script = undefined;
      }
    };
    rows.push(row("real-path launch to exit ms (empty script)", await sampled(() => realLaunch(""))));
    rows.push(row("real-path launch to exit ms (global variable scan only)", await sampled(() => realLaunch("$initialVariables = @(Get-Variable -Scope Global | ForEach-Object Name)"))));
    rows.push(row("real-path launch to exit ms (parser, pipeline)", await sampled(() => realLaunch(undefined))));

    // The launch-to-exit split, by subtraction on the same route: a container that runs nothing, then PowerShell
    // that runs nothing, then the parser.
    const systemRoot = windowsSystemRoot();
    const launchCwd = join(base, "launch");
    mkdirSync(launchCwd);
    const launches = {
      "container start and exit (cmd /c exit)": `"${join(systemRoot, "System32", "cmd.exe")}" /d /c exit 0`,
      "container PowerShell start and exit": powerShellMxcCommandLine(systemRoot, "exit 0", launchCwd),
      "container parser run (pipeline)": powerShellMxcCommandLine(systemRoot, powerShellAstParserFor(COMMANDS.pipeline), launchCwd),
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
      runToExit(powershell, ["-NoProfile", "-NonInteractive", "-EncodedCommand", encoded(powerShellAstParserFor(COMMANDS.pipeline))], base))));

    const result: BenchResult = { host: `${process.platform}-${process.arch} node ${process.versions.node}`, warmup, iterations, firstCallMs, rows, stages };
    writeFileSync(out, JSON.stringify(result));
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    _setPreCardParseBudgetForTest();
    await osSandbox.resetOsSandbox();
    rmSync(base, { recursive: true, force: true });
  }
});
