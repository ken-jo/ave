import { describe, expect, it, vi } from "vitest";
import { createLoopbackCalls } from "../../core-protocol/loopback-method.js";
import type { DockSurfaceEvent, FloatingDockSurface, ResolvedFloatingSurface } from "../../main/floating-dock.js";
import { desktopFloatingDock } from "../desktop-loopback.js";

const declared: ResolvedFloatingSurface = {
  pluginId: "fixture", extensionId: "panel", title: "Panel",
  payload: { serverId: "fixture", generationId: "generation", resourceUri: "ui://fixture/panel" },
};

function setup() {
  const frames: string[] = [];
  const calls = createLoopbackCalls(true, method => frames.push(method));
  let dispatch!: (event: DockSurfaceEvent) => void;
  const surface = {
    workArea: () => ({ x: 0, y: 0, width: 1920, height: 1080 }),
    show: vi.fn(), setBounds: vi.fn(), hide: vi.fn(), mountSlot: vi.fn<FloatingDockSurface["mountSlot"]>(), resizeSlot: vi.fn(),
    retitleSlot: vi.fn(), unmountSlot: vi.fn(), setActivity: vi.fn(), setAppearance: vi.fn(),
    onSurfaceEvent: (listener) => { dispatch = listener; },
  } satisfies FloatingDockSurface & { setAppearance: () => void };
  const { port, resize } = desktopFloatingDock(() => surface, calls);
  return { calls, frames, port, resize, surface, fire: (event: DockSurfaceEvent) => dispatch(event) };
}

const appearance = { terminalFontFamily: "Mono" };
const attach = (port: ReturnType<typeof setup>["port"], owner: AbortSignal, resolved = declared) =>
  port.attach(resolved, 999, appearance, owner, owner, () => {});

describe("floating dock presentation boundary", () => {
  it("mounts a serialized declared surface after checking authority, updates height and title, and delivers user detach", async () => {
    const { port, resize, surface, fire, frames } = setup();
    const owner = new AbortController();
    const handle = await attach(port, owner.signal);
    expect(surface.mountSlot).toHaveBeenCalledWith(handle.panelId, declared, 480);
    expect(surface.mountSlot.mock.calls[0][1]).not.toBe(declared);
    expect(frames).toEqual(["ui/dock", "effect/check", "effect/check", "ui/dock"]);
    const detached = vi.fn();
    handle.onDetached(detached);
    resize(declared.pluginId, handle.panelId, 220);
    await vi.waitFor(() => expect(handle.height).toBe(220));
    await port.retitle(handle.panelId, "녹음");
    expect(surface.retitleSlot).toHaveBeenCalledWith(handle.panelId, "녹음");
    fire({ kind: "dock-closed" });
    await vi.waitFor(() => expect(detached).toHaveBeenCalledExactlyOnceWith("user-closed"));
    handle.onDetached(detached);
    expect(detached).toHaveBeenLastCalledWith("user-closed");
    await handle.detach();
    expect(surface.unmountSlot).toHaveBeenCalledTimes(1);
  });

  it("refuses lost authority before mounting and retires only the old generation", async () => {
    const { port, surface } = setup();
    const owner = new AbortController();
    await expect(port.attach(declared, 200, appearance, owner.signal, owner.signal, () => {
      throw new Error("authority-lost");
    })).rejects.toThrow("authority-lost");
    expect(surface.mountSlot).not.toHaveBeenCalled();
    const old = await attach(port, owner.signal);
    const detached = vi.fn();
    old.onDetached(detached);
    owner.abort();
    const next = await attach(port, new AbortController().signal, {
      ...declared, payload: { ...declared.payload, generationId: "replacement" },
    });
    expect(next.panelId).not.toBe(old.panelId);
    await vi.waitFor(() => expect(detached).toHaveBeenCalledExactlyOnceWith("plugin-stopped"));
    expect(surface.unmountSlot).toHaveBeenCalledExactlyOnceWith(old.panelId);
  });

  it.each(["main", "core"] as const)("retires live slots when %s disconnects", async side => {
    const { calls, port, surface } = setup();
    const handle = await attach(port, new AbortController().signal);
    const detached = vi.fn();
    handle.onDetached(detached);
    calls.close(side);
    await vi.waitFor(() => expect(detached).toHaveBeenCalledExactlyOnceWith("host-shutdown"));
    expect(surface.hide).toHaveBeenCalledOnce();
  });
});
