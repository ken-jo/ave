import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, getEventListeners } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { __resetManagedChildProcessesForTest, forceKillAndDrainManagedChildProcesses, getManagedChildProcessCount } from "../../main/managed-child-processes.js";
import { HostExitAbortError } from "../../shared/host-exit-abort.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { TOOL_RESULT_WIRE_PREVIEW_CHARS } from "../../shared/bounded-tool-output.js";
import type { ToolOutputArtifactInfo } from "../../shared/tool-output-artifact.js";
import type { ToolExecutionContext } from "../base.js";
import { backgroundShellManager as manager, createBashKillTool, createBashOutputTool, endShellSession, listShellTasks, MAX_OUTPUT_CHARS } from "../shell-tools.js";
import { t } from "../../i18n/index.js";
import type { WindowsHoldVerdict } from "../../shared/windows-path-facts.js";

function register(killProcessGroup = false) {
  const child = new EventEmitter() as ChildProcess;
  const stdout = new EventEmitter();
  const stderr = new EventEmitter();
  const kill = vi.fn(() => true);
  Object.assign(child, { stdout, stderr, kill, exitCode: null, ...(killProcessGroup ? { pid: 4321 } : {}) });
  const shellId = manager.register({ child, sessionId: "owner", command: "work", startedAt: "t", killProcessGroup });
  return { child, stdout, stderr, kill, shellId };
}
function read(shellId: string, waitMs?: unknown, signal?: AbortSignal, sessionId = "owner", waitFor?: unknown) {
  const ctx = { metadata: { sessionId }, abortSignal: signal } as ToolExecutionContext;
  return createBashOutputTool().execute({ shellId, ...(waitMs === undefined ? {} : { waitMs }), ...(waitFor === undefined ? {} : { waitFor }) }, ctx);
}

beforeEach(() => { vi.useFakeTimers(); manager._resetForTest(); __resetManagedChildProcessesForTest(); });
afterEach(() => { manager._resetForTest(); __resetManagedChildProcessesForTest(); vi.useRealTimers(); vi.restoreAllMocks(); });

