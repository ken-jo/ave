import { describe, expect, it, vi } from "vitest";
import { CoreSession } from "../core-session.js";
import { coreNotification, type CoreRequestId } from "../framing.js";
import { serveInitialize } from "../handshake.js";
import { LoopbackTransport } from "../loopback-transport.js";
import { CoreFrameChannel } from "../transport.js";
import { CORE_PROTOCOL_VERSION } from "../version.js";

const launch = {
  deadlineMs: 5000, epoch: 1, nonce: "a".repeat(64), latchedBootVerdict: null,
  capabilities: { browser: false, dialogs: false, terminal: "main" },
  host: {
    userDataPath: "", resourcePath: "", systemLocale: "ko", isPackaged: false, execPath: "",
    appVersion: "dev", secretBackend: "none", singleInstanceLock: false, launch: "headless",
    corpCa: { enabled: false, commonName: "", debugLog: false },
  },
} as const;

function pair(options: { windowsQuery?: boolean; badReceipt?: boolean; wrongId?: boolean; badReady?: boolean } = {}) {
  const [a, b] = LoopbackTransport.pair();
  const session = new CoreSession(a);
  const peer = new CoreFrameChannel(b, "core");
  const requests: CoreRequestId[] = [];
  const queries: unknown[] = [];
  const capabilities: Record<string, boolean> = { lifecycle: true };
  if (options.windowsQuery) capabilities.windowsQuery = true;
  peer.onFrame(message => {
    if (message.kind === "notification" && message.frame.method === "initialized") {
      peer.send(coreNotification("core", "core/ready", {
        services: "ready", bootStatus: { lifecycleOnly: Boolean(options.windowsQuery) === Boolean(options.badReady) },
      }));
    }
    if (message.kind !== "request") return;
    const frame = message.frame;
    switch (frame.method) {
      case "initialize":
        serveInitialize(peer, frame, () => ({
          protocolVersion: CORE_PROTOCOL_VERSION, coreVersion: "test",
          capabilities, instanceLock: "refused:not-requested",
        }));
        break;
      case "core/windowsQuery":
        queries.push(frame.params);
        requests.push(frame.id);
        break;
      case "core/ping":
        requests.push(frame.id);
        if (options.wrongId) peer.send({ jsonrpc: "2.0", id: "other", result: null });
        break;
      case "core/shutdown":
        peer.send({ jsonrpc: "2.0", id: frame.id, result: { receipt: { stopped: !options.badReceipt } } });
        break;
    }
  });
  return { session, peer, requests, queries };
}

