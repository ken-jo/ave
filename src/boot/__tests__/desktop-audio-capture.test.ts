import { afterEach, describe, expect, it, vi } from "vitest";
import { AudioCaptureService } from "../../main/audio-capture.js";
import { ElectronAudioCaptureSurface } from "../../main/audio-capture-surface.js";
import channels from "../../shared/audio-capture-channels.json" with { type: "json" };
import { desktopAudioCapture } from "../desktop-audio-capture.js";

const native = vi.hoisted(() => ({
  handle: new Map<string, (event: { sender: { id: number } }, payload?: unknown) => unknown>(),
  on: new Map<string, (event: { sender: { id: number } }, payload: unknown) => void>(),
  destroy: vi.fn(),
  load: vi.fn(async () => {}),
  send: vi.fn<(channel: string, requestId: string) => void>(),
}));
vi.mock("electron", () => ({
  BrowserWindow: class {
    webContents = { id: 1, send: native.send };
    on() {}
    loadFile = native.load;
    isDestroyed = () => false;
    destroy = native.destroy;
  },
  ipcMain: { handle: native.handle.set.bind(native.handle), on: native.on.set.bind(native.on) },
  session: { fromPartition: vi.fn() },
}));
vi.mock("electron-audio-loopback", () => ({ initMain: vi.fn() }));
vi.mock("../../main/main-paths.js", () => ({ runtimeAssetPath: (name: string) => name }));
vi.mock("../../main/preload-bundles.js", () => ({ preloadPreferences: () => ({}) }));

const event = { sender: { id: 1 } };
const request = { sampleRate: 16000, frameMs: 40, microphone: true, systemAudio: true };

afterEach(() => { vi.clearAllMocks(); });

describe("desktop audio capture", () => {
  it("destroys the native window when stopped before startup reports ready", async () => {
    const service = new AudioCaptureService(new ElectronAudioCaptureSurface());
    const capture = desktopAudioCapture(() => service);
    const controller = new AbortController();
    const pending = capture.start(request, controller.signal);
    const cancelled = expect(pending).rejects.toMatchObject({ code: "cancelled" });
    await vi.waitFor(() => expect(native.load).toHaveBeenCalledOnce());
    controller.abort();
    await cancelled;
    try {
      await vi.waitFor(() => expect(native.destroy).toHaveBeenCalledOnce());
      expect(native.handle.get(channels.getRequest)?.(event)).toBeNull();
      expect(service.busy).toBe(false);
    } finally {
      native.handle.get(channels.ready)?.(event, { opened: { microphone: false, systemAudio: true } });
    }
  });

  it("delivers native PCM after the start request is revoked", async () => {
    const service = new AudioCaptureService(new ElectronAudioCaptureSurface());
    const capture = desktopAudioCapture(() => service);
    const controller = new AbortController();
    const { signal } = controller;
    const devices = [{ deviceId: "built-in", label: "Internal microphone" }];
    const listing = capture.list(signal);
    await vi.waitFor(() => expect(native.send).toHaveBeenCalledOnce());
    const requestId = native.send.mock.calls[0]?.[1];
    native.on.get(channels.devices)?.(event, { requestId, devices });
    await expect(listing).resolves.toEqual(devices);

    const pending = capture.start(request, signal);
    await vi.waitFor(() => expect(native.handle.get(channels.getRequest)?.(event)).toMatchObject(request));
    const opened = { microphone: false, systemAudio: true };
    native.handle.get(channels.ready)?.(event, { opened });
    const handle = await pending;
    expect(handle.captureId).toMatch(/^capture-/);
    expect(handle.opened).toEqual(opened);
    const frame = vi.fn();
    const end = vi.fn();
    handle.onFrame(frame);
    handle.onEnd(end);
    controller.abort(new Error("permission-revoked: unrelated rule saved"));
    expect(service.busy).toBe(true);
    expect(end).not.toHaveBeenCalled();
    native.on.get(channels.frame)?.(event, { seq: 1, samples: new Float32Array([0.5]), peak: 0.5 });
    await vi.waitFor(() => expect(frame).toHaveBeenCalledWith({ seq: 1, pcm: new Uint8Array([0, 64]), peak: 0.5 }));
    await handle.stop();
    await vi.waitFor(() => expect(end).toHaveBeenCalledWith({ reason: "stopped" }));
  });
});
