import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import {
  __resetManagedChildProcessesForTest, forceKillAndDrainManagedChildProcesses, forceKillManagedChildProcess,
  forceKillManagedChildProcesses, getManagedChildProcessCount, terminateManagedProcessGroup, trackManagedChildProcess,
} from "../managed-child-processes.js";

const probes = vi.hoisted(() => ({
  lookup: vi.fn(() => "/usr/bin/pgrep"),
  sync: vi.fn(() => ({ status: 1, stdout: "" })),
  run: vi.fn((_command: string, _args: string[], _options: unknown, done: (error: Error | null, stdout: string) => void) => {
    queueMicrotask(() => done(null, ""));
  }),
}));
vi.mock("../../shared/host-program-path.js", async original => ({
  ...await original<typeof import("../../shared/host-program-path.js")>(), findHostProgram: probes.lookup,
}));
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(), spawnSync: probes.sync, execFile: probes.run,
}));

function track(pid: number, group = false) {
  const child = Object.assign(new EventEmitter(), { pid, exitCode: null, signalCode: null, kill: vi.fn(() => true) });
  trackManagedChildProcess(child as unknown as ChildProcess, { killProcessGroup: group });
  return child as unknown as ChildProcess;
}

afterEach(() => {
  __resetManagedChildProcessesForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
  probes.run.mockReset();
  vi.clearAllMocks();
});

describe.skipIf(process.platform === "win32")("POSIX process termination", () => {
  it("joins concurrent cancels, probes each pid once and kills descendants in reverse discovery order before the root", async () => {
    const signal = vi.spyOn(process, "kill").mockReturnValue(true);
    const child = track(4100);
    const order: number[] = [];
    signal.mockImplementation(pid => { order.push(pid); return true; });
    vi.mocked(child.kill).mockImplementation(() => { order.push(4100); return true; });
    const children: Record<string, string> = { "4100": "4101 4102 4101", "4102": "4103", "4103": "4100 0 -1" };
    probes.run.mockImplementation((_file, args, _options, done) => {
      queueMicrotask(() => done(null, children[args[1]] ?? ""));
    });
    const first = forceKillManagedChildProcess(child, "stop");
    const second = forceKillManagedChildProcess(child, "repeat");
    expect(order).toEqual([]);
    await Promise.all([first, second]);
    expect(probes.sync).not.toHaveBeenCalled();
    expect(probes.lookup).toHaveBeenCalledExactlyOnceWith("pgrep");
    expect(probes.run.mock.calls.map(([, args]) => args)).toEqual(["4100", "4102", "4103", "4101"].map(pid => ["-P", pid]));
    expect(probes.run.mock.calls[0]?.[2]).toMatchObject({ timeout: TOOL_TIMEOUT_POLICY.processTreeKillMs });
    expect(order).toEqual([4103, 4102, 4101, 4100]);
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("honors an exit while probing and drains the next child in order even on probe failure", async () => {
    const first = track(4200);
    const second = track(4201);
    probes.run.mockImplementation((_file, _args, _options, done) => {
      queueMicrotask(() => done(new Error("probe failed"), "9999"));
    });
    const signal = vi.spyOn(process, "kill").mockReturnValue(true);
    vi.mocked(second.kill).mockImplementation(() => { second.emit("exit", 137); return true; });
    const drain = forceKillAndDrainManagedChildProcesses("stop", 20);
    expect(second.kill).not.toHaveBeenCalled();
    Object.assign(first, { exitCode: 0 });
    first.emit("exit", 0);
    await expect(drain).resolves.toEqual({ killedCount: 2, unresolvedCount: 0 });
    expect(first.kill).not.toHaveBeenCalled();
    expect(second.kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
    expect(signal).not.toHaveBeenCalled();
  });

  it("keeps emergency shutdown synchronous even with a pending cancel", async () => {
    const child = track(4300);
    probes.run.mockImplementation((_file, _args, _options, done) => { queueMicrotask(() => done(null, "4301")); });
    const signal = vi.spyOn(process, "kill").mockReturnValue(true);
    const pending = forceKillManagedChildProcess(child, "cancel");
    expect(forceKillManagedChildProcesses("emergency")).toBe(1);
    expect(child.kill).toHaveBeenCalledOnce();
    await pending;
    expect(signal).not.toHaveBeenCalled();
    expect(child.kill).toHaveBeenCalledOnce();
    expect(probes.sync).toHaveBeenCalledOnce();
  });

  it("does not dispatch a queued group signal after the handle was released", async () => {
    const signal = vi.spyOn(process, "kill").mockReturnValue(true);
    const child = track(4302, true);
    const pending = forceKillManagedChildProcess(child, "stop");
    signal.mockImplementation(() => { throw Object.assign(new Error("gone"), { code: "ESRCH" }); });
    child.emit("exit", 0);
    signal.mockReturnValue(true);
    await pending;
    expect(signal).not.toHaveBeenCalledWith(-4302, "SIGKILL");
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("returns group completion without walking descendants and preserves the exact escalation delay", async () => {
    vi.useFakeTimers();
    const signal = vi.spyOn(process, "kill").mockReturnValue(true);
    const child = track(4400, true);
    terminateManagedProcessGroup(child, 75);
    await vi.advanceTimersByTimeAsync(74);
    expect(signal.mock.calls).toEqual([[-4400, "SIGTERM"]]);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal.mock.calls.filter(([, kind]) => kind !== 0)).toEqual([[-4400, "SIGTERM"], [-4400, "SIGKILL"]]);
    const pending = forceKillManagedChildProcess(child, "retry");
    expect(pending).toBeInstanceOf(Promise);
    await pending;
    expect(probes.run).not.toHaveBeenCalled();
    expect(probes.sync).not.toHaveBeenCalled();
  });
});
