import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { componentStartConfinement } from "../component-start-confinement.js";
import { assertExtensionStartAllowed } from "../../permissions/os-sandbox.js";
import { setProvenLinuxHolderRoute } from "../../permissions/linux-holder-route.js";
import { __resetMacExtensionPlanForTest, __resetSandboxRequestedAtBootForTest, setMacExtensionPlan, setPluginWorkerConfinementRequestedAtBoot } from "../../permissions/sandbox-capability.js";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import { registerSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { configureHostResources } from "../../main/host-resources.js";
import { _resetAveHomePrivacyForTest, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";

type Plan = Parameters<typeof setMacExtensionPlan>[0];
const READY: Plan = { platform: "darwin", requestedBackend: "mxc", selectedBackend: "mxc", readiness: "ready", reason: "ready", egressIdentity: "shared" };

describe("componentStartConfinement", () => {
  beforeEach(() => vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", ""));
  afterEach(() => {
    vi.unstubAllEnvs();
    registerSourceHostResources();
    setProvenLinuxHolderRoute(undefined);
    __resetMacExtensionPlanForTest();
    __resetSandboxRequestedAtBootForTest();
    _resetAveHomePrivacyForTest();
  });

  it.each(["win32", "darwin", "linux"] as const)("reports off on %s where the gate lets the program start on the host", (platform) => {
    setProcessPlatform(platform);
    expect(() => assertExtensionStartAllowed()).not.toThrow();
    expect(componentStartConfinement()).toBe("off");
  });

  it.each(["win32", "darwin", "linux"] as const)("reports ask on %s when confinement was requested and no container is available", (platform) => {
    setProcessPlatform(platform);
    setAveHomePrivacyAtBoot({ enforcement: "win32-dacl", home: "C:\\example", sid: "S-1-5-21-1" });
    setPluginWorkerConfinementRequestedAtBoot(true);
    expect(componentStartConfinement()).toBe("ask");
  });

  it("follows the container check on macOS from refused to contained", () => {
    setProcessPlatform("darwin");
    setPluginWorkerConfinementRequestedAtBoot(true);
    setMacExtensionPlan({ ...READY, selectedBackend: "none", readiness: "checking", reason: "checking"  });
    expect(componentStartConfinement()).toBe("refused");
    setMacExtensionPlan(READY);
    expect(componentStartConfinement()).toBe("contained");
  });

  it("reports contained on Linux once the holder route is proven", () => {
    setProcessPlatform("linux");
    setPluginWorkerConfinementRequestedAtBoot(true);
    setProvenLinuxHolderRoute({} as Parameters<typeof setProvenLinuxHolderRoute>[0]);
    expect(componentStartConfinement()).toBe("contained");
  });

  it.each([
    ["an installed app", true, "", "contained-or-ask"],
    ["an installed app with forced confinement", true, "1", "contained-or-refused"],
    ["a development build", false, "", "contained-or-refused"],
  ] as const)("on Windows with a ready container, %s", (_label, isPackaged, forced, expected) => {
    setProcessPlatform("win32");
    setPluginWorkerConfinementRequestedAtBoot(true);
    vi.stubEnv("AVE_PLUGIN_WORKER_CONFINEMENT", forced);
    // The published plan is read the same way on both systems.
    setMacExtensionPlan(READY);
    configureHostResources({ resourcePath: resolve("resources"), isPackaged });
    expect(componentStartConfinement()).toBe(expected);
  });

  it("reports refused on Windows when the Ave folder check gave no answer, even with confinement off", () => {
    setProcessPlatform("win32");
    setAveHomePrivacyAtBoot({ enforcement: "none", home: "C:\\example", category: "helper-unavailable", reason: "fixture" });
    expect(componentStartConfinement()).toBe("refused");
  });
});
