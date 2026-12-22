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
