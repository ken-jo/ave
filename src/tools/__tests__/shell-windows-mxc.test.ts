import type { ChildProcess } from "node:child_process";
import { _resetParserContainerRulesForTest } from "../parser-container-rules.js";
import * as nativeImageEvidence from "../../permissions/rules/windows-shell-executable.js";
import * as imageHold from "../../permissions/mxc-supervisor-image-hold.js";
import * as pathKindLauncher from "../../main/windows-paths/path-kind-launcher.js";
import { prepareWindowsNativeInvocation } from "../../permissions/windows-native-invocation.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();
// Faked win32 on a POSIX host: no backend state to check here; a Windows host keeps its own.
const { hostPlatform } = vi.hoisted(() => ({ hostPlatform: process.platform }));
vi.mock("../../permissions/confinement-state-paths.js", async (original) => {
  const actual = await original<typeof import("../../permissions/confinement-state-paths.js")>();
  return hostPlatform === "win32" ? actual : { ...actual, declaredConfinementStatePaths: () => [] };
});
vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedDriveFs(await original()));
vi.mock("../../permissions/mxc-git-discovery.js", async original => ({
  ...await original<typeof import("../../permissions/mxc-git-discovery.js")>(),
  hostSupportsVacantGitRows: () => true,
}));

import { cardGate } from "../../__tests__/support/forced-shell-card.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { ToolExecutor } from "../executor.js";
import { ToolRegistry } from "../registry.js";
import * as powerShellAst from "../powershell-ast.js";
import { EventEmitter, getEventListeners } from "node:events";
import * as backendEvidence from "../../permissions/windows-confinement-evidence.js";
import { PassThrough } from "node:stream";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { getLocale, setLocale, t } from "../../i18n/index.js";
import { runWithEffectGateContext } from "../../permissions/effect-enforcement.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { withTemporaryPolicyHome } from "../../__tests__/support/temporary-policy-home.js";
import { captureTerminalCommands } from "../../__tests__/support/terminal-observation.js";
import { getHostShellExecutionPlanAuditProjection, type HostShellExecutionPlan } from "../../permissions/host-shell-execution-plan.js";
import { logger } from "../../lib/logger.js";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";

vi.mock("../../permissions/windows-extension-start-integrity.js", () => ({
  commitWindowsExtensionStart: (spend: () => unknown) => spend(),
}));
import { consumeMxcExtensionAdmission, createMxcExtensionAdmission } from "../../permissions/mxc-extension-admission.js";
import { planWindowsExtensionHolder } from "../../permissions/mxc-extension-readiness.js";
import { createMxcHolderRequest } from "../../__tests__/support/mxc-supervisor.js";

const childProcessMock = vi.hoisted(() => ({
  spawn: vi.fn(),
  execFileSync: vi.fn(),
  holdDirectory: vi.fn<(path: string) => ReturnType<typeof directoryHoldHelper>["child"]>(),
}));
const installationMock = vi.hoisted(() => ({ resolve: vi.fn() }));
const sandboxHomeMock = vi.hoisted(() => ({ onCreate: vi.fn<() => void>(), onCreated: vi.fn<(home: string) => void>(), onCleanup: vi.fn<(home: string) => void>() }));
// The runtime root start-up proved, or the refusal of one that was not.
const startRoot = vi.hoisted(() => vi.fn((): string => "C:\\ave-fixture\\cache\\mxc-runtime"));
// While win32 is simulated, the runtime root floor row is on the simulated drive like every other host-derived path.
vi.mock("../../permissions/mxc-runtime-root.js", async (importOriginal) => ({
  ...(await import("../../__tests__/support/simulated-win32-drive.js")).simulatedRuntimeRoot(await importOriginal()),
  requireMxcContainerStartRoot: () => startRoot(),
}));
vi.mock("../../shared/powershell-executable.js", () => ({ resolveTrustedPowerShellExecutable: installationMock.resolve }));
const mxcLaunchMock = vi.hoisted(() => ({
  prepare: vi.fn(),
  activate: vi.fn(),
  bindChild: vi.fn(),
  release: vi.fn(async () => undefined),
}));

vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawn: (...args: Parameters<typeof actual.spawn>) => {
    if (!String(args[0]).endsWith("ave-path-kind.exe")) return Reflect.apply(childProcessMock.spawn, undefined, args);
    const [mode, path] = args[1] ?? [];
    if (mode === "--hold" && path !== undefined && childProcessMock.holdDirectory.getMockImplementation() !== undefined) {
      return childProcessMock.holdDirectory(path);
    }
    return Reflect.apply(actual.spawn, undefined, args);
  },
    execFileSync: (...args: Parameters<typeof actual.execFileSync>) => String(args[0]).endsWith("ave-path-kind.exe")
      ? Reflect.apply(actual.execFileSync, undefined, args) : Reflect.apply(childProcessMock.execFileSync, undefined, args),
  };
});
// Only the launch is replaced; the rest of the module stays real so its other exports keep resolving.
vi.mock("../mxc-shell-launch.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../mxc-shell-launch.js")>(),
  prepareMxcShellLaunch: mxcLaunchMock.prepare,
}));
vi.mock("../../permissions/host-shell-execution-permit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../permissions/host-shell-execution-permit.js")>();
  return { ...actual, holdHostShellSpawnDirectory: vi.fn(actual.holdHostShellSpawnDirectory) };
});
// Mock Windows profile creation on POSIX so backslash paths cannot become entries in the working tree.
vi.mock("../../permissions/sandbox-process-home.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../permissions/sandbox-process-home.js")>();
  const { mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  return {
    ...actual,
    createSandboxProcessHome: () => {
      sandboxHomeMock.onCreate();
      const home = mkdtempSync(join(tmpdir(), "ave-mxc-test-home-"));
      sandboxHomeMock.onCreated(home);
      return {
        path: home,
        env: { HOME: home, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData", "Local"), TEMP: join(home, "tmp"), TMP: join(home, "tmp") },
        cleanup: () => {
          rmSync(home, { recursive: true, force: true });
          sandboxHomeMock.onCleanup(home);
        },
      };
    },
  };
});

import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { offerWindowsInstallationAdoption } from "../../shared/verified-executable.js";
import { unattendedGitPartContext, _setPreCardParseBudgetForTest, BashTool, parsePowerShellAstBeforeCard, PowerShellTool, type RunningPowerShellParse } from "../shell-tools.js";
import * as unattendedGit from "../unattended-git.js";
import type { UnattendedGitStep } from "../../work-board/workflow/repository-remote.js";
import { runWithAgentObservationInvocation, runWithAgentObservationTurn } from "../agent-observation-context.js";
import { setAgentTerminalObservationSink, type AgentTerminalObservationSink } from "../agent-terminal-observation.js";
import { MAX_POWERSHELL_PARSER_RESPONSE_BYTES } from "../powershell-parser-response.js";
import { normalizePowerShellAstSummary } from "../powershell-ast.js";
import type { ToolExecutionContext } from "../types.js";
import { MXC_BASH_UNAVAILABLE_MESSAGE } from "../../permissions/mxc-windows.js";
import { rankAdmittedMxcLists } from "../../__tests__/support/mxc-policy-rows.js";
import { permissionsFilePath } from "../../permissions/permissions-store.js";
import { userApprovalFilePath } from "../../permissions/user-approval-store.js";
import { egressGrantFilePath } from "../../permissions/egress-grants.js";
import * as egressHostListener from "../../permissions/egress-host-listener.js";
import { egressInvocationOwner, onEgressInvocationReleased, releaseEgressInvocation } from "../../permissions/egress-invocations.js";
import * as mxcWindows from "../../permissions/mxc-windows.js";
import * as policyHome from "../../shared/policy-home.js";
import * as mxcPolicyPipe from "../../permissions/mxc-policy-pipe.js";
import { buildHostShellExecutionPermitBinding, holdHostShellSpawnDirectory, HostShellDirectoryHoldError, mintHostShellExecutionPermit, recordHostShellPolicyAuthorization } from "../../permissions/host-shell-execution-permit.js";
import { captureShellWorkingDirectoryIdentity } from "../../permissions/shell-working-directory-identity.js";
import * as windowsPathFacts from "../../shared/windows-path-facts.js";
import { pinWindowsPaths, type WindowsHoldVerdict } from "../../shared/windows-path-facts.js";
import * as bootPathFacts from "../../shared/windows-boot-path-facts.js";
import { isWatchedWorkspaceConsumable, listWatchedQuarantine, pruneWatchedRows, WATCHED_ROW_VIOLATION } from "../../permissions/windows-watched-rows.js";
import * as osSandbox from "../../permissions/os-sandbox.js";
import { registerSavedWriteFolderSource } from "../../permissions/saved-write-folders.js";
import * as sandboxWritePolicy from "../../permissions/sandbox-write-policy.js";
import * as sandboxWriteJail from "../../permissions/sandbox-write-jail.js";
import { endUnattendedStage, holdJobShellProfile, registerUnattendedStage, UnattendedShellIsolationError } from "../../permissions/unattended-lane-registry.js";
import { getConfiguredSessionReadRoot } from "../../permissions/sensitive-paths.js";
import { AveHomeConfigurationUntrustedError } from "../../shared/ave-home.js";
import * as chatOrigin from "../../shared/chat-origin.js";
import * as windowsDriveLocality from "../../shared/windows-drive-locality.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetSandboxRequestedAtBootForTest,
  __resetWindowsSandboxSubstrateForTest,
  getHostShellExecutionPlan,
  setActiveSandboxCapability,
  setShellSandboxRequestedAtBoot,
  setWindowsSandboxSubstrate,
} from "../../permissions/sandbox-capability.js";
import {
  mxcShellCapability,
  planWindowsSandbox,
  windowsProxyOnlyCapability,
} from "../../boot/steps/windows-sandbox-plan.js";
import * as shellResolver from "../../lib/shell-resolver.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { afterQueuedCallbacks, deferred } from "../../__tests__/support/deferred.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import type { PrepareMxcShellLaunchInput } from "../mxc-shell-launch.js";
import type { ContainedShellLifecycle } from "../contained-shell-lifecycle.js";
import * as powerShellLaunch from "../powershell-launch.js";
import { POWERSHELL_EGRESS_PROXY_PRELUDE } from "../powershell-launch.js";
import * as hostScriptRuntime from "../../main/host-script-runtime.js";
import { containedCommandLengthRefusal } from "../contained-command-length.js";
import * as pathRuntimes from "../../sandbox/contained-path-runtime.js";
import { WINDOWS_COMMAND_LINE_LIMIT } from "../../shared/windows-command-line.js";

const ORIGINAL_PLATFORM = process.platform;
const WXC_EXEC = String.raw`C:\Program Files\Ave\resources\mxc\x64\wxc-exec.exe`;
const FIXTURE_WORKSPACE = String.raw`C:\ave-fixture\workspace`;
const CONTAINER_OUTPUT = "output relayed from the container";
const PARSER_REQUEST = "eyJwYXJzZXIiOnRydWV9";
// The verdict of every contained PowerShell failure before or at its launcher's start.
const UNAVAILABLE = { sandboxed: false, sandboxAttempted: true, isolation: "unavailable" };

function isParserLaunch(input: { commandLine: string }): boolean {
  const encoded = input.commandLine.split(" ").at(-1)!;
  return Buffer.from(encoded, "base64").toString("utf16le")
    .includes("[System.Management.Automation.Language.Parser]::ParseInput");
}

function fakeChild(output: string, code: number, diagnostics = ""): EventEmitter & Record<string, unknown> {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  Object.assign(child, { stdout, stderr, stdin: new PassThrough(), exitCode: null, signalCode: null, pid: MADE_UP_PID, killed: false, kill: vi.fn(() => true) });
  queueMicrotask(() => {
    stdout.end(output);
    stderr.end(diagnostics);
    child["exitCode"] = code;
    child.emit("exit", code, null);
    child.emit("close", code, null);
  });
  return child;
}

function hangingChild(): EventEmitter & Record<string, unknown> {
  const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const kill = vi.fn(() => {
    stdout.end();
    stderr.end();
    Object.assign(child, { exitCode: 1 });
    queueMicrotask(() => { child.emit("exit", 1, null); child.emit("close", 1, null); });
    return true;
  });
  Object.assign(child, { stdout, stderr, stdin: new PassThrough(), exitCode: null, signalCode: null, pid: 4243, killed: false, kill });
  return child;
}

function directoryHoldHelper() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const channel = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    pid: 4244, stdin, stdout, stdio: [stdin, stdout, null, channel], kill: vi.fn(() => true),
  });
  let closed = false;
  return {
    child,
    channel,
    close() {
      if (closed) return;
      closed = true;
      stdin.destroy();
      stdout.destroy();
      channel.destroy();
      child.emit("exit", 1, null);
      child.emit("close", 1, null);
    },
  };
}

function childWithSpawnError(error: Error): EventEmitter {
  // A failed spawn can emit an error with no pid or close event.
  const child = new EventEmitter();
  Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, pid: undefined, kill: vi.fn(() => false) });
  queueMicrotask(() => child.emit("error", error));
  return child;
}

const PARSED = JSON.stringify({
  errors: [], redirections: [], unsupported: [], members: [],
  commands: [{
    name: "Write-Output",
    arguments: [{ kind: "literal", text: "Write-Output", value: "Write-Output" }, { kind: "literal", text: "hi", value: "hi" }],
    text: "Write-Output hi",
  }],
});

let confirmationClock = 0;
/** Moves past any interval an earlier shared-backend confirmation left behind, and holds the clock there. */
function passConfirmationInterval(): void {
  confirmationClock += 3_600_000;
  vi.spyOn(performance, "now").mockImplementation(() => confirmationClock);
}

function bootMxcShells(): void {
  setProcessPlatform("win32");
  setShellSandboxRequestedAtBoot(true);
  setActiveSandboxCapability(windowsProxyOnlyCapability());
  const { substrate } = planWindowsSandbox({
    shellRequested: true,
    workerRequested: false,
    mxc: { state: "available" },
    windowsBuild: "10.0.26300.9711",
  });
  setWindowsSandboxSubstrate(substrate, mxcShellCapability());
}

function context(toolUseId: string): ToolExecutionContext {
  return {
    cwd: process.cwd(),
    extraAllowedDirectories: [],
    hostShellExecutionPlan: getHostShellExecutionPlan(),
    metadata: { toolUseId },
  };
}

// The container route goes away mid-flight: the substrate is withdrawn, so no MXC shell capability is published.
const endMxcRoute = (): void => __resetWindowsSandboxSubstrateForTest();

function executePowerShell(toolContext: ToolExecutionContext, command = "Write-Output hi") {
  return new PowerShellTool().execute({ command, timeoutSeconds: 7 }, toolContext);
}

withSourceHostResources();

withTemporaryPolicyHome();

