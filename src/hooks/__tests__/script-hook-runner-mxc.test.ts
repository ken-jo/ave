/** Hooks as extension container holders (design row 5): the user-hook shell-plan selector, bash-incompatible before admission, hook JSON in,
 * stdout/status out, admitted cwd/env and teardown. The holder adapter is mocked; its layout has its own tests. */
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { t } from "../../i18n/runtime.js";
import type { RunnableHook } from "../script-hook-runner.js";
import type { ScriptHookStdin } from "../script-hook-types.js";
import { buildHostShellExecutionPlan, type HostShellExecutionPlan } from "../../permissions/host-shell-execution-plan.js";
import { mxcShellCapability, planWindowsSandbox, windowsProxyOnlyCapability, windowsSubstrateFor, type WindowsSandboxPlanInputs } from "../../boot/steps/windows-sandbox-plan.js";
import { registerMxcReleaseGateEvidence } from "../../permissions/mxc-extension-admission.js";
import { registerMxcReleaseGateRefusal } from "../../permissions/windows-extension-release-gate.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { __issueHostShellExecutionPlanForTest } from "../../permissions/sandbox-capability.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { startFakeRelayPeer } from "../../__tests__/support/fake-relay-peer.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { relayStdioOverLoopback } from "../../plugins/isolation/child-loopback-link.js";
import type { spawnWindowsBundledProcess } from "../../sandbox/wrap-bundled-command.js";

const state = vi.hoisted(() => ({
  selected: true as boolean | undefined,
  holderSpawn: vi.fn(),
  startTrusted: vi.fn(),
  legacySpawn: vi.fn(),
  plainSpawn: vi.fn(),
  treeKill: vi.fn(),
  shellPlan: undefined as unknown,
  shell: { cmd: "C:\\Program Files\\Git\\bin\\bash.exe", shellArgs: (script: string) => ["-c", script], windowsFlavor: "msys" },
  startAllowed: vi.fn(),
}));

vi.mock("../../permissions/windows-extension-launch.js", async (original) => {
  const actual = await original<typeof import("../../permissions/windows-extension-launch.js")>();
  return {
    ...actual,
    startWindowsExtension: (input: Parameters<typeof actual.startWindowsExtension>[0], adapter: Parameters<typeof actual.startWindowsExtension>[1]) =>
      input && state.startTrusted.getMockImplementation()
        ? adapter.managed(managed => state.startTrusted({ ...input, ...managed.readDefinition() }, managed.mxc))
        : actual.startWindowsExtension(input, adapter),
  };
});
const askExtensionStart = vi.hoisted(() => vi.fn(async () => "denied" as const));
vi.mock("../../permissions/extension-start-consent.js", async (original) => ({
  ...await original<typeof import("../../permissions/extension-start-consent.js")>(),
  requestExtensionStartConsent: askExtensionStart,
}));

vi.mock("../../sandbox/wrap-bundled-command.js", async (original) => {
  const actual = await original<typeof import("../../sandbox/wrap-bundled-command.js")>();
  return {
    ...actual,
    isMxcExtensionBackendSelected: () => state.selected ?? actual.isMxcExtensionBackendSelected(),
    spawnMxcBundledHolder: (input: unknown) => state.holderSpawn(input),
    spawnWindowsBundledProcess: (input: unknown) => state.legacySpawn(input),
  };
});
vi.mock("../../permissions/sandbox-capability.js", async (original) => ({
  ...await original<typeof import("../../permissions/sandbox-capability.js")>(),
  getHostShellExecutionPlan: () => state.shellPlan,
}));
vi.mock("../../permissions/asrt-sandbox.js", async (original) => ({
  ...await original<typeof import("../../permissions/asrt-sandbox.js")>(),
  isPluginWorkerConfinementActive: () => true,
  isWindowsUserHookAccountRouteActive: () => capabilityState.getWindowsSandboxSubstrate()?.srtWinReady === true,
  assertExtensionStartAllowed: (...args: unknown[]) => state.startAllowed(...args),
  cleanupAsrtSandboxAfterCommand: async () => undefined,
}));
vi.mock("../../lib/shell-resolver.js", async (original) => ({
  ...await original<typeof import("../../lib/shell-resolver.js")>(),
  resolveShell: () => state.shell,
}));
vi.mock("../../main/managed-child-processes.js", async (original) => {
  const actual = await original<typeof import("../../main/managed-child-processes.js")>();
  return {
    ...actual,
    assertManagedChildProcessAdmissionOpen: () => undefined,
    forceKillManagedChildProcess: (...args: Parameters<typeof actual.forceKillManagedChildProcess>) =>
      state.treeKill.getMockImplementation() ? state.treeKill(...args) : actual.forceKillManagedChildProcess(...args),
    spawnManaged: (...args: Parameters<typeof actual.spawnManaged>) =>
      process.platform === "win32" ? state.plainSpawn(...args) : actual.spawnManaged(...args),
  };
});

