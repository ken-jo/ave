import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { CoreProcess } from "../core-process.js";
import { SessionCore } from "../session-core.js";
import { WindowsQueryCore } from "../windows-paths/query-core.js";
import { MADE_UP_PID, withoutRealSignals } from "../../__tests__/support/made-up-child.js";

withoutRealSignals();
const verified = vi.hoisted(() => ({ launch: undefined as (() => unknown) | undefined }));
vi.mock("../../../scripts/lib/windows-locked-executable.mjs", () => ({ withVerifiedWindowsExecutable: () => verified.launch?.() }));
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

function fixture(windowsQuery = false, profile = false, policyReply = "reviewer-allow", onReplaced?: () => void, refusals = 0, indexReply = () => "ok") {
  const controlRequests: unknown[] = [];
  const offerPolicy = vi.fn(() => true);
  const turns: [string, number][] = [];
  const refuseProfile = vi.fn(() => false);
  const children: {
    owner: PassThrough;
    stdout: PassThrough;
    kill: ReturnType<typeof vi.fn>;
    methods: string[];
    epoch: number;
    nonce: string;
    exit: (code: number) => void;
  }[] = [];
  const launch = () => {
    const child = new EventEmitter();
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const owner = new PassThrough();
    const exit = (code: number) => { child.emit("close", code); };
    const kill = vi.fn(() => exit(1));
    const peer = { owner, stdout, methods: [] as string[], epoch: 0, nonce: "", exit, kill };
    children.push(peer);
    stdin.on("data", (data: Buffer) => {
      const { id, method, params } = JSON.parse(data.toString());
      peer.methods.push(method);
      const send = (body: object) => stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...body })}\n`);
      if (method === "initialize") {
        controlRequests.push(params.sessionControl);
        peer.epoch = params.epoch;
        peer.nonce = params.nonce;
        send({ id, result: {
          protocolVersion: params.protocolVersion, coreVersion: "test",
          capabilities: { lifecycle: true, windowsQuery: windowsQuery && children.length === 1, windowsConfiguration: profile,
            windowsProfile: profile, windowsLocalApi: profile, windowsRemoteTurn: profile, windowsTurn: profile,
            ...(params.sessionControl === true ? { sessionControl: true, ...(offerPolicy() && { sessionPolicy: true }) } : {}) }, instanceLock: "refused:not-requested",
        } });
      } else if (method === "initialized") {
        send({ method: "core/ready", params: { services: "ready", bootStatus: {
          lifecycleOnly: !profile && (!windowsQuery || children.length > 1) && !controlRequests.at(-1),
        } } });
      } else if (method === "core/windowsProfile") {
        // A shared core can still be letting go of its lock when the host returns.
        const refused = refuseProfile() || (params.operation === "resume" && refusals-- > 0);
        send({ id, result: { status: refused ? "refused" : params.operation === "confirm" ? "held" : "reserved" } });
      } else if (method === "core/windowsLocalApi" || method === "core/sessionLocalApi") {
        send({ id, result: { accepted: true } });
      } else if (method === "core/windowsRemoteTurn" || method === "core/sessionRemoteTurn") {
        send({ id, result: { ticket: params.operation === "register" ? 42 : params.ticket } });
      } else if (method === "core/windowsTurn" || method === "core/sessionTurn") {
        turns.push([params.sessionId, params.ticket]);
        send({ id, result: { ticket: 1 } });
      } else if (method === "core/windowsPolicy" || method === "core/sessionPolicy") {
        send({ id, result: { decision: policyReply } });
      } else if (method === "core/windowsSessionIndex") {
        send({ id, result: { response: indexReply() } });
      } else if (method === "core/windowsConfiguration") {
        const status = ({ prepare: "ready", grant: "C", cancel: "cancelled" } as Record<string, string>)[params.operation];
        send({ id, result: { transaction: params.transaction, status } });
      } else if (method === "core/shutdown") {
        send({ id, result: { receipt: { stopped: true } } });
        queueMicrotask(() => exit(0));
      }
      // Leave pings and queries pending to verify that the next process never receives them.
    });
    return Object.assign(child, { pid: MADE_UP_PID, stdin, stdout, stdio: [stdin, stdout, null, owner], kill }) as unknown as ChildProcess;
  };
  const observe = vi.fn();
  const core = new CoreProcess(process.execPath, 5000, launch, profile ? "43003a005c006100" : undefined, false, onReplaced, observe);
  return { core, children, launch, observe, refuseProfile, controlRequests, offerPolicy, turns };
}

describe("private core lifetime", () => {
  it("discards a control reply when its owner exits in the same turn", async () => {
    const { launch, children } = fixture();
    const core = new CoreProcess(process.execPath, 5000, launch, undefined, false, undefined, undefined, true);
    await core.start();
    const accepted = core.sessionLocalApi(1, "check", "ab".repeat(32));
    const policy = core.sessionPolicy(1, "{}");
    children[0].exit(1);
    await expect(accepted).rejects.toMatchObject({ code: "channel-closed" });
    await expect(policy).rejects.toMatchObject({ code: "channel-closed" });
    await setImmediate();
    expect(children[1].methods).toEqual(["initialize", "initialized"]);
    await core.shutdown();
  });

  it("does not replay or switch to legacy policy when the replacement lacks it", async () => {
    const { children, launch, offerPolicy } = fixture();
    const core = new CoreProcess(process.execPath, 5000, launch, undefined, false, undefined, undefined, true);
    await core.start();
    await expect(core.sessionPolicy(1, "{}")).resolves.toBe("reviewer-allow");
    offerPolicy.mockReturnValue(false);
    children[0].exit(1);
    await setImmediate();
    await expect(core.sessionPolicy(2, "{}")).rejects.toMatchObject({ code: "channel-closed" });
    expect(children[1].methods).toEqual(["initialize", "initialized"]);
    await core.shutdown();
  });

  it.each([false, true])("renegotiates the session owner after replacement with profile=%s", async profile => {
    const { children, launch, controlRequests } = fixture(profile, profile);
    const core = new CoreProcess(process.execPath, 5000, launch, profile ? "43003a005c006100" : undefined,
      false, undefined, undefined, true);
    const digest = "ab".repeat(32);
    const denied = async (epoch: number) => {
      const methods = children.at(-1)?.methods;
      const count = methods?.length;
      const closed = { code: "channel-closed" };
      await expect(core.sessionTurn(epoch, "s", 0)).rejects.toMatchObject(closed);
      await expect(core.sessionPolicy(epoch, "{}")).rejects.toMatchObject(closed);
      await expect(core.sessionLocalApi(epoch, "open", digest)).rejects.toMatchObject(closed);
      await expect(core.sessionRemoteTurn(epoch, "register", digest, 0)).rejects.toMatchObject(closed);
      expect(methods?.length).toBe(count);
    };
    await core.start();
    for (const epoch of [1, 2]) {
      if (epoch === 2) {
        children[0].exit(1);
        await setImmediate();
      }
      expect(core.epoch).toBe(epoch);
      await denied(epoch - 1);
      if (profile) {
        await denied(epoch);
        await core.windowsProfile(epoch, epoch === 1 ? "reserve" : "resume");
        await denied(epoch);
        await core.windowsProfile(epoch, "confirm");
      }
      await expect(core.sessionTurn(epoch, "s", 0)).resolves.toBe(1);
      await expect(core.sessionLocalApi(epoch, "open", digest)).resolves.toBe(true);
      await expect(core.sessionRemoteTurn(epoch, "register", digest, 0)).resolves.toBe(42);
      await expect(core.sessionPolicy(epoch, "{}")).resolves.toBe("reviewer-allow");
      expect(children[epoch - 1].methods.slice(-4)).toEqual([
        "core/sessionTurn", "core/sessionLocalApi", "core/sessionRemoteTurn", "core/sessionPolicy",
      ]);
    }
    expect(controlRequests).toEqual([true, true]);
    await core.shutdown();
    await denied(2);
  });

  it("keeps every profile operation off the wire until the reader is confirmed in this epoch", async () => {
    const { core, children, controlRequests } = fixture(true, true);
    const transaction = "a".repeat(32);
    const denied = async () => {
      const methods = children[children.length - 1].methods;
      const count = methods.length;
      const epoch = core.epoch;
      await expect(core.windowsPolicy(epoch, "{}")).rejects.toMatchObject({ code: "channel-closed" });
      await expect(core.windowsLocalApi(epoch, "open", "ab".repeat(32))).rejects.toMatchObject({ code: "channel-closed" });
      await expect(core.windowsRemoteTurn(epoch, "register", "ab".repeat(32), 0)).rejects.toMatchObject({ code: "channel-closed" });
      await expect(core.windowsTurn(epoch, "s", 0)).rejects.toMatchObject({ code: "channel-closed" });
      await expect(core.windowsSessionSearch(epoch, "{}")).rejects.toMatchObject({ code: "channel-closed" });
      await expect(core.windowsSessionIndex(epoch, "{}")).rejects.toMatchObject({ code: "channel-closed" });
      await expect(core.sendUploadPart(epoch, transaction, 0, "text", new AbortController().signal)).rejects.toMatchObject({ code: "channel-closed" });
      await expect(core.windowsConfiguration(epoch, { operation: "grant", transaction, deadlineMs: 500 }))
        .resolves.toEqual({ transaction, status: "refused" });
      expect(methods).toHaveLength(count);
    };
    await core.start();
    expect(controlRequests).toEqual([undefined]);
    await expect(core.windowsProfile(1, "resume")).rejects.toMatchObject({ code: "channel-closed" });
    await expect(core.windowsProfile(1, "confirm")).rejects.toMatchObject({ code: "channel-closed" });
    expect(children[0].methods).toEqual(["initialize", "initialized"]);
    const reserving = core.windowsProfile(1, "reserve");
    await expect(core.windowsProfile(1, "reserve")).rejects.toMatchObject({ code: "channel-closed" });
    await reserving;
    await denied();
    const confirming = core.windowsProfile(1, "confirm");
    await expect(core.windowsPolicy(1, "{}")).rejects.toMatchObject({ code: "channel-closed" });
    await confirming;
    await expect(core.windowsPolicy(1, "{}")).resolves.toBe("reviewer-allow");
    children[0].exit(1);
    await setImmediate();
    await expect(core.windowsProfile(2, "reserve")).rejects.toMatchObject({ code: "channel-closed" });
    await denied();
    await core.windowsProfile(2, "resume");
    await denied();
    await core.windowsProfile(2, "confirm");
    await expect(core.windowsPolicy(2, "{}")).resolves.toBe("reviewer-allow");
    await expect(core.windowsLocalApi(1, "close", "ab".repeat(32))).rejects.toMatchObject({ code: "channel-closed" });
    await expect(core.windowsRemoteTurn(1, "finish", "ab".repeat(32), 42)).rejects.toMatchObject({ code: "channel-closed" });
    expect(children[1].methods).not.toContain("core/windowsRemoteTurn");
    expect(children[1].methods).not.toContain("core/windowsLocalApi");
    await expect(core.windowsTurn(1, "s", 1)).rejects.toMatchObject({ code: "channel-closed" });
    expect(children[1].methods).not.toContain("core/windowsTurn");
    await expect(core.windowsTurn(2, "s", 0)).resolves.toBe(1);
    await core.shutdown();
  });

  it.each(["reserve", "confirm"] as const)("never attributes a refused %s to the host", async operation => {
    const { core, children, refuseProfile } = fixture(true, true);
    await core.start();
    if (operation === "confirm") await core.windowsProfile(1, "reserve");
    refuseProfile.mockReturnValueOnce(true);
    await expect(core.windowsProfile(1, operation)).rejects.toMatchObject({ code: "core-internal" });
    await expect(core.windowsPolicy(1, "{}")).rejects.toMatchObject({ code: "channel-closed" });
    await expect(core.windowsProfile(1, "resume")).rejects.toMatchObject({ code: "channel-closed" });
    expect(children[0].methods).not.toContain("core/windowsPolicy");
    await core.shutdown();
  });

  it("does not adopt a confirmation after losing the connection in its reply turn", async () => {
    const { core, children } = fixture(true, true);
    await core.start();
    await core.windowsProfile(1, "reserve");
    const confirming = core.windowsProfile(1, "confirm");
    children[0].exit(1);
    await expect(confirming).rejects.toThrow();
    await setImmediate();
    expect(core.state).toBe("failed");
    expect(children).toHaveLength(1);
    await core.shutdown();
  });

  it("replaces a dead profile owner without forwarding a decision or its profile into the next epoch", async () => {
    const replaced = vi.fn();
    const { core, children } = fixture(true, true, undefined, replaced);
    await core.start();
    await expect(core.windowsPolicy(1, "{}")).rejects.toThrow("Policy owner changed");
    await core.windowsProfile(1, "reserve");
    await core.windowsProfile(1, "confirm");
    await expect(core.windowsPolicy(1, "{}")).resolves.toBe("reviewer-allow");
    await expect(core.windowsPolicy(1, "{}".padEnd(2048))).resolves.toBe("reviewer-allow");
    await expect(core.windowsPolicy(1, "{")).rejects.toThrow("Invalid policy request");
    await expect(core.windowsPolicy(1, '{"projections":1}')).rejects.toThrow("Invalid policy projections");
    await expect(core.windowsPolicy(1, "a".repeat(2049))).rejects.toThrow("Invalid policy evidence");
    await expect(core.windowsPolicy(1, "한".repeat(683))).rejects.toThrow("Invalid policy evidence");
    children[0].exit(1);
    await setImmediate();
    expect(core.state).toBe("ready");
    expect(replaced).toHaveBeenCalledOnce();
    expect(children[1].methods).toEqual(["initialize", "initialized"]);
    await expect(core.windowsPolicy(1, "{}")).rejects.toThrow("Policy owner changed");
    await expect(core.windowsPolicy(2, "{}")).rejects.toThrow("Policy owner changed");
    await core.shutdown();
  });

  it("never replaces an owner that was lost before the host could hold its read guard", async () => {
    const { core, children } = fixture(true, true);
    await core.start();
    await core.windowsProfile(1, "reserve");
    children[0].exit(1);
    await setImmediate();
    expect(core.state).toBe("failed");
    expect(children).toHaveLength(1);
    await core.shutdown();
  });

  it.each([false, true])("pauses after three replacements and resumes on a new local input (Windows profile %s)", async windows => {
    const { launch, children } = fixture(false, windows);
    const owner = new SessionCore(process.execPath, launch, 1000, windows ? "43003a005c006100" : undefined);
    const reader = new AbortController();
    try {
      if (windows) await owner.acquireProfile(() => {});
      else await owner.attachHostLock(() => !reader.signal.aborted);
      for (let i = 0; i < 3; i++) {
        children[i].exit(1);
        await setImmediate();
        expect(await owner.profileRestored()).toBe(true);
      }
      const former = owner.profileSignal;
      children[3].exit(1);
      expect(former.aborted).toBe(true);
      const listener = owner.listenerRestored(reader.signal);
      expect(await owner.profileRestored()).toBe(false);
      expect(owner.canResumeOnInput).toBe(true);
      expect(owner.ownsProfile).toBe(false);
      const verify = vi.fn();
      expect(await owner.recoverForInput(AbortSignal.abort(), verify)).toBe(false);
      expect(verify).not.toHaveBeenCalled();
      await expect(owner.recoverForInput(reader.signal, () => { throw new Error("Stale input"); })).rejects.toThrow("Stale input");
      expect(children).toHaveLength(4);

      const inputs = [owner.recoverForInput(reader.signal, verify), owner.recoverForInput(reader.signal, verify)];
      expect(await Promise.all([...inputs, listener])).toEqual([true, true, true]);
      expect(verify).toHaveBeenCalledOnce();
      expect(children).toHaveLength(5);
      expect(children[4].nonce).not.toBe(children[3].nonce);
      expect(children[4].methods).toEqual(["initialize", "initialized", ...(windows ? ["core/windowsProfile", "core/windowsProfile"] : [])]);
      expect(owner.profileEpoch).toBe(5);
      expect(owner.canResumeOnInput).toBe(false);
      expect(owner.profileSignal).not.toBe(former);
      await expect(owner.localApi("check", "a".repeat(64), former)).rejects.toThrow("owner unavailable");

      // A manual restart does not buy a fresh automatic restart budget.
      children[4].exit(1);
      expect(await owner.profileRestored()).toBe(false);
      const idle = owner.listenerRestored(reader.signal);
      await setImmediate();
      reader.abort();
      expect(await idle).toBe(false);
      expect(await owner.recoverForInput(reader.signal, verify)).toBe(false);
      expect(children).toHaveLength(5);
    } finally {
      await owner.shutdown();
    }
  });

  it.each(["success", "timeout", "refused", "unshared"])("retries only an unbound relay timeout on one new input (%s)", async scenario => {
    const { launch, children } = fixture(false, true);
    const owner = new SessionCore(process.execPath, () => {
      const processChild = launch();
      const count = children.length;
      if (count === 2 || (count === 3 && scenario === "timeout")) {
        (processChild.stdin as PassThrough).pause();
        queueMicrotask(() => children[count - 1].exit(scenario === "refused" ? 1 : 75));
      }
      return processChild;
    }, 1_000, "43003a005c006100", scenario !== "unshared");
    try {
      await owner.acquireProfile(() => {});
      const former = owner.profileSignal;
      children[0].exit(1);
      await setImmediate();
      expect(former.aborted).toBe(true);
      expect(await owner.profileRestored()).toBe(false);
      const eligible = scenario === "success" || scenario === "timeout";
      expect(owner.canResumeOnInput).toBe(eligible);
      expect(children).toHaveLength(2);
      const verify = vi.fn();
      const signal = new AbortController().signal;
      expect(await owner.recoverForInput(AbortSignal.abort(), verify)).toBe(false);
      expect(verify).not.toHaveBeenCalled();
      const retry = () => owner.recoverForInput(signal, verify);
      const restored = scenario === "success";
      expect(await Promise.all([retry(), retry()])).toEqual([restored, restored]);
      expect(verify).toHaveBeenCalledTimes(eligible ? 1 : 0);
      expect(owner.canResumeOnInput).toBe(false);
      if (restored) {
        expect(owner.profileEpoch).toBe(3);
        expect(children[2].nonce).not.toBe(children[0].nonce);
        expect(children[2].methods).toEqual(["initialize", "initialized", "core/windowsProfile", "core/windowsProfile"]);
        await expect(owner.localApi("check", "a".repeat(64), former)).rejects.toThrow("owner unavailable");
      } else {
        expect(await retry()).toBe(false);
      }
      expect(children).toHaveLength(eligible ? 3 : 2);
    } finally {
      await owner.shutdown();
    }
  });

  it("does not revive a terminal protocol failure on new input", async () => {
    const { launch, children } = fixture();
    const owner = new SessionCore(process.execPath, launch, 1000);
    try {
      await owner.attachHostLock(() => true);
      children[0].stdout.write("bad\n");
      children[0].exit(1);
      await setImmediate();
      const reader = new AbortController();
      const verify = vi.fn();
      expect(await owner.recoverForInput(reader.signal, verify)).toBe(false);
      expect(owner.canResumeOnInput).toBe(false);
      expect(await owner.listenerRestored(reader.signal)).toBe(false);
      expect(verify).not.toHaveBeenCalled();
      expect(children).toHaveLength(1);
    } finally {
      await owner.shutdown();
    }
  });

  it("takes the profile up again after a lost core so that the next save works", async () => {
    // The first core of a shared process may still be letting go of its lock.
    const { children, launch } = fixture(false, true, undefined, undefined, 2);
    verified.launch = launch;
    const owner = new WindowsQueryCore(process.execPath, "", "C:\\test");
    const save = (limit: number | (() => number) = performance.now() + 5000) =>
      owner.replaceConfiguration("message", () => {}, new AbortController().signal, limit);
    try {
      expect(await owner.profileRestored()).toBe(false);
      expect(owner.profileSignal.aborted).toBe(true);
      await owner.acquireProfile(() => expect(owner.profileSignal.aborted).toBe(true));
      const activeTurn = owner.profileSignal;
      expect(activeTurn.aborted).toBe(false);
      await expect(save()).resolves.toBe("C");
      children[0].exit(1);
      expect(activeTurn.aborted).toBe(true);
      expect(owner.ownsProfile).toBe(false);
      await setImmediate();
      // A replacement that does not hold the profile yet gets no write.
      expect(children).toHaveLength(2);
      expect(owner.profileSignal.aborted).toBe(true);
      await expect(save()).rejects.toThrow("owner changed");
      expect(children[1].methods).not.toContain("core/windowsConfiguration");
      const recovery = owner.profileRestored();
      expect(owner.profileRestored()).toBe(recovery);
      expect(await recovery).toBe(true);
      expect(owner.profileEpoch).toBe(2);
      expect(owner.profileSignal).not.toBe(activeTurn);
      expect(owner.profileSignal.aborted).toBe(false);
      expect(activeTurn.aborted).toBe(true);
      await expect(save(() => performance.now() + 5000)).resolves.toBe("C");
      expect(children[1].methods.filter(method => method === "core/windowsProfile")).toHaveLength(4);
      // The person's session is only given up when restarts themselves run out.
      for (let i = 1; i < 4; i++) {
        children[i].exit(1);
        await setImmediate();
        expect(await owner.profileRestored()).toBe(i < 3);
        expect(owner.profileSignal.aborted).toBe(i === 3);
      }
    } finally {
      await owner.shutdown();
      verified.launch = undefined;
    }
  });

  it("does not accept or replay local API calls across profile lifetimes", async () => {
    const { children, launch } = fixture(false, true);
    verified.launch = launch;
    const owner = new WindowsQueryCore(process.execPath, "", "C:\\test");
    const digest = "ab".repeat(32);
    try {
      await owner.acquireProfile(() => {});
      const active = owner.profileSignal;
      await expect(owner.localApi("open", digest, new AbortController().signal)).rejects.toThrow("owner unavailable");
      expect(children[0].methods).not.toContain("core/sessionLocalApi");
      await expect(owner.localApi("open", digest, active)).resolves.toBe(true);
      const pending = owner.localApi("check", digest, active);
      children[0].exit(1);
      await expect(pending).rejects.toThrow();
      expect(children[0].methods.filter(method => method === "core/sessionLocalApi")).toHaveLength(2);
      expect(await owner.profileRestored()).toBe(true);
      await expect(owner.localApi("close", digest, active)).rejects.toThrow("owner unavailable");
      expect(children[1].methods).not.toContain("core/sessionLocalApi");
      await expect(owner.localApi("open", digest, owner.profileSignal)).resolves.toBe(true);
    } finally {
      await owner.shutdown();
      verified.launch = undefined;
    }
  });

  it("never replays a remote turn or accepts its old lifetime after a profile resumes", async () => {
    const { children, launch } = fixture(false, true);
    verified.launch = launch;
    const owner = new WindowsQueryCore(process.execPath, "", "C:\\test");
    const binding = "ab".repeat(32);
    try {
      await owner.acquireProfile(() => {});
      const active = owner.profileSignal;
      await expect(owner.remoteTurn("register", binding, 0, new AbortController().signal)).rejects.toThrow("owner unavailable");
      expect(children[0].methods).not.toContain("core/sessionRemoteTurn");
      await expect(owner.remoteTurn("register", binding, 0, active)).resolves.toBe(42);
      const pending = owner.remoteTurn("cancel", binding, 42, active);
      children[0].exit(1);
      await expect(pending).rejects.toThrow();
      expect(children[0].methods.filter(method => method === "core/sessionRemoteTurn")).toHaveLength(2);
      expect(await owner.profileRestored()).toBe(true);
      expect(children[1].methods).not.toContain("core/sessionRemoteTurn");
      await expect(owner.remoteTurn("register", binding, 0, owner.profileSignal)).resolves.toBe(42);
      await expect(owner.remoteTurn("finish", binding, 42, active)).rejects.toThrow("owner unavailable");
      expect(children[1].methods.filter(method => method === "core/sessionRemoteTurn")).toHaveLength(1);
      await expect(owner.remoteTurn("finish", binding, 42, owner.profileSignal)).resolves.toBe(42);
    } finally {
      await owner.shutdown();
      verified.launch = undefined;
    }
  });

  it("marks a normal shutdown separately from a lost profile", async () => {
    const owner = new WindowsQueryCore(process.execPath, "", "C:\\test");
    verified.launch = fixture(false, true).launch;
    try {
      await owner.acquireProfile(() => {});
      const active = owner.profileSignal;
      await owner.shutdown();
      expect(active.reason).toMatchObject({ name: "HostExitAbortError" });
      expect(owner.profileSignal.aborted).toBe(true);
    } finally {
      await owner.shutdown();
      verified.launch = undefined;
    }
  });

  it("lets a save through while an index step takes long, and gives up only that step", async () => {
    const owner = new WindowsQueryCore(process.execPath, "", "C:\\test");
    const replies = ["pending", "pending", "ok"];
    const { children, launch } = fixture(false, true, undefined, undefined, 0, () => replies.shift() ?? "pending");
    verified.launch = launch;
    try {
      await owner.acquireProfile(() => {});
      const step = owner.updateSessionIndex(JSON.stringify({ op: "seal", token: "t", sequence: 1, count: 1 }));
      await expect(owner.replaceConfiguration("message", () => {}, new AbortController().signal, performance.now() + 5000)).resolves.toBe("C");
      expect(replies.length).toBeGreaterThan(0);
      await expect(step).resolves.toBe("ok");
      const clock = vi.spyOn(performance, "now");
      const now = performance.now();
      const slow = expect(owner.updateSessionIndex(JSON.stringify({ op: "begin", token: "t", rebuild: true }))).rejects.toThrow("step expired");
      clock.mockReturnValue(now + TOOL_TIMEOUT_POLICY.windowsSessionIndexStepMs + 1000);
      await slow;
      clock.mockRestore();
      expect(owner.ownsProfile).toBe(true);
      expect(children).toHaveLength(1);
    } finally {
      await owner.shutdown();
      verified.launch = undefined;
    }
  });

  it("starts a save's time limit when it gets its turn", async () => {
    const { children, launch } = fixture(false, true);
    verified.launch = launch;
    const owner = new WindowsQueryCore(process.execPath, "", "C:\\test");
    try {
      await owner.acquireProfile(() => {});
      const order: string[] = [];
      const first = owner.replaceConfiguration("message", () => {}, new AbortController().signal, performance.now() + 5000, () => { order.push("first"); });
      void first.then(() => { order.push("done"); });
      await owner.replaceConfiguration("message", () => {}, new AbortController().signal, () => {
        order.push("limit");
        return performance.now() + 5000;
      });
      expect(order).toEqual(["first", "done", "limit"]);
      expect(children).toHaveLength(1);
    } finally {
      await owner.shutdown();
      verified.launch = undefined;
    }
  });

  it.each([
    [false, "allow,allow,allow,allow,allow", false],
    [true, "allow", false],
    [true, "allow,allow,allow,allow,allow,allow", false],
    [true, "allow,allow,allow,,allow", false],
    [true, `allow,allow,allow,allow,${"a".repeat(65)}`, false],
    [true, "review-required,remembered-approval,manual-rerun,network-approval,review-required", true],
  ] as const)("checks projection count and grammar (%s, %s)", async (projections, reply, accepted) => {
    const { core } = fixture(true, true, reply);
    await core.start();
    await core.windowsProfile(1, "reserve");
    await core.windowsProfile(1, "confirm");
    const decision = core.windowsPolicy(1, JSON.stringify({ projections }));
    if (accepted) await expect(decision).resolves.toBe(reply);
    else await expect(decision).rejects.toThrow();
    await core.shutdown();
  });

  it("refuses the per-job image once the owner is retired", async () => {
    const owner = new WindowsQueryCore(process.execPath, "digest", "C:\\test");
    expect(owner.jobImage()).toEqual({ binary: process.execPath, digest: "digest" });
    await owner.shutdown();
    expect(() => owner.jobImage()).toThrow("execution owner stopped");
  });

  it("drops a prepared write on shutdown before consuming its approval", async () => {
    const owner = new WindowsQueryCore(process.execPath, "", "C:\\test");
    const grant = vi.fn();
    const start = vi.spyOn(CoreProcess.prototype, "start").mockResolvedValue();
    const state = vi.spyOn(CoreProcess.prototype, "state", "get").mockReturnValue("ready");
    const epoch = vi.spyOn(CoreProcess.prototype, "epoch", "get").mockReturnValue(1);
    const stop = vi.spyOn(CoreProcess.prototype, "shutdown").mockResolvedValue();
    const send = vi.spyOn(CoreProcess.prototype, "windowsConfiguration").mockImplementation(async (_, { transaction, operation }) => {
      if (operation === "cancel") return { transaction, status: "cancelled" };
      await owner.shutdown();
      return { transaction, status: "ready" };
    });
    try {
      await expect(owner.replaceConfiguration("message", grant, new AbortController().signal, performance.now() + 5000)).rejects.toThrow("owner changed");
      expect(grant).not.toHaveBeenCalled();
      const transaction = send.mock.calls[0]?.[1].transaction;
      expect(transaction).toEqual(expect.any(String));
      expect(send.mock.calls.map(([epoch, request]) => [epoch, request.operation, request.transaction]))
        .toEqual([[1, "prepare", transaction], [1, "cancel", transaction]]);
    } finally {
      for (const spy of [send, stop, state, epoch, start]) spy.mockRestore();
    }
  });

  it("serializes configuration grants, cancels on revocation and never moves a queued write to a fresh epoch", async () => {
    const owner = new WindowsQueryCore(process.execPath, "", "C:\\test");
    const grant = vi.fn();
    const start = vi.spyOn(CoreProcess.prototype, "start").mockResolvedValue();
    const state = vi.spyOn(CoreProcess.prototype, "state", "get").mockReturnValue("ready");
    const epoch = vi.spyOn(CoreProcess.prototype, "epoch", "get").mockReturnValue(1);
    const send = vi.spyOn(CoreProcess.prototype, "windowsConfiguration").mockImplementation(async (_, { transaction, operation }) => {
      if (operation === "cancel") {
        epoch.mockReturnValue(2);
        throw new Error("lost during cancellation");
      }
      return { transaction, status: operation === "prepare" ? "ready" : "C" };
    });
    try {
      const replace = (authorize: () => void) => owner.replaceConfiguration("message", authorize, new AbortController().signal, performance.now() + 5000);
      const controller = new AbortController();
      let current = true;
      const queued = owner.replaceConfiguration("private", grant, controller.signal, performance.now() + 5000, () => {
        if (!current) throw new Error("revoked while waiting");
      });
      current = false;
      await expect(queued).rejects.toThrow("revoked while waiting");
      expect(send).not.toHaveBeenCalled();
      expect(grant).not.toHaveBeenCalled();
      const attempts = await Promise.allSettled([replace(() => { throw new Error("permission revoked"); }), replace(grant)]);
      expect(attempts).toMatchObject([{ status: "rejected", reason: { message: "permission revoked" } },
        { status: "rejected", reason: { message: "Windows configuration owner changed" } }]);
      expect(grant).not.toHaveBeenCalled();
      await expect(replace(grant)).resolves.toBe("C");
      expect(grant).toHaveBeenCalledOnce();
      const calls = send.mock.calls.map(([number, request]) => [number, request.operation, request.transaction]);
      expect(calls).toEqual([[1, "prepare", calls[0][2]], [1, "cancel", calls[0][2]], [2, "prepare", calls[2][2]], [2, "grant", calls[2][2]]]);
      expect(calls[0][2]).not.toBe(calls[2][2]);
    } finally {
      for (const spy of [send, state, epoch, start]) spy.mockRestore();
    }
  });

  it("waits for close and replaces every pipe and key without replaying a pending call", async () => {
    const { core, children, observe } = fixture();
    await core.start();
    const first = children[0];
    const key = first.owner.read().toString("hex");
    expect(key).toBe(first.nonce);
    const pending = expect(core.ping()).rejects.toMatchObject({ code: "peer-lost" });
    first.stdout.end();
    await pending;
    expect(core.state).toBe("lost");
    expect(children).toHaveLength(1);
    await expect(core.ping()).rejects.toMatchObject({ code: "channel-closed" });
    first.exit(1);
    await setImmediate();
    expect(core.state).toBe("ready");
    const next = children[1];
    expect(next.owner).not.toBe(first.owner);
    expect(next.epoch).toBe(first.epoch + 1);
    expect(next.nonce).not.toBe(key);
    expect(next.owner.read().toString("hex")).toBe(next.nonce);
    expect(next.methods).toEqual(["initialize", "initialized"]);
    await core.shutdown();
    expect(core.state).toBe("stopped");
    await expect(core.start()).rejects.toThrow();
    expect(observe.mock.calls).toEqual([["ready", 1], ["lost", 1], ["reconnected", 2], ["shutdown", 2]]);
  });

  it("never replays a read or transfers a capability to a replacement", async () => {
    const { core, children } = fixture(true);
    await expect(core.windowsQuery("dosDevice", "D:", 500)).rejects.toMatchObject({ code: "channel-closed" });
    await core.start();
    const pending = expect(core.windowsQuery("dosDevice", "D:", 500)).rejects.toMatchObject({ code: "peer-lost" });
    expect(children[0].methods).toEqual(["initialize", "initialized", "core/windowsQuery"]);
    children[0].exit(1);
    await pending;
    await setImmediate();
    expect(core.state).toBe("ready");
    await expect(core.windowsQuery("dosDevice", "D:", 500)).rejects.toMatchObject({ code: "method-unknown" });
    expect(children[1].methods).toEqual(["initialize", "initialized"]);
    await core.shutdown();
  });

  it("isolates a short caller budget from siblings and consumes the late read", async () => {
    const start = vi.spyOn(CoreProcess.prototype, "start").mockResolvedValue();
    let answer!: (value: string) => void;
    const delayed = new Promise<string>(resolve => { answer = resolve; });
    const query = vi.spyOn(CoreProcess.prototype, "windowsQuery").mockResolvedValue("fresh");
    const owner = new WindowsQueryCore(process.execPath, "");
    const expired = () => new Error("expired");
    try {
      // Resolve the dynamic import before starting the simulated clock.
      await owner.query("dosDevice", "C:", 5000, expired);
      query.mockReturnValueOnce(delayed);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
      const short = expect(owner.query("dosDevice", "D:", 5, expired)).rejects.toThrow("expired");
      const sibling = owner.query("dosDevice", "X:", 1000, expired);
      await vi.advanceTimersByTimeAsync(5);
      await short;
      await expect(sibling).resolves.toBe("fresh");
      answer("stale");
      await expect(owner.query("dosDevice", "D:", 1000, expired)).resolves.toBe("fresh");
      expect(start).toHaveBeenCalledTimes(1);
      expect(query).toHaveBeenCalledTimes(4);
      expect(query.mock.calls[1]).toEqual(["dosDevice", "D:", TOOL_TIMEOUT_POLICY.windowsPathKindQueryMs]);
    } finally {
      vi.useRealTimers();
      start.mockRestore();
      query.mockRestore();
      await owner.shutdown();
    }
  });

  it.each(["claim", "release"] as const)("preserves other turns when a stopped %s waits 800ms", async phase => {
    const { launch, children, turns } = fixture();
    const owner = new SessionCore(process.execPath, launch, 10_000);
    await owner.attachHostLock(() => true);
    const stop = new AbortController();
    const executed = vi.fn();
    const finishB = await owner.beginTurn("b");
    const finishA = phase === "release" ? await owner.beginTurn("a", stop.signal) : undefined;
    const profile = owner.profileSignal;
    const added = vi.spyOn(stop.signal, "addEventListener");
    const removed = vi.spyOn(stop.signal, "removeEventListener");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      children[0].stdout.pause();
      const pending = finishA
        ? expect(finishA()).resolves.toBeUndefined()
        : expect(owner.beginTurn("a", stop.signal).then(executed)).rejects.toMatchObject({ name: "AbortError" });
      stop.abort();
      // A replacement input may arrive before even the Stop promise settles.
      const cancelled = new AbortController();
      const skipped = expect(owner.beginTurn("a", cancelled.signal)).rejects.toMatchObject({ name: "AbortError" });
      cancelled.abort();
      const again = owner.beginTurn("a");
      const sibling = finishB();
      await vi.advanceTimersByTimeAsync(500);
      await Promise.all([pending, skipped]);
      await vi.advanceTimersByTimeAsync(300);
      expect(turns.filter(([id]) => id === "a")).toHaveLength(finishA ? 2 : 1);
      expect(turns.at(-1)).toEqual(["b", 1]);
      expect(children[0].kill).not.toHaveBeenCalled();
      children[0].stdout.resume();
      await sibling;
      await (await again)();
      expect(executed).not.toHaveBeenCalled();
      expect(turns.filter(([id]) => id === "a")).toEqual([["a", 0], ["a", 1], ["a", 0], ["a", 1]]);
      expect(turns.filter(([id]) => id === "b")).toEqual([["b", 0], ["b", 1]]);
      expect(profile.aborted).toBe(false);
      expect(children).toHaveLength(1);
      expect(added).toHaveBeenCalledOnce();
      expect(removed.mock.calls).toEqual(added.mock.calls.map(([type, listener]) => [type, listener]));
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await owner.shutdown();
    }
  });

  it.each(["claim", "release"] as const)("keeps the original deadline when a stopped %s never replies", async phase => {
    const { launch, children, turns } = fixture();
    const owner = new SessionCore(process.execPath, launch, 10_000);
    await owner.attachHostLock(() => true);
    const stop = new AbortController();
    const finish = phase === "release" ? await owner.beginTurn("a", stop.signal) : undefined;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      children[0].stdout.pause();
      const pending = finish
        ? expect(finish()).resolves.toBeUndefined()
        : expect(owner.beginTurn("a", stop.signal)).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(750);
      stop.abort();
      await vi.advanceTimersByTimeAsync(500);
      await pending;
      const prior = owner.pendingTurnTransfer("a");
      expect(prior).toBeDefined();
      expect(owner.pendingTurnTransfer("b")).toBeUndefined();
      const stale = expect(owner.beginTurn("a")).rejects.toThrow("Turn owner changed");
      await vi.advanceTimersByTimeAsync(8749);
      expect(children[0].kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await stale;
      await prior;
      await setImmediate();
      expect(owner.pendingTurnTransfer("a")).toBeUndefined();
      expect(children[0].kill).toHaveBeenCalledOnce();
      expect(turns).toHaveLength(finish ? 2 : 1);
      expect(children[1].methods).toEqual(["initialize", "initialized"]);
      await (await owner.beginTurn("a"))();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      await owner.shutdown();
    }
  });

  it("does not wait for a preceding save to report Stop or shorten its deadline", async () => {
    const { launch, children, turns } = fixture(true, true);
    const owner = new class extends SessionCore {
      connection() { return this.connect(); }
    }(process.execPath, launch, 10_000, "43003a005c006100");
    const stop = new AbortController();
    await owner.acquireProfile(() => {});
    const core = await owner.connection();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { stdout, kill } = children[0];
      stdout.pause();
      const transaction = "ab".repeat(16);
      const save = core.windowsConfiguration(1, { operation: "grant", transaction, deadlineMs: 8000 });
      const pending = expect(owner.beginTurn("a", stop.signal)).rejects.toMatchObject({ name: "AbortError" });
      stop.abort();
      await vi.advanceTimersByTimeAsync(500);
      await pending;
      await vi.advanceTimersByTimeAsync(300);
      expect(kill).not.toHaveBeenCalled();
      stdout.resume();
      await expect(save).resolves.toEqual({ transaction, status: "C" });
      await (await owner.beginTurn("a"))();
      expect(turns).toEqual([["a", 0], ["a", 1], ["a", 0], ["a", 1]]);
      expect(children).toHaveLength(1);
    } finally {
      vi.useRealTimers();
      await owner.shutdown();
    }
  });

  it("replaces a timed out read channel once without a second watchdog or replay", async () => {
    const { core, children, observe } = fixture(true);
    await core.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = expect(core.windowsQuery("dosDevice", "X:", 500)).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(500);
      await pending;
      await setImmediate();
      expect(children[0].kill).toHaveBeenCalledTimes(1);
      expect(core.state).toBe("ready");
      expect(children[1].methods).toEqual(["initialize", "initialized"]);
      await core.shutdown();
    } finally {
      vi.useRealTimers();
    }
    expect(observe.mock.calls).toEqual([["ready", 1], ["timeout", 1], ["reconnected", 2], ["shutdown", 2]]);
  });

  it("allows three replacements per rolling five minutes and stops on a fourth loss", async () => {
    const { core, children } = fixture();
    const clock = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      await core.start();
      for (let i = 0; i < 5; i++) {
        // Expire only the first of three restarts, not the full history.
        clock.mockReturnValue([0, 10, 11, 300_000, 300_001][i]);
        children[i].exit(1);
        await setImmediate();
      }
      expect(core.state).toBe("failed");
      expect(core.epoch).toBe(5);
      expect(children).toHaveLength(5);
      await core.shutdown();
    } finally {
      clock.mockRestore();
    }
  });

  it("never starts another child when shutdown races the exit", async () => {
    const { core, children, observe } = fixture();
    await core.start();
    children[0].exit(1);
    const stop = core.shutdown();
    expect(core.shutdown()).toBe(stop);
    await stop;
    expect(children).toHaveLength(1);
    expect(core.state).toBe("stopped");
    expect(observe.mock.calls).toEqual([["ready", 1], ["lost", 1]]);
  });

  it("does not retry a protocol error as a crash", async () => {
    const { core, children } = fixture();
    await core.start();
    children[0].stdout.write("bad\n");
    children[0].exit(1);
    await setImmediate();
    expect(core.state).toBe("failed");
    expect(children).toHaveLength(1);
    await core.shutdown();
  });

  it("counts a failed replacement separately without including the launch error", async () => {
    const { children, launch } = fixture();
    const observe = vi.fn();
    const core = new CoreProcess(process.execPath, 5000, () => {
      if (children.length) throw new Error("private path");
      return launch();
    }, undefined, false, undefined, observe);
    await core.start();
    children[0].exit(1);
    await setImmediate();
    expect(core.state).toBe("failed");
    await core.shutdown();
    expect(observe.mock.calls).toEqual([["ready", 1], ["lost", 1], ["restart-failed", 2]]);
  });

  it("records a failed shutdown once even if diagnostics throw", async () => {
    const { core, children, observe } = fixture();
    observe.mockImplementation(() => { throw new Error("log unavailable"); });
    await core.start();
    const stop = core.shutdown();
    children[0].exit(1);
    await expect(stop).rejects.toMatchObject({ code: "peer-lost" });
    expect(core.state).toBe("stopped");
    expect(observe.mock.calls).toEqual([["ready", 1], ["shutdown-failed", 1]]);
    expect(children).toHaveLength(1);
  });

  it("fails a missing executable exactly once and never permits a call", async () => {
    const observe = vi.fn();
    const core = new CoreProcess(`${process.execPath}.missing-ave-core`, 5000, spawn, undefined, false, undefined, observe);
    await expect(core.start()).rejects.toMatchObject({ code: "peer-lost" });
    expect(core.state).toBe("failed");
    expect(core.epoch).toBe(1);
    await expect(core.ping()).rejects.toMatchObject({ code: "channel-closed" });
    await core.shutdown();
    expect(observe.mock.calls).toEqual([["start-failed", 1]]);
  });

  it("bounds startup cancellation and never launches a replacement after it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { core, children, observe } = fixture();
      const starting = expect(core.start()).rejects.toThrow();
      const stop = core.shutdown();
      await vi.advanceTimersByTimeAsync(5000);
      await Promise.all([starting, stop]);
      expect(observe.mock.calls).toEqual([["start-cancelled", 1]]);
      expect(core.state).toBe("stopped");
      expect(children).toHaveLength(1);
      expect(children[0].kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    { shared: false, timeout: 10_000, expected: 1_000 },
    { shared: false, timeout: 250, expected: 250 },
    { shared: true, timeout: 10_000, expected: 10_000 },
  ])("bounds an unresponsive control peer at shutdown only (shared=$shared, timeout=$timeout)", async ({ shared, timeout, expected }) => {
    const { launch, children, observe } = fixture();
    const child = launch();
    const core = new CoreProcess(process.execPath, timeout, () => child, undefined, shared, undefined, observe, true);
    await core.start();
    const input = child.stdin as PassThrough;
    input.pause();
    const writes = vi.spyOn(input, "write");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = expect(core.sessionTurn(1, "a", 0)).rejects.toThrow();
      const stopped = expect(core.shutdown()).rejects.toThrow();
      expect(writes.mock.calls.map(([frame]) => JSON.parse(String(frame)))).toMatchObject([
        { method: "core/sessionTurn", params: { deadlineMs: timeout } },
        { method: "core/shutdown", params: { deadlineMs: expected } },
      ]);
      await vi.advanceTimersByTimeAsync(expected - 1);
      expect(children[0].kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([pending, stopped]);
      expect(children[0].kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
      expect(observe.mock.calls).toEqual([["ready", 1], ["shutdown-failed", 1]]);
      expect(core.state).toBe("stopped");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      writes.mockRestore();
    }
  });

  it("retiring a listener cannot wait a full call timeout ahead of core shutdown", async () => {
    const { children, launch } = fixture();
    const owner = new SessionCore(process.execPath, launch, 10_000);
    await owner.attachHostLock(() => true);
    const profile = owner.profileSignal;
    await owner.localApi("open", "ab".repeat(32), profile);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      children[0].stdout.pause();
      const claim = expect(owner.beginTurn("a")).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(1_500);
      owner.beginShutdown();
      await vi.advanceTimersByTimeAsync(400);
      owner.beginShutdown();
      const close = expect(owner.localApi("close", "ab".repeat(32), profile)).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(599);
      expect(children[0].kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await Promise.all([claim, close]);
      expect(profile.aborted).toBe(true);
      await expect(owner.shutdown()).rejects.toMatchObject({ code: "peer-lost" });
      expect(children[0].kill).toHaveBeenCalledExactlyOnceWith("SIGKILL");
      expect(children).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([false, true])("charges overlapping calls once and excludes host writes before final exit (responsive=%s)", async responsive => {
    const { children, launch, observe } = fixture();
    const child = launch();
    const input = child.stdin as PassThrough;
    const core = new CoreProcess(process.execPath, 10_000, () => child, undefined, false, undefined, observe, true);
    await core.start();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      core.beginShutdown();
      input.pause();
      const listener = core.sessionLocalApi(1, "close", "ab".repeat(32));
      await vi.advanceTimersByTimeAsync(150);
      const turn = core.sessionTurn(1, "a", 1);
      await vi.advanceTimersByTimeAsync(250);
      input.resume();
      await Promise.all([listener, turn]);
      await vi.advanceTimersByTimeAsync(2_000);
      input.pause();
      const writes = vi.spyOn(input, "write");
      const stop = core.shutdown();
      const settled = responsive ? expect(stop).resolves.toBeUndefined() : expect(stop).rejects.toThrow();
      expect(JSON.parse(String(writes.mock.calls[0][0]))).toMatchObject({ method: "core/shutdown", params: { deadlineMs: 600 } });
      writes.mockRestore();
      await vi.advanceTimersByTimeAsync(599);
      expect(children[0].kill).not.toHaveBeenCalled();
      if (responsive) input.resume();
      else await vi.advanceTimersByTimeAsync(1);
      await settled;
      expect(observe.mock.calls.at(-1)).toEqual([responsive ? "shutdown" : "shutdown-failed", 1]);
      expect(children[0].kill).toHaveBeenCalledTimes(responsive ? 0 : 1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("lets the profile writer finish its grant and acknowledge shutdown after the control-only limit", async () => {
    const { launch, children, observe } = fixture(false, true);
    const child = launch();
    const core = new CoreProcess(process.execPath, 10_000, () => child, "43003a005c006100", false, undefined, observe, true);
    await core.start();
    await core.windowsProfile(1, "reserve");
    await core.windowsProfile(1, "confirm");
    const input = child.stdin as PassThrough;
    input.pause();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const transaction = "ab".repeat(16);
      const save = core.windowsConfiguration(1, { operation: "grant", transaction, deadlineMs: 10_000 });
      core.beginShutdown();
      await vi.advanceTimersByTimeAsync(2_000);
      const stop = core.shutdown();
      await vi.advanceTimersByTimeAsync(7_999);
      expect(core.state).toBe("stopping");
      expect(children[0].kill).not.toHaveBeenCalled();
      input.resume();
      await expect(save).resolves.toEqual({ transaction, status: "C" });
      await stop;
      expect(children[0].methods.slice(-2)).toEqual(["core/windowsConfiguration", "core/shutdown"]);
      expect(observe.mock.calls).toEqual([["ready", 1], ["shutdown", 1]]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