describe("builtin shell — Windows MXC containers", () => {
  it.runIf(ORIGINAL_PLATFORM === "win32").each([1, 2])(
    "refuses a different working directory before container start %i",
    async (start) => {
      bootMxcShells();
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-cwd-admission-")));
      const cwd = join(root, "work");
      mkdirSync(cwd);
      let starts = 0;
      sandboxHomeMock.onCreate.mockImplementation(() => {
        if (++starts !== start) return;
        renameSync(cwd, join(root, "original"));
        mkdirSync(cwd);
      });
      try {
        const identity = captureShellWorkingDirectoryIdentity(cwd);
        if (identity === undefined) throw new Error("Fixture cwd was not admitted");
        const result = await executePowerShell({ ...context("mxc-cwd-admission"), cwd, windowsContainerShellCwd: identity });
        expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
        expect(childProcessMock.spawn).toHaveBeenCalledTimes(start - 1);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.runIf(ORIGINAL_PLATFORM === "win32")("starts a part of a git line in a subfolder with that folder's identity", async () => {
    bootMxcShells();
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-git-part-")));
    const sub = join(root, "sub");
    mkdirSync(sub);
    try {
      const identity = captureShellWorkingDirectoryIdentity(root);
      if (identity === undefined) throw new Error("Fixture folder was not admitted");
      const line = { ...context("mxc-git-part"), cwd: root, windowsContainerShellCwd: identity };
      const start = (folder: string, ctx: ToolExecutionContext) => new PowerShellTool().execute({ command: "Write-Output hi", timeoutSeconds: 7, cwd: folder }, ctx);
      // With the identity of the line's folder it is refused.
      expect(await start(sub, line)).toMatchObject({ isError: true });
      for (const folder of [sub, root]) {
        const started = await start(folder, unattendedGitPartContext(line, root, folder));
        expect(started, `${folder} ${started.output}`).toMatchObject({ isError: false });
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  describe("a command launch's path questions", { skip: ORIGINAL_PLATFORM !== "win32" }, () => {
    let root: string;
    let project: string;
    beforeEach(() => {
      // Other tests create children in tmpdir() between inventory and verification.
      // A changed ancestor correctly triggers another pin, skewing the launch comparison.
      root = realpathSync.native(mkdtempSync(join(dirname(tmpdir()), "mxc-path-questions-")));
      project = join(root, "project");
      mkdirSync(project);
    });
    afterEach(async () => {
      vi.restoreAllMocks();
      await cleanupTmpDir(root);
    });

    /** Runs a command in the project and records each question, in order, with whether the session was asked. */
    async function questions(session: boolean, answered?: (paths: readonly string[]) => void) {
      bootMxcShells();
      const asked: { paths: readonly string[]; session: boolean }[] = [];
      let depth = 0;
      vi.spyOn(bootPathFacts, "withWindowsRuntimePathFacts").mockImplementation((check) => {
        if (!session) return check();
        depth += 1;
        try { return check(); } finally { depth -= 1; }
      });
      const read = windowsPathFacts.pinWindowsPaths;
      vi.spyOn(windowsPathFacts, "pinWindowsPaths").mockImplementation((paths, options) => {
        const rows = read(paths, options);
        // Each launch has its own HOME.
        asked.push({ paths: paths.map(path => path.replace(/ave-sandbox-[^\\]+/giu, "HOME")), session: depth > 0 });
        answered?.(paths);
        return rows;
      });
      const result = await new PowerShellTool().execute({ command: "Write-Output hi", timeoutSeconds: 7, cwd: project }, { ...context("path-questions"), cwd: project });
      vi.mocked(bootPathFacts.withWindowsRuntimePathFacts).mockRestore();
      vi.mocked(windowsPathFacts.pinWindowsPaths).mockRestore();
      return { result, asked };
    }

    it("asks the same questions in the same order, each of them in the session", async () => {
      // The first run of a process also checks its home once.
      await questions(false);
      const alone = await questions(false);
      const held = await questions(true);
      expect(held.result, held.result.output).toMatchObject({ isError: false });
      expect(held.asked.length).toBeGreaterThan(4);
      expect(held.asked.map(({ paths }) => paths)).toEqual(alone.asked.map(({ paths }) => paths));
      expect(held.asked.filter(question => !question.session)).toEqual([]);
    });

    it("refuses a working folder replaced between two questions", async () => {
      let replaced = false;
      const { result } = await questions(true, () => {
        // The parser is prepared first; the command's own questions follow.
        if (replaced || mxcLaunchMock.prepare.mock.calls.length !== 1 || vi.mocked(holdHostShellSpawnDirectory).mock.calls.length !== 1) return;
        replaced = true;
        renameSync(project, join(root, "moved"));
        mkdirSync(project);
      });
      expect(replaced).toBe(true);
      expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
      expect(result.output).toBe(`PowerShell spawn failed: ${new HostShellDirectoryHoldError().message}`);
      expect(mxcLaunchMock.prepare).toHaveBeenCalledOnce();
    });
  });

  it.runIf(ORIGINAL_PLATFORM === "win32").each(["leaf", "ancestor"] as const)(
    "keeps the admitted %s immovable after activating the parser and payload",
    async (component) => {
      bootMxcShells();
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-cwd-activation-")));
      const parent = join(root, "parent");
      const cwd = join(parent, "work");
      const marker = join(cwd, "marker");
      mkdirSync(cwd, { recursive: true });
      writeFileSync(marker, "admitted");
      const actual = await vi.importActual<typeof import("../../permissions/host-shell-execution-permit.js")>(
        "../../permissions/host-shell-execution-permit.js",
      );
      const fakeHold = vi.mocked(holdHostShellSpawnDirectory).getMockImplementation();
      const activate = mxcLaunchMock.activate.getMockImplementation();
      if (!fakeHold || !activate) throw new Error("Missing shell fixture");
      vi.mocked(holdHostShellSpawnDirectory).mockImplementation(async (authorization, identity) => {
        const native = await actual.holdHostShellSpawnDirectory(authorization, identity);
        return { ...await fakeHold(authorization, identity), assertHeld: native.assertHeld, dispose: native.dispose };
      });
      const { readFileSync } = await import("node:fs");
      const move = vi.fn(() => renameSync(component === "leaf" ? cwd : parent, join(root, "replacement")));
      mxcLaunchMock.activate.mockImplementation((assertSpawnDirectory?: () => void) => {
        assertSpawnDirectory?.();
        expect(move).toThrow();
        expect(readFileSync(marker, "utf8")).toBe("admitted");
        return activate();
      });
      try {
        expect((await executePowerShell({ ...context("mxc-cwd-activation"), cwd })).isError).toBe(false);
        expect(move).toHaveBeenCalledTimes(2);
      } finally {
        mxcLaunchMock.activate.mockImplementation(activate);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("classifies from the MXC parser without looking up the output code page", async () => {
    bootMxcShells();
    const lookup = vi.spyOn(pathKindLauncher, "queryWindowsOemCodePage").mockResolvedValue(949);
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    try {
      const plan = context("parser-code-page").hostShellExecutionPlan;
      if (!plan) throw new Error("Expected the container plan");
      expect(await parsePowerShellAstBeforeCard("Write-Output hi", cwd, plan, "parser-code-page")).toBeDefined();
      expect(lookup).not.toHaveBeenCalled();
    } finally {
      lookup.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("uses a permit's admitted cwd for both starts and preserves a command exit 125", async () => {
    bootMxcShells();
    const ctx = context("mxc-permit-cwd");
    const plan = ctx.hostShellExecutionPlan;
    if (plan === undefined) throw new Error("Missing container plan");
    const binding = buildHostShellExecutionPermitBinding({
      plan, toolName: "powershell", toolUseId: "mxc-permit-cwd", rawInput: { command: "Write-Output hi", timeoutSeconds: 7 },
      executionCwd: ctx.cwd, extraAllowedDirectories: [],
    });
    if (binding?.cwdIdentity === undefined) throw new Error("Missing approved directory identity");
    recordHostShellPolicyAuthorization(binding, undefined);
    const permit = mintHostShellExecutionPermit({ plan, binding, answer: undefined });
    if (permit === undefined) throw new Error("Missing container shell permit");
    const hold = vi.mocked(holdHostShellSpawnDirectory);
    const fakeHold = hold.getMockImplementation();
    if (!fakeHold) throw new Error("Missing hold fixture");
    hold.mockImplementation(async (authorization, identity) => ({
      ...await fakeHold(authorization, identity),
      bind: (child) => {
        const verdict = deferred<WindowsHoldVerdict>();
        child.once("exit", () => { verdict.resolve({ kind: "ok", stopped: false }); });
        return { verdict: verdict.promise, stop: () => verdict.promise };
      },
    }));
    childProcessMock.spawn.mockImplementation((_command: string, args: readonly string[]) =>
      args.includes(PARSER_REQUEST) ? fakeChild(PARSED, 0) : fakeChild(CONTAINER_OUTPUT, 125));
    const result = await executePowerShell({ ...ctx, hostShellExecutionPermit: permit });
    expect(hold).toHaveBeenNthCalledWith(1, undefined, binding.cwdIdentity);
    expect(hold).toHaveBeenNthCalledWith(2, { cwdIdentity: binding.cwdIdentity }, binding.cwdIdentity);
    expect(result).toMatchObject({ isError: true, metadata: { sandboxed: true, returncode: 125 } });
    expect(result.notice).toBeUndefined();
  });

  it.runIf(ORIGINAL_PLATFORM === "win32").each([true, false])(
    "shows the saved-session read notice only for a read operand (read=%s)",
    async (read) => {
      bootMxcShells();
      const sessionRoot = getConfiguredSessionReadRoot();
      if (sessionRoot === undefined) throw new Error("Expected a configured session root");
      const path = join(sessionRoot, "session.jsonl");
      const name = read ? "Get-Content" : "Write-Output";
      const command = `${name} '${path}'`;
      const parsed = JSON.stringify({
        errors: [], redirections: [], unsupported: [], members: [],
        commands: [{ name, text: command, arguments: [
          { kind: "literal", text: name, value: name },
          { kind: "literal", text: `'${path}'`, value: path },
        ] }],
      });
      childProcessMock.spawn.mockImplementation((_file, argv: readonly string[]) => argv.includes(PARSER_REQUEST)
        ? fakeChild(parsed, 0)
        : fakeChild(read ? "Access is denied" : path, read ? 1 : 0));
      const result = await executePowerShell(context("saved-session-notice"), command);
      expect(result).toMatchObject({ isError: read, metadata: { sandboxed: true } });
      const notice = t("sandboxPolicy.savedSessionReadWithheld");
      if (read) expect(result.output).toContain(notice);
      else expect(result.output).not.toContain(notice);
      const launch = mxcLaunchMock.prepare.mock.lastCall?.[0] as PrepareMxcShellLaunchInput | undefined;
      if (launch === undefined) throw new Error("Expected the command launch policy");
      expect(launch.filesystem.allowRead.some((entry) => mxcWindows.isWindowsPathAtOrUnder(entry, sessionRoot))).toBe(false);
      expect(launch.filesystem.floorPierces).toEqual([]);
    },
  );

  it("refuses a prepared parser when the container route ends before native spawn", async () => {
    bootMxcShells();
    const prepare = mxcLaunchMock.prepare.getMockImplementation();
    if (!prepare) throw new Error("Container preparation fixture is unavailable");
    mxcLaunchMock.prepare.mockImplementation(async (input, lifecycle) => {
      const launch = await prepare(input, lifecycle);
      endMxcRoute();
      return launch;
    });
    const result = await executePowerShell(context("route-ended-during-parser"));
    expect(result.isError).toBe(true);
    expect(mxcLaunchMock.prepare).toHaveBeenCalledOnce();
    expect(childProcessMock.spawn.mock.calls.some(([file]) => file === WXC_EXEC)).toBe(false);
    expect(mxcLaunchMock.release).toHaveBeenCalledOnce();
  });

  it("refuses the command when the container route ends after its parser completed", async () => {
    bootMxcShells();
    const prepare = mxcLaunchMock.prepare.getMockImplementation();
    if (!prepare) throw new Error("Container preparation fixture is unavailable");
    mxcLaunchMock.prepare.mockImplementation(async (input, lifecycle) => {
      const launch = await prepare(input, lifecycle);
      if (!isParserLaunch(input)) endMxcRoute();
      return launch;
    });
    const result = await executePowerShell(context("route-ended-before-command"));
    expect(result.isError).toBe(true);
    expect(mxcLaunchMock.prepare).toHaveBeenCalledTimes(2);
    expect(childProcessMock.spawn.mock.calls.filter(([file]) => file === WXC_EXEC)).toHaveLength(1);
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
  });

  it("refuses the command at admission, as an unavailable spawn, when the container route ends while its parser runs", async () => {
    bootMxcShells();
    const spawn = childProcessMock.spawn.getMockImplementation();
    if (spawn === undefined) throw new Error("Missing child spawn fixture");
    childProcessMock.spawn.mockImplementation((file: string, args: readonly string[], options: unknown) => {
      if (args.includes(PARSER_REQUEST)) endMxcRoute();
      return spawn(file, args, options);
    });
    const result = await executePowerShell(context("route-ended-at-command-admission"));
    expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
    expect(result.output).toBe("PowerShell spawn failed: container shell route is no longer available");
    // Only the parser was prepared: the command stopped before allocating anything.
    expect(mxcLaunchMock.prepare).toHaveBeenCalledOnce();
    expect(sandboxHomeMock.onCreate).toHaveBeenCalledOnce();
  });

  beforeEach(() => {
    _resetParserContainerRulesForTest();
    vi.mocked(holdHostShellSpawnDirectory).mockImplementation(async (_authorization, identity) => ({
      assertHeld() {}, command: (executable, args) => ({ executable, args: [...args] }),
      launcherArgs: identity === undefined ? [] : ["--hold"],
      stdio: identity === undefined ? undefined : ["pipe", "pipe", "pipe", "pipe", "pipe"],
      bind: () => undefined, dispose() {},
    }));
    vi.stubEnv("SystemRoot", "C:\\Windows");
    installationMock.resolve.mockReturnValue({ executable: String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
      kind: "windows-powershell", assertStillValid: () => {} });
    shellResolver.__resetShellResolverCache();
    childProcessMock.execFileSync.mockImplementation((_file, args: readonly string[]) =>
      args.join(" ").includes("AVE_PROBE_RHS") ? "parent\0AB가😀\0" : "__ave_shell_ok__");
    childProcessMock.spawn.mockImplementation((_command: string, args: readonly string[]) =>
      args.includes(PARSER_REQUEST) ? fakeChild(PARSED, 0) : fakeChild(`${CONTAINER_OUTPUT}\n`, 0));
    mxcLaunchMock.activate.mockImplementation(() => backendEvidence.observeWindowsBackend("container"));
    mxcLaunchMock.prepare.mockImplementation(async (input: { commandLine: string }, lifecycle: ContainedShellLifecycle) => {
      lifecycle.defer(mxcLaunchMock.release);
      return {
        argv: [WXC_EXEC, "--config-base64", isParserLaunch(input) ? PARSER_REQUEST : "eyJ9"],
        proxyPort: 51234,
        activate: mxcLaunchMock.activate,
        bindChild: mxcLaunchMock.bindChild,
      };
    });
  });

  afterEach(() => {
    setAgentTerminalObservationSink(undefined);
    vi.unstubAllEnvs();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
    __resetWindowsSandboxSubstrateForTest();
    shellResolver.__resetShellResolverCache();
    setProcessPlatform(ORIGINAL_PLATFORM);
    childProcessMock.spawn.mockReset();
    childProcessMock.execFileSync.mockReset();
    childProcessMock.holdDirectory.mockReset();
    mxcLaunchMock.prepare.mockReset();
    mxcLaunchMock.release.mockClear();
    sandboxHomeMock.onCreate.mockReset();
    sandboxHomeMock.onCreated.mockReset();
    sandboxHomeMock.onCleanup.mockReset();
    installationMock.resolve.mockReset();
    vi.mocked(holdHostShellSpawnDirectory).mockReset();
    vi.restoreAllMocks();
  });

  it.runIf(ORIGINAL_PLATFORM === "win32")("queries each drive once per mandatory write-policy pass", async () => {
    bootMxcShells();
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-write-policy-")));
    const compose = sandboxWritePolicy.buildMandatorySandboxWritePolicy;
    const driveQueries: string[][] = [];
    vi.spyOn(sandboxWritePolicy, "buildMandatorySandboxWritePolicy").mockImplementation((...args) => {
      const drives: string[] = [];
      driveQueries.push(drives);
      const query = vi.spyOn(windowsDriveLocality, "queryDriveIdentity").mockImplementation((drive) => {
        drives.push(drive);
        return { local: true };
      });
      try { return compose(...args); }
      finally { query.mockRestore(); }
    });
    try {
      const result = await executePowerShell({ ...context("write-policy-drive-queries"), cwd: root, extraAllowedDirectories: [root] });
      expect(result.isError).toBe(false);
      expect(driveQueries).toHaveLength(2);
      for (const drives of driveQueries) {
        expect(drives).toContain(win32.parse(root).root.slice(0, 2).toUpperCase());
        expect(drives).toHaveLength(new Set(drives).size);
      }
      const launch = mxcLaunchMock.prepare.mock.lastCall?.[0] as PrepareMxcShellLaunchInput | undefined;
      expect(launch?.filesystem.denyWrite.map(path => path.toLowerCase())).toContain(join(root, ".envrc").toLowerCase());
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(ORIGINAL_PLATFORM === "win32")("queries the workspace drive once for the parser write roots", async () => {
    bootMxcShells();
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-parser-roots-")));
    const drive = win32.parse(root).root.slice(0, 2).toUpperCase();
    const queries = vi.spyOn(windowsDriveLocality, "queryDriveIdentity");
    const filter = sandboxWriteJail.containerShellAllowedDirectories;
    const derive = sandboxWriteJail.deriveSandboxWritePaths;
    let firstQuery = 0;
    const counts: number[] = [];
    vi.spyOn(sandboxWriteJail, "containerShellAllowedDirectories").mockImplementation((...args) => {
      firstQuery = queries.mock.calls.length;
      return filter(...args);
    });
    vi.spyOn(sandboxWriteJail, "deriveSandboxWritePaths").mockImplementation((...args) => {
      const result = derive(...args);
      counts.push(queries.mock.calls.slice(firstQuery).filter(([queried]) => queried === drive).length);
      return result;
    });
    try {
      expect((await executePowerShell({ ...context("parser-write-roots"), cwd: root, extraAllowedDirectories: [root] })).isError).toBe(false);
      expect(counts[0]).toBe(1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.runIf(ORIGINAL_PLATFORM === "win32")("queries each drive once while composing the sensitive write floor", async () => {
    bootMxcShells();
    const compose = osSandbox.getDefaultSensitiveWriteDenyPaths;
    const queriesByPass: string[][] = [];
    vi.spyOn(osSandbox, "getDefaultSensitiveWriteDenyPaths").mockImplementation((...args) => {
      const query = vi.spyOn(windowsDriveLocality, "queryDriveIdentity");
      try { return compose(...args); }
      finally {
        queriesByPass.push(query.mock.calls.map(([drive]) => drive));
        query.mockRestore();
      }
    });
    expect((await executePowerShell(context("sensitive-write-floor"))).isError).toBe(false);
    expect(queriesByPass).toHaveLength(2);
    for (const queries of queriesByPass) {
      expect(queries.length).toBeGreaterThan(0);
      expect(queries).toEqual([...new Set(queries)]);
    }
  });

  it("reports parser preparation timing without invocation data", async () => {
    bootMxcShells();
    vi.spyOn(logger, "isLevelEnabled").mockReturnValue(true);
    const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
    expect((await executePowerShell(context("parser-timing"))).isError).toBe(false);
    const records = debug.mock.calls.filter(([, message]) => message === "Windows PowerShell launch timing").map(([data]) => data);
    const stages = ["parser-write-roots-ready", "parser-installation-ready", "parser-home-ready", "parser-cwd-hold-ready",
      "parser-powershell-ready", "parser-read-policy-ready", "parser-sensitive-write-floor-ready", "parser-write-policy-ready", "parser-launch"];
    expect(records.slice(0, stages.length)).toEqual(stages.map(stage => ({ id: expect.any(Number), stage, elapsedMs: expect.any(Number) })));
  });

  it.each([false, true])("observes only the caller command when launch admission fails: %s", async (refused) => {
    bootMxcShells();
    const write = vi.fn();
    const finish = vi.fn();
    const bindEgress = vi.fn();
    const start = vi.fn<AgentTerminalObservationSink["start"]>(() => {
      if (refused) endMxcRoute();
      return { signal: new AbortController().signal, write, finish, bindEgress, releaseHeldOutput: vi.fn(), revoke: vi.fn() };
    });
    setAgentTerminalObservationSink({ start, egress: vi.fn(), releaseSessions: vi.fn() });
    const identity = { sessionId: "observed-shell", turnId: "observed-turn", toolUseId: "ps-observed" };
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-observed-")));
    try {
      const result = await runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation({ ...identity, commandRoute: { kind: "contained", backend: "process-container" } },
        () => executePowerShell(
          { ...context(identity.toolUseId), cwd, metadata: { ...context(identity.toolUseId).metadata, sessionId: identity.sessionId } })));
      expect(result.isError).toBe(refused);
      expect(mxcLaunchMock.prepare).toHaveBeenCalledTimes(2);
      expect(start).toHaveBeenCalledExactlyOnceWith(identity, expect.objectContaining({ kind: "shell", command: "Write-Output hi", cwd,
        sandbox: { mode: "isolated", detail: "filesystem/process confinement" },
        route: { kind: "contained", backend: "process-container" } }));
      if (refused) {
        expect(childProcessMock.spawn.mock.calls.filter(([file]) => file === WXC_EXEC)).toHaveLength(1);
        expect(write).not.toHaveBeenCalled();
        expect(finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason: "container-refused" });
      } else {
        expect(write.mock.calls.map((call) => call[0]).join("")).toBe(`${CONTAINER_OUTPUT}\n`);
        expect(finish).toHaveBeenCalledExactlyOnceWith({ kind: "ran", exitCode: 0 });
      }
      expect(bindEgress).toHaveBeenCalledExactlyOnceWith(mxcLaunchMock.prepare.mock.calls[1][0].egressToken);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it.each([
    ["the same text", "Write-Output hi", "same", 1],
    ["another text", "Write-Output other", "same", 2],
    ["another working directory", "Write-Output hi", "cwd", 2],
    ["another plan", "Write-Output hi", "plan", 2],
  ] as const)("takes the parse made before the card for %s instead of launching the parser again", async (_label, parsedText, differs, launches) => {
    bootMxcShells();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const ctx = { ...context("pre-card-parse"), cwd };
    const plan = ctx.hostShellExecutionPlan;
    if (plan === undefined) throw new Error("Expected the container plan");
    ctx.preCardPowerShellParse = { command: parsedText, cwd: differs === "cwd" ? join(cwd, "other") : cwd, plan: differs === "plan" ? { ...plan } : plan,
      ast: normalizePowerShellAstSummary({
      errors: [], redirections: [], unsupported: [], members: [],
      commands: [{ name: "Write-Output", text: parsedText, arguments: [
        { kind: "literal", text: "Write-Output", value: "Write-Output" }, { kind: "literal", text: parsedText.split(" ")[1], value: parsedText.split(" ")[1] },
      ] }],
    }) };
    const result = await executePowerShell(ctx).finally(() => rmSync(cwd, { recursive: true, force: true }));
    expect(result).toMatchObject({ isError: false, metadata: { sandboxed: true } });
    expect(mxcLaunchMock.prepare).toHaveBeenCalledTimes(launches);
    expect(isParserLaunch(mxcLaunchMock.prepare.mock.calls[0]?.[0] as { commandLine: string })).toBe(launches === 2);
    expect(ctx.preCardPowerShellParse).toBeUndefined();
  });

  function pauseParserDirectoryHold(resume = deferred<void>()) {
    const entered = deferred<void>();
    const cleaned = deferred<void>();
    const hold = vi.mocked(holdHostShellSpawnDirectory);
    const holdDirectory = hold.getMockImplementation();
    if (holdDirectory === undefined) throw new Error("Expected the directory hold fixture");
    sandboxHomeMock.onCleanup.mockImplementationOnce(() => cleaned.resolve());
    hold.mockImplementationOnce(async (...args) => {
      entered.resolve();
      await resume.promise;
      return holdDirectory(...args);
    });
    return { entered: entered.promise, release: () => { resume.resolve(); return cleaned.promise; } };
  }

  it.each([
    ["an unbound read", "Get-Content $n", 3_000],
    ["a runtime assignment", "$n = Get-ChildItem; Get-Content $n", 3_000],
    ["a write after a literal assignment", "$n = 'notes.txt'; Set-Content $n 'x'", 3_000],
    ["one bound read", "$n = 'notes.txt'; Get-Content $n", 15_000],
    ["multiple bound reads", "$n = 'one.txt'\n$q = 'two.txt'; Get-Content -LiteralPath $N; Test-Path $q", 15_000],
    ["a text candidate with alternate quotes", "$n = 'notes’ + ’.txt'; Get-Content $n", 15_000],
  ] as const)("bounds an unresponsive parser for %s", async (_label, command, budgetMs) => {
    bootMxcShells();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const plan = context("pre-card-budget").hostShellExecutionPlan;
    if (plan === undefined) throw new Error("Expected the container plan");
    const paused = pauseParserDirectoryHold();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const outcomes = vi.fn();
    const parsing = parsePowerShellAstBeforeCard(command, cwd, plan, "pre-card-budget").then(outcomes);
    try {
      await paused.entered;
      await vi.advanceTimersByTimeAsync(budgetMs - 1);
      expect(outcomes).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(outcomes).toHaveBeenCalledExactlyOnceWith(undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(outcomes).toHaveBeenCalledTimes(1);
      expect(childProcessMock.spawn).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await Promise.all([parsing, paused.release()]);
      rmSync(cwd, { recursive: true, force: true });
    }
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });


  it("keeps the three-second non-candidate budget and settles no later than an abort-and-wait parse", async () => {
    bootMxcShells();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const plan = context("non-candidate-budget").hostShellExecutionPlan;
    if (plan === undefined) throw new Error("Expected the container plan");
    const referenceHold = deferred<void>();
    const paused = pauseParserDirectoryHold(referenceHold);
    const referenceBudget = new AbortController();
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    const start = Date.now();
    const headSettled = vi.fn((ast: unknown) => ({ ast, elapsed: Date.now() - start }));
    const mainSettled = vi.fn((ast: unknown) => ({ ast, elapsed: Date.now() - start }));
    // The previous parse requested abort at 3 s and still awaited its preparation.
    const referenceTimer = setTimeout(() => referenceBudget.abort(), 3_000);
    const reference = referenceHold.promise.then(() => mainSettled(referenceBudget.signal.aborted ? undefined : PARSED));
    const head = parsePowerShellAstBeforeCard("Get-Content $n", cwd, plan, "non-candidate-budget").then(headSettled);
    try {
      await paused.entered;
      await vi.advanceTimersByTimeAsync(2_999);
      expect(headSettled).not.toHaveBeenCalled();
      expect(referenceBudget.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(referenceBudget.signal.aborted).toBe(true);
      expect(headSettled).toHaveBeenCalledExactlyOnceWith(undefined);
      expect(mainSettled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(400);
      referenceHold.resolve();
      await paused.release();
      const [actual, previous] = await Promise.all([head, reference]);
      expect(actual.elapsed).toBeLessThanOrEqual(previous.elapsed);
      expect(actual.ast).toBe(previous.ast);
      expect(actual.ast).toBeUndefined();
    } finally {
      clearTimeout(referenceTimer);
      referenceHold.resolve();
      await Promise.all([head, reference, paused.release()]);
      vi.useRealTimers();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.runIf(ORIGINAL_PLATFORM === "win32")("cancels real parser directory acquisition at the ceiling and drains every discard", async () => {
    bootMxcShells();
    const plan = context("stalled-preparation").hostShellExecutionPlan;
    if (plan === undefined) throw new Error("Expected the container plan");
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const hold = vi.mocked(holdHostShellSpawnDirectory).mockReset();
    const pending = new Set<ReturnType<typeof holdHostShellSpawnDirectory>>();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      for (let run = 0; run < 20; run++) {
        const helper = directoryHoldHelper();
        const acquiring = deferred<void>();
        childProcessMock.holdDirectory.mockImplementation(() => {
          acquiring.resolve();
          return helper.child;
        }).mockClear();
        hold.mockClear();
        const outcome = vi.fn();
        const parsing = parsePowerShellAstBeforeCard("Get-Content $n", cwd, plan, "stalled-preparation").then(outcome);
        try {
          // The real directory inventory runs outside the fake timer queue.
          await Promise.race([acquiring.promise, parsing]);
          await vi.advanceTimersByTimeAsync(2_999);
          expect(childProcessMock.holdDirectory).toHaveBeenCalledOnce();
          const parseDirectory = childProcessMock.holdDirectory.mock.lastCall?.[0];
          const signal = hold.mock.lastCall?.[2];
          const acquisition = hold.mock.results[0]?.value;
          if (parseDirectory === undefined || signal === undefined || acquisition === undefined) {
            throw new Error("Expected an in-flight directory acquisition");
          }
          expect(existsSync(parseDirectory)).toBe(true);
          const listeners = getEventListeners(signal, "abort");
          const removeListener = vi.spyOn(signal, "removeEventListener");
          pending.add(acquisition);
          void acquisition.then(() => pending.delete(acquisition), () => pending.delete(acquisition));
          const admitted = vi.fn();
          const refused = vi.fn();
          void acquisition.then(admitted, refused);
          expect(pending.size).toBe(1);
          expect(vi.getTimerCount()).toBe(2);
          expect(helper.child.kill).not.toHaveBeenCalled();
          expect(outcome).not.toHaveBeenCalled();

          await vi.advanceTimersByTimeAsync(1);
          expect(outcome).toHaveBeenCalledExactlyOnceWith(undefined);
          expect(signal.aborted).toBe(true);
          expect(helper.child.kill).toHaveBeenCalledOnce();
          expect(helper.child.stdin.destroyed).toBe(true);
          expect(helper.child.stdout.destroyed).toBe(true);
          expect(helper.channel.destroyed).toBe(true);
          expect(listeners).toHaveLength(1);
          expect(removeListener).toHaveBeenCalledExactlyOnceWith("abort", listeners[0]);
          expect(getEventListeners(signal, "abort")).toHaveLength(0);
          expect(vi.getTimerCount()).toBe(0);
          expect(pending.size).toBe(1);
          expect(existsSync(parseDirectory)).toBe(true);
          expect(sandboxHomeMock.onCleanup).toHaveBeenCalledTimes(2 * run);

          // The parser ceiling settles while the acquisition is still waiting for the helper's close.
          await vi.advanceTimersByTimeAsync(400);
          helper.close();
          await vi.advanceTimersByTimeAsync(0);
          expect(pending.size).toBe(0);
          expect(admitted).not.toHaveBeenCalled();
          expect(refused).toHaveBeenCalledExactlyOnceWith(expect.any(HostShellDirectoryHoldError));
          expect(outcome).toHaveBeenCalledOnce();
          expect(helper.child.kill).toHaveBeenCalledOnce();
          expect(existsSync(parseDirectory)).toBe(false);
          expect(sandboxHomeMock.onCleanup).toHaveBeenCalledTimes(2 * run + 2);
          const home = sandboxHomeMock.onCleanup.mock.lastCall?.[0];
          if (home === undefined) throw new Error("Expected the sandbox home cleanup");
          expect(existsSync(home)).toBe(false);
          expect(mxcLaunchMock.prepare).not.toHaveBeenCalled();
          expect(childProcessMock.spawn).not.toHaveBeenCalled();
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          helper.close();
          await vi.advanceTimersByTimeAsync(3_000);
          await parsing;
        }
      }
    } finally {
      vi.useRealTimers();
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  it.runIf(ORIGINAL_PLATFORM === "win32")("skips directory acquisition helper spawn for a pre-aborted signal", async () => {
    bootMxcShells();
    const hold = vi.mocked(holdHostShellSpawnDirectory).mockReset();
    const helper = directoryHoldHelper();
    childProcessMock.holdDirectory.mockReturnValue(helper.child);
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    try {
      const identity = captureShellWorkingDirectoryIdentity(cwd);
      if (identity === undefined) throw new Error("Expected an admitted directory identity");
      const acquisition = hold(undefined, identity, AbortSignal.abort()).catch((error: unknown) => error);
      try {
        expect(childProcessMock.holdDirectory).not.toHaveBeenCalled();
        expect(await acquisition).toBeInstanceOf(HostShellDirectoryHoldError);
      } finally {
        helper.close();
        await acquisition;
      }
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.runIf(ORIGINAL_PLATFORM === "win32").each([false, true])("keeps a successful directory acquisition held until disposal (signal=%s)", async (useSignal) => {
    bootMxcShells();
    const hold = vi.mocked(holdHostShellSpawnDirectory).mockReset();
    const helper = directoryHoldHelper();
    childProcessMock.holdDirectory.mockReturnValue(helper.child);
    const cwd = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const identity = captureShellWorkingDirectoryIdentity(cwd);
      if (identity === undefined) throw new Error("Expected an admitted directory identity");
      const facts = pinWindowsPaths([identity.realpath]);
      const controller = new AbortController();
      const acquisition = useSignal ? hold(undefined, identity, controller.signal) : hold(undefined, identity);
      const settlement = acquisition.catch(() => undefined);
      try {
        expect(childProcessMock.holdDirectory).toHaveBeenCalledExactlyOnceWith(identity.realpath);
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(useSignal ? 1 : 0);
        await vi.advanceTimersByTimeAsync(3_001);
        expect(vi.getTimerCount()).toBe(1);
        expect(helper.child.kill).not.toHaveBeenCalled();
        helper.child.stdout.write(`${JSON.stringify(facts)}\n`);
        const admitted = await acquisition;
        expect(vi.getTimerCount()).toBe(0);
        expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
        controller.abort();
        admitted.assertHeld();
        expect(helper.child.kill).not.toHaveBeenCalled();
        const disposal = admitted.dispose();
        expect(helper.child.kill).toHaveBeenCalledOnce();
        helper.close();
        await disposal;
        await admitted.dispose();
        expect(helper.child.kill).toHaveBeenCalledOnce();
      } finally {
        helper.close();
        await settlement;
      }
    } finally {
      vi.useRealTimers();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("leaves the no-parse card and dispatch unchanged when a parser responds after discard", async () => {
    bootMxcShells();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const command = "Get-Content $n.Name";
    const tool = new PowerShellTool();
    const execute = vi.spyOn(tool, "execute");
    const registry = new ToolRegistry();
    registry.register(tool);
    const permissions = new PermissionManager(join(cwd, "permissions.json"));
    permissions.setMode("strict");
    const { gate, cards } = cardGate("deny-once");
    const child = hangingChild();
    const started = deferred<void>();
    const results = vi.fn();
    const decode = vi.spyOn(powerShellAst, "normalizePowerShellAstSummary");
    const lateAst = JSON.stringify({ errors: [], redirections: [], unsupported: [], members: [],
      commands: [{ name: "Get-Content", text: command, arguments: [
        { kind: "literal", text: "Get-Content", value: "Get-Content" }, { kind: "dynamic", text: "$n.Name" },
      ] }],
    });
    Object.assign(child, { kill: vi.fn(() => true) });
    childProcessMock.spawn.mockImplementation((_file: string, args: readonly string[]) => {
      if (!args.includes(PARSER_REQUEST)) return fakeChild("", 0);
      started.resolve();
      return child;
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const batch = new ToolExecutor(registry, undefined, permissions, undefined, gate).executeAll(
      [{ id: "late-parse", name: tool.name, input: { command } }],
      { sessionId: "late-parse", executionCwd: cwd, permissionContext: { trustOrigin: "llm-tool-arg", approvalSurface: "interactive" } },
    ).then(results);
    const finishParser = () => {
      if (child.exitCode !== null) return;
      (child.stdout as PassThrough).end(lateAst);
      (child.stderr as PassThrough).end();
      child.exitCode = 0;
      child.emit("exit", 0, null);
      child.emit("close", 0, null);
    };
    try {
      await started.promise;
      expect(cards()).toHaveLength(0);
      await vi.advanceTimersByTimeAsync(3_000);
      await vi.waitFor(() => expect(results).toHaveBeenCalledOnce());
      const originalCards = structuredClone(cards());
      expect(originalCards).toHaveLength(1);
      expect(execute).not.toHaveBeenCalled();
      expect(mxcLaunchMock.prepare.mock.calls.map(([input]) => isParserLaunch(input as { commandLine: string }))).toEqual([true]);

      finishParser();
      await vi.advanceTimersByTimeAsync(0);
      expect(mxcLaunchMock.release).toHaveBeenCalledOnce();
      expect(cards()).toEqual(originalCards);
      expect(results).toHaveBeenCalledOnce();
      expect(execute).not.toHaveBeenCalled();
      expect(decode).not.toHaveBeenCalled();
      expect(mxcLaunchMock.prepare).toHaveBeenCalledOnce();
    } finally {
      finishParser();
      decode.mockRestore();
      gate.disposeAll();
      await vi.advanceTimersByTimeAsync(3_000);
      await batch;
      vi.useRealTimers();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it.each([
    ["Get-Content $n", TOOL_TIMEOUT_POLICY.windowsPowerShellPreCardParseMs, 0],
    ["$n = 'notes.txt'; Get-Content $n", TOOL_TIMEOUT_POLICY.windowsPowerShellVariableReadPreCardParseMs, 1],
  ] as const)("discards the parser response at the elapsed cutoff for %s", async (command, budgetMs, overdueMs) => {
    bootMxcShells();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const plan = context("elapsed-parse").hostShellExecutionPlan;
    if (plan === undefined) throw new Error("Expected the container plan");
    const response = JSON.stringify({
      errors: [], redirections: [], unsupported: [], members: [],
      literalAssignments: command.startsWith("$n =") ? [{ start: 0, end: command.indexOf(";"), name: "n", value: "notes.txt" }] : [],
      commands: [{ name: "Get-Content", text: "Get-Content $n", arguments: [
        { kind: "literal", text: "Get-Content", value: "Get-Content" }, { kind: "dynamic", text: "$n" },
      ] }],
    });
    const clock = vi.spyOn(performance, "now").mockReturnValue(100);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    childProcessMock.spawn.mockImplementation(() => {
      // Only the monotonic clock moves. The completion can win the timer race.
      clock.mockReturnValue(100 + budgetMs + overdueMs);
      return fakeChild(response, 0);
    });
    try {
      const parsed = await parsePowerShellAstBeforeCard(command, cwd, plan, "elapsed-parse");
      expect(mxcLaunchMock.prepare.mock.calls.map(([input]) => isParserLaunch(input as { commandLine: string }))).toEqual([true]);
      expect(mxcLaunchMock.release).toHaveBeenCalledTimes(1);
      expect(parsed).toBeUndefined();
    } finally {
      vi.useRealTimers();
      clock.mockRestore();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("preserves parent cancellation while the contained parser is preparing", async () => {
    bootMxcShells();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const plan = context("cancelled-parse").hostShellExecutionPlan;
    if (plan === undefined) throw new Error("Expected the container plan");
    const paused = pauseParserDirectoryHold();
    const parent = new AbortController();
    const cancelled = new Error("Parent cancelled");
    const parsing = parsePowerShellAstBeforeCard("Get-Content $n", cwd, plan, "cancelled-parse", parent.signal);
    try {
      await paused.entered;
      parent.abort(cancelled);
      await expect(parsing).rejects.toBe(cancelled);
    } finally {
      await Promise.all([parsing.catch(() => undefined), paused.release()]);
      rmSync(cwd, { recursive: true, force: true });
    }
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it("parses fresh after the parse before the card gives up, runs an ordinary command and refuses a dynamic operand", async () => {
    bootMxcShells();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    // Each parse after consent answers past the card's budget, which stays lowered: it runs on the command's own timeout.
    const slow = (output: string) => {
      const child = hangingChild();
      setTimeout(() => {
        (child.stdout as PassThrough).end(output);
        (child.stderr as PassThrough).end();
        Object.assign(child, { exitCode: 0 });
        child.emit("exit", 0, null);
        child.emit("close", 0, null);
      }, 300);
      return child;
    };
    _setPreCardParseBudgetForTest(100);
    try {
      const plan = context("pre-card-gave-up").hostShellExecutionPlan;
      if (plan === undefined) throw new Error("Expected the container plan");
      const launch = childProcessMock.spawn.getMockImplementation();
      if (launch === undefined) throw new Error("Expected the launch mock");
      const paused = pauseParserDirectoryHold();
      const parsing = parsePowerShellAstBeforeCard("Write-Output hi", cwd, plan, "pre-card-gave-up");
      try {
        await paused.entered;
        expect(await parsing).toBeUndefined();
      } finally {
        await paused.release();
      }
      childProcessMock.spawn.mockImplementation((file: string, args: readonly string[], options: unknown) =>
        args.includes(PARSER_REQUEST) ? slow(PARSED) : launch(file, args, options));
      mxcLaunchMock.prepare.mockClear();
      const ran = await executePowerShell({ ...context("pre-card-gave-up"), cwd });
      expect(ran).toMatchObject({ isError: false, metadata: { sandboxed: true } });
      expect(mxcLaunchMock.prepare).toHaveBeenCalledTimes(2);
      expect(isParserLaunch(mxcLaunchMock.prepare.mock.calls[0]?.[0] as { commandLine: string })).toBe(true);
      const dynamic = JSON.stringify({ errors: [], redirections: [], unsupported: [], members: [], commands: [{ name: "Get-Content", text: "Get-Content $n", arguments: [
        { kind: "literal", text: "Get-Content", value: "Get-Content" }, { kind: "dynamic", text: "$n" }] }] });
      childProcessMock.spawn.mockImplementation((_file: string, args: readonly string[]) =>
        args.includes(PARSER_REQUEST) ? slow(dynamic) : fakeChild(`${CONTAINER_OUTPUT}\n`, 0));
      const refused = await executePowerShell({ ...context("pre-card-gave-up-dynamic"), cwd }, "Get-Content $n");
      expect(refused).toMatchObject({ isError: true });
      expect(refused.output).toContain("$n");
    } finally {
      _setPreCardParseBudgetForTest();
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  describe("a command prepared on its parser's complete answer", () => {
    const ANSWER = `${PARSED}\r\n`;
    const REFUSED = `${JSON.stringify({ errors: [], redirections: [], unsupported: [], members: [], commands: [{ name: "Get-Content", text: "Get-Content $n",
      arguments: [{ kind: "literal", text: "Get-Content", value: "Get-Content" }, { kind: "dynamic", text: "$n" }] }] })}\r\n`;
    type HeldParser = { write(text: string): void; end(code: number): void; readonly stopped: () => void };

    /** Every parser stays open until its row ends it; a stop ends it with code 1, as the real one does. */
    function holdParsers(): HeldParser[] {
      const launch = childProcessMock.spawn.getMockImplementation();
      if (launch === undefined) throw new Error("Expected the launch mock");
      const parsers: (HeldParser & { readonly pid: number })[] = [];
      childProcessMock.spawn.mockImplementation((file: string, args: readonly string[], options: unknown) => {
        if (/taskkill\.exe$/iu.test(file)) parsers.find(({ pid }) => args.includes(String(pid)))?.stopped();
        if (!args.includes(PARSER_REQUEST)) return launch(file, args, options);
        const pid = MADE_UP_PID + 1 + parsers.length;
        const child = Object.assign(hangingChild(), { pid });
        const end = (code: number) => {
          (child.stdout as PassThrough).end();
          (child.stderr as PassThrough).end();
          Object.assign(child, { exitCode: code });
          child.emit("exit", code, null);
          child.emit("close", code, null);
        };
        parsers.push({ pid, write: (text) => { (child.stdout as PassThrough).write(text); }, end,
          stopped: vi.fn(() => { queueMicrotask(() => { end(1); }); }) });
        return child;
      });
      return parsers;
    }
    const launches = (parser: boolean) => mxcLaunchMock.prepare.mock.calls
      .filter(([input]) => isParserLaunch(input as { commandLine: string }) === parser).length;
    const homes = () => sandboxHomeMock.onCreate.mock.calls.length;
    /** The parser started last, once there are `count`. */
    const parserStarted = (parsers: HeldParser[], count = 1): Promise<HeldParser> => vi.waitFor(() => {
      const parser = parsers[count - 1];
      if (parser === undefined) throw new Error("Expected the parser's start");
      return parser;
    });
    /** The command has its home and its folder hold, and waits for the parser's end. */
    const prepared = async (count = 2) => {
      await vi.waitFor(() => { expect(holds.taken).toBe(count); });
      await afterQueuedCallbacks();
      await new Promise((resolve) => { setTimeout(resolve, 50); });
    };

    const holds = { taken: 0, given: 0 };
    let cwd: string;
    beforeEach(() => {
      bootMxcShells();
      cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
      Object.assign(holds, { taken: 0, given: 0 });
      vi.mocked(holdHostShellSpawnDirectory).mockImplementation(async () => {
        holds.taken += 1;
        return { assertHeld() {}, command: (executable, args) => ({ executable, args: [...args] }), launcherArgs: ["--hold"],
          stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"], bind: () => undefined, dispose() { holds.given += 1; } };
      });
    });
    afterEach(() => { rmSync(cwd, { recursive: true, force: true }); });

    function nothingStarted(): void {
      expect(launches(false)).toBe(0);
      expect(sandboxHomeMock.onCleanup).toHaveBeenCalledTimes(homes());
      expect(holds.given).toBe(holds.taken);
    }

    /** Executes `command` with the rows that the chat gets. */
    function executeObserved(command?: string, abortSignal?: AbortSignal) {
      const finish = vi.fn();
      setAgentTerminalObservationSink({ start: () => ({ signal: new AbortController().signal, write: vi.fn(), finish, bindEgress: vi.fn(),
        releaseHeldOutput: vi.fn(), revoke: vi.fn() }), egress: vi.fn(), releaseSessions: vi.fn() });
      const identity = { sessionId: "early-observed", turnId: "early-turn", toolUseId: "early-observed-use" };
      const executing = runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation(
        { ...identity, commandRoute: { kind: "contained", backend: "process-container" } },
        () => executePowerShell({ ...context(identity.toolUseId), cwd, abortSignal }, command)));
      return { finish, executing };
    }
    /** The command's own folder hold, the second one, does as `hold` says. */
    function commandHold(hold: () => Promise<never>): void {
      const usual = vi.mocked(holdHostShellSpawnDirectory).getMockImplementation();
      if (usual === undefined) throw new Error("Expected the hold mock");
      vi.mocked(holdHostShellSpawnDirectory).mockImplementationOnce(usual).mockImplementationOnce(hold);
    }

    it("starts after the parser's clean end, and is not launched before it", async () => {
      const parsers = holdParsers();
      const executing = executePowerShell({ ...context("early-clean"), cwd });
      const parser = await parserStarted(parsers);
      parser.write(ANSWER);
      await prepared();
      expect(homes()).toBe(2);
      expect(launches(false)).toBe(0);
      parser.end(0);
      expect(await executing).toMatchObject({ isError: false, metadata: { sandboxed: true } });
      expect([launches(true), launches(false), homes()]).toEqual([1, 1, 2]);
      expect(holds.given).toBe(holds.taken);
    });

    it.each([
      { what: "ends uncleanly", late: "", code: 1, message: "PowerShell parser exited with code 1." },
      { what: "writes more after it", late: "more\r\n", code: 0, message: "PowerShell parser failed: PowerShell parser response is not valid JSON" },
    ])("starts nothing when the parser $what after a good answer", async ({ late, code, message }) => {
      const parsers = holdParsers();
      const executing = executePowerShell({ ...context("early-unclean"), cwd });
      const parser = await parserStarted(parsers);
      parser.write(ANSWER);
      await prepared();
      parser.write(late);
      parser.end(code);
      expect(await executing).toMatchObject({ isError: true, output: message });
      nothingStarted();
    });

    it("gives back what it prepared when the parser hangs after a good answer, and shows the parser's limit", async () => {
      const parsers = holdParsers();
      const executing = new PowerShellTool().execute({ command: "Write-Output hi", timeoutSeconds: 4 }, { ...context("early-hang"), cwd });
      const parser = await parserStarted(parsers);
      parser.write(ANSWER);
      await prepared();
      // The parser still has its folder hold and its HOME.
      await vi.waitFor(() => { expect(holds.given).toBe(1); }, { timeout: 3_000 });
      expect(sandboxHomeMock.onCleanup).toHaveBeenCalledOnce();
      expect(parser.stopped).not.toHaveBeenCalled();
      expect(await executing).toMatchObject({ isError: true, output: "PowerShell parser timed out after 4 seconds." });
      nothingStarted();
    }, 15_000);

    it("prepares afresh when the parser ends cleanly after the wait", async () => {
      const parsers = holdParsers();
      const executing = executePowerShell({ ...context("early-late"), cwd });
      const parser = await parserStarted(parsers);
      parser.write(ANSWER);
      await prepared();
      await vi.waitFor(() => { expect(holds.given).toBe(1); }, { timeout: 3_000 });
      parser.end(0);
      expect(await executing).toMatchObject({ isError: false });
      expect([launches(true), launches(false), homes()]).toEqual([1, 1, 3]);
    }, 15_000);

    it("starts nothing when the request is cancelled between the answer and the end", async () => {
      const abort = new AbortController();
      const parsers = holdParsers();
      const executing = executePowerShell({ ...context("early-cancel"), cwd, abortSignal: abort.signal });
      const parser = await parserStarted(parsers);
      parser.write(ANSWER);
      await prepared();
      abort.abort(new Error("stopped"));
      expect(await executing).toMatchObject({ isError: true, output: "Shell command cancelled." });
      expect(parser.stopped).toHaveBeenCalled();
      nothingStarted();
    });

    it("leaves only the parser's row when the preparation fails before the parser ends uncleanly", async () => {
      const parsers = holdParsers();
      commandHold(() => Promise.reject(new HostShellDirectoryHoldError()));
      const { finish, executing } = executeObserved();
      const parser = await parserStarted(parsers);
      parser.write(ANSWER);
      await vi.waitFor(() => { expect(sandboxHomeMock.onCleanup).toHaveBeenCalledOnce(); });
      await new Promise((resolve) => { setTimeout(resolve, 50); });
      expect(finish).not.toHaveBeenCalled();
      parser.end(1);
      expect(await executing).toMatchObject({ isError: true, output: "PowerShell parser exited with code 1." });
      expect(finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason: "container-refused" });
      nothingStarted();
    });

    it("runs the command without a not-run row when the preparation failed and the parser ends cleanly after the wait", async () => {
      const parsers = holdParsers();
      commandHold(() => Promise.reject(new HostShellDirectoryHoldError()));
      const { finish, executing } = executeObserved();
      const parser = await parserStarted(parsers);
      parser.write(ANSWER);
      await vi.waitFor(() => { expect(sandboxHomeMock.onCleanup).toHaveBeenCalledOnce(); });
      await new Promise((resolve) => { setTimeout(resolve, 2_200); });
      expect(finish).not.toHaveBeenCalled();
      parser.end(0);
      expect(await executing).toMatchObject({ isError: false });
      expect(finish).toHaveBeenCalledOnce();
      expect(finish).not.toHaveBeenCalledWith(expect.objectContaining({ kind: "not-run" }));
      expect(launches(false)).toBe(1);
    }, 15_000);

    it("leaves one row when the request is cancelled during the preparation", async () => {
      const abort = new AbortController();
      const parsers = holdParsers();
      commandHold(() => new Promise((_resolve, reject) => { abort.signal.addEventListener("abort", () => { reject(abort.signal.reason); }, { once: true }); }));
      const { finish, executing } = executeObserved(undefined, abort.signal);
      const parser = await parserStarted(parsers);
      parser.write(ANSWER);
      await vi.waitFor(() => { expect(homes()).toBe(2); });
      abort.abort(new Error("stopped"));
      expect(await executing).toMatchObject({ isError: true, output: "Shell command cancelled." });
      expect(finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason: "container-refused" });
      nothingStarted();
    });

    it("prepares afresh when the rules changed during the wait", async () => {
      const parsers = holdParsers();
      const executing = executePowerShell({ ...context("early-rules"), cwd });
      const parser = await parserStarted(parsers);
      parser.write(ANSWER);
      await prepared();
      vi.stubEnv("AVE_EARLY_RULES_ROW", "changed");
      parser.end(0);
      expect(await executing).toMatchObject({ isError: false });
      expect([launches(true), launches(false), homes()]).toEqual([1, 1, 3]);
    });

    it("keeps two commands at once to their own parsers", async () => {
      const parsers = holdParsers();
      const first = executePowerShell({ ...context("early-first"), cwd });
      const firstParser = await parserStarted(parsers);
      const second = executePowerShell({ ...context("early-second"), cwd });
      const secondParser = await parserStarted(parsers, 2);
      firstParser.write(ANSWER);
      secondParser.write(ANSWER);
      await prepared(4);
      secondParser.end(0);
      expect(await second).toMatchObject({ isError: false });
      expect(launches(false)).toBe(1);
      firstParser.end(1);
      expect(await first).toMatchObject({ isError: true, output: "PowerShell parser exited with code 1." });
      expect(launches(false)).toBe(1);
    });

    it.each([
      { what: "its end mark", part: PARSED, rest: "\r\n" },
      { what: "its last part", part: `${PARSED.slice(0, 40)}\n`, rest: PARSED.slice(40) },
    ])("prepares nothing on an answer without $what", async ({ part, rest }) => {
      const parsers = holdParsers();
      const executing = executePowerShell({ ...context("early-part"), cwd });
      const parser = await parserStarted(parsers);
      parser.write(part);
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      expect([homes(), holds.taken]).toEqual([1, 1]);
      parser.write(rest);
      parser.end(0);
      await executing;
    });

    it("waits for the end of a parse that began before the card", async () => {
      const parsers = holdParsers();
      const ctx = { ...context("early-card"), cwd };
      const plan = ctx.hostShellExecutionPlan;
      if (plan === undefined) throw new Error("Expected the container plan");
      let running: RunningPowerShellParse | undefined;
      _setPreCardParseBudgetForTest(50);
      try {
        expect(await parsePowerShellAstBeforeCard("Write-Output hi", cwd, plan, undefined, undefined,
          { timeoutSeconds: 7, keep: (kept) => { running = kept; } })).toBeUndefined();
      } finally { _setPreCardParseBudgetForTest(); }
      const parser = await parserStarted(parsers);
      const executing = executePowerShell({ ...ctx, runningPowerShellParse: running });
      parser.write(ANSWER);
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      expect([homes(), holds.taken]).toEqual([1, 1]);
      parser.end(0);
      expect(await executing).toMatchObject({ isError: false });
      expect([launches(true), launches(false)]).toEqual([1, 1]);
    });

    it.each([
      { end: 0, reason: "denied" },
      { end: 1, reason: "container-refused" },
    ])("reports a refusal only after the parser's end ($reason)", async ({ end, reason }) => {
      const parsers = holdParsers();
      const { finish, executing } = executeObserved("Get-Content $n");
      const parser = await parserStarted(parsers);
      parser.write(REFUSED);
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      expect(finish).not.toHaveBeenCalled();
      parser.end(end);
      expect((await executing).isError).toBe(true);
      expect(finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason });
      nothingStarted();
    });
  });

  describe("a parse that outlasts the wait before the card", () => {
    const command = "Write-Output hi";

    /** One parse that stays without an answer until `answer` is called, past a wait of 50 ms. */
    async function outlast(ctx: ToolExecutionContext) {
      const plan = ctx.hostShellExecutionPlan;
      const launch = childProcessMock.spawn.getMockImplementation();
      if (plan === undefined || launch === undefined) throw new Error("Expected the container plan and the launch mock");
      const parser = hangingChild();
      let first = true;
      const close = (code: number) => {
        Object.assign(parser, { exitCode: code });
        parser.emit("exit", code, null);
        parser.emit("close", code, null);
      };
      const ended = vi.fn(() => { queueMicrotask(() => { close(1); }); });
      childProcessMock.spawn.mockImplementation((file: string, args: readonly string[], options: unknown) => {
        if (/taskkill\.exe$/iu.test(file) && args.includes(String(parser.pid))) ended();
        if (!args.includes(PARSER_REQUEST) || !first) return launch(file, args, options);
        first = false;
        return parser;
      });
      let running: RunningPowerShellParse | undefined;
      _setPreCardParseBudgetForTest(50);
      expect(await parsePowerShellAstBeforeCard(command, ctx.cwd, plan, undefined, ctx.abortSignal,
        { timeoutSeconds: 7, keep: (kept) => { running = kept; } })).toBeUndefined();
      if (running === undefined) throw new Error("Expected the running parse");
      await vi.waitFor(() => expect(first).toBe(false));
      expect(ended).not.toHaveBeenCalled();
      const answer = () => {
        (parser.stdout as PassThrough).end(PARSED);
        (parser.stderr as PassThrough).end();
        close(0);
      };
      return { running, ended, answer };
    }
    const parserLaunches = () => mxcLaunchMock.prepare.mock.calls
      .filter(([input]) => isParserLaunch(input as { commandLine: string })).length;

    let cwd: string;
    beforeEach(() => {
      bootMxcShells();
      cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    });
    afterEach(() => {
      _setPreCardParseBudgetForTest();
      rmSync(cwd, { recursive: true, force: true });
    });

    it("hands its answer to the tool, which starts no second parser", async () => {
      const ctx = { ...context("outlasting"), cwd };
      const { running, ended, answer } = await outlast(ctx);
      const executing = executePowerShell({ ...ctx, runningPowerShellParse: running });
      answer();
      expect(await executing).toMatchObject({ isError: false, metadata: { sandboxed: true } });
      expect(ended).not.toHaveBeenCalled();
      expect(parserLaunches()).toBe(1);
    });

    it.each([
      { other: "text", change: (running: RunningPowerShellParse) => ({ ...running, command: "Write-Output bye" }) },
      { other: "folder", change: (running: RunningPowerShellParse) => ({ ...running, cwd: join(running.cwd, "other") }) },
      { other: "plan", change: (running: RunningPowerShellParse) => ({ ...running, plan: { ...running.plan } as HostShellExecutionPlan }) },
      { other: "conversation", change: (running: RunningPowerShellParse) => ({ ...running, sessionId: "another" }) },
    ])("is ended and read fresh when it belongs to another $other", async ({ change }) => {
      const ctx = { ...context("outlasting-other"), cwd };
      const { running, ended } = await outlast(ctx);
      expect(await executePowerShell({ ...ctx, runningPowerShellParse: change(running) })).toMatchObject({ isError: false });
      await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
      expect(parserLaunches()).toBe(2);
    });

    it("is not used when the route changed while the tool waited for it", async () => {
      const ctx = { ...context("outlasting-route"), cwd };
      const { running, answer } = await outlast(ctx);
      const executing = executePowerShell({ ...ctx, runningPowerShellParse: running });
      await afterQueuedCallbacks();
      endMxcRoute();
      answer();
      expect((await executing).isError).toBe(true);
      expect(parserLaunches()).toBe(1);
      expect(mxcLaunchMock.prepare).toHaveBeenCalledOnce();
    });

    it("ends with the request that the person stops while the tool waits for it", async () => {
      const abort = new AbortController();
      const ctx = { ...context("outlasting-stopped"), cwd, abortSignal: abort.signal };
      const { running, ended } = await outlast(ctx);
      const executing = executePowerShell({ ...ctx, runningPowerShellParse: running }).catch(() => undefined);
      await afterQueuedCallbacks();
      abort.abort(new Error("stopped"));
      await executing;
      await vi.waitFor(() => expect(ended).toHaveBeenCalledOnce());
      expect(mxcLaunchMock.prepare).toHaveBeenCalledOnce();
    });
  });

  const candidateBudgetMs = TOOL_TIMEOUT_POLICY.windowsPowerShellVariableReadPreCardParseMs;
  it("keeps the host route's parse before the card past the container budget", async () => {
    bootMxcShells();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const plan = getHostShellExecutionPlan("host");
    expect(plan.mode).toBe("plain");
    const paused = pauseParserDirectoryHold();
    const abort = new AbortController();
    const parsing = parsePowerShellAstBeforeCard("Get-Content $n", cwd, plan, "pre-card-host-budget", abort.signal);
    await paused.entered;
    const outcome = await Promise.race([
      parsing.then(() => "settled", () => "settled"),
      new Promise((resolve) => { setTimeout(() => resolve("waiting"), candidateBudgetMs + 1_000); }),
    ]);
    abort.abort(new Error("test done"));
    await Promise.all([parsing.catch(() => undefined), paused.release()]);
    rmSync(cwd, { recursive: true, force: true });
    expect(outcome).toBe("waiting");
  }, candidateBudgetMs + 10_000);

  it("runs a PowerShell command through wxc-exec with this invocation's token and closes its listener after", async () => {
    bootMxcShells();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const result = await executePowerShell({ ...context("ps-mxc-1"), cwd })
      .finally(() => rmSync(cwd, { recursive: true, force: true }));

    expect(result).toMatchObject({ isError: false, metadata: { returncode: 0, sandboxed: true } });
    expect(result.output).toContain(CONTAINER_OUTPUT);
    expect(mxcLaunchMock.prepare).toHaveBeenCalledTimes(2);
    const [parserLaunch] = mxcLaunchMock.prepare.mock.calls[0] as [{ commandLine: string }];
    expect(isParserLaunch(parserLaunch)).toBe(true);
    const [launch] = mxcLaunchMock.prepare.mock.calls[1] as [Record<string, unknown>];
    for (const [prepared] of mxcLaunchMock.prepare.mock.calls as [PrepareMxcShellLaunchInput][]) {
      expect(prepared.directoryHeld).toBe(true);
      const script = Buffer.from(prepared.commandLine.split(" ").at(-1)!, "base64").toString("utf16le");
      expect(prepared.commandLine).toContain("-NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -EncodedCommand");
      expect(script).toContain("$PSModuleAutoLoadingPreference = 'None'");
      expect(script).toContain("[System.IO.Path]::Combine($PSHOME, 'Modules')");
      expect(script).toContain("Microsoft.PowerShell.Core\\Import-Module -Name");
      const encodedCwd = Buffer.from(win32.normalize(prepared.cwd), "utf16le").toString("base64");
      expect(script).toContain(`[System.Convert]::FromBase64String('${encodedCwd}')`);
      expect(prepared.env.PSModulePath).toBe("");
      expect(script).toContain(POWERSHELL_EGRESS_PROXY_PRELUDE);
      expect(prepared.env.AVE_POWERSHELL_LOOPBACK).toContain("RegisterPrefix");
    }
    expect(launch["egressToken"]).toEqual(expect.any(String));
    expect(launch["commandLine"]).toMatch(/WindowsPowerShell\\v1\.0\\powershell\.exe.* -EncodedCommand /);
    expect(launch["cwd"]).toBe(cwd);
    expect(launch["timeoutMs"]).toBe(7000);
    const filesystem = launch["filesystem"] as { allowWrite: string[]; denyWrite: string[] };
    expect(filesystem.allowWrite.length).toBeGreaterThanOrEqual(2);
    expect(filesystem.denyWrite.length).toBeGreaterThan(0);
    // The child's environment is secret-stripped and carries no proxy of its own.
    const env = launch["env"] as Record<string, string>;
    for (const key of Object.keys(env)) expect(key.toLowerCase()).not.toMatch(/_proxy$/);
    expect(env.npm_config_update_notifier).toBe("false");

    expect(childProcessMock.spawn.mock.calls.every((call) => call[0] === WXC_EXEC)).toBe(true);
    const containerSpawn = childProcessMock.spawn.mock.calls.find((call) => call[0] === WXC_EXEC && (call[1] as string[]).at(-1) === "eyJ9");
    if (containerSpawn === undefined) throw new Error("wxc-exec was not spawned");
    expect(containerSpawn[1]).toEqual(["--config-base64", "eyJ9"]);
    expect(containerSpawn[2]).toMatchObject({ shell: false, windowsHide: true, stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"] });
    // The launcher runs from its own directory; the container cwd is in the request.
    expect((containerSpawn[2] as { cwd?: string }).cwd).toBe(String.raw`C:\Program Files\Ave\resources\mxc\x64`);
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
  });

  const parserInput = (prepared: PrepareMxcShellLaunchInput) => ({
    script: Buffer.from(prepared.commandLine.split(" ").at(-1) ?? "", "base64").toString("utf16le"),
    text: readFileSync(join(prepared.sandboxHome ?? "", "command.txt"), "utf8"),
  });

  it.each([
    ["before the card", 20], ["before the card", 1_500], ["before the card", 40_000],
    ["after consent", 20], ["after consent", 1_500], ["after consent", 40_000],
  ] as const)("gives the parser its text outside the command line %s for %i characters", async (launch, length) => {
    bootMxcShells();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const command = "Write-Output '사진';".repeat(length).slice(0, length);
    const prepare = mxcLaunchMock.prepare.getMockImplementation();
    const seen: ReturnType<typeof parserInput>[] = [];
    const lengths: number[] = [];
    mxcLaunchMock.prepare.mockImplementation((input: PrepareMxcShellLaunchInput, ...rest: unknown[]) => {
      if (isParserLaunch(input)) {
        seen.push(parserInput(input));
        const folder = Buffer.from(win32.normalize(input.cwd), "utf16le").toString("base64");
        lengths.push(input.commandLine.length);
        expect(seen.at(-1)?.script.replace(folder, "")).not.toContain(Buffer.from(command, "utf8").toString("base64"));
        expect(seen.at(-1)?.script).not.toContain(command);
      }
      return prepare?.(input, ...rest);
    });
    const plan = context("parser-text").hostShellExecutionPlan;
    if (plan === undefined) throw new Error("Expected the container plan");
    const parse = async (text: string) => launch === "before the card"
      ? parsePowerShellAstBeforeCard(text, cwd, plan, "parser-text")
      : executePowerShell({ ...context("parser-text"), cwd }, text);
    try {
      expect(await parse(command)).toBeDefined();
      await parse("Write-Output hi");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
    expect(seen.map(({ text }) => text)).toEqual([command, "Write-Output hi"]);
    expect(lengths[0]).toBe(lengths[1]);
    expect(lengths[0]).toBeLessThan(WINDOWS_COMMAND_LINE_LIMIT);
  });

  it("fails closed when the parser's text cannot be written", async () => {
    bootMxcShells();
    const blocked: string[] = [];
    sandboxHomeMock.onCreated.mockImplementation((home) => { mkdirSync(join(home, "command.txt")); blocked.push(home); });
    const result = await executePowerShell(context("parser-text-blocked"));
    expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
    expect(result.output).toMatch(/^PowerShell spawn failed: the command text could not be handed to its parser: host system error E[A-Z]+$/u);
    expect(blocked).toHaveLength(1);
    expect(existsSync(blocked[0] ?? "")).toBe(false);
    expect(mxcLaunchMock.prepare).not.toHaveBeenCalled();
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it("runs the longest command that fits and refuses the next before its container is prepared", async () => {
    bootMxcShells();
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const folder = captureShellWorkingDirectoryIdentity(cwd)?.realpath ?? cwd;
    const limit = Number(/at most (\d+)\./u.exec(containedCommandLengthRefusal("x".repeat(40_000), folder) ?? "")?.[1]);
    const commandOf = (length: number) => `Write-Output '${"x".repeat(length - 15)}'`;
    try {
      const longest = await executePowerShell({ ...context("length-fits"), cwd }, commandOf(limit));
      expect(longest, longest.output).toMatchObject({ isError: false });
      const launched = mxcLaunchMock.prepare.mock.calls.at(-1)?.[0] as PrepareMxcShellLaunchInput;
      expect(isParserLaunch(launched)).toBe(false);
      expect(launched.commandLine.length + 1).toBeLessThanOrEqual(WINDOWS_COMMAND_LINE_LIMIT);
      mxcLaunchMock.prepare.mockClear();
      const refused = await executePowerShell({ ...context("length-over"), cwd }, commandOf(limit + 1));
      expect(refused).toMatchObject({ isError: true, output: expect.stringContaining(`The command is ${limit + 1} characters long`) });
      expect(mxcLaunchMock.prepare.mock.calls.map(([input]) => isParserLaunch(input as PrepareMxcShellLaunchInput))).toEqual([true]);
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it("names the model's own length when Ave's addition to its bundled script does not fit", async () => {
    bootMxcShells();
    vi.spyOn(hostScriptRuntime, "hostScriptInvocationReadPaths").mockReturnValue([process.execPath]);
    const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    const folder = captureShellWorkingDirectoryIdentity(cwd)?.realpath ?? cwd;
    const limitOf = (refusal = "") => Number(/at most (\d+)\./u.exec(refusal)?.[1]);
    const limit = limitOf(containedCommandLengthRefusal("x".repeat(40_000), folder));
    const prefix = "$env:ELECTRON_RUN_AS_NODE='1'; ";
    const run = async (length: number) => {
      const call = "Write-Output 'rt' ";
      const command = `${prefix}${call}'${"x".repeat(length - prefix.length - call.length - 2)}'`;
      const start = command.indexOf("'rt'");
      childProcessMock.spawn.mockImplementationOnce(() => fakeChild(JSON.stringify({ errors: [], redirections: [], unsupported: [], members: [],
        commands: [{ name: "Write-Output", text: command.slice(prefix.length), arguments: [{ kind: "literal", text: "'rt'", value: "rt", start, end: start + 4 }] }] }), 0));
      const result = await executePowerShell({ ...context("bundled-length"), cwd }, command);
      return { command, result };
    };
    try {
      const { command, result } = await run(limit - 20);
      expect(result.output).toContain(`The command is ${command.length} characters long`);
      const own = limitOf(result.output);
      expect(own).toBeLessThan(command.length);
      const shorter = await run(own);
      expect(shorter.result.output).not.toContain("characters long");
    } finally { rmSync(cwd, { recursive: true, force: true }); }
  });

  it.each([
    ["the workbook's access rules are refused", "$env:ELECTRON_RUN_AS_NODE='1'; & rt script book.xlsx", 0, "denied"],
    ["the parser fails", "Write-Output hi", 1, "container-refused"],
    ["the parsed command is refused", "Get-Content $n", 0, "denied"],
  ] as const)("leaves the command a not-run row when %s", async (_label, command, code, reason) => {
    bootMxcShells();
    const workbook = command.endsWith("book.xlsx");
    if (workbook) {
      vi.spyOn(hostScriptRuntime, "hostScriptInvocationReadPaths").mockReturnValue([process.execPath]);
      vi.spyOn(hostScriptRuntime, "isWindowsWorkbookScript").mockReturnValue(true);
      vi.spyOn(hostScriptRuntime, "checkWindowsWorkbookAccess").mockReturnValue({ reason: "workbook refused" });
    }
    const operands = workbook
      ? [["rt", process.execPath], ["script", "script"], ["book.xlsx", "book.xlsx"]].map(([text, value]) => ({ kind: "literal", text, value }))
      : [{ kind: "literal", text: "Get-Content", value: "Get-Content" }, { kind: "dynamic", text: "$n" }];
    const parsed = command === "Write-Output hi" ? PARSED : JSON.stringify({ errors: [], redirections: [], unsupported: [], members: [],
      commands: [{ name: workbook ? process.execPath : "Get-Content", text: workbook ? "& rt script book.xlsx" : command, arguments: operands }] });
    childProcessMock.spawn.mockImplementation(() => fakeChild(parsed, code));
    const finish = vi.fn();
    const start = vi.fn<AgentTerminalObservationSink["start"]>(() =>
      ({ signal: new AbortController().signal, write: vi.fn(), finish, bindEgress: vi.fn(), releaseHeldOutput: vi.fn(), revoke: vi.fn() }));
    setAgentTerminalObservationSink({ start, egress: vi.fn(), releaseSessions: vi.fn() });
    const identity = { sessionId: "unstarted-shell", turnId: "unstarted-turn", toolUseId: "ps-unstarted" };
    const result = await runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation(
      { ...identity, commandRoute: { kind: "contained", backend: "process-container" } }, () => executePowerShell(context(identity.toolUseId), command)));
    expect(result.isError).toBe(true);
    if (workbook) expect(result.output).toBe("workbook refused");
    expect(start).toHaveBeenCalledExactlyOnceWith(identity, expect.objectContaining({ kind: "shell", command }));
    expect(finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason });
  });

  it("keeps a large parser protocol response independent of the display preview", async () => {
    bootMxcShells();
    const command = "Write-Output a;".repeat(100);
    const parsedCommand = {
      name: "Write-Output", text: "Write-Output a",
      arguments: [{ kind: "literal", text: "Write-Output", value: "Write-Output" }, { kind: "literal", text: "a", value: "a" }],
    };
    const response = JSON.stringify({ commands: Array.from({ length: 100 }, () => parsedCommand), errors: [], redirections: [], unsupported: [], members: [] });
    expect(response.length).toBe(16_874);
    childProcessMock.spawn.mockImplementation((_command: string, args: readonly string[]) =>
      fakeChild(args.includes(PARSER_REQUEST) ? response : CONTAINER_OUTPUT, 0));
    const result = await executePowerShell(context("large-parser-response"), command);
    expect(result, result.output).toMatchObject({ isError: false, metadata: { returncode: 0, sandboxed: true } });
    expect(result.output).toBe(CONTAINER_OUTPUT);
    expect(mxcLaunchMock.prepare).toHaveBeenCalledTimes(2);
  });

  it("refuses an oversized internal response before launching caller text", async () => {
    bootMxcShells();
    childProcessMock.spawn.mockImplementation(() => fakeChild(" ".repeat(MAX_POWERSHELL_PARSER_RESPONSE_BYTES + 1), 0));
    const result = await executePowerShell(context("oversized-parser-response"), "Write-Output a;".repeat(100));
    expect(result.isError).toBe(true);
    expect(result.output).toContain("PowerShell parser response exceeds the internal byte limit");
    expect(mxcLaunchMock.prepare).toHaveBeenCalledTimes(1);
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(1);
  });

  it("refuses an internal response that is not JSON without echoing it", async () => {
    bootMxcShells();
    childProcessMock.spawn.mockImplementation(() => fakeChild("password=parser-secret-example", 0));
    const result = await executePowerShell(context("invalid-parser-response"), "Write-Output a");
    expect(result).toMatchObject({ isError: true, output: "PowerShell parser failed: PowerShell parser response is not valid JSON" });
    expect(mxcLaunchMock.prepare).toHaveBeenCalledTimes(1);
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(1);
  });

  it("propagates revoked unattended isolation while preparing the contained parser", async () => {
    bootMxcShells();
    const sessionId = "revoked-unattended-parser";
    const toolContext = context(sessionId);
    registerUnattendedStage(sessionId, {
      runKey: "run", stageId: "stage", workspaceRoot: toolContext.cwd,
      envelope: {
        tools: ["powershell"], readRoots: [], writePaths: [], commands: [], network: [], mcpReadOnlyTools: [],
        mcpGenerationTools: [], pluginGenerationTools: [], outputs: [], budget: { rounds: 1, minutes: 1, costUsd: 0 },
      },
      isolation: { proven: false, reason: "boundary-unverified" },
    });
    try {
      const execution = executePowerShell({ ...toolContext, metadata: { ...toolContext.metadata, sessionId } });
      await expect(execution).rejects.toBeInstanceOf(UnattendedShellIsolationError);
      await expect(execution).rejects.toThrow(/^Unattended shell isolation is unproven$/);
      expect(mxcLaunchMock.prepare).not.toHaveBeenCalled();
      expect(childProcessMock.spawn).not.toHaveBeenCalled();
    } finally {
      endUnattendedStage(sessionId);
    }
  });

  it.each([
    ["exits nonzero", "PowerShell parser exited with code 1.", { returncode: 1 }],
    ["times out", "PowerShell parser timed out after 7 seconds.", { timedOut: true }],
    ["is cancelled", "Shell command cancelled.", { aborted: true }],
  ] as const)("reports a parser that %s in fixed words, never its stderr", async (ending, output, metadata) => {
    bootMxcShells();
    const marker = String.raw`parser-stderr-marker D:\example\outside\parser.log`;
    const spawn = childProcessMock.spawn.getMockImplementation();
    if (spawn === undefined) throw new Error("Missing child spawn fixture");
    const wrote = deferred<void>();
    let parser: (EventEmitter & { exitCode: number | null }) | undefined;
    const exit = (code: number): void => {
      if (parser === undefined || parser.exitCode !== null) return;
      parser.exitCode = code;
      parser.emit("exit", code, null);
      parser.emit("close", code, null);
    };
    childProcessMock.spawn.mockImplementation((file: string, args: readonly string[], options: unknown) => {
      // Killing the parser's job ends it.
      if (/taskkill\.exe$/iu.test(file) && args.includes("4343")) queueMicrotask(() => exit(1));
      if (file !== WXC_EXEC || !args.includes(PARSER_REQUEST)) return spawn(file, args, options);
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      parser = Object.assign(new EventEmitter(), { stdout, stderr, exitCode: null as number | null, signalCode: null, pid: 4343, kill: vi.fn(() => true) });
      // Every data listener has the marker once this one does.
      stderr.once("data", () => wrote.resolve());
      queueMicrotask(() => {
        stderr.write(`${marker}\n`);
        if (ending === "exits nonzero") {
          stdout.end();
          stderr.end();
          exit(1);
        }
      });
      return parser;
    });
    const abort = new AbortController();
    if (ending === "times out") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const execution = new PowerShellTool().execute({ command: "Write-Output hi", timeoutSeconds: 7 },
        { ...context(`ps-mxc-parser-${ending}`), abortSignal: abort.signal });
      if (ending !== "exits nonzero") {
        await wrote.promise;
        if (ending === "times out") await vi.advanceTimersByTimeAsync(7_000);
        else abort.abort();
      }
      const result = await execution;
      expect(result.output).not.toContain("parser-stderr-marker");
      expect(result.output).not.toContain(String.raw`D:\example`);
      expect(result).toMatchObject({ isError: true, output, metadata });
      // The command's own container is never prepared.
      expect(mxcLaunchMock.prepare).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  describe("while the early installation check runs", () => {
    const pendingCheck = () => {
      const check = deferred<void>();
      const adopt = vi.fn(() => check.promise);
      offerWindowsInstallationAdoption(adopt);
      return { check, adopt };
    };
    const routes = [
      ["a container command", (cwd: string, signal?: AbortSignal) =>
        new PowerShellTool().execute({ command: "Write-Output hi", timeoutSeconds: 7 }, { ...context("early-check"), cwd, ...(signal ? { abortSignal: signal } : {}) })],
      ["a container command's parse before its card", (cwd: string, signal?: AbortSignal) =>
        parsePowerShellAstBeforeCard("Write-Output hi", cwd, getHostShellExecutionPlan(), "early-check", signal)],
      ["a host command's contained parse before its card", (cwd: string, signal?: AbortSignal) =>
        parsePowerShellAstBeforeCard("Write-Output hi", cwd, getHostShellExecutionPlan("host"), "early-check", signal)],
    ] as const;
    let cwd: string;
    beforeEach(() => {
      bootMxcShells();
      cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-workspace-")));
    });
    afterEach(() => {
      offerWindowsInstallationAdoption(async () => {});
      rmSync(cwd, { recursive: true, force: true });
    });

    it.each(routes)("%s waits for it before proving the installation itself", async (_label, start) => {
      const { check, adopt } = pendingCheck();
      const running = start(cwd);
      await vi.waitFor(() => expect(adopt).toHaveBeenCalledOnce());
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(installationMock.resolve).not.toHaveBeenCalled();
      check.resolve();
      await running;
      expect(installationMock.resolve).toHaveBeenCalled();
      expect(childProcessMock.spawn).toHaveBeenCalled();
    });

    it.each(routes)("cancelling %s ends its wait and starts nothing", async (_label, start) => {
      const { check, adopt } = pendingCheck();
      const cancel = new AbortController();
      const outcome = start(cwd, cancel.signal).then(
        value => value !== undefined && "isError" in value && value.isError, () => true);
      await vi.waitFor(() => expect(adopt).toHaveBeenCalledOnce());
      cancel.abort(new Error("Command cancelled"));
      expect(await outcome).toBe(true);
      expect(installationMock.resolve).not.toHaveBeenCalled();
      expect(childProcessMock.spawn).not.toHaveBeenCalled();
      check.resolve();
    });

    it("a container command that is stopped during it says so, and does not blame the container", async () => {
      const { check, adopt } = pendingCheck();
      const finish = vi.fn();
      setAgentTerminalObservationSink({ start: vi.fn<AgentTerminalObservationSink["start"]>(() =>
        ({ signal: new AbortController().signal, write: vi.fn(), finish, bindEgress: vi.fn(), releaseHeldOutput: vi.fn(), revoke: vi.fn() })), egress: vi.fn(), releaseSessions: vi.fn() });
      const identity = { sessionId: "early-check", turnId: "early-check-turn", toolUseId: "early-check-command" };
      const cancel = new AbortController();
      const running = runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation(
        { ...identity, commandRoute: { kind: "contained", backend: "process-container" } },
        () => routes[0][1](cwd, cancel.signal)));
      await vi.waitFor(() => expect(adopt).toHaveBeenCalledOnce());
      cancel.abort(new Error("Command cancelled"));
      expect((await running).isError).toBe(true);
      expect(finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason: "cancelled-before-start" });
      check.resolve();
    });

    it.runIf(ORIGINAL_PLATFORM === "win32")("does not hold a command that runs outside the container", async () => {
      const { adopt } = pendingCheck();
      installationMock.resolve.mockReturnValue(null);
      setShellSandboxRequestedAtBoot(false);
      const plan = getHostShellExecutionPlan();
      expect(plan.mode).toBe("plain");
      const input = { command: "Write-Output hi", timeoutSeconds: 7 };
      const binding = buildHostShellExecutionPermitBinding({ plan, toolName: "powershell", toolUseId: "early-check-host", rawInput: input,
        executionCwd: cwd, extraAllowedDirectories: [] });
      if (binding === undefined) throw new Error("Missing host command binding");
      recordHostShellPolicyAuthorization(binding, undefined);
      const hostShellExecutionPermit = mintHostShellExecutionPermit({ plan, binding, answer: undefined });
      if (hostShellExecutionPermit === undefined) throw new Error("Missing host shell permit");
      const result = await new PowerShellTool().execute(input, { ...context("early-check-host"), cwd, hostShellExecutionPlan: plan, hostShellExecutionPermit });
      expect(result.isError).toBe(true);
      // It got as far as proving the installation itself.
      expect(installationMock.resolve).toHaveBeenCalled();
      expect(adopt).not.toHaveBeenCalled();
    });
  });

  it.each<UnattendedGitStep>([
    { kind: "push", remote: "origin", refs: ["HEAD:refs/heads/main"], flags: [], upstream: false, dryRun: false, skipsHook: false },
    { kind: "fetch", remote: "origin", refs: [], flags: [], all: false },
    { kind: "fetch", remote: "origin", refs: ["main"], flags: [], all: false, merge: ["--no-rebase"] },
  ])("asks no remote for an unattended git line without a trusted installation: %o", async (step) => {
    bootMxcShells();
    const line = vi.spyOn(unattendedGit, "runUnattendedGitLine").mockResolvedValue({ output: "asked", isError: false });
    const start = () => executePowerShell({ ...context("git-line-image"), unattendedGit: { line: { kind: "remote", folders: [], step }, runBegan: undefined, addressRule: async () => "allow" } });
    expect(await start()).toMatchObject({ output: "asked" });
    line.mockClear();
    installationMock.resolve.mockReturnValue(null);
    expect(await start()).toMatchObject({ isError: true, output: "PowerShell spawn failed: trusted system installation is unavailable" });
    expect(line).not.toHaveBeenCalled();
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it("refuses an untrusted image before preparing either parser or caller container", async () => {
    bootMxcShells();
    installationMock.resolve.mockReturnValue(null);
    const result = await executePowerShell(context("missing-trusted-image"));
    expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
    expect(result.output).toBe("PowerShell spawn failed: trusted system installation is unavailable");
    expect(mxcLaunchMock.prepare).not.toHaveBeenCalled();
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it("gives the container the mandatory write floor: workspace control files and Ave's stores stay unwritable", async () => {
    const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const workspace = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-floor-")));
    try {
      mkdirSync(join(workspace, ".git", "hooks"), { recursive: true });
      writeFileSync(join(workspace, ".git", "config"), "[core]\n");
      mkdirSync(join(workspace, ".vscode"));
      bootMxcShells();
      const result = await executePowerShell({ ...context("ps-mxc-floor"), cwd: workspace, extraAllowedDirectories: [workspace] });
      expect(result.isError).toBe(false);
      const [launch] = mxcLaunchMock.prepare.mock.lastCall as unknown as [{ filesystem: { allowWrite: string[]; denyWrite: string[]; allowRead: string[]; denyRead: string[]; floorPierces?: string[] } }];
      const { filesystem } = launch;
      expect(filesystem.allowWrite).toContain(workspace);
      const pathKey = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      const writeDenyCovers = (path: string) => {
        const target = pathKey(path);
        return filesystem.denyWrite.some(entry => {
          if (/[*?\[\]]/.test(entry)) return false;
          const parent = pathKey(entry);
          return target === parent || target.startsWith(parent + "/");
        });
      };
      // Execution controls remain protected, including a whole editor settings directory.
      for (const entry of [join(".git", "hooks"), join(".git", "config"), ".vscode", ".husky", ".idea", ".envrc"]) {
        expect(writeDenyCovers(join(workspace, entry)), entry).toBe(true);
      }
      for (const store of [permissionsFilePath(), userApprovalFilePath(), egressGrantFilePath()]) {
        expect(writeDenyCovers(store), store).toBe(true);
      }
      // Windows keeps denied workspace controls read-only when present and denied when absent.
      if (process.platform === "win32" && ORIGINAL_PLATFORM === "win32") {
        const grants = rankAdmittedMxcLists({ ...filesystem, protectedFloor: [] });
        // Compare Windows paths case-insensitively, including canonical drive letters.
        const folded = (paths: readonly string[]) => paths.map(pathKey);
        expect(folded(grants.readwrite)).toContain(pathKey(workspace));
        expect(folded(grants.readonly)).toEqual(expect.arrayContaining(folded([join(workspace, ".git", "hooks"), join(workspace, ".vscode")])));
        expect(folded(grants.denied)).toEqual(expect.arrayContaining(folded([join(workspace, ".husky"), join(workspace, ".envrc")])));
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
  });

  it.runIf(ORIGINAL_PLATFORM === "win32")("grants a linked worktree's gitdir and common dir read-only, and nothing writable", async () => {
    const { execFileSync } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-linked-")));
    try {
      const main = join(base, "main");
      const worktree = join(base, "linked");
      mkdirSync(main);
      writeFileSync(join(base, "empty.gitconfig"), "");
      const env = { ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key))),
        GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(base, "empty.gitconfig") };
      const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid",
        "-c", "commit.gpgsign=false", "-c", "maintenance.auto=false", ...args], { cwd: main, stdio: "ignore", env });
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "init");
      git("worktree", "add", "-q", "--detach", worktree, "HEAD");
      const common = realpathSync(join(main, ".git"));
      const gitdir = realpathSync(join(common, "worktrees", "linked"));
      bootMxcShells();
      const result = await executePowerShell({ ...context("ps-mxc-linked"), cwd: worktree, extraAllowedDirectories: [worktree] });
      expect(result.isError, result.output).toBe(false);
      const [launch] = mxcLaunchMock.prepare.mock.calls.at(-1) as [{ filesystem: { allowWrite: string[]; denyWrite: string[]; allowRead: string[]; denyRead: string[]; floorPierces?: string[] } }];
      const pathKey = (path: string) => path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
      const folded = (paths: readonly string[]) => paths.map(pathKey);
      expect(folded(launch.filesystem.allowRead)).toEqual(expect.arrayContaining(folded([gitdir, common])));
      const grants = rankAdmittedMxcLists({ ...launch.filesystem, protectedFloor: [] });
      expect(folded(grants.readonly)).toEqual(expect.arrayContaining(folded([gitdir, common])));
      expect(folded(grants.readwrite).filter((path) => path.startsWith(pathKey(common)))).toEqual([]);
    } finally {
      await cleanupTmpDir(base);
    }
  });

  it.each(["attended", "unattended"] as const)("opens the installed runtimes read-only for the command of an %s run, and not for the parser", async (run) => {
    bootMxcShells();
    const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-runtimes-")));
    const folder = join(base, "nodejs");
    const project = join(base, "project");
    const npmrc = join(folder, "etc", "npmrc");
    mkdirSync(join(folder, "etc"), { recursive: true });
    mkdirSync(project);
    writeFileSync(npmrc, "");
    const matched = { folder, patterns: ["**/*.pem"], matches: [] };
    const resolve = vi.spyOn(pathRuntimes, "resolveShellPathRuntimes").mockResolvedValue({ installed: [], folders: [{ folder, denyRead: [npmrc], matched }] });
    const release = run === "attended" ? () => {} : holdJobShellProfile("ps-mxc-runtimes", { readRoots: [project], writeRoots: [project], toolchainReadRoots: [], readDenyRoots: [base] });
    try {
      const result = await executePowerShell({ ...context("ps-mxc-runtimes"), cwd: project, extraAllowedDirectories: [project], metadata: { toolUseId: "ps-mxc-runtimes", sessionId: "ps-mxc-runtimes" } });
      expect(result.isError, result.output).toBe(false);
      expect(resolve).toHaveBeenCalledExactlyOnceWith(expect.arrayContaining([project]));
      const [[parser], [launch]] = mxcLaunchMock.prepare.mock.calls as [[PrepareMxcShellLaunchInput], [PrepareMxcShellLaunchInput]];
      expect(parser.filesystem.allowRead).not.toContain(folder);
      expect(launch.filesystem.allowRead).toContain(folder);
      expect(launch.filesystem.denyRead).toContain(npmrc);
      expect(launch.filesystem.allowWrite).not.toContain(folder);
      expect([parser.matchedFolders, launch.matchedFolders]).toEqual([[], [matched]]);
    } finally {
      release();
      resolve.mockRestore();
      await cleanupTmpDir(base);
    }
  });

  it.runIf(ORIGINAL_PLATFORM === "win32").each([
    ["attended", "**/tools", false], ["unattended", "**/tools", false],
    ["attended", "**/*.none", true], ["unattended", "**/*.none", true],
  ] as const)("decides on an install folder for an %s run with the read rule %s: open %s", async (run, rule, open) => {
    const base = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-mxc-runtimes-")));
    const folder = join(base, "tools", "nodejs");
    const project = join(base, "project");
    for (const path of [folder, project, join(base, "user", "temp")]) mkdirSync(path, { recursive: true });
    writeFileSync(join(folder, "node.exe"), "");
    mkdirSync(join(folder, "node_modules", "npm"), { recursive: true });
    // No program in the person's own temp folder counts as installed.
    for (const name of ["USERPROFILE", "HOME", "LOCALAPPDATA"]) vi.stubEnv(name, join(base, "user"));
    for (const name of ["TEMP", "TMP"]) vi.stubEnv(name, join(base, "user", "temp"));
    vi.stubEnv("PATH", folder);
    registerSavedWriteFolderSource(async () => []);
    setProcessPlatform("darwin");
    await osSandbox.initializeOsSandbox({ denyRead: [rule] }, async () => false);
    bootMxcShells();
    const release = run === "attended" ? () => {} : holdJobShellProfile("ps-mxc-rule", { readRoots: [project], writeRoots: [project], toolchainReadRoots: [], readDenyRoots: [base] });
    try {
      const result = await executePowerShell({ ...context("ps-mxc-rule"), cwd: project, extraAllowedDirectories: [project], metadata: { toolUseId: "ps-mxc-rule", sessionId: "ps-mxc-rule" } });
      expect(result.isError, result.output).toBe(false);
      const launch = mxcLaunchMock.prepare.mock.calls.at(-1)?.[0] as PrepareMxcShellLaunchInput;
      expect(launch.filesystem.allowRead.includes(folder)).toBe(open);
    } finally {
      release();
      vi.unstubAllEnvs();
      registerSavedWriteFolderSource(async () => { throw new Error("No source"); });
      setProcessPlatform("darwin");
      await osSandbox.resetOsSandbox();
      await cleanupTmpDir(base);
    }
  });

  describe("an installed runtime the isolated shell could not start", () => {
    const TOOLS = "E:\\Program Tools & more\\nodejs";
    const NODE = `${TOOLS}\\node.exe`;
    /** Windows PowerShell's own report, in records it wraps at the console width. */
    const missing = (target: string, said = target): string => `#< CLIXML\n<Objs><S S="Error">'${said.replaceAll("&", "&amp;")}' is not recogni_x000D__x000A_</S><S S="Error">zed_x000D__x000A_</S>`
      + `<S S="Error">    + CategoryInfo          : ObjectNotFound: (${target}:String) [], CommandNotFo_x000D__x000A_</S><S S="Error">   undException_x000D__x000A_</S></Objs>`;
    const refused = (image: string): string => `Program '${image}' failed to run: Access is denied\n    + CategoryInfo          : ResourceUnavailable: (:) [], ApplicationFailedException\n`;

    const note = (program: string): string => t("sandboxPolicy.installedRuntimeNotStarted", { program });

    async function run(output: string, code: number, installed: pathRuntimes.ShellPathRuntimes["installed"] = [{ name: "node", image: NODE }]): Promise<string> {
      bootMxcShells();
      const resolve = vi.spyOn(pathRuntimes, "resolveShellPathRuntimes").mockResolvedValue({ installed, folders: [] });
      childProcessMock.spawn.mockImplementation((_command: string, args: readonly string[]) =>
        args.includes(PARSER_REQUEST) ? fakeChild(PARSED, 0) : fakeChild(output, code));
      try {
        return (await executePowerShell(context("ps-mxc-not-started"))).output;
      } finally {
        resolve.mockRestore();
      }
    }

    it.each<[string, string]>([
      ["by name", missing("node")],
      ["by its path", missing("E:\\Program Tools &amp; ...odejs\\node.exe", NODE)],
      ["when Windows refuses the image", refused("node.exe")],
    ])("is named %s, with what not to do", async (_case, output) => {
      const previous = getLocale();
      try {
        for (const locale of ["en", "ko"] as const) {
          setLocale(locale);
          expect(await run(output, 1)).toContain(note("node"));
        }
      } finally {
        setLocale(previous);
      }
    });

    it("names the read rule of the person's that keeps it closed", async () => {
      const output = await run(missing("node"), 1, [{ name: "node", image: NODE, closedBy: "**/nodejs" }]);
      expect(output).toContain(t("sandboxPolicy.installedRuntimeClosedByRule", { program: "node", rule: "**/nodejs" }));
      expect(output).not.toContain(note("node"));
    });

    // The check looks for npm.cmd beside node.exe on the disk, under a Windows path.
    it.runIf(ORIGINAL_PLATFORM === "win32")("names npm when it came with the installed node", async () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-npm-")));
      try {
        writeFileSync(join(base, "npm.cmd"), "");
        expect(await run(missing("npm"), 1, [{ name: "node", image: win32.join(base, "node.exe") }])).toContain(note("npm"));
      } finally {
        await cleanupTmpDir(base);
      }
    });

    it.each<[string, () => Promise<string>]>([
      ["one that is not installed", () => run(missing("node"), 1, [])],
      ["another program", () => run(missing("deno"), 1)],
      ["another file of that name", () => run(missing("F:\\work\\node.exe"), 1)],
      ["npm, when only node is there", () => run(missing("npm"), 1)],
      ["a command that ended with 0", () => run(missing("node"), 0)],
    ])("says nothing about %s", async (_case, output) => {
      expect(await output()).not.toContain(note("|").split("|")[1]);
    });
  });

  it.each([
    ["with somebody there", false, "sandboxPolicy.gitShThroughBash"],
    ["with nobody there", true, "sandboxPolicy.gitShNobodyThere"],
  ] as const)("says beside git's own output that sh is probably missing for a hook, %s, and nothing else of git's record", async (_case, headless, key) => {
    bootMxcShells();
    childProcessMock.spawn.mockImplementation((_command: string, args: readonly string[]) => {
      if (args.includes(PARSER_REQUEST)) return fakeChild(PARSED, 0);
      const env = (mxcLaunchMock.prepare.mock.lastCall?.[0] as PrepareMxcShellLaunchInput | undefined)?.env;
      writeFileSync(env?.GIT_TRACE2_EVENT ?? "", [
        { event: "child_start", sid: "one", child_id: 0, child_class: "hook", argv: ["C:/made-up-secret/pre-commit"] },
        { event: "child_exit", sid: "one", child_id: 0, code: 66 }, { event: "exit", sid: "one", code: 1 },
      ].map(event => JSON.stringify(event)).join("\n"));
      return fakeChild("git said this", 1);
    });
    const result = await runWithEffectGateContext({ headless, toolName: "powershell", sessionId: "main" }, () => executePowerShell(context("ps-mxc-no-sh")));
    expect(result.output).toContain("git said this");
    expect(result.output).toContain(`${t("sandboxPolicy.gitProbablyNeedsSh")} ${t(key)}`);
    expect(JSON.stringify(result)).not.toContain("made-up-secret");
    expect(result.output.includes("Bash")).toBe(!headless);
  });

  it("reports a launch that cannot be prepared as unsandboxed and spawns nothing", async () => {
    bootMxcShells();
    mxcLaunchMock.prepare.mockRejectedValueOnce(new Error("the sandbox proxy is not running"));
    const result = await executePowerShell(context("ps-mxc-2"));
    expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
    expect(result.output).toBe("PowerShell spawn failed: the sandbox proxy is not running");
    expect(childProcessMock.spawn.mock.calls.some((call) => call[0] === WXC_EXEC)).toBe(false);
  });

  it.each(["en", "ko"] as const)("keeps the refusal code and a bounded grant in the %s result for a long refused write", async (locale) => {
    const { getLocale, setLocale } = await import("../../i18n/index.js");
    const { ConfinementStateWriteGrantError } = await import("../../permissions/confinement-state-paths.js");
    const grant = `D:\\${"프로젝트-작업폴더\\".repeat(16)}leaf-grant`;
    const previous = getLocale();
    setLocale(locale);
    try {
      bootMxcShells();
      mxcLaunchMock.prepare.mockRejectedValueOnce(new ConfinementStateWriteGrantError(grant, "container-runtime"));
      const result = await executePowerShell(context(`ps-mxc-state-${locale}`));
      expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
      expect(result.output).toMatch(/^PowerShell spawn failed: .*D:\\프로젝트.*….*\\leaf-grant.*\(confinement-state-write-grant\)$/su);
      expect(Buffer.byteLength(result.output.slice("PowerShell spawn failed: ".length))).toBeLessThanOrEqual(500);
    } finally {
      setLocale(previous);
    }
  });

  it("reports an isolated HOME that cannot be created as an unavailable spawn and prepares nothing", async () => {
    bootMxcShells();
    sandboxHomeMock.onCreate.mockImplementationOnce(() => { throw new Error("profile directory failed"); });
    const result = await executePowerShell(context("ps-mxc-home-create-throws"));
    expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
    expect(result.output).toBe("PowerShell spawn failed: could not create isolated HOME: profile directory failed");
    expect(mxcLaunchMock.prepare).not.toHaveBeenCalled();
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it("carries the named refusal, and prepares nothing, when no sandbox HOME can be made", async () => {
    bootMxcShells();
    const { SandboxHomeUnavailableError } = await import("../../permissions/sandbox-home-registry.js");
    const { t } = await import("../../i18n/index.js");
    sandboxHomeMock.onCreate.mockImplementationOnce(() => { throw new SandboxHomeUnavailableError(new Error("root unproved")); });
    const result = await executePowerShell(context("ps-mxc-home-unavailable"));
    expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
    expect(result.output).toBe(`PowerShell spawn failed: could not create isolated HOME: ${t("sandboxPolicy.homesUnavailable")}: root unproved`);
    expect(mxcLaunchMock.prepare).not.toHaveBeenCalled();
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it("refuses the container while the runtime root is not proved, and releases its HOME", async () => {
    bootMxcShells();
    const { prepareMxcShellLaunch } = await vi.importActual<typeof import("../mxc-shell-launch.js")>("../mxc-shell-launch.js");
    mxcLaunchMock.prepare.mockImplementation(prepareMxcShellLaunch);
    const resolveLauncher = vi.spyOn(mxcWindows, "resolveHostWxcExecPath").mockResolvedValue(WXC_EXEC);
    startRoot.mockImplementation(() => { throw new Error("Container runtime root was not established when the sandbox started"); });
    try {
      const result = await executePowerShell(context("ps-mxc-root-unproved"));
      expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
      expect(result.output).toMatch(/^PowerShell spawn failed: .*not established/u);
      expect(resolveLauncher).not.toHaveBeenCalled();
      expect(childProcessMock.spawn.mock.calls.some((call) => call[0] === WXC_EXEC)).toBe(false);
      expect(sandboxHomeMock.onCleanup).toHaveBeenCalledOnce();
    } finally {
      startRoot.mockReset();
      startRoot.mockReturnValue("C:\\ave-fixture\\cache\\mxc-runtime");
    }
  });

  it.each([false, true])("fails closed on policy delivery failure with headless=%s", async (headless) => {
    bootMxcShells();
    mxcLaunchMock.prepare.mockResolvedValueOnce({ argv: [WXC_EXEC, "--config-base64", PARSER_REQUEST], proxyPort: 51234, activate: mxcLaunchMock.activate, bindChild: mxcLaunchMock.bindChild });
    const message = "Windows sandbox policy is too large: 40324 characters, limit 24574";
    mxcLaunchMock.prepare.mockRejectedValueOnce(new Error(message));
    const result = await executePowerShell({ ...context("policy-delivery-failure"), headless });
    expect(result).toMatchObject({ isError: true, metadata: { sandboxed: false, isolation: "unavailable" } });
    expect(result.output).toBe(`PowerShell spawn failed: ${message}`);
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
    expect(childProcessMock.spawn.mock.calls[0]![0]).toBe(WXC_EXEC);
    expect(childProcessMock.spawn.mock.calls[0]![1]).toContain(PARSER_REQUEST);
  });

  it("refuses a missing system root before preparing or spawning a container", async () => {
    bootMxcShells();
    const roots = ["SystemRoot", "SYSTEMROOT", "windir", "WINDIR"];
    const previous = roots.map(key => process.env[key]);
    try {
      for (const key of roots) vi.stubEnv(key, undefined);
      const result = await executePowerShell(context("missing-system-root"));
      expect(result.isError).toBe(true);
      expect(result.output).toMatch(/system root/i);
      expect(mxcLaunchMock.prepare).not.toHaveBeenCalled();
      expect(childProcessMock.spawn.mock.calls.some(call => call[0] === WXC_EXEC)).toBe(false);
    } finally {
      vi.unstubAllEnvs();
      roots.forEach((key, index) => { if (previous[index] !== undefined) process.env[key] = previous[index]; });
    }
  });

  it.each(["reports an error", "throws"] as const)("releases the listener and shows only the error code when the launcher's spawn %s", async (failure) => {
    bootMxcShells();
    passConfirmationInterval();
    const confirmLoss = vi.spyOn(backendEvidence, "recheckWindowsContainerBackendAfterShellFailure");
    vi.spyOn(mxcWindows, "getHostWxcExecIdentity").mockReturnValue("verified-launcher");
    vi.spyOn(mxcWindows, "resolveHostWxcExecPath").mockResolvedValue(WXC_EXEC);
    vi.spyOn(mxcWindows, "probeHostMxcPowerShellStart").mockResolvedValue({ state: "available", windowsBuild: null });
    // Node names the launcher's absolute path in the message, `syscall`, `path` and `spawnargs`.
    const spawnError = (): Error => Object.assign(new Error(`spawn ${WXC_EXEC} ENOENT`), {
      code: "ENOENT", errno: -4058, syscall: `spawn ${WXC_EXEC}`, path: WXC_EXEC, spawnargs: ["--config-base64", "eyJ9"],
    });
    childProcessMock.spawn.mockImplementation((command: string, args: readonly string[], options?: { stdio?: unknown }) => {
      if (args.includes(PARSER_REQUEST)) return fakeChild(PARSED, 0);
      if (command !== WXC_EXEC) {
        const parser = Array.isArray(options?.stdio) && options.stdio[0] === "pipe";
        return fakeChild(parser ? PARSED : "", 0);
      }
      if (failure === "throws") throw spawnError();
      return childWithSpawnError(spawnError());
    });
    const result = await executePowerShell(context(`ps-mxc-enoent-${failure}`));
    expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
    expect(result.output).toBe("PowerShell spawn failed: container launcher error ENOENT");
    expect(confirmLoss).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ backend: "container" }));
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
  });

  it.each(["", CONTAINER_OUTPUT])("warns only for a launcher refusal with no workload stdout (%j)", async (stdout) => {
    const home = homedir();
    bootMxcShells();
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
    const message = `CreateProcessSecurityEnvironment failed for ${home}/container (HRESULT = 0x80070005)`;
    const stderr = JSON.stringify({ error: { code: "backend_error", message } });
    const exitCode = 0xffffffff;
    childProcessMock.spawn.mockImplementation((_file: string, args: readonly string[]) =>
      args.includes(PARSER_REQUEST) ? fakeChild(PARSED, 0) : fakeChild(stdout, exitCode, stderr));

    const result = await executePowerShell(context("ps-mxc-launcher-diagnostic"));
    const warnings = warn.mock.calls.filter((call) => call[1] === "MXC shell launcher backend error");
    const cause = mxcWindows.mxcLauncherBackendCause("0x80070005");
    expect(result.isError).toBe(true);
    if (stdout === "") {
      expect(warnings).toEqual([[
        { hresult: "0x80070005", backendMessage: message.replace(home, "[home]"), exitCode },
        "MXC shell launcher backend error",
      ]]);
      expect(result.output.startsWith(`${cause}\n`)).toBe(true);
    } else {
      expect(warnings).toEqual([]);
      expect(result.output).not.toContain(cause);
    }
  });

  it.each([
    ["command stderr matches a startup diagnostic", 1, "Error: BaseContainer job-object setup failed (5)", false, true],
    ["command exit code matches a startup status", 0xc0000142, "Command failed", false, true],
    ["a separate start proves shell container failure", 1, "Error: BaseContainer job-object setup failed (5)", true, true],
    ["ordinary command failure", 1, "Command failed", false, false],
  ] as const)("checks shell container evidence when %s", async (_name, code, diagnostics, revokes, rechecks) => {
    bootMxcShells();
    passConfirmationInterval();
    vi.spyOn(mxcWindows, "getHostWxcExecIdentity").mockReturnValue("verified-launcher");
    vi.spyOn(mxcWindows, "resolveHostWxcExecPath").mockResolvedValue(WXC_EXEC);
    const checkStart = vi.spyOn(mxcWindows, "probeHostMxcPowerShellStart").mockResolvedValue({ state: "available", windowsBuild: null });
    const owner = backendEvidence.WINDOWS_BACKEND_EVIDENCE.container;
    const earlier = await owner.refresh();
    if (earlier === undefined) throw new Error("Container evidence was not issued");
    expect(earlier.state).toBe("operational");
    const lossEpoch = backendEvidence.getWindowsContainerBackendLossEpoch();
    checkStart.mockClear();
    if (revokes) checkStart.mockResolvedValue({ state: "unavailable", reason: "powershell-start-failed", windowsBuild: null, detail: "base-container-start-failed" });
    childProcessMock.spawn.mockImplementation((command: string) =>
      command === WXC_EXEC ? fakeChild("", code, diagnostics) : fakeChild(PARSED, 0));
    expect((await executePowerShell(context("ps-mxc-exit"))).isError).toBe(true);
    expect.soft(checkStart).toHaveBeenCalledTimes(rechecks ? 1 : 0);
    expect.soft(backendEvidence.getWindowsContainerBackendLossEpoch()).toBe(lossEpoch + Number(revokes));
    expect(owner.isCurrent(earlier)).toBe(!revokes);
  });

  const STARTUP_DIAGNOSTIC = "Error: BaseContainer job-object setup failed (5)";
  const START_FAILED = { state: "unavailable", reason: "powershell-start-failed", windowsBuild: null, detail: "base-container-start-failed" } as const;
  const START_OK = { state: "available", windowsBuild: null } as const;
  async function issuedContainerEvidence() {
    bootMxcShells();
    passConfirmationInterval();
    vi.spyOn(mxcWindows, "getHostWxcExecIdentity").mockReturnValue("verified-launcher");
    vi.spyOn(mxcWindows, "resolveHostWxcExecPath").mockResolvedValue(WXC_EXEC);
    const checkStart = vi.spyOn(mxcWindows, "probeHostMxcPowerShellStart").mockResolvedValue(START_OK);
    const owner = backendEvidence.WINDOWS_BACKEND_EVIDENCE.container;
    const receipt = await owner.refresh();
    if (receipt === undefined) throw new Error("Container evidence was not issued");
    checkStart.mockClear();
    return { checkStart, owner, receipt, lossEpoch: backendEvidence.getWindowsContainerBackendLossEpoch() };
  }
  it.each([false, true])("revokes the extension receipt only for confirmed shared loss (confirmed=%s)", async (confirmed) => {
    const { checkStart, owner, receipt, lossEpoch } = await issuedContainerEvidence();
    try {
      const issued = {
        request: createMxcHolderRequest(), holder: {}, executableIdentity: "a".repeat(64),
        bootPlan: planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } }),
      };
      const holder = createMxcExtensionAdmission(issued);
      if (confirmed) checkStart.mockResolvedValue(START_FAILED);
      const code = confirmed ? "ENOENT" : "ENOMEM";
      childProcessMock.spawn.mockImplementation((command: string, args: readonly string[]) =>
        command === WXC_EXEC && !args.includes(PARSER_REQUEST)
          ? childWithSpawnError(Object.assign(new Error(`spawn ${code}`), { code }))
          : fakeChild(PARSED, 0));
      expect((await executePowerShell(context("ps-mxc-classified-start-failure"))).isError).toBe(true);
      if (confirmed) await vi.waitFor(() => expect(checkStart).toHaveBeenCalledOnce());
      else expect(checkStart).not.toHaveBeenCalled();
      expect.soft(backendEvidence.getWindowsContainerBackendLossEpoch()).toBe(lossEpoch + Number(confirmed));
      expect.soft(owner.isCurrent(receipt)).toBe(!confirmed);
      const consume = () => consumeMxcExtensionAdmission(holder, issued);
      if (confirmed) expect(consume).toThrow(/does not match/u);
      else expect(consume).not.toThrow();
    } finally { /* The start owns its token. */ }
  });

  const ambiguousCompletion = (): void => {
    childProcessMock.spawn.mockImplementation((command: string) =>
      command === WXC_EXEC ? fakeChild("", 1, STARTUP_DIAGNOSTIC) : fakeChild(PARSED, 0));
  };

  it.each([
    { entry: "no proxy", proxyPort: 0, checks: 1 },
    { entry: "a proxy", proxyPort: 51234, checks: 0 },
  ])("checks the parser's own start form $checks times when a parser with $entry entry may not have started", async ({ proxyPort, checks }) => {
    await issuedContainerEvidence();
    const recheck = vi.spyOn(backendEvidence, "recheckParserStart").mockResolvedValue();
    try {
      mxcLaunchMock.prepare.mockResolvedValueOnce({ argv: [WXC_EXEC, "--config-base64", PARSER_REQUEST], proxyPort, activate: mxcLaunchMock.activate, bindChild: mxcLaunchMock.bindChild });
      ambiguousCompletion();
      expect((await executePowerShell(context(`ps-mxc-parser-form-${proxyPort}`))).isError).toBe(true);
      expect(recheck).toHaveBeenCalledTimes(checks);
    } finally {
      recheck.mockRestore();
    }
  });

  it.each([
    { ending: "the launcher's own refusal", child: () => fakeChild("", -1, JSON.stringify({ error: { code: "backend_error", message: "refused (HRESULT = 0x80070005)" } })), checks: 1 },
    { ending: "an exit without an answer", child: () => fakeChild("", 1), checks: 1 },
    { ending: "no answer within its time", child: () => hangingChild(), checks: 1, timeout: 1 },
    { ending: "an answer that the text explains", child: () => fakeChild("{", 1), checks: 0 },
  ])("checks the parser's own start form $checks times after $ending", async ({ child, checks, timeout }) => {
    await issuedContainerEvidence();
    const recheck = vi.spyOn(backendEvidence, "recheckParserStart").mockResolvedValue();
    try {
      mxcLaunchMock.prepare.mockResolvedValueOnce({ argv: [WXC_EXEC, "--config-base64", PARSER_REQUEST], proxyPort: 0, activate: mxcLaunchMock.activate, bindChild: mxcLaunchMock.bindChild });
      childProcessMock.spawn.mockImplementation(child);
      const ctx = context("ps-mxc-parser-unanswered");
      const result = await new PowerShellTool().execute({ command: "Write-Output hi", timeoutSeconds: timeout ?? 7 }, ctx);
      expect(result.isError).toBe(true);
      expect(recheck).toHaveBeenCalledTimes(checks);
    } finally {
      recheck.mockRestore();
    }
  });

  it("drops a launcher start failure that newer evidence has outlived", async () => {
    const { owner, lossEpoch } = await issuedContainerEvidence();
    const identity = { sessionId: "observed-shell", turnId: "observed-turn", toolUseId: "ps-mxc-stale-start-failure" };
    const commands = captureTerminalCommands(identity.sessionId);
    const plan = getHostShellExecutionPlan();
    const ctx = { ...context(identity.toolUseId), hostShellExecutionPlan: plan };
    const { route: selectedRoute } = getHostShellExecutionPlanAuditProjection(plan);
    let reissued: ReturnType<typeof owner.refresh> | undefined;
    childProcessMock.spawn.mockImplementation((command: string, args: readonly string[], options?: { stdio?: unknown }) => {
      if (args.includes(PARSER_REQUEST)) return fakeChild(PARSED, 0);
      if (command !== WXC_EXEC) return fakeChild(Array.isArray(options?.stdio) && options.stdio[0] === "pipe" ? PARSED : "", 0);
      reissued = owner.refresh();
      return childWithSpawnError(Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" }));
    });
    expect((await runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation({ ...identity, commandRoute: { kind: "contained", backend: "process-container" } },
      () => executePowerShell(ctx)))).isError).toBe(true);
    await vi.waitFor(() => expect(commands()).toMatchObject([{
      toolUseId: identity.toolUseId, status: "not-run", exitCode: null,
      route: { kind: "not-run", reason: "container-refused", selectedRoute },
    }]));
    const newer = await reissued;
    if (newer === undefined) throw new Error("Container evidence was not reissued");
    expect.soft(backendEvidence.getWindowsContainerBackendLossEpoch()).toBe(lossEpoch);
    expect(owner.isCurrent(newer)).toBe(true);
  });

  it("runs one confirmation for overlapping and repeated ambiguous completions, and still revokes once the interval has passed", async () => {
    const { checkStart, owner, receipt, lossEpoch } = await issuedContainerEvidence();
    const requested = vi.spyOn(backendEvidence, "recheckWindowsContainerBackendAfterShellFailure");
    let settleConfirmation!: (support: typeof START_OK) => void;
    checkStart.mockImplementationOnce(() => new Promise((resolve) => { settleConfirmation = resolve; }));
    ambiguousCompletion();
    const overlapping = [executePowerShell(context("ps-mxc-overlap-1")), executePowerShell(context("ps-mxc-overlap-2"))];
    await vi.waitFor(() => expect(requested).toHaveBeenCalledTimes(2));
    await vi.waitFor(() => expect(checkStart).toHaveBeenCalled());
    expect(checkStart).toHaveBeenCalledOnce();
    settleConfirmation(START_OK);
    for (const result of await Promise.all(overlapping)) expect(result.isError).toBe(true);

    // Inside the interval a command's output starts no native work and waits for none.
    checkStart.mockImplementation(() => new Promise(() => {}));
    for (const id of ["ps-mxc-repeat-1", "ps-mxc-repeat-2"]) expect((await executePowerShell(context(id))).isError).toBe(true);
    expect(requested).toHaveBeenCalledTimes(4);
    expect(checkStart).toHaveBeenCalledOnce();
    expect(owner.isCurrent(receipt)).toBe(true);

    passConfirmationInterval();
    checkStart.mockResolvedValue(START_FAILED);
    expect((await executePowerShell(context("ps-mxc-after-interval"))).isError).toBe(true);
    expect(checkStart).toHaveBeenCalledTimes(2);
    expect(backendEvidence.getWindowsContainerBackendLossEpoch()).toBe(lossEpoch + 1);
    expect(owner.isCurrent(receipt)).toBe(false);
  });

  it("reports a held launcher that never starts as an unconfirmed container spawn failure", async () => {
    bootMxcShells();
    const identity = { sessionId: "observed-shell", turnId: "observed-turn", toolUseId: "held-launcher-spawn-error" };
    const commands = captureTerminalCommands(identity.sessionId);
    const plan = getHostShellExecutionPlan();
    const ctx = { ...context(identity.toolUseId), hostShellExecutionPlan: plan };
    const { route: selectedRoute } = getHostShellExecutionPlanAuditProjection(plan);
    const verdict = deferred<WindowsHoldVerdict>();
    const hold = vi.mocked(holdHostShellSpawnDirectory);
    const holdDirectory = hold.getMockImplementation();
    if (holdDirectory === undefined) throw new Error("no hold implementation");
    hold.mockImplementation(async (authorization, identity) => ({
      ...await holdDirectory(authorization, identity),
      bind: (child) => {
        if (child.pid !== undefined) return undefined;
        child.once("error", () => { verdict.resolve({ kind: "unconfirmed" }); });
        return { verdict: verdict.promise, stop: () => verdict.promise };
      },
    }));
    childProcessMock.spawn.mockImplementation((_command: string, args: readonly string[]) =>
      args.includes(PARSER_REQUEST) ? fakeChild(PARSED, 0) : childWithSpawnError(Object.assign(new Error("spawn failed"), { code: "ENOENT" })));

    const result = await runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation({ ...identity, commandRoute: { kind: "contained", backend: "process-container" } },
      () => executePowerShell(ctx)));
    expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE, notice: expect.stringContaining("cwd-pin-unconfirmed") });
    expect(result.output).toMatch(/^PowerShell spawn failed: container launcher error ENOENT\ncwd-pin-unconfirmed:/u);
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
    await vi.waitFor(() => expect(commands()).toMatchObject([{
      toolUseId: identity.toolUseId, status: "not-run", exitCode: null,
      route: { kind: "not-run", reason: "container-refused", selectedRoute },
    }]));
  });

  it.each(["target", "interpreter"] as const)("refuses a changed native %s at request delivery", async (changedImage) => {
    bootMxcShells();
    vi.spyOn(imageHold, "holdVerifiedWindowsImage").mockReturnValue(() => {});
    const system = "C:/Windows/System32";
    vi.spyOn(pathKindLauncher, "queryWindowsSystemDirectorySync").mockReturnValue(system);
    let spawned = false;
    vi.spyOn(nativeImageEvidence, "proveLocalShellExecutable").mockImplementation(path => {
      const kind = path.toLowerCase().endsWith("whoami.exe") ? "target" : "interpreter";
      return { path, identity: kind, sha256: spawned && kind === changedImage ? "changed" : "original" };
    });
    const command = `${system}/whoami.exe /groups`;
    const ctx = context("native-image-delivery");
    const proof = prepareWindowsNativeInvocation(command, ctx.cwd, "powershell", [ctx.cwd]);
    expect(proof).toBeDefined();
    const prepare = mxcLaunchMock.prepare.getMockImplementation();
    if (prepare === undefined) throw new Error("Missing shell launch fixture");
    const deliver = vi.fn();
    mxcLaunchMock.prepare.mockImplementation(async (input: PrepareMxcShellLaunchInput, lifecycle: ContainedShellLifecycle) => {
      const launch = await prepare(input, lifecycle);
      if (isParserLaunch(input)) return launch;
      return { ...launch, bindChild: (child: ChildProcess) => {
        expect(spawned).toBe(true);
        try {
          input.assertDelivery?.();
          deliver();
        } catch {
          child.kill();
        }
      } };
    });
    childProcessMock.spawn.mockImplementation((_file, args: readonly string[]) => {
      if (args.includes(PARSER_REQUEST)) return fakeChild(PARSED, 0);
      spawned = true;
      return hangingChild();
    });

    const result = await executePowerShell({ ...ctx, windowsNativeInvocation: proof }, command);
    expect(spawned).toBe(true);
    expect(deliver).not.toHaveBeenCalled();
    expect(result).toMatchObject({ isError: true, output: "PowerShell spawn failed: The selected Windows native invocation changed before launch" });
  });

  it.each(["parser", "command"] as const)("uses the held policy mode for the %s and binds the reported reader PID", async (phase) => {
    bootMxcShells();
    const hold = vi.mocked(holdHostShellSpawnDirectory);
    const holdDirectory = hold.getMockImplementation();
    const prepare = mxcLaunchMock.prepare.getMockImplementation();
    if (holdDirectory === undefined || prepare === undefined) throw new Error("missing shell mocks");
    const command = vi.fn((_executable: string, args: readonly string[], heldPolicy?: boolean) => ({
      executable: "ave-job.exe",
      args: [heldPolicy ? "--hold-policy-v1" : "--hold", WXC_EXEC, ...args],
    }));
    const bindHeldPolicy = vi.fn(async () => {});
    const bindDirect = vi.fn();
    const stop = vi.fn();
    if (phase === "command") hold.mockImplementationOnce(holdDirectory);
    hold.mockResolvedValueOnce({
      assertHeld() {}, dispose() {},
      command, launcherArgs: ["--hold"], stdio: ["pipe", "pipe", "pipe", "pipe", "pipe"],
      bind(launcher, policy) {
        const verdict = deferred<WindowsHoldVerdict>();
        launcher.once("exit", () => { verdict.resolve({ kind: "ok", stopped: false }); });
        if (policy === undefined) throw new Error("held policy binder was not supplied");
        void policy.bindReader(5151, stop);
        return { verdict: verdict.promise, stop: () => verdict.promise };
      },
    });
    mxcLaunchMock.prepare.mockImplementation(async (input: PrepareMxcShellLaunchInput, lifecycle: ContainedShellLifecycle) => {
      const launch = await prepare(input, lifecycle);
      if (isParserLaunch(input) !== (phase === "parser")) return launch;
      expect(input.directoryHeld).toBe(true);
      return { ...launch, argv: [WXC_EXEC, "--config", "policy-pipe"], bindHeldPolicy, bindChild: bindDirect };
    });
    let launcher: ReturnType<typeof fakeChild> | undefined;
    childProcessMock.spawn.mockImplementation((_file: string, args: readonly string[]) => {
      if (args.includes(PARSER_REQUEST)) return fakeChild(PARSED, 0);
      if (!args.includes("policy-pipe")) return fakeChild(CONTAINER_OUTPUT, 0);
      launcher = fakeChild(phase === "parser" ? PARSED : CONTAINER_OUTPUT, 0);
      return launcher;
    });

    const result = await executePowerShell(context("held-policy-reader"));
    expect(result.isError).toBe(false);
    expect(command).toHaveBeenCalledWith(WXC_EXEC, ["--config", "policy-pipe"], true);
    expect(childProcessMock.spawn).toHaveBeenCalledWith(
      "ave-job.exe", ["--hold-policy-v1", WXC_EXEC, "--config", "policy-pipe"],
      expect.objectContaining({ stdio: ["pipe", "pipe", "pipe", "pipe", "pipe", "pipe", "pipe"] }),
    );
    expect(bindHeldPolicy).toHaveBeenCalledExactlyOnceWith(launcher, 5151, stop);
    expect(bindDirect).not.toHaveBeenCalled();
  });

  it.each(["inline", "pipe", "ordinary", "failed-stop"] as const)("retains native images through %s wrapper termination", async (route) => {
    bootMxcShells();
    const system = "C:/Windows/System32";
    vi.spyOn(pathKindLauncher, "queryWindowsSystemDirectorySync").mockReturnValue(system);
    vi.spyOn(nativeImageEvidence, "proveLocalShellExecutable").mockImplementation(path => ({ path, identity: path, sha256: "fixture" }));
    const releaseInterpreter = vi.fn();
    const releaseTarget = vi.fn();
    const acquire = vi.spyOn(imageHold, "holdVerifiedWindowsImage")
      .mockReturnValueOnce(releaseInterpreter).mockReturnValueOnce(releaseTarget);
    const ctx = context("native-image-lifetime");
    const command = `${system}/whoami.exe /groups`;
    const proof = route === "ordinary" ? undefined : prepareWindowsNativeInvocation(command, ctx.cwd, "powershell", [ctx.cwd]);
    if (route !== "ordinary") expect(proof).toBeDefined();

    const releasedAtDelivery = vi.fn();
    if (route === "pipe") {
      const prepare = mxcLaunchMock.prepare.getMockImplementation();
      if (prepare === undefined) throw new Error("Missing shell launch fixture");
      mxcLaunchMock.prepare.mockImplementation(async (input: PrepareMxcShellLaunchInput, lifecycle: ContainedShellLifecycle) => {
        const launch = await prepare(input, lifecycle);
        return isParserLaunch(input) ? launch : { ...launch, bindHeldPolicy: async () => {
          input.assertDelivery?.();
          expect(releaseTarget).not.toHaveBeenCalled();
          expect(releaseInterpreter).not.toHaveBeenCalled();
        } };
      });
      const hold = vi.mocked(holdHostShellSpawnDirectory);
      const holdDirectory = hold.getMockImplementation();
      if (holdDirectory === undefined) throw new Error("Missing directory hold fixture");
      hold.mockImplementationOnce(holdDirectory).mockImplementationOnce(async (authorization, identity) => ({
        ...await holdDirectory(authorization, identity),
        bind(launcher, policy) {
          const verdict = deferred<WindowsHoldVerdict>();
          if (policy === undefined) throw new Error("Missing held policy binder");
          void policy.bindReader(5151, () => {}).then(() => {
            releasedAtDelivery(releaseInterpreter.mock.calls.length, releaseTarget.mock.calls.length);
          }).finally(() => { launcher.kill(); verdict.resolve({ kind: "ok", stopped: false }); });
          return { verdict: verdict.promise, stop: () => verdict.promise };
        },
      }));
    }
    const abort = new AbortController();
    const started = deferred<ChildProcess>();
    if (route === "failed-stop") {
      const hold = vi.mocked(holdHostShellSpawnDirectory);
      const holdDirectory = hold.getMockImplementation();
      if (holdDirectory === undefined) throw new Error("Missing directory hold fixture");
      hold.mockImplementationOnce(holdDirectory).mockImplementationOnce(async (authorization, identity) => ({
        ...await holdDirectory(authorization, identity),
        bind(launcher) {
          const verdict = deferred<WindowsHoldVerdict>();
          started.resolve(launcher);
          return { verdict: verdict.promise, stop: () => {
            verdict.resolve({ kind: "unconfirmed" });
            return verdict.promise;
          } };
        },
      }));
    }
    childProcessMock.spawn.mockImplementation((_file, args: readonly string[]) => {
      if (args.includes(PARSER_REQUEST)) return fakeChild(PARSED, 0);
      expect(acquire).toHaveBeenCalledTimes(route === "ordinary" ? 0 : 2);
      expect(releaseTarget).not.toHaveBeenCalled();
      expect(releaseInterpreter).not.toHaveBeenCalled();
      return route === "pipe" || route === "failed-stop" ? hangingChild() : fakeChild(CONTAINER_OUTPUT, 0);
    });
    const execution = executePowerShell({ ...ctx, windowsNativeInvocation: proof, abortSignal: abort.signal }, route === "ordinary" ? undefined : command);
    if (route === "failed-stop") {
      const launcher = await started.promise;
      try {
        abort.abort();
        expect(await execution).toMatchObject({ isError: true, notice: expect.stringContaining("cwd-pin-unconfirmed") });
        expect(releaseTarget).not.toHaveBeenCalled();
        expect(releaseInterpreter).not.toHaveBeenCalled();
      } finally {
        launcher.emit("exit", 1, null);
        await Promise.resolve();
      }
    } else if (route !== "pipe") expect((await execution).isError).toBe(false);
    else await execution;
    if (route === "pipe") expect(releasedAtDelivery).toHaveBeenCalledWith(0, 0);
    expect(acquire).toHaveBeenCalledTimes(route === "ordinary" ? 0 : 2);
    expect(releaseTarget).toHaveBeenCalledTimes(route === "ordinary" ? 0 : 1);
    expect(releaseInterpreter).toHaveBeenCalledTimes(route === "ordinary" ? 0 : 1);
  });

  it.each(["parser", "command"] as const)("omits the launcher exit code when the held container %s has no verdict", async (phase) => {
    bootMxcShells();
    const hold = vi.mocked(holdHostShellSpawnDirectory);
    const holdDirectory = hold.getMockImplementation();
    if (holdDirectory === undefined) throw new Error("no hold implementation");
    if (phase === "command") hold.mockImplementationOnce(holdDirectory);
    hold.mockImplementationOnce(async (authorization, identity) => ({
      ...await holdDirectory(authorization, identity),
      bind: (child) => {
        const verdict = deferred<WindowsHoldVerdict>();
        child.once("exit", () => { verdict.resolve({ kind: "unconfirmed" }); });
        return { verdict: verdict.promise, stop: () => verdict.promise };
      },
    }));
    const result = await executePowerShell(context("held-container-unconfirmed"));
    expect(result).toMatchObject({ isError: true, notice: expect.stringContaining("cwd-pin-unconfirmed") });
    expect(result.metadata).not.toHaveProperty("returncode");
    expect(result.output).not.toMatch(/exited with code|terminated by signal/u);
  });

  it("keeps a running launcher's abort watch after an error and releases only on close", async () => {
    bootMxcShells();
    const reportLoss = vi.spyOn(backendEvidence, "reportWindowsBackendLoss");
    const container = captureCommandLaunch();
    let launcher: (EventEmitter & Record<string, unknown>) | undefined;
    childProcessMock.spawn.mockImplementation((command: string, args: readonly string[], options?: { stdio?: unknown }) => {
      if (args.includes(PARSER_REQUEST)) return fakeChild(PARSED, 0);
      if (command !== WXC_EXEC) {
        const parser = Array.isArray(options?.stdio) && options.stdio[0] === "pipe";
        return fakeChild(parser ? PARSED : "", 0);
      }
      // A running child (it has a pid) that reports an error and keeps running.
      const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
      Object.assign(child, { stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, pid: MADE_UP_PID, kill: vi.fn(() => true) });
      queueMicrotask(() => child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" })));
      launcher = child;
      return child;
    });
    const abort = new AbortController();
    const result = await new PowerShellTool().execute(
      { command: "Write-Output hi", timeoutSeconds: 30 },
      { ...context("ps-mxc-running-error"), abortSignal: abort.signal },
    );
    expect(result.isError).toBe(true);
    expect(reportLoss).not.toHaveBeenCalled();
    // A still-running errored child must retain its resources and abort watch.
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(1);
    abort.abort();
    expect((launcher!["stdout"] as PassThrough).destroyed).toBe(true);
    launcher!["exitCode"] = 1;
    launcher!.emit("exit", 1, null);
    launcher!.emit("close", 1, null);
    await container.disposed();
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
  });

  // Probes of the command container's lifecycle, egress and HOME, captured as its launch is prepared; `bindChild` binds only the command's child.
  function captureCommandLaunch(bindChild: (child: unknown) => void = mxcLaunchMock.bindChild) {
    let captured: { lifecycle: ContainedShellLifecycle; dispose: MockInstance<ContainedShellLifecycle["dispose"]>; token: string; home: string | undefined } | undefined;
    mxcLaunchMock.prepare.mockImplementation(async (input: PrepareMxcShellLaunchInput, lifecycle: ContainedShellLifecycle) => {
      const parser = isParserLaunch(input);
      if (!parser) {
        captured = { lifecycle, dispose: vi.spyOn(lifecycle, "dispose"), token: input.egressToken,
          home: input.filesystem.allowWrite.find((path) => path.includes("ave-mxc-test-home-")) };
      }
      lifecycle.defer(mxcLaunchMock.release);
      return {
        argv: [WXC_EXEC, "--config-base64", parser ? PARSER_REQUEST : "eyJ9"],
        proxyPort: 51234,
        activate: mxcLaunchMock.activate,
        bindChild: parser ? mxcLaunchMock.bindChild : bindChild,
      };
    });
    return {
      revoked: () => captured?.lifecycle.signal.aborted === true,
      egressLive: () => captured !== undefined && egressInvocationOwner(captured.token) !== undefined,
      homeExists: () => captured?.home !== undefined && existsSync(captured.home),
      // Settles when the shell's own disposal of the command's lifecycle has run every disposer.
      disposed: (): Promise<readonly unknown[]> => {
        const disposal = captured?.dispose.mock.results[0];
        if (disposal?.type !== "return") throw new Error("The command's lifecycle was not disposed");
        return disposal.value;
      },
    };
  }

  // The command's launcher runs until the test ends it. Each process-tree kill records what was still live when it began.
  function runningLauncher(kills: Array<{ revoked: boolean; egressLive: boolean; launchReleases: number; homeExists: boolean }>, command: ReturnType<typeof captureCommandLaunch>) {
    const launchers: Array<EventEmitter & { exitCode: number | null }> = [];
    const started = deferred<void>();
    const killed = deferred<void>();
    const spawn = childProcessMock.spawn.getMockImplementation();
    if (spawn === undefined) throw new Error("Missing child spawn fixture");
    childProcessMock.spawn.mockImplementation((file: string, args: readonly string[], options: unknown) => {
      if (/taskkill\.exe$/iu.test(file) && args.includes(String(MADE_UP_PID))) {
        kills.push({
          revoked: command.revoked(),
          egressLive: command.egressLive(),
          launchReleases: mxcLaunchMock.release.mock.calls.length,
          homeExists: command.homeExists(),
        });
        killed.resolve();
      }
      if (file !== WXC_EXEC || args.includes(PARSER_REQUEST)) return spawn(file, args, options);
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null, pid: MADE_UP_PID, kill: vi.fn(() => true),
      });
      launchers.push(child);
      started.resolve();
      return child;
    });
    return {
      started: started.promise,
      killed: killed.promise,
      exit(code: number): void {
        for (const launcher of launchers) {
          launcher.exitCode = code;
          launcher.emit("exit", code, null);
          launcher.emit("close", code, null);
        }
      },
    };
  }

  it.each(["cancellation", "timeout"] as const)("revokes the command's egress at %s before the kill, and releases its launch and HOME only after the job exits", async (ending) => {
    bootMxcShells();
    const command = captureCommandLaunch();
    const kills: Parameters<typeof runningLauncher>[0] = [];
    const launcher = runningLauncher(kills, command);
    const abort = new AbortController();
    if (ending === "timeout") vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const execution = new PowerShellTool().execute(
        { command: "Write-Output hi", timeoutSeconds: 1 },
        { ...context(`ps-mxc-${ending}-revokes`), abortSignal: abort.signal },
      );
      await launcher.started;
      expect(command.revoked()).toBe(false);
      if (ending === "cancellation") {
        abort.abort();
        // Synchronous: nothing the job started can reach the network once cancellation returns.
        expect(command.revoked()).toBe(true);
        expect(command.egressLive()).toBe(false);
      } else {
        await vi.advanceTimersByTimeAsync(999);
        expect(command.revoked()).toBe(false);
        await vi.advanceTimersByTimeAsync(1);
      }
      await launcher.killed;
      expect(kills).toEqual([{ revoked: true, egressLive: false, launchReleases: 1, homeExists: true }]);
      // The job has not exited: its launch and HOME are still held.
      expect(mxcLaunchMock.release).toHaveBeenCalledOnce();
      expect(command.homeExists()).toBe(true);
      launcher.exit(1);
      const result = await execution;
      expect(result.isError).toBe(true);
      expect(result.output).toMatch(ending === "timeout" ? /timed out/u : /cancelled/u);
      // A result that settled once the kill finished does not wait for the release that follows the job's exit.
      await command.disposed();
      expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
      expect(command.homeExists()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a container that never runs its command at the plain limit, with a person there", async () => {
    bootMxcShells();
    const command = captureCommandLaunch();
    const launcher = runningLauncher([], command);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const execution = runWithEffectGateContext({ headless: false, toolName: "powershell", sessionId: "main" }, () => executePowerShell(context("ps-mxc-hangs")));
      await launcher.started;
      await vi.advanceTimersByTimeAsync(7_000);
      expect(command.revoked()).toBe(true);
      await launcher.killed;
      launcher.exit(1);
      expect((await execution).output).toContain("timed out after 7 seconds");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([1, 20])("does not count a wait of %i minutes for a person, and ends after the working time alone", async (minutes) => {
    bootMxcShells();
    const command = captureCommandLaunch();
    const launcher = runningLauncher([], command);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const execution = runWithEffectGateContext({ headless: false, toolName: "powershell", sessionId: "main" }, () => executePowerShell(context("ps-mxc-card")));
      await launcher.started;
      const launch = mxcLaunchMock.prepare.mock.lastCall?.[0] as PrepareMxcShellLaunchInput;
      expect(launch.timeoutMs).toBe(7_000 + TOOL_TIMEOUT_POLICY.commandQuestionWaitMs);
      const owner = egressInvocationOwner(launch.egressToken);
      if (owner?.kind !== "shell") throw new Error("No shell invocation");
      const answered = deferred<void>();
      const asked = owner.context.toolApprovalWait?.(() => answered.promise);
      owner.context.onUnanswered?.("github.com", "person");
      await vi.advanceTimersByTimeAsync(minutes * 60_000);
      answered.resolve();
      await asked;
      await vi.advanceTimersByTimeAsync(6_999);
      expect(command.revoked()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(command.revoked()).toBe(true);
      await launcher.killed;
      launcher.exit(1);
      const { output } = await execution;
      expect(output).toContain(t("sandboxPolicy.connectionUnanswered", { host: "github.com" }));
      expect(output).toContain("timed out after 7 seconds");
    } finally {
      vi.useRealTimers();
    }
  });

  it("revokes and kills a launcher whose child binding throws, withholding details while its job is live", async () => {
    bootMxcShells();
    const failure = new Error("child binding failed");
    const command = captureCommandLaunch(() => { throw failure; });
    const kills: Parameters<typeof runningLauncher>[0] = [];
    const launcher = runningLauncher(kills, command);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await executePowerShell(context("ps-mxc-bind-child-throws"));
    expect(kills).toEqual([{ revoked: true, egressLive: false, launchReleases: 1, homeExists: true }]);
    expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
    expect(result.output).toBe("PowerShell spawn failed: failure details unavailable");
    expect(log).toHaveBeenCalledWith("[shell-tasks] contained shell failed while its job was live",
      expect.objectContaining({ label: "tool:powershell:mxc", err: "child binding failed" }));
    expect(mxcLaunchMock.release).toHaveBeenCalledOnce();
    expect(command.homeExists()).toBe(true);
    launcher.exit(1);
    await command.disposed();
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
    expect(command.homeExists()).toBe(false);
  });

  it("revokes the command's egress at the job's exit and releases its launch while output finalization is pending", async () => {
    bootMxcShells();
    const command = captureCommandLaunch();
    const launchReleased = deferred<void>();
    mxcLaunchMock.release.mockImplementation(async () => {
      if (command.revoked()) launchReleased.resolve();
    });
    const spawn = childProcessMock.spawn.getMockImplementation();
    if (spawn === undefined) throw new Error("Missing child spawn fixture");
    childProcessMock.spawn.mockImplementation((file: string, args: readonly string[], options: unknown) =>
      file === WXC_EXEC && !args.includes(PARSER_REQUEST) ? fakeChild("x".repeat(13_000), 0) : spawn(file, args, options));
    const finalizing = deferred<void>();
    const published = deferred<{ version: 1; captureId: string; status: "complete" }>();
    const finish = vi.fn(() => { finalizing.resolve(); return published.promise; });
    const toolUseId = "ps-mxc-pending-finalizer";
    const execution = executePowerShell({ ...context(toolUseId), metadata: { toolUseId,
      toolOutputCaptureFactory: () => ({ captureId: "capture", append: () => true, waitForDrain: async () => {}, finish }) } });
    await finalizing.promise;
    // The job has exited: the command's authority ended with it, before its output is published.
    expect(command.revoked()).toBe(true);
    expect(command.egressLive()).toBe(false);
    await launchReleased.promise;
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
    published.resolve({ version: 1, captureId: "capture", status: "complete" });
    const result = await execution;
    expect(result.isError).toBe(false);
    expect(finish).toHaveBeenCalledOnce();
    expect(command.homeExists()).toBe(false);
  });

  it("revokes the command's egress as soon as its launcher fails to spawn with no pid", async () => {
    bootMxcShells();
    const command = captureCommandLaunch();
    const launched = deferred<EventEmitter>();
    const spawn = childProcessMock.spawn.getMockImplementation();
    if (spawn === undefined) throw new Error("Missing child spawn fixture");
    childProcessMock.spawn.mockImplementation((file: string, args: readonly string[], options: unknown) => {
      if (file !== WXC_EXEC || args.includes(PARSER_REQUEST)) return spawn(file, args, options);
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null, pid: undefined, kill: vi.fn(() => false),
      });
      launched.resolve(child);
      return child;
    });
    const execution = executePowerShell(context("ps-mxc-no-pid-revokes"));
    const child = await launched.promise;
    expect(command.revoked()).toBe(false);
    child.emit("error", Object.assign(new Error("spawn failed"), { code: "ENOENT" }));
    // Synchronous: a spawn that failed ends the command's authority before anything else is finalized.
    expect(command.revoked()).toBe(true);
    expect(command.egressLive()).toBe(false);
    const result = await execution;
    expect(result).toMatchObject({ isError: true, metadata: { sandboxed: false, isolation: "unavailable" } });
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
  });

  it("retains the remote controller check for policy delivery after spawn", async () => {
    bootMxcShells();
    let current = true;
    vi.spyOn(chatOrigin, "isRemoteControllerBoundToSession").mockImplementation(() => current);
    let refusal: unknown;
    let lifecycleRevoked: boolean | undefined;
    const held = captureCommandLaunch(() => {
      const prepared = mxcLaunchMock.prepare.mock.calls.at(-1)?.[0] as PrepareMxcShellLaunchInput;
      current = false;
      try { prepared.assertDelivery?.(); } catch (error) { refusal = error; }
      lifecycleRevoked = held.revoked();
    });
    const result = await executePowerShell(context("ps-mxc-delivery-authority"));
    expect(result.isError).toBe(false);
    expect(lifecycleRevoked).toBe(false);
    expect(refusal).toMatchObject({ message: "remote-controller-revoked" });
  });

  it("settles and releases everything when the remote authority refresh rejects", async () => {
    bootMxcShells();
    const container = failCommandContainerRelease({});
    const failure = new Error("authority refresh failed");
    const refresh = chatOrigin.refreshRemoteControllerBoundToSession;
    // Only the refresh that follows the command's own preparation fails.
    vi.spyOn(chatOrigin, "refreshRemoteControllerBoundToSession").mockImplementation(async (...args) => {
      if (mxcLaunchMock.prepare.mock.calls.length === 2) throw failure;
      return refresh(...args);
    });
    const result = await executePowerShell(context("ps-mxc-refresh-rejects"));
    expect(result).toMatchObject({ isError: true, metadata: { sandboxed: false, isolation: "unavailable" } });
    expect(result.output).toBe("PowerShell spawn failed: authority refresh failed");
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
    expect(egressInvocationOwner(container.token())).toBeUndefined();
    expect(existsSync(container.home())).toBe(false);
    expect(childProcessMock.spawn.mock.calls.some(([, args]) => (args as readonly string[]).includes("eyJ9"))).toBe(false);
  });

  it.runIf(ORIGINAL_PLATFORM === "win32")("gives a later parser the rules a fresh preparation gives it, in any session and project", async () => {
    bootMxcShells();
    const project = () => realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-parser-rules-")));
    const [one, two] = [project(), project()];
    const compose = vi.spyOn(osSandbox, "getBuiltinShellReadPolicy");
    const parserOf = async (session: string, cwd: string, command: string) => {
      mxcLaunchMock.prepare.mockClear();
      expect((await executePowerShell({ ...context(session), cwd, extraAllowedDirectories: [cwd] }, command)).isError).toBe(false);
      const { cwd: folder, sandboxHome = "", filesystem, rowScope } = (mxcLaunchMock.prepare.mock.calls[0] as unknown as [PrepareMxcShellLaunchInput])[0];
      const name = win32.basename(sandboxHome);
      const text = JSON.stringify({ folder, filesystem, rowScope });
      return { folder, sandboxHome, filesystem, text: text.replaceAll(name, "HOME").replaceAll(name.toLowerCase(), "home") };
    };
    try {
      const first = await parserOf("parser-rules-a", one, "Write-Output a");
      expect(compose).toHaveBeenCalledTimes(2);
      const later = await parserOf("parser-rules-b", two, "Write-Output b");
      expect(compose).toHaveBeenCalledTimes(3);
      _resetParserContainerRulesForTest();
      const fresh = await parserOf("parser-rules-b", two, "Write-Output b");
      expect(compose).toHaveBeenCalledTimes(5);
      expect(later.text).toBe(fresh.text);
      expect(later.sandboxHome).not.toBe(first.sandboxHome);
      for (const parser of [first, later, fresh]) {
        expect(parser.folder).toBe(parser.sandboxHome);
        expect(parser.filesystem.allowWrite).toEqual([parser.sandboxHome]);
        expect(JSON.stringify(parser.filesystem)).not.toContain("mxc-parser-rules-");
      }
      const loading = await parserOf("parser-rules-b", two, "# using\nWrite-Output b");
      expect(loading.folder).toBe(two);
    } finally {
      for (const folder of [one, two]) rmSync(folder, { recursive: true, force: true });
    }
  });

  it("refuses the command itself when its read policy cannot be built after the parser's rules were kept", async () => {
    bootMxcShells();
    expect((await executePowerShell(context("ps-mxc-kept-rules"))).isError).toBe(false);
    mxcLaunchMock.prepare.mockClear();
    childProcessMock.spawn.mockClear();
    vi.spyOn(osSandbox, "getBuiltinShellReadPolicy").mockImplementation(() => { throw new Error("read policy failed"); });
    const result = await executePowerShell(context("ps-mxc-kept-rules"));
    expect(result).toMatchObject({ isError: true, output: "PowerShell spawn failed: read policy failed", metadata: { sandboxed: false, isolation: "unavailable" } });
    // The parser alone ran.
    expect(mxcLaunchMock.prepare).toHaveBeenCalledTimes(1);
    expect(childProcessMock.spawn).toHaveBeenCalledTimes(1);
  });

  it.each(["launch environment", "read policy"] as const)("releases the isolated HOME when the %s cannot be built", async (stage) => {
    bootMxcShells();
    const failure = new Error(`${stage} failed`);
    if (stage === "launch environment") {
      vi.spyOn(powerShellLaunch, "preparePowerShellLaunch").mockImplementation(() => { throw failure; });
    } else {
      vi.spyOn(osSandbox, "getBuiltinShellReadPolicy").mockImplementation(() => { throw failure; });
    }
    const result = await executePowerShell(context(`ps-mxc-${stage.replace(" ", "-")}-throws`));
    expect(result).toMatchObject({ isError: true, metadata: { sandboxed: false, isolation: "unavailable" } });
    expect(result.output).toBe(`PowerShell spawn failed: ${stage} failed`);
    expect(sandboxHomeMock.onCleanup.mock.calls.map(([home]) => existsSync(home))).toEqual([false]);
    expect(mxcLaunchMock.prepare).not.toHaveBeenCalled();
  });

  // The command's launcher has a pid, reports an error and keeps running until the test ends it.
  function runningLauncherWithError(): () => EventEmitter {
    const launchers: EventEmitter[] = [];
    const spawn = childProcessMock.spawn.getMockImplementation();
    if (spawn === undefined) throw new Error("Missing child spawn fixture");
    childProcessMock.spawn.mockImplementation((file: string, args: readonly string[], options: unknown) => {
      if (file !== WXC_EXEC || args.includes(PARSER_REQUEST)) return spawn(file, args, options);
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null as number | null, signalCode: null, pid: MADE_UP_PID, kill: vi.fn(() => true),
      });
      child.once("exit", (code: number) => { child.exitCode = code; });
      queueMicrotask(() => child.emit("error", Object.assign(new Error("kill EPERM"), { code: "EPERM" })));
      launchers.push(child);
      return child;
    });
    return () => {
      const [launcher] = launchers;
      if (launcher === undefined) throw new Error("The command's launcher was not started");
      return launcher;
    };
  }

  const releaseListenerCleanups: (() => void)[] = [];
  afterEach(() => { for (const cleanup of releaseListenerCleanups.splice(0)) cleanup(); });

  // Fails only the caller's (second) container preparation or release; returns its token and HOME.
  function failCommandContainerRelease(
    failure: { egressThrows?: Error; launchRejects?: unknown; prepareRejects?: unknown },
  ): { token: () => string; home: () => string } {
    let token: string | undefined;
    let home: string | undefined;
    mxcLaunchMock.prepare.mockImplementation(async (
      input: { commandLine: string; egressToken: string; filesystem: { allowWrite: string[] } },
      lifecycle: ContainedShellLifecycle,
    ) => {
      const parser = isParserLaunch(input);
      if (!parser) {
        token = input.egressToken;
        home = input.filesystem.allowWrite.find((path) => path.includes("ave-mxc-test-home-"));
        if ("prepareRejects" in failure) throw failure.prepareRejects;
      }
      const rejects = parser ? undefined : failure.launchRejects;
      lifecycle.defer(rejects === undefined ? mxcLaunchMock.release : async () => { await mxcLaunchMock.release(); throw rejects; });
      return {
        argv: [WXC_EXEC, "--config-base64", parser ? PARSER_REQUEST : "eyJ9"],
        proxyPort: 51234,
        activate: mxcLaunchMock.activate,
        bindChild: mxcLaunchMock.bindChild,
      };
    });
    const thrown = failure.egressThrows;
    if (thrown !== undefined) releaseListenerCleanups.push(onEgressInvocationReleased((released) => { if (released === token) throw thrown; }));
    return { token: () => token!, home: () => home! };
  }

  it("settles with the error and still releases the launch and HOME when egress release throws", async () => {
    bootMxcShells();
    const container = failCommandContainerRelease({ egressThrows: new Error("listener close threw") });
    const result = await executePowerShell(context("ps-mxc-egress-throws"));
    expect(result).toMatchObject({ isError: true, metadata: { sandboxCleanupFailed: true, sandboxed: true } });
    expect(result.output).toContain(CONTAINER_OUTPUT);
    expect(result.output).toContain("listener close threw");
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
    expect(egressInvocationOwner(container.token())).toBeUndefined();
    expect(existsSync(container.home())).toBe(false);
  });

  it("settles with the error and still releases egress and HOME when the launch release rejects", async () => {
    bootMxcShells();
    const container = failCommandContainerRelease({ launchRejects: new Error("relay close rejected") });
    const result = await executePowerShell(context("ps-mxc-launch-rejects"));
    expect(result).toMatchObject({ isError: true, metadata: { sandboxCleanupFailed: true, sandboxed: true } });
    expect(result.output).toContain("relay close rejected");
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
    expect(egressInvocationOwner(container.token())).toBeUndefined();
    expect(existsSync(container.home())).toBe(false);
  });

  // The real preparation and transport wrapper; only the policy pipe beneath the wrapper is replaced.
  async function configureCommandLauncher(
    openPipe: typeof mxcPolicyPipe.openMxcPolicyPipe,
    observerError?: Error,
    request?: Pick<PrepareMxcShellLaunchInput, "cwd" | "filesystem">,
  ) {
    const { prepareMxcShellLaunch } = await vi.importActual<typeof import("../mxc-shell-launch.js")>("../mxc-shell-launch.js");
    const prepareParser = mxcLaunchMock.prepare.getMockImplementation();
    if (prepareParser === undefined) throw new Error("Missing parser launch fixture");
    const closeRelay = vi.fn(async () => {});
    // As the runtime does, the relay hands its close to the admission as soon as it exists.
    vi.spyOn(egressHostListener, "openHostEgressListener").mockImplementation(async (_token, admission) => {
      admission?.adopt(closeRelay);
      return { port: 9, proxyAuthorization: "Basic eA==", registerPort: vi.fn(), recordRefusal: vi.fn(), close: closeRelay };
    });
    vi.spyOn(mxcWindows, "getHostWxcExecIdentity").mockReturnValue("verified-launcher");
    vi.spyOn(mxcWindows, "resolveHostWxcExecPath").mockResolvedValue(WXC_EXEC);
    vi.spyOn(osSandbox, "getProtectedReadDenyFloor").mockReturnValue([]);
    const workspace = request === undefined && ORIGINAL_PLATFORM === "win32"
      ? realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-transport-")))
      : FIXTURE_WORKSPACE;
    if (request === undefined && ORIGINAL_PLATFORM !== "win32") {
      const buildRequest = mxcWindows.buildMxcShellRequest;
      vi.spyOn(mxcWindows, "buildMxcShellRequest").mockImplementation(input =>
        buildRequest({ ...input, grants: { ...input.grants, readwrite: [workspace] } }));
    }
    vi.spyOn(mxcPolicyPipe, "openMxcPolicyPipe").mockImplementation(openPipe);
    mxcLaunchMock.prepare.mockImplementation((input: PrepareMxcShellLaunchInput, lifecycle: ContainedShellLifecycle) => {
      if (isParserLaunch(input)) return prepareParser(input, lifecycle);
      releaseListenerCleanups.push(onEgressInvocationReleased((token) => {
        if (observerError !== undefined && token === input.egressToken) throw observerError;
      }));
      // The transport-only workspace has its own filesystem policy and no project discovery scope.
      return prepareMxcShellLaunch({
        ...input,
        ...(request === undefined ? { cwd: workspace, gitDiscovery: undefined, filesystem: {
          allowWrite: ORIGINAL_PLATFORM === "win32" ? [workspace] : [], allowRead: [], denyRead: [], denyWrite: [],
        } } : { ...request, filesystem: {
          ...request.filesystem,
          denyRead: input.filesystem.denyRead,
        } }),
        // Too large for the command line, so the request travels over the policy pipe.
        env: { SYSTEMROOT: String.raw`C:\Windows`, LOCALAPPDATA: String.raw`C:\ave-fixture\home\AppData\Local`,
          ...(request === undefined ? { AVE_FIXTURE_PADDING: "x".repeat(25_000) } : {}) },
        exists: (path) => path === WXC_EXEC || existsSync(path),
      }, lifecycle);
    });
    if (workspace !== FIXTURE_WORKSPACE) releaseListenerCleanups.push(() => rmSync(workspace, { recursive: true, force: true }));
    return closeRelay;
  }

  it("refuses a launcher replaced while the verified request transport is being prepared", async () => {
    bootMxcShells();
    const releasePipe = vi.fn(async () => {});
    await configureCommandLauncher(async () => {
      vi.mocked(mxcWindows.getHostWxcExecIdentity).mockReturnValue("replacement-launcher");
      return { bindChild: () => {}, release: releasePipe };
    });
    const result = await executePowerShell(context("ps-mxc-replaced-launcher"));
    expect(result.output).toContain("Contained shell launcher changed before spawn");
    expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
    expect(childProcessMock.spawn.mock.calls.filter(([command, args]) => command === WXC_EXEC && !args.includes(PARSER_REQUEST))).toHaveLength(0);
    expect(releasePipe).toHaveBeenCalledOnce();
  });

  it.runIf(ORIGINAL_PLATFORM === "win32")("includes the watched-row failure and partial quarantine in the shell result", async () => {
    bootMxcShells();
    const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-mxc-mixed-quarantine-")));
    const blockedRoot = join(root, "blocked");
    const movableRoot = join(root, "movable");
    const home = join(root, "home");
    const blocked = join(blockedRoot, ".ave", "commands");
    const movable = join(movableRoot, ".ave", "hooks");
    const protectedPaths = [blocked, movable];
    for (const folder of [blockedRoot, movableRoot, home]) mkdirSync(folder);
    vi.stubEnv("AVE_HOME", home);
    try {
      await configureCommandLauncher(async () => ({ bindChild: vi.fn(), release: vi.fn(async () => {}) }), undefined, {
        cwd: movableRoot,
        filesystem: { allowWrite: [blockedRoot, movableRoot], allowRead: [], denyRead: [], denyWrite: protectedPaths, requiredWriteDenies: protectedPaths },
      });
      const prepare = mxcLaunchMock.prepare.getMockImplementation();
      if (prepare === undefined) throw new Error("Missing command launch fixture");
      mxcLaunchMock.prepare.mockImplementation(async (input: PrepareMxcShellLaunchInput, lifecycle: ContainedShellLifecycle) => {
        const launch = await prepare(input, lifecycle);
        if (!isParserLaunch(input)) {
          // What a contained process does once it runs: after the launch's last check, before its release.
          const activate = launch.activate;
          launch.activate = () => {
            activate();
            renameSync(blockedRoot, join(root, "previous"));
            mkdirSync(blocked, { recursive: true });
            mkdirSync(movable, { recursive: true });
          };
        }
        return launch;
      });
      const result = await executePowerShell({ ...context("mixed-watched-quarantine"), cwd: movableRoot });
      expect(result, result.output).toMatchObject({ isError: true, metadata: { sandboxCleanupFailed: true, sandboxed: true } });
      const failure = t("sandboxPolicy.watchedQuarantineUnverified", {
        path: JSON.stringify(blocked),
        reason: `the folder ${JSON.stringify(blockedRoot)} changed identity`,
      });
      expect(result.output).toContain(`\n${failure}`);
      expect(result.output).toContain(`\n[${WATCHED_ROW_VIOLATION}]`);
      expect(result.output).toContain(`\n${JSON.stringify(movable)} -> `);
      expect(existsSync(blocked)).toBe(true);
      expect(isWatchedWorkspaceConsumable(blockedRoot)).toBe(false);
      expect(existsSync(movable)).toBe(false);
      expect(isWatchedWorkspaceConsumable(movableRoot)).toBe(true);
      expect(listWatchedQuarantine()).toEqual([expect.objectContaining({ original: movable })]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
      pruneWatchedRows([]);
    }
  });

  it.runIf(ORIGINAL_PLATFORM === "win32").each([
    "brackets", "relative pattern", "absolute pattern", "interior dot", "mixed separators", "drive case", "extended drive", "unrepresentable pattern",
  ] as const)(
    "launches a workspace with %s using admitted filesystem rows",
    async (kind) => {
      bootMxcShells();
      const root = realpathSync.native(mkdtempSync(join(tmpdir(), "mxc-workspace-")));
      const cwd = join(root, "work", kind === "brackets" ? "[demo]" : "project");
      try {
        const nested = join(cwd, "nested");
        const pem = join(nested, "fixture.pem");
        const topLevelPem = join(cwd, "top-level.pem");
        const other = join(nested, "fixture.txt");
        const denyWrite = join(cwd, ".envrc");
        mkdirSync(nested, { recursive: true });
        writeFileSync(pem, "");
        writeFileSync(topLevelPem, "");
        writeFileSync(other, "");
        const pattern = {
          "brackets": undefined,
          "relative pattern": "**/*.pem",
          "absolute pattern": join(cwd, "**", "*.pem"),
          "interior dot": String.raw`${cwd}\.\**\*.pem`,
          "mixed separators": String.raw`${cwd}/**\*.pem`,
          "drive case": String.raw`${cwd[0]?.toLowerCase()}${cwd.slice(1)}\**\*.pem`,
          "extended drive": `\\\\?\\${String.raw`${cwd}\**\*.pem`}`,
          "unrepresentable pattern": String.raw`${cwd}\**\..\*.pem`,
        }[kind];
        const denyRead = pattern === undefined ? [] : [pattern];
        if (denyRead.length > 0) {
          const profile = join(root, "profile");
          mkdirSync(profile);
          vi.stubEnv("HOME", profile);
          vi.stubEnv("USERPROFILE", profile);
          vi.spyOn(policyHome, "policyHomeAnchors").mockReturnValue([profile]);
          const initialization = await osSandbox.initializeOsSandbox({
            allowWrite: [cwd], denyRead, windows: { externalConfinement: true },
          });
          expect(initialization.isCurrent()).toBe(true);
        }
        await configureCommandLauncher(async () => { throw new Error("Expected inline policy"); }, undefined, {
          cwd, filesystem: { allowWrite: [cwd], allowRead: [cwd], denyWrite: [denyWrite], denyRead: [] },
        });
        const result = await executePowerShell({ ...context(kind), cwd });
        const args = childProcessMock.spawn.mock.calls.find(([, argv]) => argv[0] === "--config-base64" && !argv.includes(PARSER_REQUEST))?.[1];
        if (kind === "unrepresentable pattern") {
          expect(result).toMatchObject({ isError: true, metadata: UNAVAILABLE });
          expect(args).toBeUndefined();
          return;
        }
        expect(result).toMatchObject({ isError: false, metadata: { sandboxed: true } });
        if (args?.[1] === undefined) throw new Error("Expected inline policy");
        const request = JSON.parse(Buffer.from(args[1], "base64").toString("utf8"));
        expect(request.process.cwd).toBe(cwd);
        expect(request.filesystem.readwritePaths).toEqual([cwd]);
        expect(request.filesystem.deniedPaths.toSorted()).toEqual((kind === "brackets" ? [denyWrite] : [denyWrite, pem, topLevelPem]).toSorted());
        expect(request.filesystem.deniedPaths).not.toContain(other);
      } finally {
        await osSandbox.resetOsSandbox();
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["route loss", "cancellation"] as const)("reports the transport open failure first after %s during preparation", async (trigger) => {
    bootMxcShells();
    const abort = new AbortController();
    const opening = deferred<void>();
    const transportFailure = deferred<Error>();
    const closeRelay = await configureCommandLauncher(async () => {
      opening.resolve();
      throw await transportFailure.promise;
    }, new Error("invocation release observer failed"));
    const execution = executePowerShell({ ...context("ps-mxc-open-error"), abortSignal: abort.signal });
    await Promise.race([opening.promise, execution.then(() => { throw new Error("shell settled before opening the transport"); })]);
    if (trigger === "route loss") endMxcRoute();
    else abort.abort();
    transportFailure.resolve(new Error("policy transport open failed"));
    const result = await execution;
    expect(result).toMatchObject({ isError: true, metadata: { sandboxed: false, isolation: "unavailable" } });
    expect(result.output).toBe("PowerShell spawn failed: Windows sandbox policy pipe could not be opened: policy transport open failed\n"
      + "Shell resource release failed: invocation release observer failed");
    expect(mxcPolicyPipe.openMxcPolicyPipe).toHaveBeenCalledOnce();
    expect(closeRelay).toHaveBeenCalledOnce();
  });

  it.each(["result", "async log"] as const)("reports both container release failures with redaction in the %s", async (sink) => {
    bootMxcShells();
    const observerMessage = "invocation release observer failed";
    const transportMessage = "policy helper termination was not confirmed";
    const release = vi.fn(async () => {
      throw new Error(`${transportMessage} at /home/bob/policy with api_key=transport-secret-example`);
    });
    const closeRelay = await configureCommandLauncher(async () => ({ bindChild: vi.fn(), release }),
      new Error(String.raw`${observerMessage} at C:\Users\alice\observer with password=observer-secret-example`));
    let rendered: string;
    if (sink === "result") {
      const result = await executePowerShell(context("ps-mxc-both-release-failures"));
      expect(result).toMatchObject({ isError: true, metadata: { sandboxCleanupFailed: true, sandboxed: true } });
      rendered = result.output;
    } else {
      const logged = deferred<unknown>();
      vi.spyOn(console, "error").mockImplementation((message: unknown, details: unknown) => {
        if (message === "[shell-tasks] shell resource release failed after the result settled") logged.resolve(details);
      });
      const launcher = runningLauncherWithError();
      const result = await executePowerShell(context("ps-mxc-both-release-failures"));
      expect(result.output).toBe("PowerShell spawn failed: failure details unavailable");
      expect(release).not.toHaveBeenCalled();
      launcher().emit("exit", 1, null);
      launcher().emit("close", 1, null);
      const entry = await logged.promise;
      expect(entry).toMatchObject({ label: "tool:powershell:mxc", failures: expect.any(String) });
      rendered = JSON.stringify(entry);
    }
    expect(rendered).toContain(`${observerMessage} at [home]`);
    expect(rendered).toContain(`${transportMessage} at [home]`);
    expect(rendered).not.toMatch(/alice|bob|observer-secret-example|transport-secret-example/u);
    expect(mxcPolicyPipe.openMxcPolicyPipe).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();
    expect(closeRelay).toHaveBeenCalledOnce();
  });

  it("settles with the error and still releases the launch, HOME and egress when output finalization throws", async () => {
    bootMxcShells();
    const container = failCommandContainerRelease({});
    const progress = { write: () => {}, end: () => { throw new Error("progress sink closed"); } };
    const result = await executePowerShell({ ...context("ps-mxc-collector-throws"), metadata: { toolUseId: "ps-mxc-collector-throws", toolOutputProgress: progress } });
    expect(result).toMatchObject({ isError: true, metadata: { sandboxCleanupFailed: true, sandboxed: true } });
    expect(result.output).toContain("progress sink closed");
    expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
    expect(egressInvocationOwner(container.token())).toBeUndefined();
    expect(existsSync(container.home())).toBe(false);
  });

  it("reports an observation start failure with a HOME cleanup failure after releasing egress", async () => {
    bootMxcShells();
    const container = failCommandContainerRelease({});
    const setupError = new Error("could not start shell observation");
    const cleanupError = new Error("HOME cleanup failed");
    sandboxHomeMock.onCleanup.mockImplementation((home) => {
      if (home === container.home()) throw cleanupError;
    });
    vi.spyOn(console, "error").mockImplementation(() => {});
    setAgentTerminalObservationSink({ start: () => { throw setupError; }, egress: vi.fn(), releaseSessions: vi.fn() });
    const identity = { sessionId: "observed-shell", turnId: "observed-turn", toolUseId: "ps-mxc-observation-start-fails" };
    try {
      const result = await runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation({ ...identity, commandRoute: { kind: "contained", backend: "process-container" } },
        () => executePowerShell(context(identity.toolUseId))));
      expect(sandboxHomeMock.onCleanup).toHaveBeenCalledWith(container.home());
      expect(mxcLaunchMock.release).toHaveBeenCalledTimes(2);
      expect(egressInvocationOwner(container.token())).toBeUndefined();
      expect(result).toMatchObject({ isError: true, metadata: { sandboxed: false, isolation: "unavailable", sandboxCleanupFailed: true } });
      expect(result.output).toBe("PowerShell spawn failed: could not start shell observation\nShell resource release failed: HOME cleanup failed");
    } finally {
      releaseEgressInvocation(container.token());
    }
  });

  const SIGNATURE = "4f9c1e7d2b8a6c3e5f0a9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c9b8a";
  const CREDENTIAL_URL = "https://objects.example/policy.json?api_key=";
  const ERROR_MESSAGES = [
    { kind: "a throwing message getter", message: undefined, rendered: "failure details unavailable" },
    { kind: "a 1M-character message", message: "x".repeat(1_000_000), rendered: "failure message omitted (1000000 characters)" },
    {
      kind: "a URL credential and home path",
      message: `upload to ${CREDENTIAL_URL}${SIGNATURE} from C:\\Users\\alice\\observer failed`,
      rendered: `upload to ${CREDENTIAL_URL}[REDACTED:TOKEN] from [home]\\observer failed`,
    },
  ];

  describe.each(["spawn catch", "child error", "finalization"] as const)("MXC %s diagnostics", (stage) => {
    it.each(ERROR_MESSAGES)("settles after releasing resources, with bounded, redacted details for $kind (none from the launcher)", async ({ message, rendered }) => {
      bootMxcShells();
      const container = failCommandContainerRelease({});
      const error = new Error();
      const releaseState = vi.fn(() => ({
        egressLive: egressInvocationOwner(container.token()) !== undefined,
        homeExists: existsSync(container.home()),
        launchReleases: mxcLaunchMock.release.mock.calls.length,
      }));
      Object.defineProperty(error, "message", { get: () => {
        releaseState();
        if (message === undefined) throw new Error("message read failed");
        return message;
      } });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      const identity = { sessionId: "observed-shell", turnId: "observed-turn", toolUseId: "ps-mxc-error-diagnostics" };
      if (stage === "finalization") {
        setAgentTerminalObservationSink({
          start: () => ({ signal: new AbortController().signal, write: vi.fn(), finish: () => { throw error; },
            bindEgress: vi.fn(), releaseHeldOutput: vi.fn(), revoke: vi.fn() }),
          egress: vi.fn(),
          releaseSessions: vi.fn(),
        });
      } else {
        const spawn = childProcessMock.spawn.getMockImplementation();
        if (spawn === undefined) throw new Error("Missing child spawn fixture");
        childProcessMock.spawn.mockImplementation((file: string, args: readonly string[], options: unknown) => {
          if (file !== WXC_EXEC || args.includes(PARSER_REQUEST)) return spawn(file, args, options);
          if (stage === "spawn catch") throw error;
          return childWithSpawnError(error);
        });
      }

      const result = await runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation({ ...identity, commandRoute: { kind: "contained", backend: "process-container" } },
        () => executePowerShell(context(identity.toolUseId))));
      expect(result.isError).toBe(true);
      expect(Buffer.byteLength(result.output)).toBeLessThanOrEqual(500);
      if (stage === "finalization") {
        expect(result.output.endsWith(`\nShell resource release failed: ${rendered}`)).toBe(true);
        // Read once for the result's text and once for the log's, both after every release step.
        expect(releaseState.mock.results.map(({ value }) => value)).toEqual([
          { egressLive: false, homeExists: false, launchReleases: 2 },
          { egressLive: false, homeExists: false, launchReleases: 2 },
        ]);
      } else {
        // A launcher's error shows only a validated code: its message is never read.
        expect(result.output).toBe("PowerShell spawn failed: container launcher error");
        expect(releaseState).not.toHaveBeenCalled();
        expect(releaseState()).toEqual({ egressLive: false, homeExists: false, launchReleases: 2 });
      }
      expect(log).not.toHaveBeenCalledWith("[shell-tasks] shell finalization failed", expect.anything());
    });
  });

  const FAILURE_STAGES = ["preparation", "launch release"] as const;
  const failAt = (stage: (typeof FAILURE_STAGES)[number], error: unknown) =>
    failCommandContainerRelease(stage === "preparation" ? { prepareRejects: error } : { launchRejects: error });
  const failureText = (output: string, stage: (typeof FAILURE_STAGES)[number]) =>
    stage === "preparation" ? output.replace(/^PowerShell spawn failed: /u, "") : output.split("\nShell resource release failed: ").at(-1);

  function deepAggregate(): Error {
    let error = new Error("leaf");
    for (let level = 0; level < 100_000; level++) error = new AggregateError([error], `level ${level}`);
    return error;
  }

  function unreadableAggregate(): Error {
    const aggregate = new AggregateError([], "unreadable");
    const members = new Proxy([new Error("hidden member")], {
      get: (target, key, receiver) => {
        if (key === "0") throw new Error("member read failed");
        return Reflect.get(target, key, receiver);
      },
    });
    Object.defineProperty(aggregate, "errors", { value: members });
    return aggregate;
  }

  // A cut at the redaction window would keep part of this password: the home before it shrinks to a few characters.
  const STRADDLING = `D:\\Users\\${"n".repeat(4060)} https://deploy:userinfo-secret-example@objects.example/a`;
  const BOUNDED_FAILURES: ReadonlyArray<readonly [string, () => unknown, string]> = [
    ["a 1M-character message", () => new Error("x".repeat(1_000_000)), "failure message omitted (1000000 characters)"],
    ["a credential across the redaction window", () => new Error(STRADDLING), `failure message omitted (${STRADDLING.length} characters)`],
    ["a 100,000-level aggregate", deepAggregate, "level 99997"],
    ["a 200,000-member aggregate", () => new AggregateError(new Array(200_000).fill(new Error("member failed")), "wide"),
      "member failed; member failed; member failed; member failed (+199996 more)"],
    ["an inner aggregate shared by two members", () => {
      const inner = new AggregateError([new Error("first"), new Error("second")], "inner");
      return new AggregateError([inner, inner], "outer");
    }, "first; second; first; second"],
    ["an aggregate that contains itself", () => {
      const loop = new AggregateError([new Error("before")], "loop");
      loop.errors.push(loop);
      return loop;
    }, "before; loop"],
    ["unreadable aggregate members", unreadableAggregate, "failure details unavailable"],
    ["an unreadable member after a readable one", () => {
      const aggregate = new AggregateError([], "partly unreadable");
      const members = new Proxy([new Error("first member failed"), new Error("hidden member")], {
        get: (target, key, receiver) => {
          if (key === "1") throw new Error("member read failed");
          return Reflect.get(target, key, receiver);
        },
      });
      Object.defineProperty(aggregate, "errors", { value: members });
      return aggregate;
    }, "first member failed; failure details unavailable"],
    // Not coerced: only a string or a verified Error's string message is read, and only after its length is bounded.
    ["a message that is not a string", () => {
      const error = new Error("placeholder");
      Object.defineProperty(error, "message", { value: { toString: () => "x".repeat(1_000_000) } });
      return error;
    }, "failure details unavailable"],
    ["a thrown string", () => "plain failure text", "plain failure text"],
    ["a thrown value that is not an error", () => ({ toString: () => "x".repeat(1_000_000) }), "failure details unavailable"],
    ["an error and the causes its text lacks", () => new Error("transport failed", { cause: new Error("pipe busy", { cause: new Error("transport failed") }) }),
      "transport failed: pipe busy"],
    ["an unreadable cause", () => {
      const error = new Error("transport failed");
      Object.defineProperty(error, "cause", { get: () => { throw new Error("cause read failed"); } });
      return error;
    }, "transport failed"],
  ];

  it.each(FAILURE_STAGES.flatMap((stage) => BOUNDED_FAILURES.map(([name, error, text]) => [stage, name, error, text] as const)))(
    "bounds a %s failure from %s and still releases egress and HOME",
    async (stage, _name, error, text) => {
      bootMxcShells();
      const container = failAt(stage, error());
      const result = await executePowerShell(context(`ps-mxc-bounded-${stage}`));
      expect(result.isError).toBe(true);
      expect(failureText(result.output, stage)).toBe(text);
      expect(egressInvocationOwner(container.token())).toBeUndefined();
      expect(existsSync(container.home())).toBe(false);
    },
  );

  it("keeps each failure list within 2 KB when a wide preparation failure meets a failing release", async () => {
    bootMxcShells();
    const wide = () => new AggregateError(new Array(10).fill(new Error("\u{1f600}".repeat(2_000))), "wide");
    const container = failCommandContainerRelease({ prepareRejects: wide(), egressThrows: wide() });
    const result = await executePowerShell(context("ps-mxc-bounded-worst-case"));
    const lines = result.output.split("\n");
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/^PowerShell spawn failed: .+ \(\+6 more\)$/u);
    expect(lines[1]).toMatch(/^Shell resource release failed: .+ \(\+6 more\)$/u);
    for (const line of lines) expect(Buffer.byteLength(line.slice(line.indexOf(": ") + 2))).toBeLessThanOrEqual(2048);
    expect(existsSync(container.home())).toBe(false);
  });

  it.each(FAILURE_STAGES)("formats a %s failure only after every release step ran", async (stage) => {
    bootMxcShells();
    let atFirstRead: { egressLive: boolean; homeExists: boolean } | undefined;
    const probe = new Error("probe");
    Object.defineProperty(probe, "message", {
      get: () => {
        atFirstRead ??= { egressLive: egressInvocationOwner(container.token()) !== undefined, homeExists: existsSync(container.home()) };
        throw new Error("message read failed");
      },
    });
    const container = failAt(stage, probe);
    const result = await executePowerShell(context(`ps-mxc-format-last-${stage}`));
    expect(atFirstRead).toEqual({ egressLive: false, homeExists: false });
    expect(failureText(result.output, stage)).toBe("failure details unavailable");
    expect(egressInvocationOwner(container.token())).toBeUndefined();
    expect(existsSync(container.home())).toBe(false);
  });

  it.each(FAILURE_STAGES)("redacts a URL credential and another account's home in a %s failure", async (stage) => {
    bootMxcShells();
    const signature = "4f9c1e7d2b8a6c3e5f0a9d8c7b6a5f4e3d2c1b0a9f8e7d6c5b4a3f2e1d0c9b8a";
    failAt(stage, new AggregateError([
      new Error(`upload to https://objects.example/policy.json?api_key=${signature} failed`),
      new Error("observer at C:\\Users\\bob\\observer failed"),
    ], "two failures"));
    const result = await executePowerShell(context(`ps-mxc-redacted-${stage}`));
    expect(failureText(result.output, stage)).toBe(
      "upload to https://objects.example/policy.json?api_key=[REDACTED:TOKEN] failed; observer at [home]\\observer failed");
    expect(result.output).not.toContain(signature);
    expect(result.output).not.toContain("bob");
  });

  it("reports a host helper's system error before the spawn by its code alone, in the failure and in its release", async () => {
    bootMxcShells();
    const helper = String.raw`D:\example\resources\windows-path-kind\x64\ave-path-kind.exe`;
    const systemError = () => Object.assign(new Error(`spawnSync ${helper} ETIMEDOUT`), { code: "ETIMEDOUT", syscall: `spawnSync ${helper}`, path: helper, spawnargs: ["--dacl"] });
    const container = failCommandContainerRelease({ prepareRejects: new Error("path facts are unavailable for 2 entries", { cause: systemError() }), egressThrows: systemError() });
    const result = await executePowerShell(context("ps-mxc-system-error"));
    expect(result.output.split("\n")).toEqual([
      "PowerShell spawn failed: path facts are unavailable for 2 entries: host system error ETIMEDOUT",
      "Shell resource release failed: host system error ETIMEDOUT",
    ]);
    expect(result.output).not.toContain(String.raw`D:\example`);
    expect(existsSync(container.home())).toBe(false);
  });

  const HELPER = String.raw`D:\example\resources\windows-path-kind\x64\ave-path-kind.exe`;
  const helperSystemError = (code: string) =>
    Object.assign(new Error(`spawnSync ${HELPER} ${code}`), { code, syscall: `spawnSync ${HELPER}`, spawnargs: ["--dacl"] });

  it.each([
    ["an Ave error that carries a path", new AveHomeConfigurationUntrustedError(String.raw`D:\example\home\.ave\config.json`, "link"),
      String.raw`Configuration boundary is untrusted at D:\example\home\.ave\config.json: link`],
    ["a system error with a Node code", helperSystemError("ERR_CHILD_PROCESS_STDIO_MAXBUFFER"), "host system error ERR_CHILD_PROCESS_STDIO_MAXBUFFER"],
  ] as const)("reports %s before the spawn and logs its redacted full text", async (_name, error, text) => {
    bootMxcShells();
    failCommandContainerRelease({ prepareRejects: error });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await executePowerShell(context("ps-mxc-pre-spawn-text"));
    expect(result.output).toBe(`PowerShell spawn failed: ${text}`);
    expect(log).toHaveBeenCalledWith("[shell-tasks] contained shell failed before its job started",
      expect.objectContaining({ label: "tool:powershell:mxc", err: error.message }));
  });

  it.each([
    ["a working", () => {}],
    ["a throwing", () => { throw new Error("log sink failed"); }],
  ] as const)("reports a system error raised after its job ended by its code alone and logs its redacted full text to %s sink", async (_name, sink) => {
    bootMxcShells();
    const failure = helperSystemError("EPERM");
    const command = captureCommandLaunch(() => { throw failure; });
    const log = vi.spyOn(console, "error").mockImplementation(sink);
    const result = await executePowerShell(context("ps-mxc-ended-system-error"));
    expect(result).toMatchObject({ isError: true, metadata: { sandboxed: false, isolation: "unavailable" } });
    expect(result.output).toBe("PowerShell spawn failed: host system error EPERM");
    expect(log).toHaveBeenCalledWith("[shell-tasks] contained shell failed with no live job",
      expect.objectContaining({ label: "tool:powershell:mxc", err: failure.message }));
    expect(command.homeExists()).toBe(false);
  });

  it.each(["cancellation", "finished command"] as const)("reports a system error in the release after %s by its code alone", async (ending) => {
    bootMxcShells();
    const failure = helperSystemError("ETIMEDOUT");
    const container = failCommandContainerRelease(ending === "cancellation" ? { egressThrows: failure } : { launchRejects: failure });
    const abort = new AbortController();
    const prepare = mxcLaunchMock.prepare.getMockImplementation();
    if (prepare === undefined) throw new Error("Missing command launch fixture");
    if (ending === "cancellation") {
      mxcLaunchMock.prepare.mockImplementation(async (input: { commandLine: string }, lifecycle: ContainedShellLifecycle) => {
        const launch = await prepare(input, lifecycle);
        if (!isParserLaunch(input)) abort.abort();
        return launch;
      });
    }
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const result = await executePowerShell({ ...context(`ps-mxc-release-${ending}`), abortSignal: abort.signal });
    expect(result.output.split("\n").at(0)).toBe(ending === "cancellation" ? "Shell command cancelled." : CONTAINER_OUTPUT);
    expect(result.output.split("\n").at(-1)).toBe("Shell resource release failed: host system error ETIMEDOUT");
    expect(result.output).not.toContain(String.raw`D:\example`);
    expect(log).toHaveBeenCalledWith("[shell-tasks] contained shell resource release failed",
      expect.objectContaining({ label: "tool:powershell:mxc", failures: failure.message }));
    expect(existsSync(container.home())).toBe(false);
  });

  it("refuses a direct Git Bash host launch without an invocation permit", async () => {
    bootMxcShells();
    vi.spyOn(shellResolver, "getCachedBashInterpreter").mockReturnValue({
      cmd: String.raw`C:\Git\bin\bash.exe`, windowsFlavor: "msys", shellArgs: command => ["-c", command],
    });
    const ctx = { ...context("bash-without-permit"), hostShellExecutionPlan: undefined };
    const result = await new BashTool().execute({ command: "echo hi", timeoutSeconds: 7 }, ctx);
    expect(result).toMatchObject({ isError: true, output: expect.stringContaining("one-shot host approval permit") });
    expect(mxcLaunchMock.prepare).not.toHaveBeenCalled();
    expect(childProcessMock.spawn).not.toHaveBeenCalled();
  });

  it("refuses a sandboxed Bash command with the PowerShell guidance instead of running it", async () => {
    bootMxcShells();
    const finish = vi.fn();
    const start = vi.fn(() => ({ signal: new AbortController().signal, write: vi.fn(), finish, bindEgress: vi.fn(), releaseHeldOutput: vi.fn(), revoke: vi.fn() }));
    setAgentTerminalObservationSink({ start, egress: vi.fn(), releaseSessions: vi.fn() });
    const identity = { sessionId: "observed-shell", turnId: "observed-turn", toolUseId: "bash-mxc" };
    const ctx = { ...context(identity.toolUseId), metadata: { ...identity } };
    const result = await runWithAgentObservationTurn(identity, () => runWithAgentObservationInvocation({ ...identity, commandRoute: { kind: "contained", backend: "process-container" } },
      () => new BashTool().execute({ command: "echo hi", timeoutSeconds: 7 }, ctx)));
    expect(start).toHaveBeenCalledExactlyOnceWith(identity, expect.objectContaining({
      command: "echo hi", route: { kind: "contained", backend: "process-container" },
    }));
    expect(finish).toHaveBeenCalledExactlyOnceWith({ kind: "not-run", reason: "container-refused" });
    expect(result).toMatchObject({ isError: true, output: MXC_BASH_UNAVAILABLE_MESSAGE, metadata: { sandboxed: false } });
    expect(mxcLaunchMock.prepare).not.toHaveBeenCalled();
    expect(childProcessMock.spawn.mock.calls.some((call) => call[0] === WXC_EXEC)).toBe(false);
  });
});
