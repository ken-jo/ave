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

function pair(options: { badReceipt?: boolean; wrongId?: boolean; badReady?: boolean } = {}) {
  const [a, b] = LoopbackTransport.pair();
  const session = new CoreSession(a);
  const peer = new CoreFrameChannel(b, "core");
  const requests: CoreRequestId[] = [];
  peer.onFrame(message => {
    if (message.kind === "notification" && message.frame.method === "initialized") {
      peer.send(coreNotification("core", "core/ready", {
        services: "ready", bootStatus: { lifecycleOnly: !options.badReady },
      }));
    }
    if (message.kind !== "request") return;
    const frame = message.frame;
    switch (frame.method) {
      case "initialize":
        serveInitialize(peer, frame, () => ({
          protocolVersion: CORE_PROTOCOL_VERSION, coreVersion: "test",
          capabilities: { lifecycle: true }, instanceLock: "refused:not-requested",
        }));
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
  return { session, peer, requests };
}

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
