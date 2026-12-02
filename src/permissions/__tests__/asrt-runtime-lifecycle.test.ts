import { EventEmitter } from "node:events";
import { posix } from "node:path";
import type { SandboxManager } from "@anthropic-ai/sandbox-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useVerifiedAveHomePrivacy as installVerifiedAveHomePrivacy } from "../../__tests__/support/ave-home-privacy.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { withSandboxManagerConfig } from "../../__tests__/support/linux-wrapper-programs.js";
import { installProgramsOnPath } from "../../__tests__/support/planted-program-posix.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { decideSandboxGate } from "../../boot/steps/sandbox-gate.js";
import {
  ASRT_LINUX_RUNTIME_PROBE_ERROR_CODE,
  buildSandboxConfig,
  checkAsrtDependencies,
  initializeAsrtSandbox,
  isAsrtSandboxActive,
  isLinuxSocketFilterActive,
  isPluginWorkerConfinementActive,
  isShellSandboxActive,
  releaseAsrtSandboxForExit,
  resetAsrtSandbox,
} from "../asrt-sandbox.js";
import { egressInvocationAbortSignal, liveEgressInvocationCount } from "../egress-invocations.js";
import {
  __resetSandboxRequestedAtBootForTest,
  isMcpServerWrapped,
  isPluginChildConfined,
  isPluginWorkerWrapped,
  markMcpServerWrapped,
  markPluginChildConfined,
  markPluginWorkerWrapped,
  setPluginWorkerConfinementRequestedAtBoot,
  setShellSandboxRequestedAtBoot,
} from "../sandbox-capability.js";
import { classifySandboxDependencyErrors } from "../sandbox-start-failure.js";

const boundary = vi.hoisted(() => ({
  initialize: vi.fn<typeof SandboxManager.initialize>(),
  reset: vi.fn<() => Promise<void>>(),
  openListener: vi.fn(),
  closeListener: vi.fn(),
  wrap: vi.fn(),
  cleanup: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock("@anthropic-ai/sandbox-runtime", () => ({
  SandboxManager: withSandboxManagerConfig({
    isSupportedPlatform: () => true,
    setParentProxyRouter: () => undefined,
    initialize: boundary.initialize,
    reset: boundary.reset,
    openInvocationListener: boundary.openListener,
    closeInvocationListener: boundary.closeListener,
    wrapWithSandboxArgv: boundary.wrap,
    cleanupAfterCommand: boundary.cleanup,
  }),
}));

vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  spawn: boundary.spawn,
}));

const HOST_PLATFORM = process.platform;
const WRAPPER_PROGRAMS = ["bwrap", "socat", "rg"];
const WRAPPED_PROBE =
  "/configured/bwrap --new-session --die-with-parent --unshare-pid --unshare-user --cap-drop ALL --ro-bind / / -- /bin/bash -c true";

installVerifiedAveHomePrivacy();

