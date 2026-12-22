import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import {
  __resetManagedChildProcessesForTest, forceKillAndDrainManagedChildProcesses, forceKillManagedChildProcess,
  forceKillManagedChildProcesses, getManagedChildProcessCount, spawnManaged, terminateManagedProcessGroup, trackManagedChildProcess,
} from "../managed-child-processes.js";

vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), spawn: vi.fn(),
}));

function track(pid: number, group = false) {
  const child = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, kill: vi.fn(() => true) });
  trackManagedChildProcess(child as unknown as ChildProcess, { killProcessGroup: group });
  return child as unknown as ChildProcess;
}

const host = process.platform;
beforeEach(() => {
  setProcessPlatform("darwin");
  vi.spyOn(process, "kill").mockReturnValue(true);
});

afterEach(() => {
  __resetManagedChildProcessesForTest();
  setProcessPlatform(host);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("POSIX process termination", () => {
  it.each(["darwin", "linux"] as const)("keeps signals scoped to the launch group across worker PID reuse on %s", async platform => {
    setProcessPlatform(platform);
    for (const mode of ["cancel", "emergency"]) {
      const child = Object.assign(new EventEmitter(), { pid: 4500, exitCode: null, signalCode: null, kill: vi.fn() });
      vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
      const running = spawnManaged("/bin/sh", [], { stdio: "ignore" });
      expect(spawn).toHaveBeenLastCalledWith("/bin/sh", [], expect.objectContaining({ detached: true }));
      const deliveries: number[] = [];
      let workerGroup = 4500;
      vi.mocked(process.kill).mockImplementation((target, signal) => {
        if (signal === 0) {
          // The old worker exits after the group check. Its PID now belongs to another session.
          workerGroup = 9900;
        } else {
          if (target === -4500) deliveries.push(4500);
          if (target === -workerGroup || target === 4501) deliveries.push(4501);
        }
        return true;
      });
      if (mode === "cancel") await forceKillManagedChildProcess(running, "cancel");
      else forceKillManagedChildProcesses("emergency");
      expect(deliveries).toEqual([4500]);
      expect(child.kill).not.toHaveBeenCalled();
      __resetManagedChildProcessesForTest();
    }
  });

  it.each(["queued kill", "emergency", "graceful", "drain", "escalation"])("leaves a replacement group alone at %s", async mode => {
    vi.useFakeTimers();
    const child = track(4510, true);
    const signal = vi.mocked(process.kill);
    const queued = mode === "queued kill" ? forceKillManagedChildProcess(child, "cancel") : undefined;
    if (mode === "escalation") {
      terminateManagedProcessGroup(child, 75);
      expect(signal).toHaveBeenCalledWith(-4510, "SIGTERM");
    }
    // The last member and leader exit between observations. Even a successful probe now sees a different group.
    signal.mockClear();
    Object.assign(child, { exitCode: 0 });
    child.emit("exit", 0, null);
    if (mode === "emergency") expect(forceKillManagedChildProcesses("shutdown")).toBe(0);
    if (mode === "graceful") terminateManagedProcessGroup(child, 75);
    if (mode === "drain") {
      const drain = forceKillAndDrainManagedChildProcesses("shutdown", 20);
      await vi.advanceTimersByTimeAsync(20);
      await expect(drain).resolves.toEqual({ killedCount: 0, unresolvedCount: 1 });
    }
    await queued;
    await vi.advanceTimersByTimeAsync(75);
    expect(signal.mock.calls.filter(([, kind]) => kind !== 0)).toEqual([]);
    expect(child.kill).not.toHaveBeenCalled();
  });

  it("checks the leader's signal status again at dispatch before the exit listener runs", async () => {
    const child = track(4511, true);
    const pending = forceKillManagedChildProcess(child, "stop");
    Object.assign(child, { signalCode: "SIGTERM" });
    await pending;
    expect(vi.mocked(process.kill).mock.calls.every(([, kind]) => kind === 0)).toBe(true);
  });

  it.each(["cancel", "emergency"])("uses only the direct child handle without an owned group during %s", async mode => {
    const child = track(4270);
    const pending = forceKillManagedChildProcess(child, "cancel");
    if (mode === "emergency") forceKillManagedChildProcesses("emergency");
    else await forceKillManagedChildProcess(child, "repeat");
    await pending;
    expect(child.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(process.kill).not.toHaveBeenCalled();
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("drains in order and honors a direct child exit before dispatch", async () => {
    const first = track(4200);
    const second = track(4201);
    vi.mocked(second.kill).mockImplementation(() => { second.emit("exit", 137); return true; });
    const drain = forceKillAndDrainManagedChildProcesses("stop", 20);
    expect(second.kill).not.toHaveBeenCalled();
    Object.assign(first, { exitCode: 0 });
    first.emit("exit", 0);
    await expect(drain).resolves.toEqual({ killedCount: 2, unresolvedCount: 0 });
    expect(first.kill).not.toHaveBeenCalled();
    expect(second.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
  });

  it("retires a missing group before its leader exit event even if the ID is reused at dispatch", async () => {
    const child = track(4301, true);
    const signal = vi.mocked(process.kill);
    signal.mockImplementationOnce(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    await forceKillManagedChildProcess(child, "cancel");
    expect(signal.mock.calls).toEqual([[-4301, 0]]);
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("retires a queued cancellation when the drain observes group disappearance", async () => {
    const child = track(4303, true);
    const signal = vi.mocked(process.kill);
    const pending = forceKillManagedChildProcess(child, "cancel");
    signal.mockImplementationOnce(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    const drain = forceKillAndDrainManagedChildProcesses("drain", 20);
    await pending;
    expect(await drain).toEqual({ killedCount: 0, unresolvedCount: 0 });
    expect(signal.mock.calls).toEqual([[-4303, 0], [-4303, 0]]);
  });

  it("does not dispatch a queued group signal after the handle was released", async () => {
    const signal = vi.mocked(process.kill);
    const child = track(4302, true);
    const pending = forceKillManagedChildProcess(child, "stop");
    signal.mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    child.emit("exit", 0);
    signal.mockReturnValue(true);
    await pending;
    expect(signal).not.toHaveBeenCalledWith(-4302, "SIGKILL");
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("returns group completion and preserves the exact escalation delay", async () => {
    vi.useFakeTimers();
    const signal = vi.mocked(process.kill);
    const child = track(4400, true);
    terminateManagedProcessGroup(child, 75);
    await vi.advanceTimersByTimeAsync(74);
    expect(signal.mock.calls).toEqual([[-4400, "SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.mock.calls.filter(([, kind]) => kind !== 0)).toEqual([[-4400, "SIGTERM"], [-4400, "SIGKILL"]]);
    const pending = forceKillManagedChildProcess(child, "retry");
    expect(pending).toBeInstanceOf(Promise);
    await pending;
    expect(signal.mock.calls.filter(([, kind]) => kind === "SIGKILL")).toHaveLength(2);
  });
});
