vi.mock("../../shared/windows-path-facts.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../shared/windows-configuration-handles.js", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));

import { EventEmitter } from "node:events";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

// Stub taskkill so fake fixture PIDs can never signal real processes; force deterministic child.kill fallback.
vi.mock("../../shared/sync-process.js", async () => (await import("../../__tests__/support/node-sync-process.js")).nodeSyncProcess());
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return {
    ...actual,
    spawn: vi.fn(() => {
      const runner = new EventEmitter();
      queueMicrotask(() => runner.emit("exit", 1, null));
      return runner;
    }),
    spawnSync: vi.fn(() => ({
      status: 1,
      signal: null,
      stdout: "",
      stderr: "",
      pid: 0,
      output: [],
    })),
  };
});
import {
  __resetManagedChildProcessesForTest,
  assertManagedChildProcessAdmissionOpen,
  assertProcessGroupReaperAvailable,
  forceKillAndDrainManagedChildProcesses,
  forceKillManagedChildProcesses,
  forceKillManagedChildProcess,
  getManagedChildProcessCount,
  sealManagedChildProcessAdmission,
  trackManagedChildProcess,
} from "../managed-child-processes.js";
import { PROCESS_GROUP_REAPER_RESPAWN_MIN_INTERVAL_MS } from "../process-group-reaper.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();

class FakeChildProcess extends EventEmitter {
  pid = MADE_UP_PID;
  exitCode: number | null = null;
  kill = vi.fn(() => true);
}

function makeChild(): ChildProcess & FakeChildProcess {
  return new FakeChildProcess() as ChildProcess & FakeChildProcess;
}

const originalPlatform = Object.getOwnPropertyDescriptor(process, "platform")!;

