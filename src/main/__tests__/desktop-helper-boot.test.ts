import { afterEach, expect, it, vi } from "vitest";
import { bootstrap } from "../../desktop-boot.js";

const { host, start, error } = vi.hoisted(() => ({ host: {}, start: vi.fn(), error: vi.fn() }));
vi.mock("../../lib/logger.js", () => ({ createLogger: () => ({ error }) }));
vi.mock("../../boot.js", () => ({ bootstrap: vi.fn(async () => ({ ready: true })) }));
vi.mock("../../boot/desktop-host-runtime.js", () => ({ createDesktopBootHost: () => host }));
vi.mock("../../shared/ave-home.js", () => ({ getWindowsDesktopHomeSeal: vi.fn() }));
vi.mock("../../shared/windows-boot-path-facts.js", () => ({
  withWindowsBootPathFacts: (_worker: string, run: () => Promise<unknown>) => run(),
}));
vi.mock("../main-paths.js", () => ({ mainDir: "." }));
vi.mock("../host-instance-lock.js", () => ({ acquireHostInstanceLock: vi.fn() }));
vi.mock("../app-state.js", () => ({ isAppQuitRequested: () => false }));
vi.mock("../desktop-helper.js", () => ({ startDesktopHelper: start }));

const originalPlatform = process.platform;
afterEach(() => {
  Object.defineProperty(process, "platform", { value: originalPlatform });
  vi.unstubAllEnvs();
  start.mockClear();
  error.mockClear();
});

it("forwards the sandbox check callback when starting the desktop helper", async () => {
  Object.defineProperty(process, "platform", { value: "linux" });
  vi.stubEnv("AVE_HELPER_DAEMON", "1");
  const { bootstrap: bootstrapHost } = await import("../../boot.js");
  const onSandboxCheckStarted = vi.fn();
  const getMainWindow = () => null;
  await bootstrap(".", null, getMainWindow, "interactive", undefined, false, onSandboxCheckStarted);
  expect(bootstrapHost).toHaveBeenLastCalledWith(".", null, getMainWindow, "interactive", host, undefined, onSandboxCheckStarted);
  expect(start).toHaveBeenCalledWith(host);
});

it.each([
  ["win32", "interactive", undefined, 0],
  ["win32", "interactive", "0", 0],
  ["win32", "interactive", "1", 1],
  ["win32", "headless", "1", 0],
  ["linux", "interactive", undefined, 0],
  ["linux", "interactive", "0", 0],
  ["linux", "interactive", "1", 1],
  ["linux", "headless", "1", 0],
  ["darwin", "interactive", undefined, 0],
  ["darwin", "interactive", "0", 0],
  ["darwin", "interactive", "1", 1],
  ["darwin", "headless", "1", 0],
  ["freebsd", "interactive", "1", 0],
] as const)("gates the desktop helper on %s %s with opt-in %s", async (platform, launch, value, calls) => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.stubEnv("AVE_HELPER_DAEMON", value);
  await expect(bootstrap(".", null, () => null, launch)).resolves.toEqual({ ready: true });
  expect(start).toHaveBeenCalledTimes(calls);
  if (calls) expect(start).toHaveBeenCalledWith(host);
});

it("reports optional helper failure and returns the initialized services", async () => {
  Object.defineProperty(process, "platform", { value: "win32" });
  vi.stubEnv("AVE_HELPER_DAEMON", "1");
  const failure = new Error("Handshake failed");
  start.mockRejectedValueOnce(failure);
  await expect(bootstrap(".", null, () => null, "interactive")).resolves.toEqual({ ready: true });
  expect(error).toHaveBeenCalledWith({ err: failure }, expect.any(String));
});

it("preserves boot cancellation during helper startup", async () => {
  Object.defineProperty(process, "platform", { value: "win32" });
  vi.stubEnv("AVE_HELPER_DAEMON", "1");
  const controller = new AbortController();
  const reason = new Error("Startup cancelled");
  start.mockImplementationOnce(async () => {
    controller.abort(reason);
    throw new Error("Handshake interrupted");
  });
  await expect(bootstrap(".", null, () => null, "interactive", controller.signal)).rejects.toBe(reason);
});
