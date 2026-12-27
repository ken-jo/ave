import { RoutinesScheduler } from "../../main/routines-scheduler.js";
import type { RoutinesStore } from "../../main/routines-store.js";
import { deferred, afterQueuedCallbacks } from "../../__tests__/support/deferred.js";
import { LoopbackTransport } from "../../core-protocol/loopback-transport.js";
import { CORE_FRAME_BYTES_MAX } from "../../core-protocol/framing.js";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { createDesktopPower, wireObject } from "../desktop-loopback.js";
import { createMcpServerDisconnectedSink } from "../../mcp/mcp-server-disconnect-sink.js";
import { mcpAppPartitionName } from "../../shared/mcp-app-partition.js";
import { BrowserHandbacks } from "../../engine/browser-handbacks.js";

it("samples idle seconds and forwards battery and thermal events to independent listeners", async () => {
  const native = Object.assign(new EventEmitter(), { onBatteryPower: false, getSystemIdleTime: () => 31 });
  const power = createDesktopPower(native);
  const events: unknown[] = [];
  const first = vi.fn();
  power.on("resume", first);
  power.on("resume", () => events.push("resume"));
  power.on("on-battery", () => events.push(power.onBatteryPower));
  power.on("thermal-state-change", state => events.push(state));
  power.removeListener("resume", first);
  native.emit("resume");
  native.onBatteryPower = true;
  native.emit("on-battery");
  native.emit("thermal-state-change", { state: "critical" });
  expect(await power.getSystemIdleTime()).toBe(31);
  expect(events).toEqual(["resume", true, "critical"]);
  expect(first).not.toHaveBeenCalled();
  power.removeAllListeners();
  expect(native.eventNames()).toEqual([]);
});

it("sends retirement before clearing and never clears on failed delivery", async () => {
  const order: string[] = [];
  const disconnect = createMcpServerDisconnectedSink({
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (_channel, payload) => {
      const { serverId } = payload as { serverId: string };
      order.push(serverId);
      if (serverId === "bad") throw new Error("delivery failed");
    } } }],
    fromPartition: name => ({ clearStorageData: async () => { order.push(name); } }),
  });
  queueMicrotask(() => order.push("replacement"));
  disconnect("external");
  disconnect("bad");
  disconnect("plugin");
  await Promise.resolve();
  expect(order).toEqual(["external", mcpAppPartitionName("external"), "bad", "plugin", mcpAppPartitionName("plugin"), "replacement"]);
});

it("mirrors a Resume before waking waiters and acknowledges only retained generations", async () => {
  const mirror = new BrowserHandbacks();
  const assembly = Promise.resolve().then(async () => {
    while (mirror.deliveryPending) await mirror.deliveryPending;
    return mirror.pending("s");
  });
  mirror.resume("s", "tab", "first");
  const first = await assembly;
  expect(mirror.deliveryPending).toBeUndefined();
  expect(first).toEqual([{ tabId: "tab", id: "first" }]);
  mirror.resume("s", "tab", "second");
  await Promise.resolve();
  mirror.acknowledge("s", first);
  expect(mirror.pending("s")).toEqual([{ tabId: "tab", id: "second" }]);
  expect(mirror.pending("other")).toEqual([]);
  mirror.clear();
  await Promise.resolve();
  expect(mirror.pending("s")).toEqual([]);
});

it("returns notification acceptance and the exact surface generation from the delivered copy", async () => {
  const { deliverNotice } = await import("../desktop-loopback.js");
  const toast = { surfaceId: "2", generation: 9 };
  const deliver = vi.fn(() => ({ accepted: true, toast }));
  const cue = { kind: "turn-end" as const, title: "title", body: "before", contextRef: { sessionId: "s" } };
  const pending = deliverNotice({ deliver }, cue);
  cue.body = "after";
  expect(deliver).not.toHaveBeenCalled();
  const result = await pending;
  expect(deliver).toHaveBeenCalledWith({ ...cue, body: "before" });
  expect(result).toEqual({ accepted: true, toast });
  expect(result.toast).not.toBe(toast);
});

it("round trips proxy resolution, availability and encrypted bytes with re-encryption metadata", async () => {
  const { desktopProxy, desktopEncryption } = await import("../desktop-loopback.js");
  const native = {
    getSelectedStorageBackend: () => "unknown" as const,
    isAsyncEncryptionAvailable: async () => true,
    encryptStringAsync: async (text: string) => Buffer.from(text),
    decryptStringAsync: async (bytes: Buffer) => ({ shouldReEncrypt: true, result: bytes.toString() }),
  };
  const port = desktopEncryption(native);
  expect(await port.isAsyncEncryptionAvailable()).toBe(true);
  expect(port.getSelectedStorageBackend()).toBe("unknown");
  const bytes = await port.encryptStringAsync("fixture\n한글");
  const decrypted = port.decryptStringAsync(bytes);
  bytes.fill(0);
  expect(await decrypted).toEqual({ result: "fixture\n한글", shouldReEncrypt: true });
  const resolve = desktopProxy(async url => url.startsWith("https:") ? "DIRECT" : "PROXY example.invalid");
  expect(await Promise.all([resolve("https://example.invalid"), resolve("http://example.invalid")])).toEqual(["DIRECT", "PROXY example.invalid"]);
});

