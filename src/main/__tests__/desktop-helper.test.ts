import { afterEach, expect, it, vi } from "vitest";
import { daemonPolicyPin, daemonSigningPolicy } from "../../../scripts/lib/daemon-signature.mjs";
import type { BootHost } from "../../boot/host-runtime.js";
import { startDesktopHelper } from "../desktop-helper.js";

const { warn, supervise } = vi.hoisted(() => ({ warn: vi.fn(), supervise: vi.fn(async () => vi.fn()) }));
vi.mock("../../lib/logger.js", () => ({ createLogger: () => ({ warn }) }));
vi.mock("../helper-daemon.js", () => ({ superviseHelperDaemon: supervise, launchHelperDaemon: vi.fn() }));
vi.mock("../desktop-approval-presentation.js", () => ({ showNativeError: vi.fn() }));

const platform = process.platform;
afterEach(() => {
  Object.defineProperty(process, "platform", { value: platform });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

it.each([
  ["disabled", true], ["disabled", false], ["development", true], ["release", true],
] as const)("checks the %s build pin before supervision (packaged %s)", async (profile, isPackaged) => {
  Object.defineProperty(process, "platform", { value: "darwin" });
  vi.stubEnv("AVE_HELPER_DAEMON", "1");
  vi.stubEnv("AVE_MAC_DAEMON_PROFILE", "release");
  vi.stubGlobal("__AVE_HELPER_DAEMON_SHA256__", "a".repeat(64));
  vi.stubGlobal("__AVE_MAC_DAEMON_POLICY__", daemonPolicyPin(daemonSigningPolicy(profile, "ABCDE12345")));
  const close = vi.fn();
  const host = { isPackaged, resourcePath: ".", close } as unknown as BootHost;
  await startDesktopHelper(host);
  expect(supervise).toHaveBeenCalledTimes(profile === "release" ? 1 : 0);
  if (profile !== "release") {
    expect(host.close).toBe(close);
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/signer.*one-shot/));
  }
});
