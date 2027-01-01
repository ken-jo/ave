import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deferred } from "../../__tests__/support/deferred.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import type { HostShellExecutionPlan } from "../../permissions/host-shell-execution-plan.js";
import type { ContainedShellLifecycle } from "../contained-shell-lifecycle.js";
import type { WaitingPosixShell } from "../mxc-posix-shell-launch.js";

const harness = vi.hoisted(() => ({
  plan: {} as Record<string, unknown>,
  quitting: false,
  starts: [] as Array<{ lifecycle: { signal: AbortSignal }; cwd: string }>,
  start: vi.fn(),
  homesRemoved: 0,
}));
vi.mock("../../main/app-state.js", async (original) => ({
  ...await original<typeof import("../../main/app-state.js")>(), isAppShutdownStarted: () => harness.quitting,
}));
vi.mock("../../permissions/sandbox-capability.js", async (original) => ({
  ...await original<typeof import("../../permissions/sandbox-capability.js")>(), getHostShellExecutionPlan: () => harness.plan,
}));
vi.mock("../mxc-posix-shell-launch.js", () => ({ startWaitingPosixShell: harness.start }));
vi.mock("../prepared-shell-invocation.js", () => ({
  prepareShellInvocation: () => ({ taken: false }),
  bindPreparedShellExecutableReadPaths: () => {},
  preparedShellExecutableReadPaths: () => [],
  preparedShellCommand: (handle: { taken: boolean }) => {
    if (handle.taken) throw new Error("This preparation is closed");
    return { homePath: "/ave-made-up/home", environment: {}, shell: { cmd: "/bin/bash" } };
  },
  releaseShellHome: (handle: { taken: boolean }) => { handle.taken = true; return { home: {}, temporary: "/ave-made-up/tmp" }; },
  disposePreparedShellInvocation: (handle: { taken: boolean } | undefined) => { if (handle?.taken === false) harness.homesRemoved += 1; },
}));

import { bindWaitingShellPower, endWaitingShell, endWaitingShells, keepShellWaiting, takeWaitingShell } from "../waiting-shells.js";

const host = process.platform;
const CONTAINED = { mode: "os-sandbox", substrate: "mxc", platform: "darwin", requiresExplicitUserApproval: false };
const power = { handlers: new Map<string, (state?: unknown) => void>(), on(event: string, handler: (state?: unknown) => void) { this.handlers.set(event, handler); } };

const keep = (sessionId: string, cwd = "/work/a", route = () => undefined as never) =>
  keepShellWaiting({ savedFileDenies: async () => undefined, sessionId, cwd, additionalDirectories: [], route });
const take = (sessionId: string, change: Partial<Parameters<typeof takeWaitingShell>[1]> = {}) =>
  takeWaitingShell(sessionId, { cwd: "/work/a", plan: CONTAINED as unknown as HostShellExecutionPlan, background: false, verified: false, ...change });
/** Let the request go out first, then the shell start. */
const started = async (): Promise<void> => { await vi.advanceTimersByTimeAsync(500); };
const live = (): number => harness.starts.filter(({ lifecycle }) => !lifecycle.signal.aborted).length;

beforeEach(() => {
  vi.useFakeTimers();
  setProcessPlatform("darwin");
  Object.assign(harness, { plan: CONTAINED, quitting: false, starts: [], homesRemoved: 0 });
  harness.start.mockReset().mockImplementation(async (input: { cwd: string }, lifecycle: ContainedShellLifecycle): Promise<Partial<WaitingPosixShell>> => {
    harness.starts.push({ lifecycle, cwd: input.cwd });
    return { lifecycle, go: () => ({ granted: Promise.resolve("sent") }) as unknown as ReturnType<WaitingPosixShell["go"]> };
  });
  bindWaitingShellPower(power);
});
afterEach(async () => {
  power.handlers.get("thermal-state-change")?.("nominal");
  endWaitingShells("test");
  await vi.runAllTimersAsync();
  expect(live()).toBe(0);
  vi.useRealTimers();
  setProcessPlatform(host);
});

