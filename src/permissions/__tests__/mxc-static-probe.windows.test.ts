import { EventEmitter } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { HOST_CONTAINER_ABSENCE_PROBE } from "../../__tests__/support/mxc-probe-report.js";
import { configureHostResources } from "../../main/host-resources.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { detectHostMxcPrerequisites, MxcLauncherIntegrityError, probeHostMxcPowerShellStart } from "../mxc-windows.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", async importOriginal => ({
  ...await importOriginal<typeof import("node:child_process")>(), execFile: exec,
}));
vi.mock("../mxc-runtime-root.js", async importOriginal => ({
  ...await importOriginal<typeof import("../mxc-runtime-root.js")>(), requireMxcContainerStartRoot: () => "root",
}));

const probe = JSON.stringify({
  tier: "base-container", needsDaclAugmentation: false, warnings: [],
  probes: { ...HOST_CONTAINER_ABSENCE_PROBE.probes, baseContainerApiPresent: true },
});
const stall = TOOL_TIMEOUT_POLICY.mxcStaticProbeStallMs;
const resources = resolve("resources");

function hang(command: string) {
  const started = deferred<void>();
  const child = Object.assign(new EventEmitter(), {
    pid: MADE_UP_PID, stdout: new EventEmitter(), stderr: new EventEmitter(), kill: vi.fn(() => true),
    exitCode: null, signalCode: null as string | null,
  });
  let close!: (stdout?: string, stderr?: string, signal?: string | null) => void;
  let cwd = "";
  exec.mockImplementation((_file, args, _options, done) => {
    if (args[0] === command && !cwd) {
      cwd = JSON.parse(Buffer.from(args.at(-1), "base64").toString()).process.cwd;
      close = (stdout = "", stderr = "", signal = "SIGTERM") => {
        child.signalCode = signal;
        child.emit("exit", null, signal);
        done({ code: null, signal, killed: true }, stdout, stderr);
      };
      started.resolve();
      return child;
    }
    queueMicrotask(() => done(null, args[0] === "--probe" ? probe : "validation passed", ""));
    return child;
  });
  return { child, started: started.promise, close: (...args: Parameters<typeof close>) => close(...args), cwd: () => cwd };
}

