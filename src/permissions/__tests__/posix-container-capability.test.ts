import { afterEach, describe, expect, it } from "vitest";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import {
  __resetActiveSandboxCapabilityForTest,
  __resetContainerShellSubstrateForTest,
  __resetSandboxRequestedAtBootForTest,
  clearConfinedPluginChildren,
  clearWrappedMcpServers,
  clearWrappedPluginWorkers,
  detectMxcShellCapability,
  detectPluginWorkerSandboxCapability,
  detectShellSandboxCapability,
  getHostShellExecutionPlan,
  isActiveSandboxFilesystemContained,
  isActiveSandboxFilesystemContainedForPluginEffects,
  isActiveSandboxShellContained,
  isWeakSandbox,
  markMcpServerWrapped,
  markPluginChildConfined,
  markPluginWorkerWrapped,
  posixContainerOnlyCapability,
  resolveReviewerSandboxCacheState,
  resolveReviewerSandboxCapability,
  setActiveSandboxCapability,
  setContainerShellSubstrate,
  setPluginWorkerConfinementRequestedAtBoot,
  setShellSandboxRequestedAtBoot,
} from "../sandbox-capability.js";

const host = process.platform;

afterEach(() => {
  clearConfinedPluginChildren();
  clearWrappedMcpServers();
  clearWrappedPluginWorkers();
  __resetActiveSandboxCapabilityForTest();
  __resetContainerShellSubstrateForTest();
  __resetSandboxRequestedAtBootForTest();
  setProcessPlatform(host);
});

describe.each(["darwin", "linux"] as const)("%s relay capability", (platform) => {
  function publishRelay() {
    setProcessPlatform(platform);
    const capability = posixContainerOnlyCapability(platform);
    setActiveSandboxCapability(capability);
    return capability;
  }

  it("lets only a requested and proven shell route use the relay", () => {
    publishRelay();
    setContainerShellSubstrate(platform, { state: "available" });
    expect(detectMxcShellCapability()).toBeUndefined();
    setShellSandboxRequestedAtBoot(true);
    expect(detectMxcShellCapability()?.confines).toEqual({ filesystem: true, process: true, network: true });
    expect(getHostShellExecutionPlan().substrate).toBe("mxc");
    setContainerShellSubstrate(platform, { state: "unavailable", reason: "shell-start-failed" });
    expect(detectMxcShellCapability()).toBeUndefined();
    expect(getHostShellExecutionPlan().fallbackReason).toBe("requested-sandbox-unavailable");
  });

  it("keeps process-wide shell and extension readers strict", () => {
    const relay = publishRelay();
    setShellSandboxRequestedAtBoot(true);
    setPluginWorkerConfinementRequestedAtBoot(true);
    expect(isWeakSandbox(relay)).toBe(true);
    expect(detectShellSandboxCapability().kind).toBe("none");
    expect(detectPluginWorkerSandboxCapability().kind).toBe("none");
    expect(isActiveSandboxFilesystemContained()).toBe(false);
    expect(isActiveSandboxShellContained()).toBe(false);
  });

  it("does not use legacy worker, plugin child or MCP markers as holder evidence", () => {
    publishRelay();
    setPluginWorkerConfinementRequestedAtBoot(true);
    markPluginWorkerWrapped("plugin", "worker");
    markPluginChildConfined("plugin");
    markMcpServerWrapped("server");
    expect(resolveReviewerSandboxCapability("plugin", "run", undefined, "worker", "plugin").kind).toBe("none");
    expect(resolveReviewerSandboxCapability("plugin", "run", undefined, undefined, "plugin").kind).toBe("none");
    expect(resolveReviewerSandboxCapability("mcp", "run", "server").kind).toBe("none");
    expect(resolveReviewerSandboxCacheState("plugin", "run", undefined, "worker", "plugin").wrapped).toBe(false);
    expect(resolveReviewerSandboxCacheState("mcp", "run", "server").wrapped).toBe(false);
    expect(isActiveSandboxFilesystemContainedForPluginEffects({
      source: "plugin", pluginId: "plugin", workerId: "worker",
    })).toBe(false);
  });
});
