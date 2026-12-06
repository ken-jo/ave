import {
  __resetActiveSandboxCapabilityForTest,
  setActiveSandboxCapability,
  setShellSandboxRequestedAtBoot,
} from "../../permissions/sandbox-capability.js";
import { setProcessPlatform } from "./process-platform.js";

export type HostShellSandboxFixturePlatform = "darwin" | "linux" | "win32";

export function partialWindowsSandbox(): void {
  setProcessPlatform("win32");
  setShellSandboxRequestedAtBoot(true);
  setActiveSandboxCapability({
    kind: "os-sandbox",
    confidence: "verified",
    platform: "win32",
    reason: "partial sandbox",
    confines: { filesystem: true, process: false, network: true },
  });
}

export function requestedSandboxUnavailable(
  platform: HostShellSandboxFixturePlatform,
): void {
  setProcessPlatform(platform);
  __resetActiveSandboxCapabilityForTest();
  setShellSandboxRequestedAtBoot(true);
}