describe("shared sandbox runtime lifecycle", () => {
  let programs: ReturnType<typeof installProgramsOnPath>;
  let child: EventEmitter & { kill: ReturnType<typeof vi.fn> };
  let spawned: ReturnType<typeof deferred<void>>;
  let invocationsBefore: number;

  beforeEach(() => {
    programs = installProgramsOnPath(WRAPPER_PROGRAMS, "linux");
    setProcessPlatform("linux");
    vi.stubEnv("PATH", programs.dir);
    vi.stubEnv("CLAUDE_CODE_TMPDIR", process.env.CLAUDE_CODE_TMPDIR);
    vi.stubEnv("CLAUDE_TMPDIR", process.env.CLAUDE_TMPDIR);
    setShellSandboxRequestedAtBoot(true);
    setPluginWorkerConfinementRequestedAtBoot(true);
    invocationsBefore = liveEgressInvocationCount();
    child = Object.assign(new EventEmitter(), { kill: vi.fn(() => true) });
    spawned = deferred<void>();
    boundary.initialize.mockResolvedValue(undefined);
    boundary.reset.mockResolvedValue(undefined);
    boundary.openListener.mockResolvedValue({ socketPath: "/configured/proxy.sock" });
    boundary.wrap.mockResolvedValue({
      argv: ["/bin/bash", "-c", WRAPPED_PROBE],
      env: { PATH: "/untrusted/path" },
    });
    boundary.spawn.mockImplementation(() => {
      spawned.resolve();
      return child;
    });
  });

  afterEach(async () => {
    try {
      await releaseAsrtSandboxForExit();
    } finally {
      vi.useRealTimers();
      vi.resetAllMocks();
      vi.unstubAllEnvs();
      setProcessPlatform(HOST_PLATFORM);
      __resetSandboxRequestedAtBootForTest();
      await programs.restore();
    }
  });

  function expectInactive() {
    expect(isAsrtSandboxActive()).toBe(false);
    expect(isLinuxSocketFilterActive()).toBe(false);
    expect(isShellSandboxActive()).toBe(false);
    expect(isPluginWorkerConfinementActive()).toBe(false);
  }

  async function completeProbe() {
    spawned = deferred<void>();
    const startup = initializeAsrtSandbox({});
    void startup.catch(() => undefined);
    await Promise.race([spawned.promise, startup]);
    child.emit("close", 0, null);
    return startup;
  }

  it("ignores relative lookup entries and reports missing configured tools to the boot gate", async () => {
    const cwd = process.cwd();
    const searched = posix.join(programs.dir, "missing");
    vi.stubEnv("PATH", `:.:relative:${searched}`);
    try {
      process.chdir(programs.dir);
      const deps = await checkAsrtDependencies();
      expect(deps).toEqual({
        errors: [
          `ripgrep (rg) not found on PATH. Searched ${searched}`,
          `bubblewrap (bwrap) not installed on PATH. Searched ${searched}`,
          `socat not installed on PATH. Searched ${searched}`,
        ],
        warnings: [],
      });
      expect(classifySandboxDependencyErrors("linux", deps.errors)).toEqual([
        "missing-ripgrep", "missing-bwrap", "missing-socat",
      ]);
      const gate = { settingOn: true, depsOk: deps.errors.length === 0, platform: "linux" as const };
      expect(decideSandboxGate({ ...gate, explicitEnv: false }).action).toBe("degrade");
      expect(decideSandboxGate({ ...gate, explicitEnv: true }).action).toBe("abort");
      await expect(initializeAsrtSandbox({})).rejects.toThrow(deps.errors.join("\n"));
      expectInactive();
    } finally {
      process.chdir(cwd);
    }
  });

  it("keeps the preflight tool paths when the launcher PATH changes", async () => {
    const expected = {
      bwrapPath: programs.program("bwrap"),
      socatPath: programs.program("socat"),
      ripgrep: { command: programs.program("rg") },
    };
    vi.stubEnv("PATH", `:.:relative:${programs.dir}`);
    expect(buildSandboxConfig({})).toMatchObject(expected);
    const deps = await checkAsrtDependencies();
    expect(deps.errors).toEqual([]);
    expect(deps.linuxWrapperPrograms).toEqual(expected);

    vi.stubEnv("PATH", posix.join(programs.dir, "missing"));
    const startup = initializeAsrtSandbox({ linuxWrapperPrograms: deps.linuxWrapperPrograms });
    void startup.catch(() => undefined);
    await Promise.race([spawned.promise, startup]);
    expect(buildSandboxConfig({})).toMatchObject(expected);
    child.emit("close", 0, null);
    expect((await startup).isCurrent()).toBe(true);
    expect(boundary.initialize.mock.lastCall?.[0]).toMatchObject(expected);
  });

  it("omits Linux launcher programs from the macOS configuration", () => {
    setProcessPlatform("darwin");
    const config = buildSandboxConfig({});
    expect(config.bwrapPath).toBeUndefined();
    expect(config.socatPath).toBeUndefined();
    expect(config.ripgrep).toBeUndefined();
  });

  it("publishes readiness after the configured probe exits and revokes it while exit owns reset", async () => {
    const startup = initializeAsrtSandbox({});
    void startup.catch(() => undefined);
    await Promise.race([spawned.promise, startup]);
    expectInactive();
    const token = boundary.openListener.mock.calls[0]?.[0];
    expect(egressInvocationAbortSignal(token)?.aborted).toBe(false);
    expect(liveEgressInvocationCount()).toBe(invocationsBefore + 1);
    expect(boundary.wrap).toHaveBeenCalledExactlyOnceWith(
      "true", "/bin/bash", undefined, expect.any(AbortSignal), process.cwd(), { commandId: token, denyUnixSockets: true },
    );
    expect(boundary.spawn).toHaveBeenCalledExactlyOnceWith("/bin/bash", ["-c", WRAPPED_PROBE], expect.objectContaining({
      env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", SHLVL: "1" },
      shell: false,
    }));

    child.emit("close", 0, null);
    const initialized = await startup;
    expect(initialized.isCurrent()).toBe(true);
    expect(isShellSandboxActive()).toBe(true);
    expect(isLinuxSocketFilterActive()).toBe(true);
    expect(isPluginWorkerConfinementActive()).toBe(false);
    expect(boundary.closeListener).toHaveBeenCalledExactlyOnceWith(token);
    expect(boundary.cleanup).toHaveBeenCalledOnce();
    expect(liveEgressInvocationCount()).toBe(invocationsBefore);

    markMcpServerWrapped("server");
    markPluginWorkerWrapped("plugin", "worker");
    markPluginChildConfined("plugin");
    const resetEntered = deferred<void>();
    const finishReset = deferred<void>();
    boundary.reset.mockImplementationOnce(() => {
      resetEntered.resolve();
      return finishReset.promise;
    });
    const exit = releaseAsrtSandboxForExit();
    const sameReset = resetAsrtSandbox();
    try {
      await resetEntered.promise;
      expectInactive();
      expect(initialized.isCurrent()).toBe(false);
      await expect(initializeAsrtSandbox({})).rejects.toThrow("sandbox reset is pending");
    } finally {
      finishReset.resolve();
      await Promise.all([exit, sameReset]);
    }
    expect(isMcpServerWrapped("server")).toBe(false);
    expect(isPluginWorkerWrapped("plugin", "worker")).toBe(false);
    expect(isPluginChildConfined("plugin")).toBe(false);
    await releaseAsrtSandboxForExit();
    expect(boundary.reset).toHaveBeenCalledOnce();
  });

  it.each([
    { event: "nonzero exit", detail: "exited with status 1", finish: (child: EventEmitter) => child.emit("close", 1, null) },
    { event: "signal exit", detail: "terminated by SIGTERM", finish: (child: EventEmitter) => child.emit("close", null, "SIGTERM") },
    { event: "spawn error", detail: "could not be spawned", finish: (child: EventEmitter) =>
      child.emit("error", Object.assign(new Error("private spawn detail"), { code: "EPERM" })) },
    { event: "cleanup failure", detail: "cleanup failed", finish: (child: EventEmitter) => {
      boundary.cleanup.mockImplementationOnce(() => { throw new Error("private cleanup detail"); });
      child.emit("close", 0, null);
    } },
  ])("discards a failed probe after $event", async ({ detail, finish }) => {
    const startup = initializeAsrtSandbox({});
    const failure = expect(startup).rejects.toMatchObject({
      code: ASRT_LINUX_RUNTIME_PROBE_ERROR_CODE,
      message: expect.stringContaining(detail),
    });
    await Promise.race([spawned.promise, startup]);
    finish(child);
    await failure;
    expectInactive();
    expect(liveEgressInvocationCount()).toBe(invocationsBefore);
    expect(boundary.spawn).toHaveBeenCalledOnce();
    expect(boundary.cleanup).toHaveBeenCalledBefore(boundary.reset);
    expect((await completeProbe()).isCurrent()).toBe(true);
  });

  it("releases the invocation even when listener admission fails before wrapping", async () => {
    const cause = new Error("private listener detail");
    boundary.openListener.mockRejectedValueOnce(cause);
    await expect(initializeAsrtSandbox({})).rejects.toMatchObject({
      code: ASRT_LINUX_RUNTIME_PROBE_ERROR_CODE,
      message: "ASRT Linux runtime probe failed: configured ASRT wrapper could not be prepared",
      cause: expect.objectContaining({ cause }),
    });
    expectInactive();
    expect(liveEgressInvocationCount()).toBe(invocationsBefore);
    expect(boundary.spawn).not.toHaveBeenCalled();
    expect(boundary.reset).toHaveBeenCalledOnce();
  });

  it.each([
    { stage: "wrapper preparation", setup: () => boundary.wrap.mockRejectedValueOnce(new Error("private wrapper detail")),
      detail: "configured ASRT wrapper could not be prepared" },
    { stage: "missing executable", setup: () => {
      setProcessPlatform("darwin");
      boundary.wrap.mockResolvedValueOnce({ argv: [], env: {} });
    }, detail: "configured ASRT wrapper returned no executable" },
  ])("releases an opened invocation after $stage fails", async ({ setup, detail }) => {
    setup();
    await expect(initializeAsrtSandbox({})).rejects.toThrow(detail);
    expectInactive();
    expect(liveEgressInvocationCount()).toBe(invocationsBefore);
    expect(boundary.closeListener).toHaveBeenCalledExactlyOnceWith(boundary.openListener.mock.calls[0]?.[0]);
    expect(boundary.spawn).not.toHaveBeenCalled();
    expect(boundary.reset).toHaveBeenCalledOnce();
  });

  it("refuses readiness on Linux when there is no supported socket-filter helper", async () => {
    const arch = Object.getOwnPropertyDescriptor(process, "arch");
    if (arch === undefined) throw new Error("Missing process architecture descriptor");
    Object.defineProperty(process, "arch", { ...arch, value: "ia32" });
    try {
      await expect(initializeAsrtSandbox({})).rejects.toMatchObject({
        code: ASRT_LINUX_RUNTIME_PROBE_ERROR_CODE,
        message: expect.stringContaining("Unix socket filtering helper is unavailable"),
      });
      expectInactive();
      expect(liveEgressInvocationCount()).toBe(invocationsBefore);
      expect(boundary.spawn).not.toHaveBeenCalled();
      expect(boundary.reset).toHaveBeenCalledOnce();
    } finally {
      Object.defineProperty(process, "arch", arch);
    }
  });

  it.each(["child close", "grace expiry"])("defers probe cleanup until %s after timing out", async (completion) => {
    vi.useFakeTimers();
    const startup = initializeAsrtSandbox({});
    const failure = expect(startup).rejects.toMatchObject({
      code: ASRT_LINUX_RUNTIME_PROBE_ERROR_CODE,
      message: expect.stringContaining("timed out after 5000ms"),
    });
    await Promise.race([spawned.promise, startup]);
    const token = boundary.openListener.mock.calls[0]?.[0];
    await vi.advanceTimersByTimeAsync(5_000);
    expect(egressInvocationAbortSignal(token)?.aborted).toBe(true);
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(liveEgressInvocationCount()).toBe(invocationsBefore + 1);
    expect(boundary.cleanup).not.toHaveBeenCalled();
    expect(boundary.reset).not.toHaveBeenCalled();
    if (completion === "child close") {
      child.emit("close", null, "SIGKILL");
    } else {
      await vi.advanceTimersByTimeAsync(999);
      expect(liveEgressInvocationCount()).toBe(invocationsBefore + 1);
      await vi.advanceTimersByTimeAsync(1);
    }
    await failure;
    expectInactive();
    expect(liveEgressInvocationCount()).toBe(invocationsBefore);
    expect(boundary.spawn).toHaveBeenCalledOnce();
    expect(boundary.cleanup).toHaveBeenCalledBefore(boundary.reset);
  });

  it("rejects an already cancelled startup with its abort reason", async () => {
    const reason = new Error("startup cancelled");
    await expect(initializeAsrtSandbox({}, undefined, false, AbortSignal.abort(reason))).rejects.toBe(reason);
    expectInactive();
    expect(liveEgressInvocationCount()).toBe(invocationsBefore);
    expect(boundary.initialize).not.toHaveBeenCalled();
    await releaseAsrtSandboxForExit();
    expect(boundary.reset).not.toHaveBeenCalled();
  });

  it("releases partial startup resources immediately and discards a late completion", async () => {
    const entered = deferred<void>();
    const finish = deferred<void>();
    const resources = new Set<string>();
    const controller = new AbortController();
    boundary.initialize.mockImplementationOnce(async () => {
      resources.add("proxy");
      entered.resolve();
      await finish.promise;
      resources.add("bridge");
    });
    boundary.reset.mockImplementation(async () => { resources.clear(); });

    const startup = initializeAsrtSandbox({}, undefined, false, controller.signal);
    void startup.catch(() => undefined);
    try {
      await Promise.race([entered.promise, startup]);
      expect(resources).toEqual(new Set(["proxy"]));
      controller.abort();
      await releaseAsrtSandboxForExit();
      expect(resources.size).toBe(0);
      expectInactive();
      await expect(initializeAsrtSandbox({})).rejects.toThrow("already active or initializing");
    } finally {
      finish.resolve();
      await expect(startup).rejects.toBe(controller.signal.reason);
    }
    expect(resources.size).toBe(0);
    expect(boundary.reset).toHaveBeenCalledTimes(2);
    expectInactive();
    expect(liveEgressInvocationCount()).toBe(invocationsBefore);
  });

  it("keeps a cancelled in-flight probe inactive when its child eventually succeeds", async () => {
    const controller = new AbortController();
    const startup = initializeAsrtSandbox({}, undefined, false, controller.signal);
    void startup.catch(() => undefined);
    await Promise.race([spawned.promise, startup]);
    try {
      controller.abort();
      expectInactive();
      await expect(initializeAsrtSandbox({})).rejects.toThrow("already active or initializing");
    } finally {
      child.emit("close", 0, null);
      await expect(startup).rejects.toBe(controller.signal.reason);
    }
    expectInactive();
    expect(liveEgressInvocationCount()).toBe(invocationsBefore);
    expect(boundary.reset).toHaveBeenCalledOnce();
  });

  it("propagates a release failure with admission already revoked and allows reset to retry", async () => {
    const initialized = await completeProbe();
    const failure = new Error("runtime release failed");
    boundary.reset.mockRejectedValueOnce(failure);
    await expect(releaseAsrtSandboxForExit()).rejects.toBe(failure);
    expect(initialized.isCurrent()).toBe(false);
    expectInactive();
    await expect(resetAsrtSandbox()).resolves.toBeUndefined();
    expect((await completeProbe()).isCurrent()).toBe(true);
  });
});
