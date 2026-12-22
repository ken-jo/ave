import { turnExtensionPolicyContext, unattendedApprovalDenial } from "../../shared/turn-extension-policy.js";
import { EventEmitter } from "node:events";
import { expect, it, vi } from "vitest";
import { createDesktopPower, desktopDisconnect } from "../desktop-loopback.js";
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
  native.emit("thermal-state-change", "critical");
  expect(events).toEqual([]);
  expect(await power.getSystemIdleTime()).toBe(31);
  expect(events).toEqual(["resume", true, "critical"]);
  expect(first).not.toHaveBeenCalled();
  power.removeAllListeners();
  expect(native.eventNames()).toEqual([]);
});

it("sends retirement before clearing and never clears on failed delivery", async () => {
  const order: string[] = [];
  const disconnect = desktopDisconnect(createMcpServerDisconnectedSink({
    getAllWindows: () => [{ isDestroyed: () => false, webContents: { send: (_channel, payload) => {
      const { serverId } = payload as { serverId: string };
      order.push(serverId);
      if (serverId === "bad") throw new Error("delivery failed");
    } } }],
    fromPartition: name => ({ clearStorageData: async () => { order.push(name); } }),
  }));
  disconnect("external");
  disconnect("bad");
  disconnect("plugin");
  expect(order).toEqual([]);
  await Promise.resolve();
  expect(order).toEqual(["external", mcpAppPartitionName("external"), "bad", "plugin", mcpAppPartitionName("plugin")]);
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

it("waits for host partition cleanup and propagates a failure without presenting UI", async () => {
  const { desktopCleanup } = await import("../desktop-loopback.js");
  const clear = vi.fn(async (name: string) => { if (name === "busy") throw new Error("busy"); });
  const cleanup = desktopCleanup(clear);
  await turnExtensionPolicyContext.run({ allowExternalHooks: false, unattendedStage: true }, async () => {
    expect(unattendedApprovalDenial()).toBe("unattended-approval-denied");
    await cleanup("retired");
  });
  expect(clear).toHaveBeenCalledWith("retired");
  await expect(cleanup("busy")).rejects.toThrow("busy");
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