describe.runIf(process.platform === "win32" && existsSync(join(resources, "mxc", process.arch, "wxc-exec.exe")))("static launcher deadlines", () => {
  beforeEach(() => {
    configureHostResources({ resourcePath: resources, isPackaged: false });
    exec.mockReset();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  });
  afterEach(() => { vi.useRealTimers(); });

  it("observes a real silent Windows child exit before repeating its query", async () => {
    vi.useRealTimers();
    const { execFile } = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    let closed = false;
    exec.mockImplementationOnce((_file, _args, options, done) => execFile(
      process.execPath, ["-e", "setTimeout(() => {}, 10000)"],
      { ...options, env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" } },
      (error, stdout, stderr) => { closed = true; done(error, stdout, stderr); },
    )).mockImplementation((_file, args, _options, done) => {
      expect(closed).toBe(true);
      queueMicrotask(() => done(null, args[0] === "--probe" ? probe : "validation passed", ""));
      return new EventEmitter();
    });
    expect(await detectHostMxcPrerequisites()).toMatchObject({ state: "available" });
    expect(exec.mock.calls.map(([, args]) => args[0])).toEqual(["--probe", "--probe", "--dry-run"]);
  });

  it.each(["--probe", "--dry-run"])("waits for %s to close and repeats only the same query within its budget", async command => {
    const waiting = hang(command);
    const answer = detectHostMxcPrerequisites();
    await waiting.started;
    vi.advanceTimersByTime(stall - 1);
    expect(waiting.child.kill).not.toHaveBeenCalled();
    vi.advanceTimersByTime(51);
    expect(waiting.child.kill).toHaveBeenCalledOnce();
    const calls = () => exec.mock.calls.filter(([, args]) => args[0] === command);
    expect(calls()).toHaveLength(1);
    waiting.close();
    expect(await answer).toMatchObject({ state: "available" });
    expect(calls()).toHaveLength(2);
    const [first, second] = calls();
    expect(second?.slice(0, 2)).toEqual(first?.slice(0, 2));
    expect(second?.[2]).toEqual({ ...first?.[2], timeout: 20_000 - stall - 50 });
    expect(existsSync(waiting.cwd())).toBe(false);
  });

  it.each(["stdout", "stderr"] as const)("leaves a query with %s on its original deadline", async stream => {
    const waiting = hang("--probe");
    const answer = detectHostMxcPrerequisites();
    await waiting.started;
    waiting.child[stream].emit("data", "partial");
    vi.advanceTimersByTime(stall);
    expect(waiting.child.kill).not.toHaveBeenCalled();
    waiting.close();
    expect(await answer).toMatchObject({ state: "unavailable" });
    expect(exec).toHaveBeenCalledOnce();
  });

  it.each(["late output", "unconfirmed exit", "expired budget", "failed stop"])("does not restart after %s", async reason => {
    const waiting = hang("--probe");
    const answer = detectHostMxcPrerequisites();
    await waiting.started;
    if (reason === "failed stop") waiting.child.kill.mockReturnValue(false);
    vi.advanceTimersByTime(reason === "expired budget" ? 20_000 : stall);
    waiting.close("", reason === "late output" ? "refused" : "", reason === "unconfirmed exit" ? null : "SIGTERM");
    expect(await answer).toMatchObject({ state: "unavailable" });
    expect(exec).toHaveBeenCalledOnce();
  });

  it("does not restart a second stalled attempt", async () => {
    const waiting = hang("--probe");
    const answer = detectHostMxcPrerequisites();
    await waiting.started;
    vi.advanceTimersByTime(stall);
    const retry = hang("--probe");
    waiting.close();
    await retry.started;
    vi.advanceTimersByTime(stall);
    expect(retry.child.kill).not.toHaveBeenCalled();
    retry.close();
    expect(await answer).toMatchObject({ state: "unavailable" });
    expect(exec).toHaveBeenCalledTimes(2);
  });

  it.each(["", "Configuration parse error: refused"])("keeps an explicit failure without retry (%s)", async stderr => {
    exec.mockImplementation((_file, _args, _options, done) => {
      const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter() });
      queueMicrotask(() => done({ code: 1 }, "", stderr));
      return child;
    });
    expect(await detectHostMxcPrerequisites()).toMatchObject({ state: "unavailable" });
    expect(exec).toHaveBeenCalledOnce();
  });

  it("rejects a launcher replacement before retrying", async () => {
    const waiting = hang("--probe");
    const answer = detectHostMxcPrerequisites();
    await waiting.started;
    vi.advanceTimersByTime(stall);
    configureHostResources({ resourcePath: join(resources, "different"), isPackaged: false });
    waiting.close();
    await expect(answer).rejects.toThrow(MxcLauncherIntegrityError);
    expect(exec).toHaveBeenCalledOnce();
  });

  it("refuses a changed probe directory before repeating the query", async () => {
    const waiting = hang("--probe");
    const answer = detectHostMxcPrerequisites();
    await waiting.started;
    vi.advanceTimersByTime(stall);
    writeFileSync(join(waiting.cwd(), "changed"), "changed");
    waiting.close();
    await expect(answer).rejects.toThrow(MxcLauncherIntegrityError);
    expect(exec).toHaveBeenCalledOnce();
  });

  it("leaves an actual container start on its full deadline", async () => {
    const waiting = hang("--config-base64");
    const answer = probeHostMxcPowerShellStart(undefined, "availability");
    await waiting.started;
    vi.advanceTimersByTime(20_000);
    expect(waiting.child.kill).not.toHaveBeenCalled();
    waiting.close();
    expect(await answer).toMatchObject({ state: "unavailable" });
    expect(exec).toHaveBeenCalledOnce();
  });
});
