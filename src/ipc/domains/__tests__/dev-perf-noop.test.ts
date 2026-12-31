import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CHANNELS } from "../../../contract/app-contract.js";
import { desktopCalls } from "../../../boot/desktop-loopback.js";
import { createLoopbackCalls } from "../../../core-protocol/loopback-method.js";
import { registerDevHandlers } from "../dev.js";

const state = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  hostSender: true,
}));
vi.mock("electron", () => ({ ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => state.handlers.set(channel, handler) } }));
vi.mock("../../gated.js", () => ({
  admitHostRendererSender: () => state.hostSender,
  UNAUTHORIZED_FRAME: { ok: false, error: "unauthorized-frame" },
}));

beforeEach(() => {
  state.handlers.clear();
  state.hostSender = true;
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });

const deps = { settingsService: { get: () => ({}) } } as never;

it("registers no IPC bench handler outside the E2E runtime", () => {
  vi.stubEnv("AVE_E2E", "");
  registerDevHandlers(deps);
  expect(state.handlers.has(CHANNELS.dev.getPreflightStatus)).toBe(true);
  expect(state.handlers.has(CHANNELS.dev.perfNoop)).toBe(false);
  expect(state.handlers.has(CHANNELS.dev.perfCoreNoop)).toBe(false);
});

it("requires both E2E markers, not AVE_E2E alone", () => {
  vi.stubEnv("AVE_E2E", "1");
  vi.stubEnv("NODE_ENV", "production");
  registerDevHandlers(deps);
  expect(state.handlers.has(CHANNELS.dev.perfNoop)).toBe(false);
  expect(state.handlers.has(CHANNELS.dev.perfCoreNoop)).toBe(false);
});

it("answers both probes identically and crosses app/invoke only on the core path", async () => {
  vi.stubEnv("AVE_E2E", "1");
  vi.stubEnv("NODE_ENV", "test");
  const frame = vi.fn();
  vi.spyOn(desktopCalls, "request").mockImplementation(createLoopbackCalls(true, frame).request);
  registerDevHandlers(deps);
  expect(state.handlers.get(CHANNELS.dev.perfNoop)?.({})).toEqual({ ok: true });
  expect(frame).not.toHaveBeenCalled();
  await expect(state.handlers.get(CHANNELS.dev.perfCoreNoop)?.({})).resolves.toEqual({ ok: true });
  expect(frame).toHaveBeenCalledWith("app/invoke", expect.any(Number));
});

it("refuses a sender that is not the host renderer", () => {
  vi.stubEnv("AVE_E2E", "1");
  vi.stubEnv("NODE_ENV", "test");
  state.hostSender = false;
  registerDevHandlers(deps);
  expect(state.handlers.get(CHANNELS.dev.perfNoop)?.({})).toEqual({ ok: false, error: "unauthorized-frame" });
  expect(state.handlers.get(CHANNELS.dev.perfCoreNoop)?.({})).toEqual({ ok: false, error: "unauthorized-frame" });
});