describe("shells that wait for their command", () => {
  it("starts after the request went out, one per conversation however many requests it sends", async () => {
    keep("a");
    expect(harness.starts).toHaveLength(0);
    await started();
    keep("a");
    await started();
    expect(harness.starts).toHaveLength(1);
  });

  it("holds two for all conversations together, one a command has taken but not started included", async () => {
    keep("a"); keep("b"); keep("c");
    await started();
    expect(live()).toBe(2);
    const taken = take("a");
    keep("a"); keep("c");
    await started();
    expect(live()).toBe(2);
    taken?.release();
    keep("c");
    await started();
    expect(live()).toBe(2);
    expect(harness.starts).toHaveLength(3);
  });

  it("frees its place at the go: from then on it is a running command, which no ending here touches", async () => {
    keep("a");
    await started();
    const shell = await take("a")?.ready;
    shell?.go({ commandLine: "ls", timeoutMs: 0 }, async () => true, undefined);
    await started();
    endWaitingShell("a");
    endWaitingShells("policy");
    expect(live()).toBe(1);
    keep("a");
    await started();
    expect(live()).toBe(2);
    for (const { lifecycle } of harness.starts) (lifecycle as ContainedShellLifecycle).revoke();
  });

  it("starts again once the computer has cooled down", async () => {
    power.handlers.get("thermal-state-change")?.("critical");
    power.handlers.get("thermal-state-change")?.("serious");
    keep("a");
    await started();
    expect(live()).toBe(1);
  });

  it("serves exactly one command", async () => {
    keep("a");
    await started();
    expect(take("a")).toBeDefined();
    expect(take("a")).toBeUndefined();
    endWaitingShell("a");
  });

  it.each([
    ["the turn's end or stop", () => endWaitingShell("a")],
    ["a change of mode or rules", () => endWaitingShells("policy")],
    ["the computer's sleep", () => power.handlers.get("suspend")?.()],
    ["a critical thermal state", () => power.handlers.get("thermal-state-change")?.("critical")],
  ])("ends with %s, and its home goes", async (_name, ending) => {
    keep("a");
    await started();
    ending();
    expect(live()).toBe(0);
    await started();
    expect(harness.homesRemoved).toBe(1);
    expect(take("a")).toBeUndefined();
  });

  it("ends with the turn also while its command still waits for an approval", async () => {
    keep("a");
    await started();
    expect(take("a")).toBeDefined();
    endWaitingShell("a");
    expect(live()).toBe(0);
  });

  it("ends when the conversation's folders changed, and a new one starts there", async () => {
    keep("a");
    await started();
    keep("a", "/work/b");
    await started();
    expect(harness.starts.map(({ cwd, lifecycle }) => [cwd, lifecycle.signal.aborted])).toEqual([["/work/a", true], ["/work/b", false]]);
  });

  it("ends with the conversation's route, and lets go of its hold on it", async () => {
    const invalidation = new AbortController();
    const release = vi.fn();
    keep("a", "/work/a", () => ({ route: "contained", invalidated: invalidation.signal, isCurrent: () => true, release }) as never);
    await started();
    invalidation.abort();
    expect(live()).toBe(0);
    expect(release).toHaveBeenCalledTimes(1);
  });

  it("does not start when the turn ended before its moment", async () => {
    keep("a");
    endWaitingShell("a");
    await started();
    expect(harness.starts).toHaveLength(0);
  });

  it.each([
    ["in a critical thermal state", () => { power.handlers.get("thermal-state-change")?.("critical"); }],
    ["while Ave quits", () => { harness.quitting = true; }],
    ["where commands run on the host", () => { harness.plan = { ...CONTAINED, mode: "host" }; }],
    ["where every command asks", () => { harness.plan = { ...CONTAINED, requiresExplicitUserApproval: true }; }],
    ["on Linux", () => { setProcessPlatform("linux"); }],
    ["on Windows", () => { setProcessPlatform("win32"); }],
  ])("does not start %s", async (_name, arrange) => {
    arrange();
    keep("a");
    await started();
    expect(harness.starts).toHaveLength(0);
    setProcessPlatform("darwin");
    expect(take("a")).toBeUndefined();
  });

  it.each([
    ["a background command", { background: true }],
    ["a command in another folder", { cwd: "/work/b" }],
    ["a command that may read on the host", { verified: true }],
    ["a command on another route", { plan: { ...CONTAINED, mode: "host" } as unknown as HostShellExecutionPlan }],
  ])("is not for %s, and stays for the next one", async (_name, change) => {
    keep("a");
    await started();
    expect(take("a", change)).toBeUndefined();
    expect(take("a")).toBeDefined();
    endWaitingShell("a");
  });

  it("gives its place back when it cannot start, and the command gets no error", async () => {
    harness.start.mockRejectedValueOnce(new Error("no container"));
    keep("a");
    await started();
    expect(take("a")).toBeUndefined();
    keep("a");
    await started();
    expect(take("a")).toBeDefined();
  });

  it("does not start any more once a quick answer's command came first", async () => {
    keep("a");
    expect(take("a")).toBeUndefined();
    await started();
    expect(harness.starts).toHaveLength(0);
  });

  it("goes on starting for a command that takes it in a pause of its preparation", async () => {
    keep("a");
    vi.advanceTimersByTime(30);
    const taken = take("a");
    expect(taken).toBeDefined();
    await started();
    await expect(taken?.ready).resolves.toBeDefined();
    endWaitingShell("a");
  });

  it("tells a command that took a shell which then could not start", async () => {
    const slow = deferred<void>();
    harness.start.mockImplementationOnce(async () => { await slow.promise; throw new Error("no container"); });
    keep("a");
    await started();
    const taken = take("a");
    slow.resolve();
    await expect(taken?.ready).resolves.toBeUndefined();
  });
});
