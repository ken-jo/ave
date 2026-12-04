import "../../__tests__/support/trusted-powershell.js";
import type { ToolOutputCapture } from "../../shared/tool-output-artifact.js";
import { ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { PassThrough } from "node:stream";
import { onTestFinished, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n/index.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { captureTerminalCommands } from "../../__tests__/support/terminal-observation.js";
import { runAdmittedAgentWork } from "../../__tests__/support/agent-observation-admission.js";
import { ConversationShellRouteStore } from "../../permissions/conversation-shell-route-store.js";
import { ConversationShellRouteChangedError } from "../../permissions/host-shell-execution-plan-issuance.js";
import { getHostShellExecutionPlanAuditProjection } from "../../permissions/host-shell-execution-plan.js";

const HOST_PLATFORM = process.platform;
const endConversationTerminalSession = vi.hoisted(() => vi.fn(async (_sessionId: string) => {}));
vi.mock("../../main/terminal/pty-manager.js", () => ({ endConversationTerminalSession }));

vi.mock("node:child_process", async (original) => ({
  ...await original<typeof import("node:child_process")>(), spawn: vi.fn(),
}));
vi.mock("../../main/managed-child-processes.js", () => ({
  assertManagedChildProcessAdmissionOpen: vi.fn(),
  trackManagedChildProcess: vi.fn(() => () => {}),
  forceKillManagedChildProcess: vi.fn(),
}));
vi.mock("../../permissions/asrt-sandbox.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../permissions/asrt-sandbox.js")>(),
  wrapToolCommand: vi.fn(async () => ({ argv: ["shell"], env: {} })),
  cleanupAsrtSandboxAfterCommand: vi.fn(async () => {}),
  getDefaultSensitiveReadDenyPaths: () => [], getDefaultSensitiveWriteDenyEntries: () => [],
}));
// The macOS container launch is native-tested; here it is a controlled supervisor whose completion the test settles.
const containerLaunch = vi.hoisted(() => ({
  settle: undefined as undefined | ((outcome: {
    code: number | null; timedOut: boolean; cancelled: boolean; rejected: boolean; cleanupUnverified: boolean;
    grantSent?: boolean; startFailed?: true; transportFailed?: true; runFailed?: boolean; environmentFailed?: boolean; cwdChanged?: true; grantWithheld?: true; failure?: { type: "error"; code: string; message: string };
  }) => void),
  // The final check the route handed the supervisor client, called as the client calls it once the workload is ready.
  authorize: undefined as undefined | ((grant: () => boolean) => Promise<boolean>),
  child: undefined as undefined | import("node:child_process").ChildProcess & { stdout: import("node:stream").PassThrough; stderr: import("node:stream").PassThrough },
  // Runs once the launch is prepared: after the permit is consumed, before the supervisor starts.
  prepared: undefined as undefined | (() => void),
  narrowedWriteRoots: [] as { root: string; reason: string; link?: string }[],
}));
vi.mock("../mxc-posix-shell-launch.js", async () => {
  const { ChildProcess } = await import("node:child_process");
  const { PassThrough } = await import("node:stream");
  return {
    prepareMxcPosixShellLaunch: vi.fn(async (_input: unknown, lifecycle: import("../contained-shell-lifecycle.js").ContainedShellLifecycle) => {
      containerLaunch.prepared?.();
      return {
        carvedReadLimitedAt: undefined, proxyPort: 1, narrowedWriteRoots: containerLaunch.narrowedWriteRoots,
        // As the real route: macOS spends a permit at the workload's grant, Linux before start.
        spendsPermitAtGrant: process.platform !== "linux",
        start(_label: string, authorize: (grant: () => boolean) => Promise<boolean>) {
          containerLaunch.authorize = authorize;
          const child = Object.assign(new ChildProcess(), { stdout: new PassThrough(), stderr: new PassThrough(), stdin: null });
          const completion = new Promise<Parameters<NonNullable<typeof containerLaunch.settle>>[0]>((resolve) => {
            containerLaunch.settle = (outcome) => { child.stdout.end(); child.stderr.end(); resolve(outcome); };
          });
          containerLaunch.child = child;
          lifecycle.jobStarted(completion);
          return { child, completion };
        },
      };
    }),
  };
});
// The real spawn-directory check runs; the spy shows which authorization reached it.
vi.mock("../../permissions/host-shell-execution-permit.js", async (original) => {
  const actual = await original<typeof import("../../permissions/host-shell-execution-permit.js")>();
  return {
    ...actual,
    assertHostShellSpawnDirectory: vi.fn(actual.assertHostShellSpawnDirectory),
    assertHostShellSpawnDirectoryCurrent: vi.fn(actual.assertHostShellSpawnDirectoryCurrent),
  };
});
// Real helper image verification has native tests.
vi.mock("../../permissions/srt-win-integrity.js", async (original) => ({
  ...await original<typeof import("../../permissions/srt-win-integrity.js")>(),
  assertSrtWinSpawnIntegrity: vi.fn(),
}));

import { forceKillManagedChildProcess } from "../../main/managed-child-processes.js";
import * as sandbox from "../../permissions/asrt-sandbox.js";
import { __resetActiveSandboxCapabilityForTest, getHostShellExecutionPlan, setActiveSandboxCapability, setContainerShellSubstrate, setShellSandboxRequestedAtBoot } from "../../permissions/sandbox-capability.js";
import {
  assertHostShellSpawnDirectory, assertHostShellSpawnDirectoryCurrent, buildHostShellExecutionPermitBinding, HOST_SHELL_AUTHORIZATION_REVOKED_ERROR,
  mintHostShellExecutionPermit, recordHostShellPolicyAuthorization,
} from "../../permissions/host-shell-execution-permit.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { getLocale, setLocale } from "../../i18n/index.js";
import { en } from "../../i18n/messages/en.js";
import { ko } from "../../i18n/messages/ko.js";
import { POWER_SHELL_AST_PARSER } from "../powershell-ast.js";
import { BashTool, PowerShellTool, backgroundShellManager as manager, createBashOutputTool, createBashKillTool, endShellSession } from "../shell-tools.js";

