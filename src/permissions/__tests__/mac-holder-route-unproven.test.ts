import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../shared/container-platform.js", async (actual) => {
  const real = await actual<typeof import("../../shared/container-platform.js")>();
  return { ...real, isContainerHolderRouteEnabled: (platform: NodeJS.Platform) => platform === "darwin" || real.isContainerHolderRouteEnabled(platform) };
});

import { configureHostResources } from "../../main/host-resources.js";
import { assertLocalEmbeddingRuntime } from "../../main/memory-map/local-runtime.js";
import { initializeAsrtSandbox, isOfflineHolderConfinementActive, isPluginWorkerConfinementActive, resetAsrtSandbox } from "../asrt-sandbox.js";
import { spawnConfinedChild } from "../confined-child.js";
import { ExtensionStartConsentRequiredError } from "../extension-start-consent.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetMacExtensionPlanForTest, __resetSandboxRequestedAtBootForTest, getHostShellExecutionPlan,
  setActiveSandboxCapability, setContainerShellSubstrate, setMacExtensionPlan, setMacHolderCapability, setPluginWorkerConfinementRequestedAtBoot, setShellSandboxRequestedAtBoot,
} from "../sandbox-capability.js";
import { spawnWorker } from "../worker-spawn.js";

describe.runIf(process.platform === "darwin")("macOS holder route on, holder capability unproven", () => {
  beforeAll(async () => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    setShellSandboxRequestedAtBoot(true);
    setPluginWorkerConfinementRequestedAtBoot(true);
    await initializeAsrtSandbox({ allowedDomains: [] }, async () => false);
    setActiveSandboxCapability({ platform: "darwin", kind: "asrt", confidence: "verified", reason: "Active sandbox",
      confines: { filesystem: true, process: true, network: true } });
    setContainerShellSubstrate("darwin", { state: "available" });
    setMacHolderCapability({ state: "unavailable", reason: "holder-start-failed" });
    setMacExtensionPlan({ platform: "darwin", requestedBackend: "mxc", selectedBackend: "none", readiness: "unavailable", reason: "holder-start-failed", egressIdentity: "shared" } as never);
  });
  afterAll(async () => {
    await resetAsrtSandbox();
    __resetMacExtensionPlanForTest();
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
  });

  it("reports extension and offline confinement unavailable", () => {
    expect(isPluginWorkerConfinementActive()).toBe(false);
    expect(isOfflineHolderConfinementActive()).toBe(false);
  });

  it("asks the no-backend consent for a worker start", async () => {
    await expect(spawnWorker({ pluginId: "route-probe", workerId: "w", command: "/bin/echo", control: "output-only-v1" }))
      .rejects.toBeInstanceOf(ExtensionStartConsentRequiredError);
  });

  it("refuses an offline host child and local inference with the named reason", async () => {
    await expect(spawnConfinedChild({
      command: "/bin/echo", args: [], label: "offline-probe", grantMode: "deny-only", stdio: ["pipe", "pipe", "pipe"], baseEnv: {},
      egressOwner: { kind: "worker", role: "worker", pluginId: undefined, instanceId: "offline-probe", network: "offline" },
    })).rejects.toMatchObject({ code: "native-entry-required" });
    expect(() => assertLocalEmbeddingRuntime()).toThrow(expect.objectContaining({ code: "local-runtime-unavailable" }));
  });

  it("gives a user hook no substrate while shell commands stay in the container", () => {
    expect(getHostShellExecutionPlan().identity).toBe("host-shell-execution-plan/v4:darwin:mxc");
    const hook = getHostShellExecutionPlan("default", "hook");
    expect(hook.identity).not.toContain(":asrt");
    expect(hook.substrate).not.toBe("mxc");
    expect(hook.sandboxed).toBe(false);
  });

  it("puts a user hook in the container once the holder capability is proven", () => {
    setMacHolderCapability({ state: "ready" });
    try {
      expect(getHostShellExecutionPlan("default", "hook")).toMatchObject({ identity: "host-shell-execution-plan/v4:darwin:mxc", substrate: "mxc" });
      // The real offline gate, unmocked: local inference is admitted on the holder and nothing else changed.
      expect(isOfflineHolderConfinementActive()).toBe(true);
      expect(() => assertLocalEmbeddingRuntime()).not.toThrow();
    } finally {
      setMacHolderCapability({ state: "unavailable", reason: "holder-start-failed" });
    }
  });
});
