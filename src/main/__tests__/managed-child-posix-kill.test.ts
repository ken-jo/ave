import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import {
  __resetManagedChildProcessesForTest, forceKillAndDrainManagedChildProcesses, forceKillManagedChildProcess,
  forceKillManagedChildProcesses, getManagedChildProcessCount, terminateManagedProcessGroup, trackManagedChildProcess,
} from "../managed-child-processes.js";

const probes = vi.hoisted(() => ({
  stat: vi.fn((_path: string) => ""),
  identity: vi.fn((_pid: string) => ""),
  lookup: vi.fn((): string | null => "/usr/bin/pgrep"),
  sync: vi.fn((_file: string, _args: string[]) => ({ status: 1, stdout: "" })),
  run: vi.fn((_command: string, _args: string[], _options: unknown, done: (error: Error | null, stdout: string) => void) => {
    queueMicrotask(() => done(null, ""));
  }),
}));
vi.mock("../../shared/host-program-path.js", async original => ({
  ...await original<typeof import("../../shared/host-program-path.js")>(), findHostProgram: probes.lookup,
}));
vi.mock("node:fs", async original => ({
  ...await original<typeof import("node:fs")>(), readFileSync: probes.stat,
}));
vi.mock("node:fs/promises", async original => ({
  ...await original<typeof import("node:fs/promises")>(), readFile: async (path: string) => probes.stat(path),
}));
vi.mock("node:child_process", async original => ({
  ...await original<typeof import("node:child_process")>(),
  spawnSync: (file: string, args: string[]) => file === "/bin/ps"
    ? { status: 0, stdout: probes.identity(args.at(-1) ?? "") }
    : probes.sync(file, args),
  execFile: (...args: Parameters<typeof probes.run>) => {
    if (args[0] !== "/bin/ps") return probes.run(...args);
    const output = probes.identity(args[1].at(-1) ?? "");
    queueMicrotask(() => args[3](null, output));
  },
}));

function processRow(pid: string, parent: number, second = "00"): string {
  return `  ${pid}  ${parent} Mon Dec 21 12:00:${second} 2026\n`;
}

function ownedChildren(parents: Record<string, number>): void {
  probes.identity.mockImplementation(pid => parents[pid] ? processRow(pid, parents[pid]) : "");
}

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
  probes.stat.mockReset();
  probes.identity.mockReset();
  probes.run.mockReset();
  probes.sync.mockReset();
  probes.lookup.mockReset();
  vi.clearAllMocks();
});