const capabilityState = await vi.importActual<typeof import("../../permissions/sandbox-capability.js")>("../../permissions/sandbox-capability.js");
const { runOneHookScript } = await import("../script-hook-runner.js");
const { MxcProcessCleanupError } = await import("../../permissions/mxc-extension-errors.js");
const { FORWARD_ENV_KEYS } = await import("../../tools/safe-env.js");
const { TOOL_TIMEOUT_POLICY } = await import("../../shared/tool-timeout-policy.js");
const { setProcessPlatform } = await import("../../__tests__/support/process-platform.js");

const REAL_PLATFORM = process.platform;
const GEN = "C:\\ave\\plugins\\sample\\gen";
const DATA = "C:\\ave\\plugins\\sample\\data";
const fixtureRoot = realpathSync(mkdtempSync(join(tmpdir(), "ave-hook-runner-mxc-")));
const configDir = join(fixtureRoot, "hooks");
const projectDir = join(fixtureRoot, "workspace");
mkdirSync(configDir);
mkdirSync(projectDir);
afterAll(async () => { await cleanupTmpDir(fixtureRoot); });
const PAYLOAD: ScriptHookStdin = {
  hookType: "pre", toolName: "fs_write", source: "builtin", category: "write", input: { path: "C:\\x" },
  sessionId: "sess-1", trustOrigin: "user-keyboard",
};

function pluginHook(command: string[] = [`${GEN}\\hook.exe`, "--check"]): RunnableHook {
  return {
    id: "sample:pre", hookType: "pre", command, configDir, hookPath: command[0]!, source: "config", env: { HOOK_LEVEL: "strict" },
    pluginOwner: { pluginId: "sample", pluginVersion: "1.0.0", activationId: "a", generationId: "gen", localId: "pre", fingerprint: "f" },
    confinement: { kind: "bundled", pluginId: "sample", dataDir: DATA, generationRoot: GEN },
  };
}

function shellPlan(substrate: "asrt" | "mxc"): HostShellExecutionPlan {
  return __issueHostShellExecutionPlanForTest(buildHostShellExecutionPlan({
    platform: "win32", requestedSandbox: true, shellSubstrate: substrate,
    activeCapability: { kind: "asrt", confidence: "verified", platform: "win32", reason: "confined shell fixture",
      confines: { filesystem: true, process: true, network: true } },
  }));
}

function userHook(command: string[]): RunnableHook {
  return { id: "user:pre", hookType: "pre", command, configDir, hookPath: command[0]!, source: "config" };
}

function admitUnder(plan: HostShellExecutionPlan) {
  state.shellPlan = plan;
  return { cwd: projectDir, authorizeCommand: async () => ({ decision: "allow" as const, reason: "ok", plan }) };
}

interface FakeRun { code?: number; stdout?: string; stderr?: string; hang?: boolean }

/** An owned process whose stdin is read to EOF, then answers with the given output and status. */
function fakeHolder(run: FakeRun = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let settle!: (value: { exitCode: number; timedOut: boolean }) => void;
  let fail!: (error: Error) => void;
  let settled = false;
  const completion = new Promise<{ exitCode: number; timedOut: boolean }>((resolve, reject) => {
    settle = (value) => { settled = true; resolve(value); };
    fail = (error) => { settled = true; reject(error); };
  });
  completion.catch(() => {});
  let input = "";
  stdin.on("data", (chunk: Buffer) => { input += chunk.toString("utf8"); });
  stdin.on("end", () => {
    if (run.hang) return;
    stdout.end(run.stdout ?? "");
    stderr.end(run.stderr ?? "");
    settle({ exitCode: run.code ?? 0, timedOut: false });
  });
  let quarantined = false;
  const release = vi.fn(async () => {
    if (!settled) fail(new Error("sandbox process was disposed before completion"));
    stdout.end();
  });
  const holder = {
    process: { id: 9, stdin, stdout, stderr, completion, dispose: vi.fn(), diagnostics: {} },
    confinement: "windows-mxc" as const,
    release,
    get quarantined() { return quarantined; },
    quarantine() { quarantined = true; },
  };
  return { holder, input: () => input };
}

withSourceHostResources();

beforeEach(() => {
  setProcessPlatform("win32");
  state.selected = true;
  state.holderSpawn.mockReset();
  state.startTrusted.mockReset();
  state.plainSpawn.mockReset();
  state.plainSpawn.mockImplementation(() => { throw new Error("unexpected plain launch"); });
  state.legacySpawn.mockReset();
  state.treeKill.mockReset();
  state.legacySpawn.mockRejectedValue(new Error("legacy route reached"));
  state.startAllowed.mockReset();
  state.shellPlan = shellPlan("asrt");
});

afterEach(() => setProcessPlatform(REAL_PLATFORM));

