import { afterEach, expect, it, vi } from "vitest";
import { bootstrap } from "../../desktop-boot.js";

const { host, start } = vi.hoisted(() => ({ host: {}, start: vi.fn() }));
vi.mock("../../boot.js", () => ({ bootstrap: async () => ({ ready: true }) }));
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
