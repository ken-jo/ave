import { testSurface } from "../../../__tests__/support/approval-surface.js";
import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { hostFrameEvent } from "../../../__tests__/test-helpers.js";
import { CHANNELS } from "../../../contract/app-contract.js";
import type { ArtifactShareSnapshot, ArtifactShareStartResult } from "../../../shared/artifact-share.js";
import { securitySettingsGestures } from "../../security-settings-gesture.js";
import { notePressFromAfar } from "../../../main/remote-press.js";

const handlers = new Map<string, (...args: unknown[]) => unknown>();
vi.mock("electron", () => ({
  ipcMain: { handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => handlers.set(channel, fn)) },
}));
const { shutdownHooks, stopTunnel } = vi.hoisted(() => ({
  shutdownHooks: new Map<string, () => unknown>(),
  stopTunnel: vi.fn(async (_feature: string) => undefined),
}));
vi.mock("../../../main/app-shutdown.js", () => ({ registerShutdownHook: (name: string, run: () => unknown) => shutdownHooks.set(name, run) }));
vi.mock("../../../main/ngrok-tunnel.js", () => ({ isNgrokInstalled: () => true, startNgrokTunnel: vi.fn(), stopNgrokTunnel: stopTunnel }));

const channels = CHANNELS.artifactShare;
const intent = { inputOrigin: "user-keyboard", userActivation: true };
const share = { mode: "private", minutes: 60, title: "Page", content: { kind: "html", html: "<p>x</p>" } };
const service = {
  snapshot: vi.fn((): ArtifactShareSnapshot => ({ state: "idle" })),
  start: vi.fn(async (): Promise<ArtifactShareStartResult> => ({ ok: true })),
  stop: vi.fn(async () => undefined),
};

function call(channel: string, event: unknown, payload?: unknown) {
  const found = handlers.get(channel);
  if (!found) throw new Error(`Missing IPC handler: ${channel}`);
  return found(event, payload);
}

async function register() {
  const { registerArtifactShareHandlers } = await import("../artifact-share.js");
  let changed: () => void = () => undefined;
  const send = vi.fn();
  const contents = Object.assign(new EventEmitter(), { mainFrame: hostFrameEvent().senderFrame, isDestroyed: () => false, send });
  const window = { isDestroyed: () => false, webContents: contents };
  registerArtifactShareHandlers({ getMainWindow: () => window, getAppWindows: () => [window] } as never, (onChanged) => { changed = onChanged; return service; });
  testSurface(contents);
  securitySettingsGestures.observe(contents as never);
  const click = () => { contents.emit("before-mouse-event", {}, { type: "mouseUp" }); };
  return { contents, click, send, changed: () => changed(), event: { sender: contents, senderFrame: contents.mainFrame } };
}

beforeEach(() => {
  handlers.clear();
  shutdownHooks.clear();
  vi.clearAllMocks();
});

describe("artifact share IPC", () => {
  it("starts on a click in the app window and spends the click", async () => {
    const { click, event } = await register();
    click();
    expect(await call(channels.start, event, { share, intent })).toEqual({ ok: true });
    expect(service.start).toHaveBeenCalledWith(expect.objectContaining({ mode: "private", minutes: 60 }));
    expect(await call(channels.start, event, { share, intent })).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(service.start).toHaveBeenCalledTimes(1);
  });

  it("starts once on a press at a paired computer that opened this one", async () => {
    const { event } = await register();
    notePressFromAfar(event.sender as never, channels.start);
    expect(await call(channels.stopOther, event, { intent })).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(await call(channels.start, event, { share, intent })).toEqual({ ok: true });
    expect(await call(channels.start, event, { share, intent })).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(service.start).toHaveBeenCalledTimes(1);
    expect(stopTunnel).not.toHaveBeenCalled();
  });

  it("starts nothing without a native click, even when the page claims one", async () => {
    const { click, event } = await register();
    expect(await call(channels.start, event, { share, intent })).toEqual({ ok: false, error: "user-keyboard-required" });
    click();
    expect(await call(channels.start, event, { share })).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(await call(channels.stopOther, event, {})).toEqual({ ok: false, error: "user-keyboard-required" });
    expect(service.start).not.toHaveBeenCalled();
    expect(stopTunnel).not.toHaveBeenCalled();
  });

  it("refuses every call from a rendered page or a page of another origin", async () => {
    const { contents, click } = await register();
    const frames = [{ url: "https://example.com/" }, { ...hostFrameEvent().senderFrame }, undefined];
    for (const senderFrame of frames) {
      click();
      for (const channel of [channels.snapshot, channels.start, channels.stop, channels.stopOther, channels.ngrokInstalled]) {
        expect(await call(channel, { sender: contents, senderFrame }, { share, intent }), channel).toEqual({ ok: false, error: "unauthorized-frame" });
      }
    }
    expect(service.start).not.toHaveBeenCalled();
    expect(service.stop).not.toHaveBeenCalled();
    expect(service.snapshot).not.toHaveBeenCalled();
  });

  it("refuses an artifact it cannot check", async () => {
    const { click, event } = await register();
    click();
    expect(await call(channels.start, event, { share: { ...share, content: { kind: "file", path: "C:\\Users\\alice\\a.txt" } }, intent })).toEqual({ ok: false, error: "input-invalid" });
    expect(service.start).not.toHaveBeenCalled();
  });

  it("ends the other feature's connection only, and the share when the app quits", async () => {
    const { click, event } = await register();
    click();
    await call(channels.stopOther, event, { intent });
    expect(stopTunnel.mock.calls).toEqual([["worker-link"]]);
    await shutdownHooks.get("artifact-share")?.();
    expect(service.stop).toHaveBeenCalledTimes(1);
  });

  it("tells the windows that something changed without saying what", async () => {
    const { changed, send } = await register();
    changed();
    expect(send.mock.calls).toEqual([[channels.changed, undefined]]);
  });
});