it.each(["cancellation", "timeout"] as const)("sends no account relay target request after hook %s starts", async termination => {
  state.selected = false;
  const controller = new AbortController();
  const killed = deferred<void>();
  state.treeKill.mockImplementationOnce(async () => { killed.resolve(); });
  const wrapperOutput = new PassThrough();
  const announcement = new PassThrough();
  const peer = await startFakeRelayPeer(announcement);
  const child = Object.assign(new EventEmitter(), {
    pid: 1, exitCode: null, stdout: wrapperOutput, stderr: new PassThrough(),
  });
  const relayFailed = deferred<undefined>();
  const exited = deferred<string>();
  const readingInput = deferred<void>();
  state.legacySpawn.mockImplementationOnce((input: Parameters<typeof spawnWindowsBundledProcess>[0]) => {
    input.assertStillValid?.("create");
    const attempt = input.windowsAttempt;
    attempt?.createChild("account", () => child as unknown as ChildProcess, true);
    const relay = relayStdioOverLoopback({
      stdout: wrapperOutput, exited: exited.promise, request: { command: input.command, args: input.args, env: {} },
      timeoutMs: 5_000,
      ...(attempt ? { writeRequest: (write: () => void) => attempt.writeRelay(write, input.windowsStartSignal) } : {}),
      onFailure: () => relayFailed.resolve(undefined),
    });
    const end = relay.stdin.end.bind(relay.stdin);
    vi.spyOn(relay.stdin, "end").mockImplementation(() => {
      readingInput.resolve();
      return end();
    });
    return { child, ...relay, releaseHold: () => undefined };
  });
  const run = runOneHookScript(pluginHook(), PAYLOAD, {
    abortSignal: controller.signal, timeoutMs: termination === "timeout" ? 100 : 5_000,
  });
  try {
    await Promise.race([readingInput.promise, run.then(result => { throw new Error(result.reason); })]);
    if (termination === "cancellation") controller.abort();
    await killed.promise;
    announcement.pipe(wrapperOutput, { end: false });
    expect(await Promise.race([peer.request, relayFailed.promise])).toBeUndefined();
  } finally {
    wrapperOutput.end();
    child.emit("close", 1);
    exited.resolve("wrapper closed");
    peer.close();
    await run;
  }
});

it("uses the ordinary consent path for a plugin hook with typed container absence and missing release evidence", async () => {
  const { ExtensionStartConsentRequiredError } = await import("../../permissions/extension-start-consent.js");
  capabilityState.setWindowsSandboxSubstrate(windowsSubstrateFor({
    shellRequested: false, workerRequested: true, srtWinReady: false, windowsBuild: null,
    mxc: { state: "unavailable", reason: "container-unavailable", containerBackendAbsent: true },
  }, "none"));
  state.selected = false;
  askExtensionStart.mockClear();
  state.startAllowed.mockImplementation(() => { throw new ExtensionStartConsentRequiredError("no-backend"); });
  try {
    const result = await runOneHookScript(pluginHook(), PAYLOAD, { cwd: projectDir });
    expect(askExtensionStart).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ cause: "no-backend" }),
      expect.anything(),
    );
    expect(state.holderSpawn).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
    expect(state.plainSpawn).not.toHaveBeenCalled();
    expect(state.startTrusted).not.toHaveBeenCalled();
    expect(result.decision).toBe("deny");
  } finally {
    capabilityState.__resetWindowsSandboxSubstrateForTest();
  }
});