it("initializes the presenter before cues and preserves unsupported status", async () => {
  const { desktopPresenter } = await import("../desktop-loopback.js");
  const initialize = vi.fn(() => false);
  const reply = desktopPresenter(initialize)();
  expect(initialize).not.toHaveBeenCalled();
  expect(await reply).toBe(false);
  expect(initialize).toHaveBeenCalledOnce();
});

it("waits for the wake observed just before scheduler stop", async () => {
  const native = Object.assign(new EventEmitter(), { onBatteryPower: false, getSystemIdleTime: () => 0 });
  const write = deferred<void>();
  const recordPausedOneShotMisses = vi.fn(async (_now: Date, done: () => void) => {
    if (recordPausedOneShotMisses.mock.calls.length > 1) await write.promise;
    done();
  });
  const store = { listActive: () => [], recordPausedOneShotMisses } as unknown as RoutinesStore;
  const scheduler = new RoutinesScheduler(store, async () => [], createDesktopPower(native));
  scheduler.start();
  await afterQueuedCallbacks();
  native.emit("resume");
  const stopped = vi.fn();
  const stopping = scheduler.stop().then(stopped);
  await afterQueuedCallbacks();
  write.resolve();
  expect(stopped).not.toHaveBeenCalled();
  await stopping;
  expect(recordPausedOneShotMisses).toHaveBeenCalledTimes(2);
  expect(native.listenerCount("resume")).toBe(0);
});

it("preserves observed power events across immediate disposal without notifying a replacement", async () => {
  const native = Object.assign(new EventEmitter(), { onBatteryPower: false, getSystemIdleTime: () => 0 });
  const power = createDesktopPower(native);
  const events: string[] = [];
  const replacement = vi.fn();
  const names = ["suspend", "resume", "on-ac", "on-battery", "thermal-state-change"];
  for (const name of names) {
    power.on(name, () => events.push(name));
    native.emit(name, "critical");
    power.removeAllListeners(name);
    power.on(name, replacement);
  }
  await afterQueuedCallbacks();
  expect(events).toEqual(names);
  expect(replacement).not.toHaveBeenCalled();
  power.removeAllListeners();
});

it("leaves even a fragmented completion intact for the presenter", async () => {
  const { deliverNotice } = await import("../desktop-loopback.js");
  const deliver = vi.fn((_cue: import("../../main/notification-service.js").FireOptions) => ({ accepted: true }));
  const body = `**answer**\n${"😀".repeat(CORE_FRAME_BYTES_MAX / 4)}`;
  await deliverNotice({ deliver }, { kind: "turn-end", title: "done", body });
  expect(deliver.mock.calls[0]?.[0]?.body === body).toBe(true);
});

it("presents fragmented and short notices in send order with their original context", async () => {
  const { deliverNotice, postNotice } = await import("../desktop-loopback.js");
  const seen: string[] = [];
  const service = { deliver: (cue: import("../../main/notification-service.js").FireOptions) => {
    seen.push(cue.contextRef?.sessionId ?? cue.kind);
    return { accepted: true };
  } };
  const first = deliverNotice(service, { kind: "routine", title: "First", body: "x".repeat(CORE_FRAME_BYTES_MAX) });
  const contextRef = { sessionId: "second" };
  const second = postNotice(service, { kind: "system", title: "Next", body: "short", contextRef });
  contextRef.sessionId = "changed";
  await Promise.resolve();
  const presented = [...seen];
  await Promise.all([first, second]);
  expect(presented).toEqual(["routine", "second"]);
  expect(seen).toEqual(["routine", "second"]);
});

it("continues the notice stream after a presenter error", async () => {
  const { deliverNotice } = await import("../desktop-loopback.js");
  const deliver = vi.fn(() => ({ accepted: true })).mockImplementationOnce(() => { throw new Error("offline"); });
  const cue = { kind: "system" as const, title: "Title", body: "Body" };
  const first = deliverNotice({ deliver }, cue);
  const next = deliverNotice({ deliver }, cue);
  await expect(first).rejects.toThrow("offline");
  await expect(next).resolves.toEqual({ accepted: true });
  expect(deliver).toHaveBeenCalledTimes(2);
});

it("isolates a rejected fragment send and delivers the following notice once", async () => {
  const { deliverNotice } = await import("../desktop-loopback.js");
  const deliver = vi.fn(() => ({ accepted: true }));
  const cue = { kind: "system" as const, title: "Next", body: "Body" };
  const send = LoopbackTransport.prototype.send;
  const spy = vi.spyOn(LoopbackTransport.prototype, "send")
    .mockImplementationOnce(send)
    .mockImplementationOnce(() => { throw new Error("send rejected"); });
  try {
    const failed = deliverNotice({ deliver }, { ...cue, body: "x".repeat(CORE_FRAME_BYTES_MAX) });
    const next = deliverNotice({ deliver }, cue);
    await expect(failed).rejects.toThrow("send rejected");
    await expect(next).resolves.toEqual({ accepted: true });
    expect(deliver).toHaveBeenCalledExactlyOnceWith(cue);
    // Two fragment attempts, then only the next request and its reply.
    expect(spy).toHaveBeenCalledTimes(4);
  } finally {
    spy.mockRestore();
  }
});