describe("Windows query ownership", () => {
  it("requires a ready, capable epoch and never probes a legacy endpoint", async () => {
    const { session, requests } = pair();
    await expect(session.windowsQuery("dosDevice", "C:", 200)).rejects.toMatchObject({ code: "channel-closed" });
    await session.start(launch);
    await expect(session.windowsQuery("dosDevice", "C:", 200)).rejects.toMatchObject({ code: "method-unknown" });
    expect(requests).toHaveLength(0);
    await session.shutdown(1000);
    const inconsistent = pair({ windowsQuery: true, badReady: true });
    await expect(inconsistent.session.start(launch)).rejects.toMatchObject({ code: "frame-malformed" });
  });

  it("sends only valid drive and operation combinations", async () => {
    const { session, requests } = pair({ windowsQuery: true });
    await session.start(launch);
    for (const drive of [undefined, "C", "C:/", "C:\n", "\\\\host", "1:", "C:\0"]) {
      await expect(session.windowsQuery("dosDevice", drive, 1000)).rejects.toMatchObject({ code: "frame-malformed" });
    }
    await expect(session.windowsQuery("systemDirectory", "D:", 1000)).rejects.toMatchObject({ code: "frame-malformed" });
    await expect(session.windowsQuery("oemCodePage", "", 1000)).rejects.toMatchObject({ code: "frame-malformed" });
    await expect(session.windowsQuery("dosDevice", "C:", 0)).rejects.toMatchObject({ code: "timeout" });
    expect(requests).toHaveLength(0);
    await session.shutdown(1000);
  });

  it("matches out-of-order replies and distinguishes an OS error from a missing drive", async () => {
    const { session, requests, queries, peer } = pair({ windowsQuery: true });
    await session.start(launch);
    const missing = session.windowsQuery("dosDevice", "z:", 1000);
    const codePage = session.windowsQuery("oemCodePage", undefined, 1000);
    const denied = expect(session.windowsQuery("dosDevice", "C:", 1000)).rejects.toMatchObject({ code: "core-internal" });
    const system = session.windowsQuery("systemDirectory", undefined, 1000);
    const mapping = session.windowsQuery("dosDevice", "C:", 1000);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(queries).toEqual([
      { deadlineMs: 1000, operation: "dosDevice", drive: "z:" },
      { deadlineMs: 1000, operation: "oemCodePage" },
      { deadlineMs: 1000, operation: "dosDevice", drive: "C:" },
      { deadlineMs: 1000, operation: "systemDirectory" },
      { deadlineMs: 1000, operation: "dosDevice", drive: "C:" },
    ]);
    peer.send({ jsonrpc: "2.0", id: requests[2], result: { ok: false, value: null } });
    await denied;
    peer.send({ jsonrpc: "2.0", id: requests[1], result: { ok: true, value: "65001" } });
    peer.send({ jsonrpc: "2.0", id: requests[0], result: { ok: true, value: null } });
    peer.send({ jsonrpc: "2.0", id: requests[3], result: { ok: true, value: "C:\\Windows\\System32" } });
    peer.send({ jsonrpc: "2.0", id: requests[4], result: { ok: true, value: "\\Device\\HarddiskVolume1" } });
    expect(await mapping).toBe("\\Device\\HarddiskVolume1");
    expect(await Promise.all([missing, codePage, system])).toEqual([null, "65001", "C:\\Windows\\System32"]);
    await session.shutdown(1000);
  });

  it.each([
    ["dosDevice", { ok: "true", value: null }],
    ["dosDevice", { ok: false, value: "\\Device\\HarddiskVolume1" }],
    ["dosDevice", { ok: true, value: "first\nsecond" }],
    ["dosDevice", { ok: true, value: "" }],
    ["dosDevice", { ok: true, value: null, extra: false }],
    ["dosDevice", { ok: true }],
    ["systemDirectory", { ok: true, value: `C:\\${"x".repeat(32765)}` }],
    ["systemDirectory", { ok: true, value: "relative" }],
    ["systemDirectory", { ok: true, value: null }],
    ["oemCodePage", { ok: true, value: "0" }],
    ["oemCodePage", { ok: true, value: "65536" }],
    ["oemCodePage", { ok: true, value: 65001 }],
    ["oemCodePage", { ok: true, value: null }],
  ] as const)("closes on malformed %s result %#", async (operation, result) => {
    const { session, requests, peer } = pair({ windowsQuery: true });
    await session.start(launch);
    const pending = expect(session.windowsQuery(operation, operation === "dosDevice" ? "C:" : undefined, 1000))
      .rejects.toMatchObject({ code: "frame-malformed" });
    await new Promise<void>(resolve => setImmediate(resolve));
    peer.send({ jsonrpc: "2.0", id: requests[0], result });
    await pending;
    await expect(session.ping(1000)).rejects.toMatchObject({ code: "channel-closed" });
  });

  it("expires a stalled query and closes the epoch", async () => {
    const { session, requests } = pair({ windowsQuery: true });
    await session.start(launch);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const pending = expect(session.windowsQuery("dosDevice", "C:", 90)).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(90);
      await pending;
      expect(requests).toHaveLength(1);
      await expect(session.ping(1000)).rejects.toMatchObject({ code: "channel-closed" });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("private core lifetime", () => {
  it("associates overlapping replies by id, then seals the epoch", async () => {
    const { session, peer, requests } = pair();
    await expect(session.ping(1000)).rejects.toMatchObject({ code: "channel-closed" });
    expect(await session.start(launch)).toBe("test");
    const first = session.ping(1000);
    const second = session.ping(1000);
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(requests).toHaveLength(2);
    peer.send({ jsonrpc: "2.0", id: requests[1], result: null });
    await second;
    peer.send({ jsonrpc: "2.0", id: requests[0], result: null });
    await first;
    await session.shutdown(1000);
    await expect(session.start(launch)).rejects.toThrow();
    await expect(session.ping(1000)).rejects.toThrow();
  });

  it("refuses application ownership and unverifiable readiness", async () => {
    const { session } = pair({ badReady: true });
    await expect(session.start({ ...launch, latchedBootVerdict: {} })).rejects.toThrow();
    await expect(session.start({ ...launch, host: { ...launch.host, singleInstanceLock: true } })).rejects.toThrow();
    await expect(session.start(launch)).rejects.toMatchObject({ code: "frame-malformed" });
  });

  it("rejects outstanding work on peer loss without replaying a request", async () => {
    const { session, peer, requests } = pair();
    await session.start(launch);
    const results = Promise.allSettled([session.ping(500), session.ping(500)]);
    await new Promise<void>(resolve => setImmediate(resolve));
    peer.close({ code: "peer-lost", message: "peer exited" });
    const failures = await results;
    expect(failures.map(item => item.status)).toEqual(["rejected", "rejected"]);
    expect(requests).toHaveLength(2);
  });

  it("does not accept another request's reply", async () => {
    const { session } = pair({ wrongId: true });
    await session.start(launch);
    await expect(session.ping(1000)).rejects.toMatchObject({ code: "frame-malformed" });
  });

  it("requires a valid shutdown receipt", async () => {
    const { session } = pair({ badReceipt: true });
    await session.start(launch);
    await expect(session.shutdown(1000)).rejects.toMatchObject({ code: "frame-malformed" });
  });

  it("expires a stalled handshake and never revives the same channel", async () => {
    vi.useFakeTimers();
    try {
      const session = new CoreSession(LoopbackTransport.pair()[0]);
      const expired = expect(session.start(launch)).rejects.toMatchObject({ code: "timeout" });
      await vi.advanceTimersByTimeAsync(launch.deadlineMs);
      await expired;
      await expect(session.start(launch)).rejects.toThrow();
    } finally {
      vi.useRealTimers();
    }
  });
});