describe("plugin hook under a selected container backend", () => {
  it("runs as its own holder: JSON in on native stdin, decision JSON out, generation read, data write", async () => {
    const fake = fakeHolder({ stdout: '{"action":"allow","reason":"fine"}' });
    state.holderSpawn.mockResolvedValue(fake.holder);
    const result = await runOneHookScript(pluginHook(), PAYLOAD);
    expect(result).toMatchObject({ decision: "allow", reason: "fine", exitCode: 0 });
    const spec = state.holderSpawn.mock.calls[0]![0] as Record<string, unknown>;
    expect(spec).toMatchObject({ label: "hook:sample", command: `${GEN}\\hook.exe`, args: ["--check"], cwd: configDir,
      allowRead: [GEN], allowWrite: [DATA], ownedReadRoots: [GEN], workspaceRoots: [],
      egressOwner: { kind: "worker", role: "hook", pluginId: "sample" } });
    expect(JSON.parse(fake.input())).toMatchObject({ tool_name: "fs_write" });
    expect(fake.holder.release).toHaveBeenCalled();
    // The legacy guard and srt-win route are not consulted for a contained holder.
    expect(state.startAllowed).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });

  it.runIf(REAL_PLATFORM === "win32")("keeps its config cwd and JSON transport across the ordinary Windows boundary", async () => {
    const fake = fakeHolder({ stdout: '{"action":"allow","reason":"managed"}' });
    state.selected = false;
    state.startTrusted.mockImplementation(() => {
      const { process: pipes } = fake.holder;
      return { route: "ordinary-windows", process: { ...pipes, pid: pipes.id,
        exit: pipes.completion.then(result => ({ kind: "verified", code: result.exitCode })),
        stop: async () => { await fake.holder.release(); return { kind: "verified", code: 0 }; } } };
    });
    await expect(runOneHookScript(pluginHook([process.execPath]), PAYLOAD, { cwd: projectDir }))
      .resolves.toMatchObject({ decision: "allow", reason: "managed" });
    expect(state.startTrusted).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ kind: "plugin-hook", cwd: configDir, project: { id: projectDir, root: projectDir } }), expect.any(Function));
    expect(JSON.parse(fake.input())).toMatchObject({ tool_name: "fs_write" });
    expect(state.holderSpawn).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
    expect(state.plainSpawn).not.toHaveBeenCalled();
  });

  it("gives the container the same host-owned variables the legacy route passes", async () => {
    const fake = fakeHolder({ stdout: '{"action":"allow","reason":"ok"}' });
    state.holderSpawn.mockResolvedValue(fake.holder);
    await runOneHookScript(pluginHook(), PAYLOAD);
    const contained = state.holderSpawn.mock.calls[0]![0] as { holderEnv: Record<string, string>; baseEnv: Record<string, string> };
    state.selected = false;
    await runOneHookScript(pluginHook(), PAYLOAD);
    const legacy = (state.legacySpawn.mock.calls[0]![0] as { baseEnv: Record<string, string> }).baseEnv;
    const forwarded = new Set<string>(FORWARD_ENV_KEYS.map((key) => key.toUpperCase()));
    const hostOwned = Object.fromEntries(Object.entries(legacy).filter(([key]) => key.toUpperCase() === "PWD" || !forwarded.has(key.toUpperCase())));
    expect(contained.holderEnv).toEqual(hostOwned);
    expect(contained.holderEnv).toMatchObject({ HOOK_LEVEL: "strict", AVE_HOOK_TYPE: "pre", PLUGIN_ROOT: GEN, PLUGIN_DATA: DATA, PWD: configDir });
    expect(contained.baseEnv).toEqual(legacy);
  });

  it("maps exit 2 to a block with stderr feedback and another non-zero status to a deny", async () => {
    state.holderSpawn.mockResolvedValueOnce(fakeHolder({ code: 2, stderr: "blocked by policy" }).holder);
    expect(await runOneHookScript(pluginHook(), PAYLOAD)).toMatchObject({ decision: "deny", exitCode: 2, blockFeedback: "blocked by policy" });
    state.holderSpawn.mockResolvedValueOnce(fakeHolder({ code: 5 }).holder);
    expect(await runOneHookScript(pluginHook(), PAYLOAD)).toMatchObject({ decision: "deny", exitCode: 5, reason: "hook exited non-zero (5): exit 5" });
    state.holderSpawn.mockResolvedValueOnce(fakeHolder({ stdout: "not json" }).holder);
    expect(await runOneHookScript(pluginHook(), PAYLOAD)).toMatchObject({ decision: "deny", reason: "hook stdout not valid decision JSON" });
  });

  it("disposes the container on timeout and on cancellation", async () => {
    const slow = fakeHolder({ hang: true });
    state.holderSpawn.mockResolvedValueOnce(slow.holder);
    expect(await runOneHookScript({ ...pluginHook(), timeoutMs: 20 }, PAYLOAD)).toMatchObject({ decision: "deny", timedOut: true });
    expect(slow.holder.release).toHaveBeenCalled();
    const cancelled = fakeHolder({ hang: true });
    state.holderSpawn.mockResolvedValueOnce(cancelled.holder);
    const controller = new AbortController();
    const pending = runOneHookScript(pluginHook(), PAYLOAD, { abortSignal: controller.signal });
    await vi.waitFor(() => expect(state.holderSpawn).toHaveBeenCalledTimes(2));
    controller.abort();
    expect(await pending).toMatchObject({ decision: "deny", reason: "Hook execution cancelled" });
    expect(cancelled.holder.release).toHaveBeenCalled();
  });

  it("denies with the lease held when completion never settles, instead of waiting on it", async () => {
    const stuck = fakeHolder({ hang: true });
    // A disposal that returns without the process ever completing.
    stuck.holder.release.mockImplementation(async () => undefined);
    state.holderSpawn.mockResolvedValue(stuck.holder);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let settled = false;
      const pending = runOneHookScript({ ...pluginHook(), timeoutMs: 20 }, PAYLOAD).finally(() => { settled = true; });
      await vi.waitFor(() => expect(state.holderSpawn).toHaveBeenCalledTimes(1));
      await vi.advanceTimersByTimeAsync(20 + TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs - 100);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      const result = await pending;
      expect(result).toMatchObject({ decision: "deny", timedOut: true });
      expect(result.reason).toBe(t("be_scriptHookRunner.containedSettleDeadline", { ms: 20 + TOOL_TIMEOUT_POLICY.windowsProcessTreeKillMs, code: "hook-settle-deadline" }));
      expect(stuck.holder.release).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("denies and keeps the lease when termination is unverified", async () => {
    const fake = fakeHolder({ stdout: '{"action":"allow","reason":"ok"}' });
    fake.holder.release.mockRejectedValue(new MxcProcessCleanupError("death unverified"));
    state.holderSpawn.mockResolvedValue(fake.holder);
    const result = await runOneHookScript(pluginHook(), PAYLOAD);
    expect(result.decision).toBe("deny");
    expect(result.reason).toBe(t("be_scriptHookRunner.containedTerminationUnverified", { detail: "death unverified", code: "hook-termination-unverified" }));
  });

  it("names a refusal's stable code", async () => {
    state.holderSpawn.mockRejectedValue(Object.assign(new Error("Another contained process is writing this workspace"), { code: "holder-workspace-busy" }));
    expect((await runOneHookScript(pluginHook(), PAYLOAD)).reason).toBe("sandbox unavailable (holder-workspace-busy): Another contained process is writing this workspace");
  });

  it.each([["bash", "x.sh"], ["C:\\Program Files\\Git\\usr\\bin\\sh.exe", "-c", "true"]])(
    "refuses a bash-form command %s before admission", async (...command) => {
      const result = await runOneHookScript(pluginHook(command), PAYLOAD);
      expect(result).toMatchObject({ decision: "deny" });
      expect(result.reason).toBe(`sandbox unavailable: ${t("be_wrapBundledCommand.bashIncompatible", { code: "bash-incompatible" })}`);
      expect(result.reason.endsWith("(bash-incompatible)")).toBe(true);
      expect(state.holderSpawn).not.toHaveBeenCalled();
      expect(state.legacySpawn).not.toHaveBeenCalled();
    });

  it("ignores user shell admission for a plugin hook and follows the extension plan", async () => {
    state.holderSpawn.mockResolvedValue(fakeHolder({ stdout: '{"action":"allow","reason":"ok"}' }).holder);
    await runOneHookScript(pluginHook(), PAYLOAD, { authorizeCommand: async () => ({ decision: "allow", reason: "x", plan: shellPlan("asrt") }) });
    expect(state.legacySpawn).not.toHaveBeenCalled();
    state.selected = false;
    await runOneHookScript(pluginHook(), PAYLOAD);
    expect(state.legacySpawn).toHaveBeenCalledTimes(1);
  });
});