// The Windows Ave home read boundary pins its entries through the native helper.
withSourceHostResources();

function childProcess() {
  return Object.assign(new ChildProcess(), {
    stdout: new PassThrough(), stderr: new PassThrough(), stdin: new PassThrough(),
  });
}

function close(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null) {
  Object.assign(child, { exitCode: code, signalCode: signal });
  child.emit("exit", code, signal); child.emit("close", code, signal);
}

it.runIf(HOST_PLATFORM === "linux" || HOST_PLATFORM === "darwin").each([
  ["bash", BashTool], ["powershell", PowerShellTool],
] as const)("records a denied %s block when its host prelude receives no execution grant", async (toolName, Tool) => {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "ave-prelude-observation-")));
  onTestFinished(() => cleanupTmpDir(cwd));
  setShellSandboxRequestedAtBoot(false);
  const plan = getHostShellExecutionPlan();
  const { route: selectedRoute } = getHostShellExecutionPlanAuditProjection(plan);
  expect(selectedRoute.kind).toBe("host");
  const identity = { sessionId: "host-prelude-session", turnId: "host-prelude-turn", toolUseId: toolName };
  const commands = captureTerminalCommands(identity.sessionId);
  const input = { command: "echo ready", timeoutSeconds: 5 };
  const binding = buildHostShellExecutionPermitBinding({
    plan, toolName, toolUseId: identity.toolUseId, rawInput: input, executionCwd: cwd, extraAllowedDirectories: [],
  });
  if (binding === undefined) throw new Error("No shell permit binding.");
  recordHostShellPolicyAuthorization(binding, undefined);
  const permit = mintHostShellExecutionPermit({ plan, binding, answer: undefined });
  expect(permit).toBeDefined();

  const child = childProcess();
  const channel = new PassThrough();
  const denyGrant = vi.spyOn(channel, "end");
  Object.assign(child, { pid: 4242, stdio: [child.stdin, child.stdout, child.stderr, channel] });
  vi.mocked(spawn).mockImplementation((_command, args) => {
    if (args?.some((arg) => arg.endsWith(POWER_SHELL_AST_PARSER))) {
      const parser = childProcess();
      queueMicrotask(() => {
        parser.stdout.end(JSON.stringify({ errors: [], commands: [], redirections: [], unsupported: [] }));
        close(parser, 0, null);
      });
      return parser;
    }
    queueMicrotask(() => {
      channel.write("C");
      close(child, 197, null);
    });
    return child;
  });
  const result = await runAdmittedAgentWork({ ...identity, commandRoute: selectedRoute }, () => new Tool().execute(input, {
    cwd, extraAllowedDirectories: [], metadata: { ...identity }, hostShellExecutionPlan: plan, hostShellExecutionPermit: permit,
  }));
  expect(denyGrant).toHaveBeenCalledWith("D");
  expect(result).toMatchObject({ isError: true, output: expect.stringContaining(HOST_SHELL_AUTHORIZATION_REVOKED_ERROR) });
  await vi.waitFor(() => expect(commands()).toMatchObject([{
    status: "not-run", exitCode: null, route: { kind: "not-run", reason: "denied", selectedRoute },
  }]));
});

beforeEach(() => {
  vi.useFakeTimers(); vi.clearAllMocks(); __resetActiveSandboxCapabilityForTest();
});
afterEach(() => {
  manager._resetForTest(); __resetActiveSandboxCapabilityForTest(); vi.useRealTimers();
  setProcessPlatform(HOST_PLATFORM);
});

it("waits for the conversation terminal teardown before reporting session cleanup", async () => {
  let release!: () => void;
  endConversationTerminalSession.mockImplementationOnce(() => new Promise<void>((resolve) => { release = resolve; }));
  let settled = false;
  const ending = endShellSession("isolated-owner").then(() => { settled = true; });
  expect(endConversationTerminalSession).toHaveBeenCalledWith("isolated-owner");
  await Promise.resolve();
  expect(settled).toBe(false);
  release();
  await ending;
  expect(settled).toBe(true);
});

// The plain route and the ASRT wrap route ("sandbox"). POSIX shells are never ASRT-wrapped: a requested macOS or Linux
// shell sandbox runs in its container, whose completion has its own block below. The wrap route is live only for bash
// on Windows, so it runs on a Windows host, as Windows. PowerShell has no live wrap route: on Windows its startup is
// pinned only in the MXC container (`isPowerShellStartupPinned`), so a wrapped PowerShell is refused before it spawns.
function routePlatform(route: "plain" | "sandbox", dialect: "bash" | "powershell"): NodeJS.Platform {
  if (route === "plain") return dialect === "powershell" ? "darwin" : HOST_PLATFORM;
  return "win32";
}
const ROUTES = HOST_PLATFORM === "win32" ? ["plain", "sandbox"] as const : ["plain"] as const;