it("leaves no burst waiting for a previous receipt at teardown", async () => {
  const { deliverNotice } = await import("../desktop-loopback.js");
  const deliver = vi.fn(() => ({ accepted: true }));
  const pending = Array.from({ length: 128 }, (_, i) =>
    deliverNotice({ deliver }, { kind: "system", title: String(i), body: "Body" }));
  await Promise.resolve();
  const presented = deliver.mock.calls.length;
  const settled = await Promise.race([Promise.all(pending), afterQueuedCallbacks()]);
  expect(presented).toBe(pending.length);
  expect(settled).toHaveLength(pending.length);
  expect(deliver).toHaveBeenCalledTimes(pending.length);
});

it("rejects an oversized desktop error with bounded detail", async () => {
  const { desktopProxy } = await import("../desktop-loopback.js");
  const proxy = desktopProxy(async () => { throw new Error(`proxy: ${"\u2028".repeat(3_000_000)}`); });
  const failure = await Promise.race([
    proxy("https://example.invalid").catch((error: Error) => error),
    afterQueuedCallbacks().then(() => new Error("caller pending")),
  ]);
  expect(failure).toBeInstanceOf(Error);
  expect((failure as Error).message.startsWith("proxy: ")).toBe(true);
  expect((failure as Error).message.length).toBeLessThanOrEqual(4096);
});

it("settles a caller when even the error reply cannot be sent", async () => {
  const { desktopProxy } = await import("../desktop-loopback.js");
  const send = LoopbackTransport.prototype.send;
  const spy = vi.spyOn(LoopbackTransport.prototype, "send").mockImplementation(function (this: LoopbackTransport, frame) {
    if (!("method" in JSON.parse(frame))) throw new Error("reply lost");
    send.call(this, frame);
  });
  try {
    const proxy = desktopProxy(async () => { throw new Error("lookup failed"); });
    await expect(Promise.race([proxy("https://example.invalid"), afterQueuedCallbacks()])).rejects.toThrow("reply lost");
  } finally {
    spy.mockRestore();
  }
});

it("keeps large escaped requests and replies intact in bounded frames", async () => {
  const { desktopProxy } = await import("../desktop-loopback.js");
  const bytes: number[] = [];
  const send = LoopbackTransport.prototype.send;
  const spy = vi.spyOn(LoopbackTransport.prototype, "send").mockImplementation(function (this: LoopbackTransport, frame) {
    bytes.push(Buffer.byteLength(frame));
    send.call(this, frame);
  });
  try {
    const text = "😀\u2028\u0000".repeat(1_100_000);
    const proxy = desktopProxy(async value => `${value}!`);
    expect(await proxy(text) === `${text}!`).toBe(true);
    expect(bytes.length).toBeGreaterThan(2);
    expect(Math.max(...bytes)).toBeLessThanOrEqual(CORE_FRAME_BYTES_MAX);
  } finally {
    spy.mockRestore();
  }
});

it.each(["corrupt offset", "failed send"])("rejects a fragmented reply on a later %s", async fault => {
  const { desktopProxy } = await import("../desktop-loopback.js");
  const send = LoopbackTransport.prototype.send;
  const spy = vi.spyOn(LoopbackTransport.prototype, "send").mockImplementation(function (this: LoopbackTransport, frame) {
    const part = JSON.parse(frame);
    if (part.method === "$/chunk" && part.params.offset > 0) {
      if (fault === "failed send") throw new Error("reply interrupted");
      part.params.offset = 0;
      return send.call(this, JSON.stringify(part));
    }
    send.call(this, frame);
  });
  try {
    const proxy = desktopProxy(async () => "x".repeat(CORE_FRAME_BYTES_MAX));
    await expect(Promise.race([proxy("https://example.invalid"), afterQueuedCallbacks()]))
      .rejects.toThrow(fault === "failed send" ? "reply interrupted" : "Unexpected message fragment");
  } finally {
    spy.mockRestore();
  }
});

it("leaves out absent members at any depth and keeps every other value as it is", () => {
  const named = JSON.parse('{"__proto__":{"kept":1}}') as object;
  const wire = wireObject({ gone: undefined, list: [{ gone: undefined, zero: 0 }, null, ""], named, off: false });
  expect(JSON.stringify(wire)).toBe('{"list":[{"zero":0},null,""],"named":{"__proto__":{"kept":1}},"off":false}');
  expect(Object.getPrototypeOf(wire.named)).toBe(Object.prototype);
  expect(wire).not.toHaveProperty("gone");
});