describe("pinned 0.0.80 fallback", () => {
  it("keeps the plugin hook on the srt-win route with its legacy grants and start guard", async () => {
    state.selected = false;
    const result = await runOneHookScript(pluginHook(), PAYLOAD);
    expect(result.reason).toBe("sandbox unavailable: legacy route reached");
    expect(state.startAllowed).toHaveBeenCalledWith();
    expect(state.legacySpawn.mock.calls[0]![0]).toMatchObject({ label: "hook:sample", cwd: configDir, allowRead: [GEN], allowWrite: [DATA] });
    expect(state.holderSpawn).not.toHaveBeenCalled();
  });
});

describe("user hook follows its admitted host-shell plan", () => {
  it.each([
    ["ready", false], ["ready", true], ["absent", false], ["absent", true], ["rejected", false], ["refused", true],
  ] as const)(
    "routes a container-admitted Windows user hook with a %s record and provisioned account=%s",
    async (record, provisioned) => {
      const capability = await vi.importActual<typeof import("../../permissions/sandbox-capability.js")>("../../permissions/sandbox-capability.js");
      const unregister = record === "ready" || record === "rejected" ? registerMxcReleaseGateEvidence({
        ownProxySucceeded: true, otherListenerRefused: true, directEgressRefused: true,
        forgedLabelsAttributed: true, noWorkerPort: true, reparseSubstitutionRefused: record === "ready",
      }) : record === "refused" ? registerMxcReleaseGateRefusal() : undefined;
      state.selected = undefined;
      try {
        const { substrate } = planWindowsSandbox({
          shellRequested: true, workerRequested: true, srtWinReady: provisioned,
          windowsBuild: null, mxc: { state: "available" },
        });
        capability.setShellSandboxRequestedAtBoot(true);
        capability.setActiveSandboxCapability(windowsProxyOnlyCapability(substrate));
        capability.setWindowsSandboxSubstrate(substrate, mxcShellCapability());
        const plan = capability.getHostShellExecutionPlan();
        expect(plan).toMatchObject({ mode: "asrt", substrate: "mxc" });
        if (record === "absent" && !provisioned) {
          expect(substrate.extensionPlan).toMatchObject({ selectedBackend: "none", reason: "native-validation-required" });
        }
        state.holderSpawn.mockResolvedValue(fakeHolder({ stdout: '{"action":"allow","reason":"holder ran"}' }).holder);
        const result = await runOneHookScript(userHook(["powershell.exe", "-File", "C:\\hooks\\check.ps1"]), PAYLOAD, admitUnder(plan));
        if (record === "ready") {
          expect(result).toMatchObject({ decision: "allow", reason: "holder ran" });
          expect(state.holderSpawn).toHaveBeenCalledOnce();
          expect(state.legacySpawn).not.toHaveBeenCalled();
        } else if (provisioned) {
          expect(result.reason).toBe("sandbox unavailable: legacy route reached");
          expect(state.legacySpawn).toHaveBeenCalledOnce();
          expect(state.holderSpawn).not.toHaveBeenCalled();
        } else {
          expect(result).toMatchObject({ decision: "deny", reason: expect.stringContaining("container route is unavailable") });
          expect(state.holderSpawn).not.toHaveBeenCalled();
          expect(state.legacySpawn).not.toHaveBeenCalled();
        }
        expect(state.plainSpawn).not.toHaveBeenCalled();
      } finally {
        unregister?.();
        capability.__resetActiveSandboxCapabilityForTest();
        capability.__resetSandboxRequestedAtBootForTest();
        capability.__resetWindowsSandboxSubstrateForTest();
      }
    },
  );

  it("keeps a pending container hook approval across a late extension isolation promotion", async () => {
    const capability = await vi.importActual<typeof import("../../permissions/sandbox-capability.js")>("../../permissions/sandbox-capability.js");
    const input: WindowsSandboxPlanInputs = { shellRequested: true, workerRequested: true, srtWinReady: true,
      windowsBuild: null, mxc: { state: "available" } };
    const approved = deferred<void>();
    const entered = deferred<void>();
    try {
      capability.setShellSandboxRequestedAtBoot(true);
      capability.setActiveSandboxCapability(windowsProxyOnlyCapability());
      capability.setWindowsSandboxSubstrate(windowsSubstrateFor(input, "proxy-only"), mxcShellCapability());
      const plan = capability.getHostShellExecutionPlan();
      state.shellPlan = plan;
      const generation = capability.getSandboxGeneration();
      state.holderSpawn.mockResolvedValue(fakeHolder({ stdout: '{"action":"allow","reason":"approved container hook"}' }).holder);
      const running = runOneHookScript(userHook(["powershell.exe", "-File", "C:\\hooks\\check.ps1"]), PAYLOAD, {
        cwd: projectDir, authorizeCommand: async () => {
          entered.resolve();
          await approved.promise;
          return { decision: "allow", reason: "approved", plan };
        },
      });
      await entered.promise;
      capability.setActiveSandboxCapability({ kind: "asrt", confidence: "verified", platform: "win32", reason: "session isolation ready",
        confines: { filesystem: true, process: false, network: true } });
      capability.setWindowsSandboxSubstrate(windowsSubstrateFor(input, "srt-win"), mxcShellCapability());
      state.shellPlan = capability.getHostShellExecutionPlan();
      expect(capability.getSandboxGeneration()).not.toBe(generation);
      approved.resolve();
      expect(await running).toMatchObject({ decision: "allow", reason: "approved container hook" });
      expect(state.holderSpawn).toHaveBeenCalledOnce();
      expect(state.legacySpawn).not.toHaveBeenCalled();
    } finally {
      approved.resolve();
      capability.__resetActiveSandboxCapabilityForTest();
      capability.__resetSandboxRequestedAtBootForTest();
      capability.__resetWindowsSandboxSubstrateForTest();
    }
  });

  it("refuses an admitted hook when confinement changes under the same plan identity", async () => {
    const plan = shellPlan("mxc");
    const options = admitUnder(plan);
    state.holderSpawn.mockResolvedValue(fakeHolder({ stdout: '{"action":"allow","reason":"hook ran"}' }).holder);
    state.shellPlan = { ...plan, capability: { ...plan.capability, confines: { filesystem: true, process: true, network: false } } };
    const result = await runOneHookScript(userHook(["powershell.exe", "-File", "C:\\hooks\\check.ps1"]), PAYLOAD, options);
    expect(result).toMatchObject({ decision: "deny", reason: "hook shell execution policy changed during approval" });
    expect(state.holderSpawn).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });

  it("refuses a Windows user hook on an admitted non-container confinement plan", async () => {
    const options = admitUnder(shellPlan("asrt"));
    const result = await runOneHookScript(userHook(["C:\\tools\\check.exe"]), PAYLOAD, options);
    expect(result.decision).toBe("deny");
    expect(state.holderSpawn).not.toHaveBeenCalled();
    expect(state.plainSpawn).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });

  it("launches directly only after approval of the Windows host plan", async () => {
    const inputs: WindowsSandboxPlanInputs = {
      shellRequested: true, workerRequested: true, srtWinReady: false, windowsBuild: null,
      mxc: { state: "unavailable", reason: "probe-failed" },
    };
    const substrate = windowsSubstrateFor(inputs, "proxy-only");
    const plan = __issueHostShellExecutionPlanForTest(buildHostShellExecutionPlan({
      platform: "win32", requestedSandbox: true, shellSubstrate: "none",
      activeCapability: windowsProxyOnlyCapability(substrate),
    }));
    expect(substrate.shells).toBe("approved-host");
    expect(plan).toMatchObject({ mode: "plain", requiresExplicitUserApproval: true });
    const options = admitUnder(plan);
    const order: string[] = [];
    const command = join(configDir, "check.exe");
    state.plainSpawn.mockImplementation(() => {
      order.push("spawn");
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
      });
      child.stdin.resume();
      child.stdin.on("end", () => {
        child.stdout.end('{"action":"allow","reason":"host hook ran"}');
        child.emit("close", 0, null);
      });
      return child;
    });
    const result = await runOneHookScript(userHook([command]), PAYLOAD, {
      ...options,
      authorizeCommand: async () => {
        order.push("approved");
        return options.authorizeCommand();
      },
    });
    expect(result).toMatchObject({ decision: "allow", reason: "host hook ran" });
    expect(order).toEqual(["approved", "spawn"]);
    expect(state.plainSpawn).toHaveBeenCalledOnce();
    expect(state.plainSpawn.mock.calls[0]?.[0]).toBe(command);
    expect(state.holderSpawn).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });

  it("runs contained from its config directory with the original workspace write grant", async () => {
    state.holderSpawn.mockResolvedValue(fakeHolder({ stdout: '{"action":"deny","reason":"no"}' }).holder);
    const options = admitUnder(shellPlan("mxc"));
    const result = await runOneHookScript(userHook(["powershell.exe", "-File", "C:\\hooks\\check.ps1"]), PAYLOAD, options);
    expect(result).toMatchObject({ decision: "deny", reason: "no" });
    expect(state.holderSpawn.mock.calls[0]![0]).toMatchObject({ label: "hook:user", command: "powershell.exe", cwd: configDir,
      allowWrite: [projectDir], workspaceRoots: [projectDir], ownedReadRoots: [],
      egressOwner: { kind: "worker", role: "hook", pluginId: undefined } });
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });

  it("refuses a legacy .sh hook resolved to MSYS bash on a container shell plan before admission", async () => {
    const options = admitUnder(shellPlan("mxc"));
    const result = await runOneHookScript(userHook(["C:\\hooks\\pre.sh"]), PAYLOAD, options);
    expect(result.reason).toMatch(/bash-incompatible/u);
    expect(state.holderSpawn).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });

  it("refuses a container-admitted hook when the extension backend cannot start it", async () => {
    state.selected = false;
    const options = admitUnder(shellPlan("mxc"));
    const result = await runOneHookScript(userHook(["C:\\tools\\check.exe"]), PAYLOAD, options);
    expect(result.decision).toBe("deny");
    expect(state.holderSpawn).not.toHaveBeenCalled();
    expect(state.plainSpawn).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });
});