describe("POSIX process termination", () => {
  it("joins concurrent cancels, probes each pid once and kills descendants in reverse discovery order before the root", async () => {
    const signal = vi.mocked(process.kill);
    ownedChildren({ 4101: 4100, 4102: 4100, 4103: 4102 });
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
    const signal = vi.mocked(process.kill);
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

  it("synchronously kills known descendants after the root exits mid-walk, ignoring late results", async () => {
    ownedChildren({ 4251: 4250, 4252: 4250 });
    const child = track(4250);
    const pendingProbe = deferred<(error: Error | null, stdout: string) => void>();
    probes.run.mockImplementation((_file, args, _options, done) => {
      if (args[1] === "4250") done(null, "4251 4252");
      else pendingProbe.resolve(done);
    });
    const pending = forceKillManagedChildProcess(child, "cancel");
    const finish = await pendingProbe.promise;
    Object.assign(child, { exitCode: 0 });
    child.emit("exit", 0);
    forceKillManagedChildProcesses("emergency");
    const expected = [[4252, "SIGKILL"], [4251, "SIGKILL"]];
    expect(vi.mocked(process.kill).mock.calls).toEqual(expected);
    expect(child.kill).not.toHaveBeenCalled();
    expect(probes.sync).not.toHaveBeenCalled();
    finish(null, "4253");
    await pending;
    expect(vi.mocked(process.kill).mock.calls).toEqual(expected);
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it.each(["exited root", "live root", "ordinary cancel"])("only signals surviving owned descendants after PID reuse with %s", async mode => {
    const child = track(4270);
    ownedChildren({ 4271: 4270, 4272: 4270, 4273: 4270, 4274: 9999, 4275: 4273 });
    const pendingProbe = deferred<(error: Error | null, stdout: string) => void>();
    probes.run.mockImplementation((_file, args, _options, done) => {
      if (args[1] === "4270") done(null, "4271 4272 4273 4274");
      else if (args[1] === "4273") pendingProbe.resolve(done);
      else done(null, "");
    });
    const pending = forceKillManagedChildProcess(child, "cancel");
    const finish = await pendingProbe.promise;
    if (mode === "exited root") {
      Object.assign(child, { exitCode: 0 });
      child.emit("exit", 0);
    }
    // One survivor (possibly reparented), one unreadable start, and a replacement with its own child.
    probes.identity.mockImplementation(pid => {
      if (pid === "4271") return processRow(pid, mode === "exited root" ? 1 : 4270);
      if (pid === "4272") return "4272 4270";
      if (pid === "4273") return processRow(pid, 4270, "01");
      return processRow(pid, 4273);
    });
    probes.sync.mockImplementation((_file, args) => ({ status: 0, stdout: args[1] === "4273" ? "4275" : "" }));
    if (mode !== "ordinary cancel") forceKillManagedChildProcesses("emergency");
    finish(null, "4275");
    await pending;
    expect(process.kill).toHaveBeenCalledExactlyOnceWith(4271, "SIGKILL");
    expect(child.kill).toHaveBeenCalledTimes(mode === "exited root" ? 0 : 1);
    expect(getManagedChildProcessCount()).toBe(0);
  });

  it("retains a verified sibling when shutdown interrupts discovery and checks start ticks before signalling", async () => {
    setProcessPlatform("linux");
    const child = track(4280);
    const reading = deferred<void>();
    let reused = false;
    probes.stat.mockImplementation(path => {
      const pid = path.split("/")[2];
      if (pid === "4283") reading.resolve();
      const ticks = pid === "4282" && reused ? 101 : 100;
      return `${pid} (worker) S 4280 ${"0 ".repeat(17)}${ticks} 0`;
    });
    probes.run.mockImplementationOnce((_file, _args, _options, done) => done(null, "4281 4282 4283"));
    const pending = forceKillManagedChildProcess(child, "cancel");
    await reading.promise;
    reused = true;
    Object.assign(child, { exitCode: 0 });
    child.emit("exit", 0);
    forceKillManagedChildProcesses("emergency");
    await pending;
    expect(process.kill).toHaveBeenCalledExactlyOnceWith(4281, "SIGKILL");
    expect(child.kill).not.toHaveBeenCalled();
  });

  it.each(["cancel", "emergency"])("retries a missing helper on the same path for %s", async mode => {
    ownedChildren({ 4262: 4261 });
    probes.lookup.mockReturnValueOnce(null);
    const first = track(4260);
    await forceKillManagedChildProcess(first, "stop");
    expect(first.kill).toHaveBeenCalledOnce();
    const second = track(4261);
    if (mode === "cancel") {
      probes.run.mockImplementationOnce((_file, _args, _options, done) => done(null, "4262"));
      await forceKillManagedChildProcess(second, "stop");
    } else {
      probes.sync.mockReturnValueOnce({ status: 0, stdout: "4262" });
      forceKillManagedChildProcesses("emergency");
    }
    expect(process.kill).toHaveBeenCalledExactlyOnceWith(4262, "SIGKILL");
    expect(second.kill).toHaveBeenCalledOnce();
    await forceKillManagedChildProcess(track(4263), "stop");
    expect(probes.lookup).toHaveBeenCalledTimes(2);
  });

  it("signals only valid descendants in reverse order before the live root during emergency shutdown", async () => {
    ownedChildren({ 4311: 4300, 4312: 4300, 4313: 4312 });
    const child = track(4300);
    probes.run.mockImplementation((_file, _args, _options, done) => { queueMicrotask(() => done(null, "4301")); });
    const children: Record<string, string> = {
      "4300": `4311 4312 4311 0 1 -2 4e3 2147483648 ${process.pid}`, "4312": "4313 4300",
    };
    probes.sync.mockImplementation((_file, args) => ({ status: 0, stdout: children[args[1]] ?? "" }));
    const pending = forceKillManagedChildProcess(child, "cancel");
    expect(forceKillManagedChildProcesses("emergency")).toBe(1);
    const expected = [[4313, "SIGKILL"], [4312, "SIGKILL"], [4311, "SIGKILL"]];
    expect(vi.mocked(process.kill).mock.calls).toEqual(expected);
    expect(vi.mocked(process.kill).mock.invocationCallOrder.at(-1)).toBeLessThan(vi.mocked(child.kill).mock.invocationCallOrder[0]);
    expect(child.kill).toHaveBeenCalledOnce();
    await pending;
    expect(vi.mocked(process.kill).mock.calls).toEqual(expected);
    expect(child.kill).toHaveBeenCalledOnce();
    expect(probes.sync).toHaveBeenCalledTimes(4);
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

  it("returns group completion without walking descendants and preserves the exact escalation delay", async () => {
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
    expect(probes.run).not.toHaveBeenCalled();
    expect(probes.sync).not.toHaveBeenCalled();
  });
});