describe("held background shell cleanup", () => {
  function registerHeld(sessionId: string, ownerSignal?: AbortSignal) {
    const child = new EventEmitter() as ChildProcess;
    let settle!: (pin: WindowsHoldVerdict) => void;
    const verdict = new Promise<WindowsHoldVerdict>((resolve) => { settle = resolve; });
    const stop = vi.fn(() => {
      setTimeout(() => settle({ kind: "unconfirmed" }), TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
      return verdict;
    });
    manager.register({ child, sessionId, ownerSignal, command: "work", startedAt: "t", held: { stop, verdict } });
    return { stop, verdict, settle };
  }

  it("stops only live launchers from the lost generation and keeps their verdict pending", async () => {
    const old = new AbortController();
    const replacement = new AbortController();
    const first = registerHeld("owner", old.signal);
    const finished = registerHeld("owner", old.signal);
    finished.settle({ kind: "ok", stopped: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(getEventListeners(old.signal, "abort")).toHaveLength(1);
    const next = registerHeld("owner", replacement.signal);
    const unrelated = registerHeld("other");
    old.abort();
    const late = registerHeld("owner", old.signal);
    expect(getEventListeners(old.signal, "abort")).toHaveLength(0);
    expect(first.stop).toHaveBeenCalledOnce();
    expect(late.stop).toHaveBeenCalledOnce();
    expect(finished.stop).not.toHaveBeenCalled();
    expect(next.stop).not.toHaveBeenCalled();
    expect(unrelated.stop).not.toHaveBeenCalled();
    expect(manager.list("owner").filter(item => item.status === "running")).toHaveLength(3);
    first.settle({ kind: "ok", stopped: true });
    late.settle({ kind: "ok", stopped: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.list("owner").filter(item => item.status === "running")).toHaveLength(1);
    replacement.abort(new HostExitAbortError());
    expect(next.stop).not.toHaveBeenCalled(); // The host owns shutdown and its deadline.
    next.settle({ kind: "ok", stopped: false });
    unrelated.settle({ kind: "ok", stopped: false });
    await vi.advanceTimersByTimeAsync(0);
  });

  it("retains an isolated task until owner loss is confirmed by the backend", async () => {
    const owner = new AbortController();
    const stop = vi.fn();
    let ended!: () => void;
    const id = manager.registerContained({
      sessionId: "owner", ownerSignal: owner.signal, command: "work", cwd: process.cwd(), startedAt: "t",
      initialOutput: "", outputStart: 0, stop,
      completion: new Promise(resolve => { ended = () => resolve({ status: "killed", exitCode: null, cleanupUnverified: false }); }),
    });
    owner.abort();
    expect(stop).toHaveBeenCalledOnce();
    expect(manager.list("owner")[0]).toMatchObject({ shellId: id, status: "running" });
    ended();
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.list("owner")[0]).toMatchObject({ shellId: id, status: "killed", endedBy: "backend-lost" });
  });

  it("requests cleanup of an unconfirmed supervisor on owner loss without restarting it", async () => {
    const owner = new AbortController();
    const stop = vi.fn();
    const retryStop = vi.fn(async () => true);
    manager.registerContained({
      sessionId: "owner", ownerSignal: owner.signal, command: "work", cwd: process.cwd(), startedAt: "t",
      initialOutput: "", outputStart: 0, stop, retryStop,
      completion: Promise.resolve({ status: "failed", exitCode: null, cleanupUnverified: true }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.list("owner")[0]?.canStop).toBe(true);
    owner.abort();
    await vi.advanceTimersByTimeAsync(0);
    expect(stop).not.toHaveBeenCalled();
    expect(retryStop).toHaveBeenCalledOnce();
    expect(manager.list("owner")[0]?.canStop).toBe(false);
  });

  it("reports an unresponsive launcher by the session end deadline", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const first = registerHeld("owner");
    const second = registerHeld("owner");
    const unrelated = registerHeld("other");
    const ended = vi.fn();
    const cleanup = endShellSession("owner").then(ended);
    expect(first.stop).toHaveBeenCalledOnce();
    expect(second.stop).toHaveBeenCalledOnce();
    expect(unrelated.stop).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsHoldStopMs - 1);
    expect(ended).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await cleanup;
    expect(warn.mock.calls.filter(([message]) => String(message).includes("cwd-pin-unconfirmed"))).toHaveLength(2);
    manager.disposeSession("other");
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
  });

  it("stops held launchers across sessions before resetting the executor fixture", async () => {
    const first = registerHeld("owner");
    const second = registerHeld("other");
    manager._resetForTest();
    expect(first.stop).toHaveBeenCalledOnce();
    expect(second.stop).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.windowsHoldStopMs);
    await expect(first.verdict).resolves.toEqual({ kind: "unconfirmed" });
    await expect(second.verdict).resolves.toEqual({ kind: "unconfirmed" });
  });
});

describe("background output bounded waiting", () => {
  it.each([undefined, 0])("keeps %s wait immediate", async (waitMs) => {
    const { shellId } = register();
    expect(JSON.parse((await read(shellId, waitMs)).output).status).toBe("running");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("returns unread output immediately and advances the cursor once", async () => {
    const f = register(); f.stdout.emit("data", Buffer.from("first"));
    expect(JSON.parse((await read(f.shellId, 1000)).output).output).toBe("first");
    expect(manager.read("owner", f.shellId)?.output).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["stdout", "stderr"] as const)("wakes on %s and removes abort subscription", async (stream) => {
    const f = register(); const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const pending = read(f.shellId, 1000, controller.signal);
    f[stream].emit("data", Buffer.from("new"));
    expect(JSON.parse((await pending).output).output).toBe("new");
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0); expect(f.kill).not.toHaveBeenCalled();
  });
  it("times out without stopping a running process", async () => {
    const f = register(); const pending = read(f.shellId, 1000);
    await vi.advanceTimersByTimeAsync(999); expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.parse((await pending).output).status).toBe("running");
    expect(f.kill).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
  it.each([false, true])("cancels a read (already aborted: %s) without consuming output or killing", async (early) => {
    const f = register(); const controller = new AbortController();
    if (early) controller.abort();
    const pending = read(f.shellId, 1000, controller.signal);
    controller.abort(); f.stdout.emit("data", Buffer.from("retained"));
    expect((await pending).metadata?.aborted).toBe(true);
    expect(manager.read("owner", f.shellId)?.output).toBe("retained");
    expect(f.kill).not.toHaveBeenCalled(); expect(vi.getTimerCount()).toBe(0);
  });
  it("preserves output when cancellation follows notification before the read resumes", async () => {
    const f = register(); const controller = new AbortController();
    const pending = read(f.shellId, 1000, controller.signal);
    f.stdout.emit("data", Buffer.from("retained")); controller.abort();
    expect((await pending).metadata?.aborted).toBe(true);
    expect(manager.read("owner", f.shellId)?.output).toBe("retained");
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["close", "error", "kill"])("wakes on %s", async (event) => {
    const f = register(); const pending = read(f.shellId, 1000);
    if (event === "close") f.child.emit("close", 7);
    else if (event === "error") f.child.emit("error", new Error("failed"));
    else manager.kill("owner", f.shellId);
    const output = JSON.parse((await pending).output);
    expect(output.status).toBe(event === "close" ? "exited" : event === "error" ? "failed" : "killed");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("returns closed process status without waiting", async () => {
    const f = register(); f.child.emit("close", 0);
    expect(JSON.parse((await read(f.shellId, 1000)).output).status).toBe("exited");
    expect(vi.getTimerCount()).toBe(0);
  });
  it.each(["dispose", "reset"])("releases waiting reads on %s", async (action) => {
    const f = register(); const pending = read(f.shellId, 1000);
    if (action === "dispose") manager.disposeSession("owner"); else manager._resetForTest();
    expect((await pending).output).toContain("no background shell");
    expect(vi.getTimerCount()).toBe(0);
  });
  it.skipIf(process.platform === "win32").each(["dispose", "prune"])("%s keeps observing a leaderless group through shutdown", async (action) => {
    let groupAlive = true;
    const signal = vi.spyOn(process, "kill").mockImplementation(() => {
      if (!groupAlive) throw Object.assign(new Error("gone"), { code: "ESRCH" });
      return true;
    });
    const f = register(true);
    f.stdout.emit("data", Buffer.from("finished output"));
    Object.assign(f.child, { exitCode: 0 });
    f.child.emit("exit", 0, null);
    f.child.emit("close", 0);
    manager.read("owner", f.shellId);

    if (action === "prune") register();
    manager.disposeSession("owner");
    expect(manager.read("owner", f.shellId)).toBeUndefined();
    expect(getManagedChildProcessCount()).toBe(1);
    const drain = forceKillAndDrainManagedChildProcesses("session-cleanup", TOOL_TIMEOUT_POLICY.processGroupPollMs + 20);
    groupAlive = false;
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.processGroupPollMs);
    await expect(drain).resolves.toEqual({ killedCount: 0, unresolvedCount: 0 });
    expect(signal.mock.calls.every(([, kind]) => kind === 0)).toBe(true);
  });
  it("rejects other sessions immediately without consuming the owner's output", async () => {
    const f = register(); f.stdout.emit("data", Buffer.from("private"));
    expect((await read(f.shellId, 1000, undefined, "other")).isError).toBe(true);
    expect(manager.read("owner", f.shellId)?.output).toBe("private");
    expect(vi.getTimerCount()).toBe(0);
  });
  it("BG12 reports skipped output and keeps returning new output after the tail fills", async () => {
    const f = register(); f.stdout.emit("data", Buffer.from("x".repeat(MAX_OUTPUT_CHARS + 1)));
    const initial = manager.read("owner", f.shellId);
    expect(initial?.output.length).toBe(MAX_OUTPUT_CHARS);
    expect(initial?.skipped).toBe(1);
    const pending = read(f.shellId, 1000); f.stdout.emit("data", Buffer.from("new output"));
    expect(JSON.parse((await pending).output)).toMatchObject({ output: "new output", truncated: true, status: "running" });
    expect(vi.getTimerCount()).toBe(0);
  });
  it("charges uncertain exits to both capacity limits until a stop retry confirms exit", async () => {
    const retryStop = vi.fn(async () => false).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const ids = Array.from({ length: 12 }, (_, index) => manager.registerContained({
      sessionId: `owner-${Math.floor(index / 4)}`, command: "work", cwd: process.cwd(), startedAt: "t",
      initialOutput: "", outputStart: 0, stop: vi.fn(), retryStop,
      completion: Promise.resolve({ status: "failed", exitCode: null, cleanupUnverified: true }),
    }));
    await vi.advanceTimersByTimeAsync(0);
    const [id] = ids;
    if (!id) throw new Error("Missing first shell");
    expect(manager.list("owner-0")[0]).toMatchObject({ status: "failed", canStop: true });
    expect(manager.capacityRefusal("owner-0", false)).toContain(id);
    expect(manager.capacityRefusal("new-owner", true)).toContain(id);
    await manager.kill("owner-0", id)?.final;
    expect(manager.capacityRefusal("new-owner", true)).toContain(id);
    await manager.kill("owner-0", id)?.final;
    expect(retryStop).toHaveBeenCalledTimes(2);
    expect(manager.capacityRefusal("owner-0", false)).toBeUndefined();
    expect(manager.capacityRefusal("new-owner", true)).toBeUndefined();
    expect(manager.list("owner-0")[0]).toMatchObject({ status: "failed", canStop: false });
    expect(await manager.stopSessionContainedShells("owner-0")).toBe(false);
    expect(manager.list("owner-0").some((entry) => entry.shellId === id)).toBe(false);
  });

  it.each([false, true])("pages and releases the owned spill with tail first set to %s", async (tailFirst) => {
    const text = `${"x".repeat(TOOL_RESULT_WIRE_PREVIEW_CHARS - 1)}😀 tail`;
    const capturedBytes = Buffer.byteLength(text);
    const completion = {
      version: 1, captureId: randomUUID(), status: "complete", capturedBytes, observedBytes: capturedBytes,
      capturedChars: text.length, sha256: "a".repeat(64),
    } satisfies ToolOutputArtifactInfo;
    const captureRead = vi.fn(() => text);
    const abandon = vi.fn();
    const id = manager.registerContained({
      sessionId: "owner", command: "work", cwd: process.cwd(), startedAt: "t",
      initialOutput: "tail", outputStart: 1, stop: vi.fn(),
      completion: Promise.resolve({ status: "exited", exitCode: 0, cleanupUnverified: false,
        metadata: { outputArtifact: completion } }),
      outputCapture: () => ({ captureId: completion.captureId, read: captureRead, abandon, append: () => true,
        waitForDrain: async () => {}, finish: async () => completion }),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.readSpill("other", id, 0).isError).toBe(true);
    expect(captureRead).not.toHaveBeenCalled();
    expect(manager.read("owner", id)).toMatchObject({ status: "exited", output: "tail", spillAvailable: true });
    const tailOffset = TOOL_RESULT_WIRE_PREVIEW_CHARS - 1;
    expect(manager.readSpill("owner", id, tailOffset + 1).isError).toBe(true);
    if (tailFirst) expect(JSON.parse(manager.readSpill("owner", id, tailOffset).output).text).toBe("😀 tail");
    expect(abandon).not.toHaveBeenCalled();
    const first = JSON.parse(manager.readSpill("owner", id, 0).output);
    expect(first.text).toBe("x".repeat(TOOL_RESULT_WIRE_PREVIEW_CHARS - 1));
    if (!tailFirst) {
      expect(abandon).not.toHaveBeenCalled();
      expect(JSON.parse(manager.readSpill("owner", id, first.nextOffset).output).text).toBe("😀 tail");
    }
    expect(abandon).toHaveBeenCalledTimes(1);
    expect(manager.read("owner", id)).toBeUndefined();
  });
  it.each([-1, 0.5, 30001, Infinity, NaN, "100", null])("rejects invalid wait %s during execution", async (waitMs) => {
    const f = register(); expect((await read(f.shellId, waitMs)).isError).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("background completion waiting", () => {
  it.each([undefined, 0])("keeps completion reads immediate when waitMs is %s", async (waitMs) => {
    const f = register(); f.stdout.emit("data", Buffer.from("ready"));
    expect(JSON.parse((await read(f.shellId, waitMs, undefined, "owner", "completion")).output))
      .toMatchObject({ status: "running", output: "ready" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("ignores unread and new output until the original maximum wait expires", async () => {
    const f = register(); f.stdout.emit("data", Buffer.from("buffered\n"));
    let settled = false;
    const pending = read(f.shellId, 30_000, undefined, "owner", "completion").then((result) => { settled = true; return result; });
    await vi.advanceTimersByTimeAsync(15_000);
    f.stdout.emit("data", Buffer.from("progress\n"));
    await vi.advanceTimersByTimeAsync(14_999);
    f.stderr.emit("data", Buffer.from("last progress\n"));
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(JSON.parse((await pending).output)).toMatchObject({
      status: "running", output: "buffered\nprogress\nlast progress\n", truncated: false,
    });
    expect(manager.read("owner", f.shellId)?.output).toBe("");
    expect(f.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["close", "error", "kill", "dispose", "reset"])("releases completion wait on %s", async (event) => {
    const f = register(); const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const pending = read(f.shellId, 30_000, controller.signal, "owner", "completion");
    f.stdout.emit("data", Buffer.from("retained\n"));
    if (event === "close") f.child.emit("close", 7);
    else if (event === "error") f.child.emit("error", new Error("failed"));
    else if (event === "kill") manager.kill("owner", f.shellId);
    else if (event === "dispose") manager.disposeSession("owner");
    else manager._resetForTest();
    const result = await pending;
    if (event === "dispose" || event === "reset") expect(result.output).toContain("no background shell");
    else expect(JSON.parse(result.output).status).toBe(event === "close" ? "exited" : event === "error" ? "failed" : "killed");
    expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["before", "during", "after-close"])("cancels %s without consuming output", async (timing) => {
    const f = register(); const controller = new AbortController();
    f.stdout.emit("data", Buffer.from("retained"));
    if (timing === "before") controller.abort();
    const pending = read(f.shellId, 30_000, controller.signal, "owner", "completion");
    if (timing === "after-close") f.child.emit("close", 0);
    controller.abort();
    expect((await pending).metadata?.aborted).toBe(true);
    expect(manager.read("owner", f.shellId)?.output).toBe("retained");
    expect(f.kill).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves the output cap while waiting for final status", async () => {
    const f = register();
    const pending = read(f.shellId, 1000, undefined, "owner", "completion");
    f.stdout.emit("data", Buffer.from("x".repeat(MAX_OUTPUT_CHARS + 1)));
    f.stderr.emit("data", Buffer.from("retained"));
    await vi.advanceTimersByTimeAsync(999);
    expect(vi.getTimerCount()).toBe(1);
    f.child.emit("close", 0);
    expect(JSON.parse((await pending).output)).toMatchObject({
      status: "exited", output: `${"x".repeat(MAX_OUTPUT_CHARS - 8)}retained`, truncated: true, skipped: 9,
    });
    expect(manager.read("owner", f.shellId)?.output).toBe("");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("returns terminal and non-owned handles immediately without widening access", async () => {
    const f = register(); f.stdout.emit("data", Buffer.from("private"));
    expect((await read(f.shellId, 1000, undefined, "other", "completion")).isError).toBe(true);
    f.child.emit("close", 0);
    expect(JSON.parse((await read(f.shellId, 1000, undefined, "owner", "completion")).output))
      .toMatchObject({ status: "exited", output: "private" });
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(["exit", "", true, null, 1])("rejects unsupported waitFor %s", async (waitFor) => {
    const f = register(); f.stdout.emit("data", Buffer.from("retained"));
    expect((await read(f.shellId, 1000, undefined, "owner", waitFor)).output).toContain("invalid waitFor");
    expect(manager.read("owner", f.shellId)?.output).toBe("retained");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("advertises both modes with the unchanged default and wait bound", () => {
    expect(createBashOutputTool().toJsonSchema()).toMatchObject({
      properties: {
        waitFor: { enum: ["output", "completion"], default: "output" },
        waitMs: { minimum: 0, maximum: 30_000, default: 0 },
      },
    });
  });
});

describe("background cwd pin outcome", () => {
  // A held run ends at its launcher's verdict, never at the child's own events.
  function pinned(exitCode: number | null = 0) {
    const child = new EventEmitter() as ChildProcess;
    const stdout = new EventEmitter();
    Object.assign(child, { stdout, stderr: new EventEmitter(), kill: vi.fn(() => true), exitCode: null, signalCode: null });
    let settle!: (verdict: WindowsHoldVerdict) => void;
    const verdict = new Promise<WindowsHoldVerdict>((resolve) => { settle = resolve; });
    const stop = vi.fn(() => verdict);
    child.on("error", () => {});
    const shellId = manager.register({ child, sessionId: "owner", command: "work", startedAt: "t", held: { verdict, stop } });
    const report = (pin: WindowsHoldVerdict): void => { Object.assign(child, { exitCode }); settle(pin); };
    return { child, stdout, shellId, stop, report };
  }
  const settled = async (shellId: string) => {
    const result = await read(shellId, 1000, undefined, "owner", "completion");
    return { result, body: JSON.parse(result.output) as Record<string, unknown> };
  };
  const kill = (shellId: string) => createBashKillTool().execute({ shellId }, { metadata: { sessionId: "owner" } } as ToolExecutionContext);
  const other = () => manager.register({ child: register().child, sessionId: "owner", command: "next", startedAt: "t" });

  it.each([
    [{ kind: "lost" } as const, "shellExecution.cwdPinLost", { cwdPinLost: true }],
    [{ kind: "unconfirmed" } as const, "shellExecution.cwdPinUnconfirmed", { cwdPinUnconfirmed: true }],
  ] as const)("keeps the reason for a %o hold past saturated output", async (pin, key, metadata) => {
    const f = pinned();
    f.stdout.emit("data", Buffer.from("x".repeat(MAX_OUTPUT_CHARS + 10)));
    f.report(pin);
    const { result, body } = await settled(f.shellId);
    expect(body).toMatchObject({ status: "failed", truncated: true, completion: t(key) });
    expect(body).not.toHaveProperty("exitCode");
    expect(body).not.toHaveProperty("signal");
    expect(result).toMatchObject({ isError: true, metadata, notice: t(key) });
  });
  it("shows a lost hold's reason in the shell task preview", async () => {
    const f = pinned();
    f.stdout.emit("data", Buffer.from("x".repeat(MAX_OUTPUT_CHARS + 10)));
    f.report({ kind: "lost" });
    await settled(f.shellId);
    const task = listShellTasks("owner").find((entry) => entry.shellId === f.shellId);
    expect(task?.status).toBe("failed");
    expect(task?.output.endsWith(t("shellExecution.cwdPinLost"))).toBe(true);
  });
  it("names the stopped background processes past saturated output, after an incremental read", async () => {
    const f = pinned();
    f.stdout.emit("data", Buffer.from("x".repeat(MAX_OUTPUT_CHARS + 10)));
    expect(JSON.parse((await read(f.shellId)).output)).toMatchObject({ status: "running", truncated: true });
    f.report({ kind: "ok", stopped: true });
    const { result, body } = await settled(f.shellId);
    expect(body).toMatchObject({ status: "exited", output: "", completion: t("shellExecution.cwdPinStoppedBackground") });
    expect(result.isError).toBe(false);
  });
  it("leaves a command's own exit 125 alone when its launcher confirmed the run", async () => {
    const f = pinned(125);
    f.report({ kind: "ok", stopped: false });
    const { result, body } = await settled(f.shellId);
    expect(body).toMatchObject({ status: "exited", exitCode: 125 });
    expect(body).not.toHaveProperty("completion");
    expect(result.isError).toBe(false);
    expect(result).not.toHaveProperty("metadata");
  });
  it("publishes nothing at the child's own exit, close or error", async () => {
    const f = pinned();
    f.child.emit("exit", 0, null);
    f.child.emit("close", 0, null);
    f.child.emit("error", new Error("late"));
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.read("owner", f.shellId)?.status).toBe("running");
    f.report({ kind: "unconfirmed" });
    expect((await settled(f.shellId)).body).toMatchObject({ status: "failed", completion: t("shellExecution.cwdPinUnconfirmed") });
  });
  it("reports a stopped held run only once its launcher has reported", async () => {
    const f = pinned(130);
    const pending = kill(f.shellId);
    expect(f.stop).toHaveBeenCalled();
    f.child.emit("close", null);
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.read("owner", f.shellId)?.status).toBe("running");
    f.report({ kind: "ok", stopped: true });
    const body = JSON.parse((await pending).output) as Record<string, unknown>;
    expect(body.status).toBe("killed");
    expect(body).not.toHaveProperty("completion");
  });
  it("keeps a lost hold's reason when the run was stopped first", async () => {
    const f = pinned();
    const pending = kill(f.shellId);
    f.report({ kind: "lost" });
    const result = await pending;
    expect(JSON.parse(result.output)).toMatchObject({ status: "failed", completion: t("shellExecution.cwdPinLost") });
    expect(result).toMatchObject({ isError: true, metadata: { cwdPinLost: true } });
  });
  it("gives every concurrent stop the verdict", async () => {
    const f = pinned();
    const pending = [kill(f.shellId), kill(f.shellId)];
    f.report({ kind: "unconfirmed" });
    for (const result of await Promise.all(pending)) {
      const body = JSON.parse(result.output);
      const notice = t("shellExecution.cwdPinUnconfirmed");
      expect(body).toMatchObject({ status: "failed", completion: notice });
      expect(body).not.toHaveProperty("exitCode");
      expect(body).not.toHaveProperty("signal");
      expect(result).toMatchObject({ isError: true, metadata: { cwdPinUnconfirmed: true }, notice });
    }
  });
  it("answers a stop from the stopped run itself once the registry has dropped it", async () => {
    const f = pinned();
    f.stdout.emit("data", Buffer.from("tail"));
    const pending = kill(f.shellId);
    manager._resetForTest();
    expect(manager.read("owner", f.shellId)).toBeUndefined();
    f.report({ kind: "lost" });
    const result = await pending;
    expect(JSON.parse(result.output)).toMatchObject({ status: "failed", output: "tail", completion: t("shellExecution.cwdPinLost") });
    expect(result).toMatchObject({ isError: true, metadata: { cwdPinLost: true } });
  });
  it("keeps a finished run whose output was read while it ran until its verdict has been read", async () => {
    const f = pinned();
    f.stdout.emit("data", Buffer.from("all of it"));
    expect(JSON.parse((await read(f.shellId)).output)).toMatchObject({ status: "running", output: "all of it" });
    f.report({ kind: "lost" });
    await vi.advanceTimersByTimeAsync(0);
    other();
    expect((await settled(f.shellId)).body).toMatchObject({ status: "failed", output: "", completion: t("shellExecution.cwdPinLost") });
    other();
    expect(manager.read("owner", f.shellId)).toBeUndefined();
  });
});

describe("contained background shell ownership", () => {
  function contained(sessionId: string, checkBackend?: () => void) {
    let complete!: (exit: { status: "killed" | "failed" | "exited"; exitCode: number | null; cleanupUnverified: boolean }) => void;
    const completion = new Promise<Parameters<typeof complete>[0]>((resolve) => { complete = resolve; });
    const stop = vi.fn();
    const shellId = manager.registerContained({
      sessionId, command: "work", cwd: process.cwd(), startedAt: new Date().toISOString(),
      completion, stop, initialOutput: "", outputStart: 0, checkBackend,
    });
    return { shellId, stop, complete };
  }

  it("BG1 BG2 BG3 uses the existing handle and trusts only the contained exit verdict", async () => {
    const run = contained("owner");
    const other = contained("other");
    expect(manager.kill("other", run.shellId)).toBeUndefined();
    expect(listShellTasks("owner").map((task) => task.shellId)).toEqual([run.shellId]);
    expect(manager.stop("owner", run.shellId)).toBe(true);
    const pending = manager.kill("owner", run.shellId);
    if (!pending) throw new Error("Expected an owned shell to stop");
    expect(pending.status).toBe("running");
    expect(run.stop).toHaveBeenCalledOnce();
    expect(other.stop).not.toHaveBeenCalled();
    run.complete({ status: "killed", exitCode: null, cleanupUnverified: true });
    await expect(pending.final).resolves.toMatchObject({ status: "failed", isError: true });
    await expect(endShellSession("owner", { forDeletion: true })).rejects.toMatchObject({ code: "shell-cleanup-unproven" });
    other.complete({ status: "exited", exitCode: 0, cleanupUnverified: false });
  });

  it("BG5 reads an owned handle and appends output without changing process ownership", async () => {
    const run = contained("owner");
    manager.appendOutput("other", run.shellId, "foreign");
    const pending = read(run.shellId, 1000);
    manager.appendOutput("owner", run.shellId, "owned");
    expect(JSON.parse((await pending).output)).toMatchObject({ status: "running", output: "owned" });
    expect(run.stop).not.toHaveBeenCalled();
    run.complete({ status: "exited", exitCode: 0, cleanupUnverified: false });
  });

  it("BG4 reports owned ids at four tasks per conversation and twelve contained tasks globally", async () => {
    const active = Array.from({ length: 12 }, (_, index) => contained(`owner-${Math.floor(index / 4)}`));
    const localRefusal = manager.capacityRefusal("owner-0", true);
    const globalRefusal = manager.capacityRefusal("owner-3", true);
    for (const run of active.slice(0, 4)) expect(localRefusal).toContain(run.shellId);
    for (const run of active) expect(globalRefusal).toContain(run.shellId);
    expect(manager.capacityRefusal("owner-3", false)).toBeUndefined();
    for (const run of active) run.complete({ status: "exited", exitCode: 0, cleanupUnverified: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(manager.capacityRefusal("owner-0", true)).toBeUndefined();
  });

  it("BG6 BG7 BG10 keeps admitted tasks through reconciliation and awaits backend loss and quit", async () => {
    const checkBackend = vi.fn();
    const lost = contained("owner", checkBackend);
    const healthy = contained("other");
    manager.reconcileContainedShells();
    expect(lost.stop).not.toHaveBeenCalled();
    checkBackend.mockImplementation(() => { throw new Error("Backend lost"); });
    manager.reconcileContainedShells();
    expect(lost.stop).toHaveBeenCalledOnce();
    expect(healthy.stop).not.toHaveBeenCalled();
    lost.complete({ status: "killed", exitCode: null, cleanupUnverified: false });
    await vi.advanceTimersByTimeAsync(0);
    expect(listShellTasks("owner")[0]).toMatchObject({ status: "killed", endedBy: "backend-lost" });
    const quit = manager.stopAllContainedBackground(new AbortController().signal);
    expect(healthy.stop).toHaveBeenCalledOnce();
    healthy.complete({ status: "killed", exitCode: null, cleanupUnverified: false });
    await quit;
    expect(listShellTasks("other")[0]).toMatchObject({ status: "killed", endedBy: "app-quit" });
  });
});