describe("macOS user hook under its admitted shell plan", () => {
  function darwinPlan(requestedSandbox: boolean, shellSubstrate?: "asrt" | "mxc"): HostShellExecutionPlan {
    return __issueHostShellExecutionPlanForTest(buildHostShellExecutionPlan({
      platform: "darwin", requestedSandbox, ...(shellSubstrate === undefined ? {} : { shellSubstrate }),
      activeCapability: { kind: "asrt", confidence: "verified", platform: "darwin", reason: "confined shell fixture",
        confines: { filesystem: true, process: true, network: true } },
    }));
  }
  const macHook = (command: [string, ...string[]]): RunnableHook => ({ ...userHook(command), hookPath: command[0] });

  beforeEach(() => {
    setProcessPlatform("darwin");
    state.shell = { cmd: "/bin/sh", shellArgs: (script: string) => ["-c", script], windowsFlavor: undefined as unknown as string };
  });
  afterEach(() => {
    state.shell = { cmd: "C:\\Program Files\\Git\\bin\\bash.exe", shellArgs: (script: string) => ["-c", script], windowsFlavor: "msys" };
  });

  it("is a holder of its own on a container plan, whatever the extension setting, and a POSIX shell script is not refused", async () => {
    state.selected = false;
    state.holderSpawn.mockResolvedValue(fakeHolder({ stdout: '{"action":"deny","reason":"mac"}' }).holder);
    const options = admitUnder(darwinPlan(true, "mxc"));
    expect(options.authorizeCommand).toBeTypeOf("function");
    const result = await runOneHookScript(macHook([join(configDir, "pre.sh")]), PAYLOAD, options);
    expect(result).toMatchObject({ decision: "deny", reason: "mac" });
    expect(state.holderSpawn).toHaveBeenCalledTimes(1);
    expect(state.holderSpawn.mock.calls[0]?.[0]).toMatchObject({ label: "hook:user", command: "/bin/sh", cwd: configDir,
      allowWrite: [projectDir], workspaceRoots: [projectDir], egressOwner: { kind: "worker", role: "hook", pluginId: undefined } });
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });

  it("denies, never falls back, when the macOS holder cannot start", async () => {
    state.holderSpawn.mockRejectedValue(new Error("holder start refused"));
    const result = await runOneHookScript(macHook(["/usr/bin/true"]), PAYLOAD, admitUnder(darwinPlan(true, "mxc")));
    expect(result).toMatchObject({ decision: "deny" });
    expect(result.reason).toMatch(/^sandbox unavailable.*holder start refused/u);
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });

  it.runIf(REAL_PLATFORM !== "win32")("runs plain, never as a holder, on a plan that confines nothing", async () => {
    const plan = darwinPlan(false);
    expect(plan).toMatchObject({ mode: "plain", sandboxed: false });
    const result = await runOneHookScript(macHook(["/usr/bin/true"]), PAYLOAD, admitUnder(plan));
    expect(result.decision).not.toBe("deny");
    expect(state.holderSpawn).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });

  it.runIf(REAL_PLATFORM !== "win32")("is never a holder when the sandbox is requested but nothing confines the hook", async () => {
    const plan = __issueHostShellExecutionPlanForTest(buildHostShellExecutionPlan({
      platform: "darwin", requestedSandbox: true,
      activeCapability: { kind: "asrt", confidence: "verified", platform: "darwin", reason: "partial wrap fixture",
        confines: { filesystem: false, process: false, network: false } },
    }));
    expect(plan.sandboxed).toBe(false);
    // The shell card's floor is the admission's: this runner only follows the plan it was admitted under.
    await runOneHookScript(macHook(["/usr/bin/true"]), PAYLOAD, admitUnder(plan));
    expect(state.holderSpawn).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });

  it("keeps today's route on the plan a real macOS hook is issued, which never names the container", async () => {
    const plan = darwinPlan(true, "asrt");
    expect(plan.identity).toBe("host-shell-execution-plan/v4:darwin:asrt");
    await runOneHookScript(macHook(["/usr/bin/true"]), PAYLOAD, admitUnder(plan));
    expect(state.holderSpawn).not.toHaveBeenCalled();
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });
});

