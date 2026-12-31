import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, vi } from "vitest";
import { CoreProcess } from "../core-process.js";
import { WindowsQueryCore } from "../windows-paths/query-core.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

function fixture(windowsQuery = false) {
  const children: {
    owner: PassThrough;
    stdout: PassThrough;
    kill: ReturnType<typeof vi.fn>;
    methods: string[];
    epoch: number;
    nonce: string;
    exit: (code: number) => void;
  }[] = [];
  const core = new CoreProcess(process.execPath, 5000, () => {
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
        peer.epoch = params.epoch;
        peer.nonce = params.nonce;
        send({ id, result: {
          protocolVersion: params.protocolVersion, coreVersion: "test",
          capabilities: { lifecycle: true, windowsQuery: windowsQuery && children.length === 1 }, instanceLock: "refused:not-requested",
        } });
      } else if (method === "initialized") {
        send({ method: "core/ready", params: { services: "ready", bootStatus: { lifecycleOnly: !windowsQuery || children.length > 1 } } });
      } else if (method === "core/shutdown") {
        send({ id, result: { receipt: { stopped: true } } });
        queueMicrotask(() => exit(0));
      }
      // Leave pings and queries pending to verify that the next process never receives them.
    });
    return Object.assign(child, { stdin, stdout, stdio: [stdin, stdout, null, owner], kill }) as unknown as ChildProcess;
  });
  return { core, children };
}

describe("private core lifetime", () => {
  it("waits for close and replaces every pipe and key without replaying a pending call", async () => {
    const { core, children } = fixture();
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

  it("replaces a timed out read channel once without a second watchdog or replay", async () => {
    const { core, children } = fixture(true);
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
    const { core, children } = fixture();
    await core.start();
    children[0].exit(1);
    const stop = core.shutdown();
    expect(core.shutdown()).toBe(stop);
    await stop;
    expect(children).toHaveLength(1);
    expect(core.state).toBe("stopped");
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

  it("fails a missing executable exactly once and never permits a call", async () => {
    const core = new CoreProcess(`${process.execPath}.missing-ave-core`, 5000, spawn);
    await expect(core.start()).rejects.toMatchObject({ code: "peer-lost" });
    expect(core.state).toBe("failed");
    expect(core.epoch).toBe(1);
    await expect(core.ping()).rejects.toMatchObject({ code: "channel-closed" });
    await core.shutdown();
  });

  it("bounds startup cancellation and never launches a replacement after it", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { core, children } = fixture();
      const starting = expect(core.start()).rejects.toThrow();
      const stop = core.shutdown();
      await vi.advanceTimersByTimeAsync(5000);
      await Promise.all([starting, stop]);
      expect(core.state).toBe("stopped");
      expect(children).toHaveLength(1);
      expect(children[0].kill).toHaveBeenCalledWith("SIGKILL");
    } finally {
      vi.useRealTimers();
    }
  });
});