describe.each(ROUTES)("%s shell completion", (route) => {
  describe.each(route === "sandbox" ? ["bash"] as const : ["bash", "powershell"] as const)("%s", (dialect) => {
    beforeEach(() => { setProcessPlatform(routePlatform(route, dialect)); });
    const temporaryRoots = new Set<string>();
    async function start(captureFactory?: () => ToolOutputCapture, failure?: "abort" | "empty" | "sync-throw") {
      setShellSandboxRequestedAtBoot(route === "sandbox");
      if (route === "sandbox") setActiveSandboxCapability({
        kind: "asrt", confidence: "verified", platform: process.platform,
        reason: "Controlled wrapper", confines: { filesystem: true, process: true, network: true },
      });
      const child = childProcess();
      const controller = new AbortController();
      if (failure !== undefined) vi.mocked(sandbox.wrapToolCommand).mockImplementationOnce(async () => {
        if (failure === "abort") controller.abort();
        return { argv: failure === "empty" ? [] : ["shell"], env: {}, notices: ["narrowing reason"], cleanupCompleted: Promise.resolve({ notice: "quarantine restore location" }) };
      });
      vi.mocked(spawn).mockImplementation((_command, args) => {
        if (args?.some((arg) => arg.endsWith(POWER_SHELL_AST_PARSER))) {
          const parser = childProcess();
          queueMicrotask(() => {
            parser.stdout.write(JSON.stringify({ errors: [], commands: [], redirections: [], unsupported: [] }));
            close(parser, 0, null);
          });
          return parser;
        }
        if (failure === "sync-throw") throw new Error("native spawn refused");
        return child;
      });
      const tool = dialect === "bash" ? new BashTool() : new PowerShellTool();
      const pending = tool.execute({ command: dialect === "bash" ? "echo ready" : "Write-Output ready", timeoutSeconds: 1 }, {
        cwd: process.cwd(), extraAllowedDirectories: [], metadata: captureFactory ? { toolOutputCaptureFactory: captureFactory } : {}, abortSignal: controller.signal,
      });
      await vi.advanceTimersByTimeAsync(0);
      if (failure === undefined) expect(child.listenerCount("close")).toBeGreaterThan(0);
      if (failure === undefined && route === "sandbox" && dialect === "bash") {
        const env = vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env;
        expect(env?.TMPDIR).toBeTypeOf("string");
        const temporary = env!.TMPDIR!;
        expect(env!.TMP).toBe(temporary);
        expect(env!.TEMP).toBe(temporary);
        expect(dirname(temporary)).toBe(env!.HOME);
        expect(basename(temporary)).toMatch(/^shell-tmp-/);
        expect(readdirSync(temporary)).toEqual([]);
        expect(temporaryRoots.has(temporary)).toBe(false);
        temporaryRoots.add(temporary);
      }
      return { child, controller, pending };
    }

    it.runIf(route === "sandbox")("spawns the sandbox helper with the host's state location, not the child's", async () => {
      vi.stubEnv("LOCALAPPDATA", "C:\\Users\\alice\\AppData\\Local");
      vi.stubEnv("ProgramData", "C:\\ProgramData");
      try {
        vi.mocked(sandbox.wrapToolCommand).mockResolvedValueOnce({
          argv: ["C:\\helper\\bin\\srt-win.exe", "exec"], env: { localappdata: "C:\\Users\\bob\\AppData\\Local", PROGRAMDATA: "C:\\bob" },
        });
        const f = await start();
        const env = vi.mocked(spawn).mock.calls.at(-1)?.[2]?.env ?? {};
        expect(Object.keys(env).filter((key) => ["LOCALAPPDATA", "PROGRAMDATA"].includes(key.toUpperCase())).sort()).toEqual(["LOCALAPPDATA", "ProgramData"]);
        expect(env).toMatchObject({ LOCALAPPDATA: "C:\\Users\\alice\\AppData\\Local", ProgramData: "C:\\ProgramData" });
        expect(env.HOME).toBeTypeOf("string");
        expect(env.HOME).not.toBe(homedir());
        close(f.child, 0, null);
        await f.pending;
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it.runIf(route === "sandbox")("reports cleanup failure despite an exit-zero child", async () => {
      vi.mocked(sandbox.wrapToolCommand).mockResolvedValueOnce({
        argv: ["shell"], env: {}, cleanupCompleted: Promise.resolve({ failure: "cleanup refused" }),
      });
      const f = await start();
      close(f.child, 0, null);
      await vi.advanceTimersByTimeAsync(0);
      expect(await f.pending).toMatchObject({ isError: true, metadata: { sandboxCleanupFailed: true } });
    });

    it.runIf(route === "sandbox").each(["abort", "empty", "sync-throw"] as const)("preserves notices on post-wrap %s", async failure => {
      const f = await start(undefined, failure);
      const result = await f.pending;
      expect(result.isError).toBe(true);
      expect(result.output).toContain("narrowing reason");
      expect(result.output).toContain("quarantine restore location");
    });

    it.runIf(route === "sandbox").each([false, true])("preserves notices on an asynchronous child error with live child=%s", async live => {
      vi.mocked(sandbox.wrapToolCommand).mockResolvedValueOnce({
        argv: ["shell"], env: {}, notices: ["narrowing reason"],
        cleanupCompleted: live ? new Promise<sandbox.SandboxCleanupOutcome>(() => {}) : Promise.resolve({ notice: "quarantine restore location" }),
      });
      const f = await start();
      if (live) Object.assign(f.child, { pid: 999_999, exitCode: null, signalCode: null });
      f.child.emit("error", new Error("native spawn refused"));
      await vi.advanceTimersByTimeAsync(0);
      const result = await f.pending;
      expect(result.isError).toBe(true);
      expect(result.output).toContain("narrowing reason");
      expect(result.output).toContain(live ? t("sandboxPolicy.cleanupPending") : "quarantine restore location");
      close(f.child, null, "SIGKILL");
    });

    it.runIf(route === "sandbox").each(["timeout", "cancel"] as const)("settles %s while post-exit cleanup remains pending", async stop => {
      vi.mocked(sandbox.wrapToolCommand).mockResolvedValueOnce({
        argv: ["shell"], env: {}, cleanupCompleted: new Promise<sandbox.SandboxCleanupOutcome>(() => {}),
      });
      const f = await start();
      Object.assign(f.child, { pid: 999_999, exitCode: null, signalCode: null });
      if (stop === "cancel") f.controller.abort();
      else await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(0);
      const result = await f.pending;
      expect(result).toMatchObject({ isError: true, metadata: { sandboxCleanupFailed: true } });
      expect(result.output).toContain(t("sandboxPolicy.cleanupPending"));
      close(f.child, null, "SIGKILL");
    });

    it.runIf(route === "sandbox")("returns narrowed-write and quarantine notices on an exit-zero result", async () => {
      const notice = 'Sandbox protected Git entries were moved to quarantine (not deleted): "/project/config" -> "/quarantine/slot/config"';
      vi.mocked(sandbox.wrapToolCommand).mockResolvedValueOnce({
        argv: ["shell"], env: {}, notices: ["Project too large to scan; write access narrowed to /project/child"],
        cleanupCompleted: Promise.resolve({ notice }),
      });
      const f = await start();
      close(f.child, 0, null);
      await vi.advanceTimersByTimeAsync(0);
      const result = await f.pending;
      expect(result.isError).toBe(false);
      expect(result.output).toContain("write access narrowed to /project/child");
      expect(result.output).toContain(notice);
    });

    it.each(["close", "error", "timeout", "cancel"] as const)("awaits one artifact publication on %s", async (cause) => {
      const chunks: Buffer[] = [];
      let publish!: () => void;
      const gate = new Promise<void>((resolve) => { publish = resolve; });
      const finish = vi.fn(async (interrupted?: boolean) => {
        await gate;
        return {
          version: 1 as const, captureId: "3138f9c6-89f0-4645-85ea-2c205f9523f4",
          status: interrupted ? "partial" as const : "complete" as const,
          ...(interrupted ? { reason: "interrupted" as const } : {}),
          capturedBytes: 15_012, observedBytes: 15_012, capturedChars: 15_012, sha256: "a".repeat(64),
        };
      });
      const f = await start(() => ({
        captureId: "3138f9c6-89f0-4645-85ea-2c205f9523f4",
        append: (bytes) => { chunks.push(Buffer.from(bytes)); return true; },
        waitForDrain: async () => {}, finish,
      }));
      f.child.stdout.write("a".repeat(15_000));
      f.child.stderr.write("stderr");
      f.child.stdout.write("stdout");
      let resolved = false;
      void f.pending.then(() => { resolved = true; });
      if (cause === "close") close(f.child, 7, null);
      else if (cause === "error") f.child.emit("error", new Error("operation failed"));
      else if (cause === "cancel") f.controller.abort();
      else await vi.advanceTimersByTimeAsync(1_000);
      await vi.advanceTimersByTimeAsync(0);
      expect(finish).toHaveBeenCalledExactlyOnceWith(cause !== "close");
      expect(resolved).toBe(false);
      publish();
      const result = await f.pending;
      expect(result.isError).toBe(true);
      expect(result.metadata?.outputArtifact).toMatchObject({ status: cause === "close" ? "complete" : "partial" });
      expect(Buffer.concat(chunks).toString()).toBe("a".repeat(15_000) + "stderrstdout");
      close(f.child, null, "SIGKILL");
      expect(finish).toHaveBeenCalledTimes(1);
    });

    it.each([
      [0, null, "", "(no output)", false],
      [7, null, "", "Shell command exited with code 7 without output.", true],
      [137, null, "", "Shell command exited with code 137 without output.", true],
      [null, "SIGTERM", "", "Shell command terminated by signal SIGTERM without output.", true],
      [7, null, "stdout\nstderr\n", "Shell command exited with code 7.\nstdout\nstderr", true],
      [null, "SIGKILL", "partial\n", "Shell command terminated by signal SIGKILL.\npartial", true],
      [7, null, "(no output)", "Shell command exited with code 7.\n(no output)", true],
    ] as const)("reports code %s signal %s and retains output %s", async (code, signal, output, expected, isError) => {
      const f = await start();
      f.child.stdout.write(output); close(f.child, code, signal);
      expect(await f.pending).toMatchObject({ output: expected, isError });
    });

    it.each(["timeout", "cancel"] as const)("keeps %s primary and settles before a later close", async (cause) => {
      const f = await start(); f.child.stdout.write("partial");
      if (cause === "cancel") f.controller.abort(); else await vi.advanceTimersByTimeAsync(1_000);
      const result = await f.pending;
      expect(result.isError).toBe(true);
      expect(result.output).toMatch(cause === "cancel" ? /cancelled/ : /timed out/);
      expect(result.output).toContain("partial");
      expect(result.output).not.toMatch(/exited with|terminated by|SIGKILL/);
      expect(forceKillManagedChildProcess).toHaveBeenCalledOnce();
      close(f.child, null, "SIGKILL");
      expect(result.output).not.toContain("SIGKILL");
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

// macOS and Linux sandboxed shells run in the container; their completion comes from the supervisor's outcome, not a child exit.
describe.each(["darwin", "linux"] as const)("%s container shell completion", (platform) => {
  const exited: Parameters<NonNullable<typeof containerLaunch.settle>>[0] = { code: 0, timedOut: false, cancelled: false, rejected: false, cleanupUnverified: false };
  beforeEach(() => {
    setProcessPlatform(platform);
    setShellSandboxRequestedAtBoot(true);
    setActiveSandboxCapability({
      kind: "asrt", confidence: "verified", platform,
      reason: "Controlled wrapper", confines: { filesystem: true, process: true, network: true },
    });
    setContainerShellSubstrate(platform, { state: "available" });
    containerLaunch.settle = undefined;
    containerLaunch.child = undefined;
  });
  afterEach(() => { setContainerShellSubstrate(platform, { state: "unavailable", reason: "shell-start-failed" }); });

  async function run(outcome: Partial<typeof exited>, stdout = "", captureFactory?: () => ToolOutputCapture) {
    const pending = new BashTool().execute({ command: "echo ready", timeoutSeconds: 1 }, {
      cwd: process.cwd(), extraAllowedDirectories: [], metadata: captureFactory ? { toolOutputCaptureFactory: captureFactory } : {},
    });
    await vi.waitFor(() => expect(containerLaunch.settle).toBeTypeOf("function"));
    if (stdout) containerLaunch.child?.stdout.write(stdout);
    containerLaunch.settle?.({ ...exited, ...outcome });
    return pending;
  }

  it.each([
    [0, "ready\n", "ready", false],
    [7, "", "Shell command exited with code 7 without output.", true],
    // The SDK reports a literal status 255 as 255, unlike the launcher it replaced.
    [255, "partial\n", "Shell command exited with code 255.\npartial", true],
  ] as const)("reports a literal exit %s with its output", async (code, stdout, expected, isError) => {
    expect(await run({ code }, stdout)).toMatchObject({ output: expected, isError, metadata: { returncode: code, sandboxed: true } });
  });

  it.each([
    ["an exit", { code: 7 }, false],
    ["a cancel", { code: null, cancelled: true }, true],
    ["a timeout", { code: null, timedOut: true }, true],
  ] as const)("publishes the output artifact once after %s, partial when interrupted", async (_name, outcome, interrupted) => {
    const chunks: Buffer[] = [];
    const finish = vi.fn(async (partial?: boolean) => ({
      version: 1 as const, captureId: "3138f9c6-89f0-4645-85ea-2c205f9523f4",
      status: partial ? "partial" as const : "complete" as const, ...(partial ? { reason: "interrupted" as const } : {}),
      capturedBytes: 15_006, observedBytes: 15_006, capturedChars: 15_006, sha256: "a".repeat(64),
    }));
    const output = `${"a".repeat(15_000)}stdout`;
    const result = await run(outcome, output, () => ({
      captureId: "3138f9c6-89f0-4645-85ea-2c205f9523f4",
      append: (bytes) => { chunks.push(Buffer.from(bytes)); return true; },
      waitForDrain: async () => {}, finish,
    }));
    expect(finish).toHaveBeenCalledExactlyOnceWith(interrupted);
    expect(result.isError).toBe(true);
    expect(result.metadata?.outputArtifact).toMatchObject({ status: interrupted ? "partial" : "complete" });
    expect(Buffer.concat(chunks).toString()).toBe(output);
  });

  it("completes a sandboxed PowerShell command from the container's outcome, with its output and literal exit", async () => {
    vi.mocked(spawn).mockImplementation((_command, args) => {
      if (!args?.some((arg) => arg.endsWith(POWER_SHELL_AST_PARSER))) throw new Error("only the AST parser runs on the host");
      const parser = childProcess();
      queueMicrotask(() => {
        parser.stdout.write(JSON.stringify({ errors: [], commands: [], redirections: [], unsupported: [] }));
        close(parser, 0, null);
      });
      return parser;
    });
    const pending = new PowerShellTool().execute({ command: "Write-Output ready", timeoutSeconds: 1 }, {
      cwd: process.cwd(), extraAllowedDirectories: [], metadata: {},
    });
    await vi.waitFor(() => expect(containerLaunch.settle).toBeTypeOf("function"));
    containerLaunch.child?.stdout.write("partial\n");
    containerLaunch.settle?.({ ...exited, code: 7 });
    expect(await pending).toMatchObject({
      output: "Shell command exited with code 7.\npartial", isError: true, metadata: { returncode: 7, sandboxed: true },
    });
  });

  it("reports the SDK's -1 as a shell that left no exit code, never as exit code -1", async () => {
    const locale = getLocale();
    try {
      setLocale("en");
      const result = await run({ code: -1 }, "partial\n");
      expect(result).toMatchObject({ isError: true, metadata: { returncode: -1, sandboxed: true } });
      expect(result.output).toContain("partial");
      expect(result.output).toContain(en["sandboxPolicy.containerShellNoExitCode"]);
      expect(result.output).not.toMatch(/exited with code|terminated by|-1/);
    } finally {
      setLocale(locale);
    }
  });

  it("words the missing exit code in every locale", async () => {
    expect(en["sandboxPolicy.containerShellNoExitCode"]).toBe("The shell ended by a signal or before it started, so it reported no exit code.");
    expect(ko["sandboxPolicy.containerShellNoExitCode"]).toBe("셸이 신호를 받았거나 시작 전에 끝나 종료 코드를 보고하지 않았습니다.");
    const locale = getLocale();
    try {
      setLocale("ko");
      expect((await run({ code: -1 })).output).toContain(ko["sandboxPolicy.containerShellNoExitCode"]);
    } finally {
      setLocale(locale);
    }
  });

  it.each([
    ["cancelled", { code: null, cancelled: true }, "sandboxPolicy.containerShellCancelled"],
    ["timed out", { code: null, timedOut: true }, "sandboxPolicy.containerShellTimedOut"],
    ["cleanup unverified", { code: null, cleanupUnverified: true }, "sandboxPolicy.containerShellCleanupUnverified"],
    ["failed start", { code: null, cleanupUnverified: true, startFailed: true }, "sandboxPolicy.containerShellStartFailed"],
    ["lost control channel", { code: null, transportFailed: true, failure: { type: "error", code: "contract", message: "x" } },
      "sandboxPolicy.containerShellTransportFailed"],
  ] as const)("reports a %s stop as an error with its own ending", async (_name, outcome, key) => {
    const result = await run(outcome, "partial\n");
    expect(result.isError).toBe(true);
    expect(result.output).toContain("partial");
    expect(result.output).toContain(t(key, { seconds: 1 }));
    expect(result.output).not.toMatch(/exited with code|terminated by/);
  });
  it.runIf(platform === "darwin").each([
    ["channel loss after the grant", { grantSent: true, startFailed: true, cleanupUnverified: true }, undefined],
    ["a contract stop receipt after the grant and before ready", {
      grantSent: true, rejected: true, failure: { type: "error", code: "contract", message: "Control channel failed" },
    }, undefined],
    ["channel loss before the grant", { grantSent: false, startFailed: true, cleanupUnverified: true }, "container-refused"],
    ["confirmed cancellation before the grant", { grantSent: false, cancelled: true }, "cancelled-before-start"],
  ] as const)("settles the command block after %s", async (_scenario, outcome, reason) => {
    const identity = { sessionId: "container-observation", turnId: "turn", toolUseId: "shell" };
    const commandRoute = { kind: "contained", backend: "seatbelt" } as const;
    const commands = captureTerminalCommands(identity.sessionId);

    expect((await runAdmittedAgentWork({ ...identity, commandRoute }, () => run({ ...outcome, code: null }))).isError).toBe(true);
    const route = reason === undefined ? commandRoute : { kind: "not-run", reason, selectedRoute: commandRoute };
    await vi.waitFor(() => expect(commands()).toMatchObject([
      { status: reason === undefined ? "failed" : "not-run", exitCode: null, route },
    ]));
  });
});

describe("linux container run that lost its launcher", () => {
  beforeEach(() => {
    setProcessPlatform("linux");
    setShellSandboxRequestedAtBoot(true);
    setActiveSandboxCapability({
      kind: "asrt", confidence: "verified", platform: "linux",
      reason: "Controlled wrapper", confines: { filesystem: true, process: true, network: true },
    });
    setContainerShellSubstrate("linux", { state: "available" });
    containerLaunch.settle = undefined;
    containerLaunch.child = undefined;
  });
  afterEach(() => { setContainerShellSubstrate("linux", { state: "unavailable", reason: "shell-start-failed" }); });

  it("names the link when a symlinked protected name withheld a write root", async () => {
    containerLaunch.narrowedWriteRoots = [{ root: "/work", reason: "routing-link", link: "/work/.vscode" }, { root: "/other", reason: "entry-budget" }];
    try {
      const pending = new BashTool().execute({ command: "echo ready", timeoutSeconds: 1 }, { cwd: process.cwd(), extraAllowedDirectories: [], metadata: {} });
      await vi.waitFor(() => expect(containerLaunch.settle).toBeTypeOf("function"));
      containerLaunch.settle?.({ code: 0, timedOut: false, cancelled: false, rejected: false, cleanupUnverified: false });
      const result = await pending;
      expect(result.output).toContain(t("sandboxPolicy.containerWriteWithheldLink", { root: "/work", link: "/work/.vscode" }));
      expect(result.output).toContain(t("sandboxPolicy.containerWriteWithheld", { root: "/other" }));
    } finally {
      containerLaunch.narrowedWriteRoots = [];
    }
  });

  it.each([
    [true, "sandboxPolicy.linuxContainerEnvironmentFailed"],
    [false, "sandboxPolicy.linuxContainerStartRefused"],
  ] as const)("names a container shell that never reached its command (environment failed: %s), never as the command's status", async (environmentFailed, key) => {
    const pending = new BashTool().execute({ command: "echo ready", timeoutSeconds: 1 }, { cwd: process.cwd(), extraAllowedDirectories: [], metadata: {} });
    await vi.waitFor(() => expect(containerLaunch.settle).toBeTypeOf("function"));
    containerLaunch.settle?.({ code: environmentFailed ? 125 : 126, timedOut: false, cancelled: false, rejected: true, environmentFailed, cleanupUnverified: false });
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.output).toContain(t(key));
    expect(result.output).not.toMatch(/exited with code/);
  });

  it("returns the command's output with a named failed run, never the refused-start message", async () => {
    const pending = new BashTool().execute({ command: "echo ready", timeoutSeconds: 1 }, { cwd: process.cwd(), extraAllowedDirectories: [], metadata: {} });
    await vi.waitFor(() => expect(containerLaunch.settle).toBeTypeOf("function"));
    containerLaunch.child?.stdout.write("partial\n");
    containerLaunch.settle?.({ code: 255, timedOut: false, cancelled: false, rejected: false, runFailed: true, cleanupUnverified: false });
    const result = await pending;
    expect(result).toMatchObject({ isError: true, metadata: { sandboxed: true } });
    expect(result.output).toContain("partial");
    expect(result.output).toContain(t("sandboxPolicy.linuxContainerRunFailed"));
    expect(result.output).not.toContain(t("sandboxPolicy.linuxContainerStartRefused"));
    expect(result.output).not.toMatch(/exited with code/);
  });
});

// The tree's final check before spawn: a permit-bearing launch must still match its directory. The POSIX container
// returns before either wrap, so its own runner makes that check just before the supervisor starts.
describe.runIf(HOST_PLATFORM !== "win32").each(["darwin", "linux"] as const)("%s container shell spawn directory", (platform) => {
  let directory: string;
  beforeEach(() => {
    setProcessPlatform(platform);
    setShellSandboxRequestedAtBoot(true);
    setActiveSandboxCapability({
      kind: "asrt", confidence: "verified", platform,
      reason: "Controlled wrapper", confines: { filesystem: true, process: true, network: true },
    });
    setContainerShellSubstrate(platform, { state: "available" });
    containerLaunch.settle = undefined;
    containerLaunch.child = undefined;
    containerLaunch.prepared = undefined;
    containerLaunch.authorize = undefined;
    directory = realpathSync(mkdtempSync(join(tmpdir(), "ave-mxc-spawn-dir-")));
  });
  afterEach(async () => {
    containerLaunch.prepared = undefined;
    setContainerShellSubstrate(platform, { state: "unavailable", reason: "shell-start-failed" });
    await cleanupTmpDir(directory);
  });

  function permitted(cwd: string, toolUseId: string, toolName: "bash" | "powershell" = "bash") {
    const plan = getHostShellExecutionPlan();
    expect(plan).toMatchObject({ platform, substrate: "mxc" });
    const input = { command: toolName === "bash" ? "echo ready" : "Write-Output ready", timeoutSeconds: 1 };
    const binding = buildHostShellExecutionPermitBinding({
      plan, toolName, toolUseId, rawInput: input, executionCwd: cwd, extraAllowedDirectories: [],
    });
    if (binding === undefined) throw new Error("no permit binding");
    recordHostShellPolicyAuthorization(binding, undefined);
    const permit = mintHostShellExecutionPermit({ plan, binding, answer: undefined });
    expect(permit).toBeDefined();
    return { input, context: { cwd, extraAllowedDirectories: [], metadata: { toolUseId }, hostShellExecutionPlan: plan, hostShellExecutionPermit: permit } };
  }

  // The pre-start check this platform runs: macOS keeps the permit for the grant, Linux spends it here.
  const preStartCheck = () => vi.mocked(platform === "darwin" ? assertHostShellSpawnDirectoryCurrent : assertHostShellSpawnDirectory);

  it("refuses an approved command whose directory was replaced before launch, and starts no supervisor", async () => {
    const approved = join(directory, "work");
    mkdirSync(approved);
    const { input, context } = permitted(approved, "mxc-replaced-cwd");
    containerLaunch.prepared = () => {
      renameSync(approved, join(directory, "former-work"));
      mkdirSync(approved);
    };
    const result = await new BashTool().execute(input, context);
    expect(result).toMatchObject({ isError: true, metadata: { sandboxed: false, sandboxAttempted: true } });
    // Revoked, as the wrap route words it: not a container refusal, and no isolation claim for a run that never started.
    expect(result.output).toBe(`spawn failed: ${HOST_SHELL_AUTHORIZATION_REVOKED_ERROR}`);
    expect(result.metadata).not.toHaveProperty("isolation");
    expect(preStartCheck()).toHaveBeenCalledOnce();
    expect(preStartCheck().mock.calls[0]?.[0]).toMatchObject({ cwdIdentity: { realpath: approved } });
    expect(containerLaunch.child).toBeUndefined();
    expect(containerLaunch.settle).toBeUndefined();
  });

  it("refuses an approved PowerShell command whose directory was replaced before launch, and starts no supervisor", async () => {
    vi.mocked(spawn).mockImplementation((_command, args) => {
      if (!args?.some((arg) => arg.endsWith(POWER_SHELL_AST_PARSER))) throw new Error("only the AST parser runs on the host");
      const parser = childProcess();
      queueMicrotask(() => {
        parser.stdout.write(JSON.stringify({ errors: [], commands: [], redirections: [], unsupported: [] }));
        close(parser, 0, null);
      });
      return parser;
    });
    const approved = join(directory, "work");
    mkdirSync(approved);
    const { input, context } = permitted(approved, "mxc-replaced-cwd-powershell", "powershell");
    containerLaunch.prepared = () => {
      renameSync(approved, join(directory, "former-work"));
      mkdirSync(approved);
    };
    const pending = new PowerShellTool().execute(input, context);
    await vi.advanceTimersByTimeAsync(0);
    const result = await pending;
    expect(result.isError).toBe(true);
    expect(result.output).toContain(HOST_SHELL_AUTHORIZATION_REVOKED_ERROR);
    expect(preStartCheck()).toHaveBeenCalledOnce();
    expect(preStartCheck().mock.calls[0]?.[0]).toMatchObject({ cwdIdentity: { realpath: approved } });
    expect(containerLaunch.child).toBeUndefined();
    expect(containerLaunch.settle).toBeUndefined();
  });

  it("launches an approved command whose directory still matches", async () => {
    const approved = join(directory, "work");
    mkdirSync(approved);
    const { input, context } = permitted(approved, "mxc-matching-cwd");
    const pending = new BashTool().execute(input, context);
    await vi.waitFor(() => expect(containerLaunch.settle).toBeTypeOf("function"));
    // On macOS the grant spends the permit once: a second grant for the same launch is refused. Linux spent it before start.
    const grant = vi.fn(() => true);
    if (platform === "darwin") expect(await containerLaunch.authorize?.(grant)).toBe(true);
    expect(await containerLaunch.authorize?.(grant)).toBe(false);
    expect(grant).toHaveBeenCalledTimes(platform === "darwin" ? 1 : 0);
    containerLaunch.child?.stdout.write("ready\n");
    containerLaunch.settle?.({ code: 0, timedOut: false, cancelled: false, rejected: false, cleanupUnverified: false });
    expect(await pending).toMatchObject({ output: "ready", isError: false, metadata: { returncode: 0, sandboxed: true } });
    expect(preStartCheck()).toHaveBeenCalledOnce();
    expect(preStartCheck().mock.calls[0]?.[0]).toMatchObject({ cwdIdentity: { realpath: approved } });
  });

  // Linux has no workload grant; its route is unchanged.
  it.runIf(platform === "darwin")("withholds the grant when the approved directory is replaced after the supervisor started, and reports it revoked", async () => {
    const approved = join(directory, "work");
    mkdirSync(approved);
    const { input, context } = permitted(approved, "mxc-replaced-before-grant");
    const pending = new BashTool().execute(input, context);
    await vi.waitFor(() => expect(containerLaunch.settle).toBeTypeOf("function"));
    renameSync(approved, join(directory, "former-work"));
    mkdirSync(approved);
    const grant = vi.fn(() => true);
    expect(await containerLaunch.authorize?.(grant)).toBe(false);
    expect(grant).not.toHaveBeenCalled();
    containerLaunch.settle?.({ code: null, timedOut: false, cancelled: false, rejected: true, cleanupUnverified: false, grantWithheld: true });
    const result = await pending;
    expect(result).toMatchObject({ isError: true, output: `spawn failed: ${HOST_SHELL_AUTHORIZATION_REVOKED_ERROR}`, metadata: { sandboxed: false } });
  });

  it.runIf(platform === "darwin")("withholds the workload grant when the issued conversation route changes", async () => {
    const routeStore = new ConversationShellRouteStore();
    const sessionId = "container-grant";
    const selection = routeStore.select(sessionId, () => routeStore.get(sessionId));
    onTestFinished(() => selection.release());
    const plan = getHostShellExecutionPlan("default", "shell", { conversationRoute: selection });
    const pending = new BashTool().execute({ command: "echo ready", timeoutSeconds: 1 }, {
      cwd: directory, extraAllowedDirectories: [], metadata: { sessionId }, hostShellExecutionPlan: plan,
    });
    const rejected = expect(pending).rejects.toBeInstanceOf(ConversationShellRouteChangedError);
    await vi.waitFor(() => expect(containerLaunch.settle).toBeTypeOf("function"));
    routeStore.set(sessionId, "host");
    const grant = vi.fn(() => true);
    expect(await containerLaunch.authorize?.(grant)).toBe(false);
    expect(grant).not.toHaveBeenCalled();
    containerLaunch.settle?.({
      code: null, timedOut: false, cancelled: false, rejected: true, cleanupUnverified: false, grantWithheld: true, grantSent: false,
    });
    await rejected;
  });

  it.runIf(platform === "darwin")("reports a workload's own cwd refusal on an unpermitted launch as not started", async () => {
    const cwd = join(directory, "work");
    mkdirSync(cwd);
    const pending = new BashTool().execute({ command: "echo ready", timeoutSeconds: 1 }, { cwd, extraAllowedDirectories: [], metadata: {} });
    await vi.waitFor(() => expect(containerLaunch.settle).toBeTypeOf("function"));
    containerLaunch.settle?.({ code: null, timedOut: false, cancelled: false, rejected: true, cleanupUnverified: false, cwdChanged: true,
      failure: { type: "error", code: "cwd-changed", message: "x" } });
    expect(await pending).toMatchObject({ isError: true, output: t("sandboxPolicy.containerShellNotStarted"), metadata: { sandboxed: false } });
  });
});

describe("background terminal diagnostics", () => {
  it.each([[7, null], [null, "SIGTERM"]] as const)("retains code %s signal %s across incremental polling", async (code, signal) => {
    const child = childProcess();
    const shellId = manager.register({ child, command: "work", sessionId: "owner", startedAt: "t" });
    child.stdout.write("before close");
    expect(manager.read("owner", shellId)?.output).toBe("before close");
    close(child, code, signal);
    const result = await createBashOutputTool().execute({ shellId }, { cwd: process.cwd(), extraAllowedDirectories: [], metadata: { sessionId: "owner" } });
    expect(result.isError).toBe(false);
    const status = signal === null ? "exited" : "killed";
    expect(JSON.parse(result.output)).toMatchObject({ status, exitCode: code, signal, output: "" });
    expect(manager.read("owner", shellId)).toMatchObject({ status, exitCode: code, signal, output: "" });
  });
  it("records an observed close after a kill request without inventing a signal beforehand", () => {
    const child = childProcess();
    const shellId = manager.register({ child, command: "work", sessionId: "owner", startedAt: "t" });
    expect(manager.kill("owner", shellId)).toMatchObject({ status: "killed", exitCode: null, signal: null });
    close(child, null, "SIGKILL");
    expect(manager.read("owner", shellId)).toMatchObject({ status: "killed", exitCode: null, signal: "SIGKILL" });
  });

  it.each(["kill", "session end"])("awaits local tree termination on %s", async (action) => {
    const child = childProcess();
    const shellId = manager.register({ child, command: "work", sessionId: "owner", startedAt: "t" });
    let completeKill: () => void = () => {};
    vi.mocked(forceKillManagedChildProcess).mockReturnValueOnce(new Promise<void>((resolve) => { completeKill = resolve; }));
    let settled = false;
    const completion = (action === "kill"
      ? createBashKillTool().execute({ shellId }, { cwd: process.cwd(), extraAllowedDirectories: [], metadata: { sessionId: "owner" } })
      : endShellSession("owner")).then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1_500);
    expect(settled).toBe(false);
    completeKill();
    await completion;
    expect(forceKillManagedChildProcess).toHaveBeenCalledOnce();
  });
});