// Linux with its holder route on: as on macOS, a user hook admitted under a container shell plan is a holder of its own,
// whatever the extension setting, and never falls back to the wrap.
describe("Linux user hook under its admitted shell plan", () => {
  function linuxPlan(shellSubstrate: "asrt" | "mxc"): HostShellExecutionPlan {
    return __issueHostShellExecutionPlanForTest(buildHostShellExecutionPlan({
      platform: "linux", requestedSandbox: true, shellSubstrate,
      activeCapability: { kind: "asrt", confidence: "verified", platform: "linux", reason: "confined shell fixture",
        confines: { filesystem: true, process: true, network: true } },
    }));
  }
  const linuxHook = (command: [string, ...string[]]): RunnableHook => ({ ...userHook(command), hookPath: command[0] });

  beforeEach(() => {
    setProcessPlatform("linux");
    state.shell = { cmd: "/bin/sh", shellArgs: (script: string) => ["-c", script], windowsFlavor: undefined as unknown as string };
  });
  afterEach(() => {
    state.shell = { cmd: "C:\\Program Files\\Git\\bin\\bash.exe", shellArgs: (script: string) => ["-c", script], windowsFlavor: "msys" };
  });

  it("is a holder of its own on a container plan with extension isolation off", async () => {
    state.selected = false;
    state.holderSpawn.mockResolvedValue(fakeHolder({ stdout: '{"action":"deny","reason":"linux"}' }).holder);
    const result = await runOneHookScript(linuxHook([join(configDir, "pre.sh")]), PAYLOAD, admitUnder(linuxPlan("mxc")));
    expect(result).toMatchObject({ decision: "deny", reason: "linux" });
    expect(state.holderSpawn).toHaveBeenCalledTimes(1);
    expect(state.holderSpawn.mock.calls[0]?.[0]).toMatchObject({ label: "hook:user", command: "/bin/sh", cwd: configDir,
      allowWrite: [projectDir], egressOwner: { kind: "worker", role: "hook", pluginId: undefined } });
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });

  it("denies, never falls back to the wrap, when the Linux holder cannot start", async () => {
    state.holderSpawn.mockRejectedValue(new Error("holder start refused"));
    const result = await runOneHookScript(linuxHook(["/usr/bin/true"]), PAYLOAD, admitUnder(linuxPlan("mxc")));
    expect(result).toMatchObject({ decision: "deny" });
    expect(result.reason).toMatch(/^sandbox unavailable.*holder start refused/u);
    expect(state.legacySpawn).not.toHaveBeenCalled();
  });
});