afterEach(() => {
  __resetManagedChildProcessesForTest();
  Object.defineProperty(process, "platform", originalPlatform);
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const itPosix = process.platform === "win32" ? it.skip : it;

describe("managed child process tracking", () => {
  it.each([false, true])("asks an owned supervisor to stop during shutdown, draining=%s", async (draining) => {
    Object.defineProperty(process, "platform", { value: "darwin" });
    const child = Object.assign(makeChild(), { pid: 4001 });
    const ordinary = Object.assign(makeChild(), { pid: 4002 });
    const cooperativeStop = vi.fn();
    trackManagedChildProcess(child, { cooperativeStop });
    trackManagedChildProcess(ordinary);
    if (draining) await forceKillAndDrainManagedChildProcesses("test", 1);
    else forceKillManagedChildProcesses("test");
    expect(cooperativeStop).toHaveBeenCalledOnce();
    expect(child.kill).not.toHaveBeenCalled();
    expect(ordinary.kill).toHaveBeenCalledWith("SIGKILL");
  });

  it("releases the registration on leader exit while the group number still responds", () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.spyOn(process, "kill").mockReturnValue(true);
    const stdin = new PassThrough();
    const reaper = Object.assign(new EventEmitter(), {
      pid: 4000, exitCode: null, signalCode: null, stdin, stdout: new PassThrough(), unref: vi.fn(),
    });
    vi.mocked(spawn).mockReturnValueOnce(reaper as unknown as ChildProcess);
    const child = Object.assign(makeChild(), { pid: 5001, spawnfile: "fixture", signalCode: null });
    trackManagedChildProcess(child, { killProcessGroup: true });
    child.emit("exit", 0, null);
    child.emit("close", 0, null);
    expect(stdin.read()?.toString()).toBe("+5001\n-5001\n");
    expect(getManagedChildProcessCount()).toBe(1);
  });

  it("stops protected plugins on each reaper loss and refuses their launch until the timer restores protection", async () => {
    Object.defineProperty(process, "platform", { value: "linux" });
    vi.useFakeTimers();
    const signal = vi.spyOn(process, "kill").mockReturnValue(true);
    const reapers = Array.from({ length: 3 }, (_, index) => Object.assign(new EventEmitter(), {
      pid: 4_000 + index, exitCode: null, signalCode: null, stdin: new PassThrough(), stdout: new PassThrough(), unref: vi.fn(),
    }));
    const launchReaper = vi.mocked(spawn);
    launchReaper.mockClear();
    for (const reaper of reapers) launchReaper.mockReturnValueOnce(reaper as unknown as ChildProcess);
    const [first, second] = reapers;
    if (!first || !second) throw new Error("Missing reaper fixtures");
    const track = (pid: number, requireProcessGroupReaper: boolean) => {
      const child = Object.assign(makeChild(), { pid, spawnfile: "fixture", signalCode: null });
      trackManagedChildProcess(child, { killProcessGroup: true, requireProcessGroupReaper });
    };

    track(5001, true);
    track(6001, false);
    first.emit("exit", 1, null);
    await Promise.resolve();
    expect(signal).toHaveBeenCalledWith(-5001, "SIGKILL");
    expect(launchReaper).toHaveBeenCalledTimes(2);
    assertProcessGroupReaperAvailable();
    track(5002, true);
    vi.advanceTimersByTime(100);
    second.emit("exit", 1, null);
    await Promise.resolve();
    expect(signal).toHaveBeenCalledWith(-5002, "SIGKILL");
    expect(signal).not.toHaveBeenCalledWith(-6001, "SIGKILL");
    expect(() => assertProcessGroupReaperAvailable()).toThrow(/reaper is unavailable/);
    expect(launchReaper).toHaveBeenCalledTimes(2);

    vi.advanceTimersByTime(PROCESS_GROUP_REAPER_RESPAWN_MIN_INTERVAL_MS - 100);
    expect(launchReaper).toHaveBeenCalledTimes(3);
    expect(() => assertProcessGroupReaperAvailable()).not.toThrow();
  });

  it.each([false, true])("never searches PATH for tree termination without a system root, asynchronous=%s", async asynchronous => {
    Object.defineProperty(process, "platform", { value: "win32" });
    for (const key of ["SystemRoot", "SYSTEMROOT", "windir", "WINDIR"]) vi.stubEnv(key, undefined);
    vi.mocked(spawn).mockClear();
    vi.mocked(spawnSync).mockClear();
    const child = makeChild();
    child.pid = 4321;
    trackManagedChildProcess(child, { label: "fixture" });
    try {
      if (asynchronous) await forceKillManagedChildProcess(child, "fixture");
      else expect(forceKillManagedChildProcesses("fixture")).toBe(0);
      expect(spawn).not.toHaveBeenCalled();
      expect(spawnSync).not.toHaveBeenCalled();
      if (asynchronous) expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      else expect(child.kill).not.toHaveBeenCalled();
    } finally { vi.unstubAllEnvs(); }
  });

  it("tracks and untracks a child process on exit", () => {
    const child = makeChild();

    trackManagedChildProcess(child, { label: "test-child" });
    expect(getManagedChildProcessCount()).toBe(1);

    child.exitCode = 0;
    child.emit("exit", 0, null);

    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("keeps a live spawned child tracked after a signal-delivery error", async () => {
    const child = makeChild();
    child.pid = 4321;
    trackManagedChildProcess(child, { label: "stubborn-mcp" });

    child.emit("error", new Error("signal delivery failed"));
    expect(getManagedChildProcessCount()).toBe(1);

    const drain = forceKillAndDrainManagedChildProcesses("clean-shutdown");
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith("SIGKILL"));
    child.exitCode = 137;
    child.emit("exit", 137, "SIGKILL");
    await expect(drain).resolves.toEqual({ killedCount: 1, unresolvedCount: 0 });
  });

  it("seals admission before a deferred producer can spawn", async () => {
    let releaseSetup: (() => void) | undefined;
    const setup = new Promise<void>((resolve) => { releaseSetup = resolve; });
    let spawnAttempted = false;
    const deferredProducer = (async () => {
      await setup;
      assertManagedChildProcessAdmissionOpen("tool:bash:os-sandbox");
      spawnAttempted = true;
    })();

    sealManagedChildProcessAdmission("before-quit");
    releaseSetup?.();
    await expect(deferredProducer).rejects.toThrow(/refusing to spawn.*after shutdown started/);
    expect(spawnAttempted).toBe(false);
  });

  it("force-kills a child registered after the admission seal and retains it until exit", async () => {
    const child = makeChild();
    child.pid = 5432;
    sealManagedChildProcessAdmission("before-quit");

    trackManagedChildProcess(child, { label: "late-unmigrated-producer" });
    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledWith("SIGKILL"));
    expect(getManagedChildProcessCount()).toBe(1);

    child.exitCode = 137;
    child.emit("exit", 137, "SIGKILL");
    expect(getManagedChildProcessCount()).toBe(0);
  });

  describe.each(["linux", "darwin"])("%s lifecycle semantics", (platform) => {
    it.each([undefined, "EPERM", "ESRCH"])("retains a late child until exit after kill result %s", (code) => {
      Object.defineProperty(process, "platform", { value: platform });
      const child = makeChild();
      child.pid = 5432;
      if (code) child.kill.mockImplementation(() => { throw Object.assign(new Error("kill failed"), { code }); });
      sealManagedChildProcessAdmission("before-quit");

      trackManagedChildProcess(child);

      expect(child.kill).toHaveBeenCalledWith("SIGKILL");
      expect(getManagedChildProcessCount()).toBe(1);
      child.exitCode = 137;
      child.emit("exit", 137, "SIGKILL");
      expect(getManagedChildProcessCount()).toBe(0);
    });

    it("retains a late group leader until exit after its group disappears", () => {
      Object.defineProperty(process, "platform", { value: platform });
      const child = makeChild();
      child.pid = 5432;
      let groupAlive = true;
      vi.spyOn(process, "kill").mockImplementation((_pid, signal) => {
        if (!groupAlive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
        if (signal === "SIGKILL") groupAlive = false;
        return true;
      });
      sealManagedChildProcessAdmission("before-quit");

      trackManagedChildProcess(child, { killProcessGroup: true });

      expect(groupAlive).toBe(false);
      expect(getManagedChildProcessCount()).toBe(1);
      child.exitCode = 137;
      child.emit("exit", 137, "SIGKILL");
      expect(getManagedChildProcessCount()).toBe(0);
    });

    it("drains in order and retains children until their lifecycle events", async () => {
      Object.defineProperty(process, "platform", { value: platform });
      const first = makeChild();
      const second = makeChild();
      const order: string[] = [];
      vi.spyOn(console, "warn").mockImplementation(() => { order.push("logged"); });
      first.kill.mockImplementation(() => {
        order.push("first");
        first.exitCode = 137;
        queueMicrotask(() => { order.push("microtask"); });
        return true;
      });
      second.kill.mockImplementation(() => {
        order.push("second");
        second.exitCode = 137;
        return true;
      });
      trackManagedChildProcess(first);
      trackManagedChildProcess(second);

      const drain = forceKillAndDrainManagedChildProcesses("shutdown");
      await vi.waitFor(() => { expect(second.kill).toHaveBeenCalledOnce(); });
      expect(order.filter(step => step === "first" || step === "second")).toEqual(["first", "second"]);
      expect(getManagedChildProcessCount()).toBe(2);
      first.emit("close", 137, "SIGKILL");
      second.emit("close", 137, "SIGKILL");
      await expect(drain).resolves.toEqual({ killedCount: 2, unresolvedCount: 0 });
      expect(getManagedChildProcessCount()).toBe(0);
    });
  });

  it("force kills tracked running child processes", () => {
    // Windows keeps a child until its exit is seen; that has its own file.
    Object.defineProperty(process, "platform", { value: "linux" });
    const child = makeChild();
    trackManagedChildProcess(child, { label: "test-child" });

    expect(forceKillManagedChildProcesses("test-timeout")).toBe(1);

    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("force kills and drains a child only after its definitive exit", async () => {
    const child = makeChild();
    trackManagedChildProcess(child, { label: "stubborn-mcp" });

    const drain = forceKillAndDrainManagedChildProcesses("clean-shutdown");
    await vi.waitFor(() => { expect(child.kill).toHaveBeenCalledWith("SIGKILL"); });
    expect(getManagedChildProcessCount()).toBe(1);

    child.exitCode = 137;
    child.emit("exit", 137, "SIGKILL");
    await expect(drain).resolves.toEqual({ killedCount: 1, unresolvedCount: 0 });
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("returns a bounded unresolved result when a child never exits", async () => {
    vi.useFakeTimers();
    try {
      const child = makeChild();
      trackManagedChildProcess(child, { label: "unkillable-mcp" });

      const drain = forceKillAndDrainManagedChildProcesses("clean-shutdown", 20);
      await vi.advanceTimersByTimeAsync(20);
      await expect(drain).resolves.toEqual({ killedCount: 1, unresolvedCount: 1 });
      expect(getManagedChildProcessCount()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("skips the kill call when the tracked child already exited (exitCode set)", () => {
    // Regression guard for the race between `before-quit` shutdown and a child that resolved on its own a microtask earlier. `isKillable` must short-circuit
    // so the SIGKILL is not sent to a dead pid (which

    // could otherwise race with PID reuse and signal an unrelated process on long-lived hosts).
    const child = makeChild();
    child.exitCode = 0;
    trackManagedChildProcess(child, { label: "test-already-dead" });

    expect(forceKillManagedChildProcesses("test-timeout")).toBe(0);
    expect(child.kill).not.toHaveBeenCalled();
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("force kills and untracks one specifically cancelled child", async () => {
    // Windows keeps a child until its exit is seen; that has its own file.
    Object.defineProperty(process, "platform", { value: "linux" });
    const child = makeChild();
    trackManagedChildProcess(child, { label: "device-code-login" });

    forceKillManagedChildProcess(child, "device-code-login-cancelled");

    await vi.waitFor(() => { expect(child.kill).toHaveBeenCalledWith("SIGKILL"); });
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("does not signal a specifically cancelled child that already exited", () => {
    const child = makeChild();
    child.exitCode = 0;
    trackManagedChildProcess(child, { label: "device-code-login" });

    forceKillManagedChildProcess(child, "device-code-login-cancelled");

    expect(child.kill).not.toHaveBeenCalled();
    expect(getManagedChildProcessCount()).toBe(0);
  });
  it.each([false, true])("never signals a signal-exited root with no owned group (tracked: %s)", (tracked) => {
    const child = makeChild();
    child.pid = 4321;
    Object.assign(child, { signalCode: "SIGTERM" });
    if (tracked) trackManagedChildProcess(child, { label: "signal-exited" });
    vi.mocked(spawnSync).mockClear();
    const signal = vi.spyOn(process, "kill");

    forceKillManagedChildProcess(child, "already-exited");

    expect(spawnSync).not.toHaveBeenCalled();
    expect(signal).not.toHaveBeenCalled();
    expect(child.kill).not.toHaveBeenCalled();
    expect(getManagedChildProcessCount()).toBe(0);
  });

  itPosix("stops emergency delivery when a detached leader exits", () => {
    const child = makeChild();
    child.pid = 1234;
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);
    trackManagedChildProcess(child, { label: "detached-hook", killProcessGroup: true });

    child.exitCode = 0;
    child.emit("exit", 0, null);

    expect(getManagedChildProcessCount()).toBe(1);
    expect(forceKillManagedChildProcesses("test-timeout")).toBe(0);
    expect(killSpy.mock.calls.every(([, kind]) => kind === 0)).toBe(true);
    expect(getManagedChildProcessCount()).toBe(0);
  });

  itPosix("warns once while observing a surviving group without signalling it", async () => {
    vi.useFakeTimers();
    const child = makeChild();
    child.pid = 1234;
    let groupAlive = true;
    const signal = vi.spyOn(process, "kill").mockImplementation((_pid, kind) => {
      if (!groupAlive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      if (kind === "SIGKILL") groupAlive = false;
      return true;
    });
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    trackManagedChildProcess(child, { label: "surviving-workers", killProcessGroup: true });
    child.exitCode = 0;
    child.emit("exit", 0, null);

    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.processGroupRetentionWarningMs * 2);
    expect(getManagedChildProcessCount()).toBe(1);
    expect(warning).toHaveBeenCalledOnce();
    expect(signal.mock.calls.every(([, kind]) => kind === 0)).toBe(true);

    await forceKillManagedChildProcess(child, "later-shell-timeout");
    expect(signal.mock.calls.every(([, kind]) => kind === 0)).toBe(true);
    groupAlive = false;
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.processGroupPollMs);
    expect(getManagedChildProcessCount()).toBe(0);
  });

  itPosix("retains an owned group after denied cancellation for a later retry", async () => {
    const child = makeChild();
    child.pid = 1234;
    let denied = true;
    let groupAlive = true;
    const signal = vi.spyOn(process, "kill").mockImplementation((_pid, kind) => {
      if (!groupAlive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      if (kind === "SIGKILL") {
        if (denied) throw Object.assign(new Error("denied"), { code: "EPERM" });
        groupAlive = false;
      }
      return true;
    });
    trackManagedChildProcess(child, { label: "temporarily-inaccessible-group", killProcessGroup: true });

    await forceKillManagedChildProcess(child, "first-cancellation");
    expect(getManagedChildProcessCount()).toBe(1);
    denied = false;
    await forceKillManagedChildProcess(child, "second-cancellation");
    expect(signal.mock.calls.filter(([, kind]) => kind === "SIGKILL")).toHaveLength(2);
    expect(getManagedChildProcessCount()).toBe(0);
  });

  itPosix("waits for group disappearance after signalling and never reuses a released handle", async () => {
    vi.useFakeTimers();
    const child = makeChild();
    child.pid = 1234;
    let groupAlive = true;
    const signal = vi.spyOn(process, "kill").mockImplementation(() => {
      if (!groupAlive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      return true;
    });
    trackManagedChildProcess(child, { label: "terminating-group", killProcessGroup: true });

    await forceKillManagedChildProcess(child, "cancellation");
    child.exitCode = 0;
    child.emit("exit", 0, null);
    expect(getManagedChildProcessCount()).toBe(1);
    groupAlive = false;
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.processGroupPollMs);
    expect(getManagedChildProcessCount()).toBe(0);

    groupAlive = true;
    signal.mockClear();
    forceKillManagedChildProcess(child, "already-released");
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.processGroupPollMs);
    expect(signal).not.toHaveBeenCalled();
  });

  itPosix("bounds shutdown drain while an inaccessible group remains owned", async () => {
    vi.useFakeTimers();
    const child = makeChild();
    child.pid = 1234;
    vi.spyOn(process, "kill").mockImplementation((_pid, kind) => {
      if (kind === "SIGKILL") throw Object.assign(new Error("denied"), { code: "EPERM" });
      return true;
    });
    trackManagedChildProcess(child, { label: "inaccessible-group", killProcessGroup: true });

    const drain = forceKillAndDrainManagedChildProcesses("bounded-shutdown", 20);
    await vi.advanceTimersByTimeAsync(20);
    await expect(drain).resolves.toEqual({ killedCount: 0, unresolvedCount: 1 });
    expect(getManagedChildProcessCount()).toBe(1);
  });

  itPosix("releases immediately when signalling observes group absence", async () => {
    const child = makeChild();
    child.pid = 1234;
    const signal = vi.spyOn(process, "kill").mockImplementation((_pid, kind) => {
      if (kind === "SIGKILL") throw Object.assign(new Error("gone"), { code: "ESRCH" });
      return true;
    });
    trackManagedChildProcess(child, { label: "disappearing-group", killProcessGroup: true });
    signal.mockClear();

    await forceKillManagedChildProcess(child, "cancellation-race");
    expect(getManagedChildProcessCount()).toBe(0);
    expect(signal.mock.calls).toEqual([[-1234, 0], [-1234, "SIGKILL"]]);
    signal.mockClear();
    child.exitCode = 0;
    forceKillManagedChildProcess(child, "released-group");
    expect(signal).not.toHaveBeenCalled();
  });
});
