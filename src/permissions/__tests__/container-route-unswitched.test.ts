import { resolve } from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { isContainerHolderRouteEnabled, isContainerShellRouteEnabled } from "../../shared/container-platform.js";
import { configureHostResources } from "../../main/host-resources.js";
import { initializeOsSandbox, resetOsSandbox } from "../os-sandbox.js";
import { egressIdentityStrength } from "../egress-identity.js";
import { openEgressInvocation } from "../egress-invocations.js";
import { openEgressRelay } from "../egress-relay/relay.js";
import {
  __resetActiveSandboxCapabilityForTest, __resetMacExtensionPlanForTest, __resetSandboxRequestedAtBootForTest, setMacHolderCapability,
  detectMxcShellCapability, getHostShellExecutionPlan, getContainerShellInfo, setActiveSandboxCapability, setContainerShellSubstrate, setLinuxHolderSupport,
  setShellSandboxRequestedAtBoot,
} from "../sandbox-capability.js";

import { setProvenLinuxHolderRoute } from "../linux-holder-route.js";

const platform = process.platform;

describe.runIf(platform === "darwin" || platform === "linux")("POSIX shell and holder routes", () => {
  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
  afterEach(() => {
    __resetActiveSandboxCapabilityForTest();
    __resetSandboxRequestedAtBootForTest();
  });

  function publishWrap() {
    setShellSandboxRequestedAtBoot(true);
    setActiveSandboxCapability({
      platform, kind: "os-sandbox", confidence: "verified", reason: "Active sandbox",
      confines: { filesystem: true, process: true, network: true },
    });
  }

  it.runIf(platform === "darwin")("requires a proved macOS container, and for a hook also the holder proof, never the wrap", () => {
    publishWrap();
    expect(isContainerShellRouteEnabled(platform)).toBe(true);
    expect(isContainerHolderRouteEnabled(platform)).toBe(true);
    // Unmeasured raw IP is unknown; only this boot's measured verdict publishes blocked, on the plan and in Settings.
    setContainerShellSubstrate("darwin", { state: "available" });
    expect(getHostShellExecutionPlan()).toMatchObject({
      identity: "host-shell-execution-plan/v4:darwin:mxc", sandboxed: true,
      egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" },
    });
    const measured = { state: "available", rawIpProbe: { rawIp: "blocked", reason: "blocked", evidenceKind: "measured", reachableTargets: [], udpArrival: "absent" } } as const;
    setContainerShellSubstrate("darwin", measured);
    expect(getHostShellExecutionPlan().egressProtocolCoverage).toEqual({ dns: "unknown", rawIp: "blocked" });
    // A hook is its own holder: with the holder unproven its plan is the no-confinement floor, never the wrap.
    expect(getHostShellExecutionPlan("default", "hook")).toMatchObject({ mode: "plain", substrate: "none", requiresExplicitUserApproval: true });
    setMacHolderCapability({ state: "ready" });
    expect(getHostShellExecutionPlan("default", "hook")).toMatchObject({ identity: "host-shell-execution-plan/v4:darwin:mxc", sandboxed: true });
    expect(getHostShellExecutionPlan("default", "hook").egressProtocolCoverage.rawIp).toBe("blocked");
    __resetMacExtensionPlanForTest();
    expect(getContainerShellInfo()).toEqual({ ...measured, egressProtocolCoverage: { dns: "unknown", rawIp: "blocked" } });
    setContainerShellSubstrate("darwin", { state: "available", rawIpProbe: { rawIp: "unknown", reason: "ipv6-unmeasured", reachableTargets: [], udpArrival: "absent" } });
    expect(getHostShellExecutionPlan().egressProtocolCoverage.rawIp).toBe("unknown");
    // An explicit host request on a host whose backend is ready keeps ordinary rules and modes (tree: host-shell row).
    expect(getHostShellExecutionPlan("host")).toMatchObject({
      mode: "plain", executionRequest: "host", identity: "host-shell-execution-plan/v4:darwin:explicit-host",
    });
    setContainerShellSubstrate("darwin", { state: "unavailable", reason: "shell-start-failed" });
    expect(getContainerShellInfo()).toEqual({
      state: "unavailable", reason: "shell-start-failed", egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" },
    });
    expect(getHostShellExecutionPlan()).toMatchObject({
      mode: "plain", substrate: "none", requiresExplicitUserApproval: true, fallbackReason: "active-sandbox-not-shell-contained",
    });
    // An unproved container shell puts explicit host requests on the no-confinement floor too; the wrap does not stand in for it.
    const unprovedHost = getHostShellExecutionPlan("host");
    expect(unprovedHost).toMatchObject({ mode: "plain", executionRequest: "host" });
    expect(unprovedHost.identity.startsWith("host-shell-execution-plan/v4:darwin:explicit-host")).toBe(true);
    expect(unprovedHost.identity).not.toBe("host-shell-execution-plan/v4:darwin:explicit-host");
    expect(getHostShellExecutionPlan("default", "hook")).toMatchObject({ mode: "plain", substrate: "none", requiresExplicitUserApproval: true });
    __resetActiveSandboxCapabilityForTest();
    expect(getHostShellExecutionPlan().fallbackReason).toBe("requested-sandbox-unavailable");
  });

  it.runIf(platform === "linux")("requires the Linux container proof for shells, and the holder canary for hooks, never the wrap", () => {
    publishWrap();
    expect(isContainerShellRouteEnabled(platform)).toBe(true);
    expect(isContainerHolderRouteEnabled(platform)).toBe(true);
    setContainerShellSubstrate("linux", { state: "unavailable", reason: "tools-missing", detail: ["slirp4netns"] });
    expect(detectMxcShellCapability()).toBeUndefined();
    expect(getHostShellExecutionPlan()).toMatchObject({ substrate: "none", requiresExplicitUserApproval: true,
      fallbackReason: "active-sandbox-not-shell-contained" });
    expect(getContainerShellInfo()).toMatchObject({ state: "unavailable", reason: "tools-missing", detail: ["slirp4netns"] });
    // A hook is its own holder: with the holder canary unproven its plan is the no-confinement floor, never the wrap.
    expect(getHostShellExecutionPlan("default", "hook")).toMatchObject({ mode: "plain", substrate: "none", requiresExplicitUserApproval: true });
    expect(getContainerShellInfo()?.egressProtocolCoverage).toEqual({ dns: "unknown", rawIp: "unknown" });
    setContainerShellSubstrate("linux", { state: "available" });
    expect(getHostShellExecutionPlan()).toMatchObject({ identity: "host-shell-execution-plan/v4:linux:mxc", sandboxed: true,
      egressProtocolCoverage: { dns: "unknown", rawIp: "unknown" } });
    setContainerShellSubstrate("linux", { state: "available", rawIpProbe: { rawIp: "unknown", reason: "timeout", reachableTargets: [], udpArrival: "absent" } });
    expect(getHostShellExecutionPlan().egressProtocolCoverage).toEqual({ dns: "unknown", rawIp: "unknown" });
    expect(getContainerShellInfo()).toMatchObject({ rawIpProbe: { rawIp: "unknown", reason: "timeout" } });
    setContainerShellSubstrate("linux", { state: "available",
      rawIpProbe: { rawIp: "blocked", reason: "blocked", evidenceKind: "arrival", reachableTargets: [], udpArrival: "absent" } });
    expect(getHostShellExecutionPlan().egressProtocolCoverage).toEqual({ dns: "unknown", rawIp: "blocked" });
    expect(getContainerShellInfo()?.egressProtocolCoverage).toEqual({ dns: "unknown", rawIp: "blocked" });
    // A proven holder canary is the hook's substrate, with the holder canary's own raw-IP verdict, never the shells'.
    setLinuxHolderSupport({ state: "available" });
    try {
      expect(getHostShellExecutionPlan("default", "hook").substrate).toBe("none");
      setProvenLinuxHolderRoute({
        programs: { launcher: "/test/launcher", helper: "/test/filter", env: {}, validate() {} },
        helperSha256: "fixture-filter", captureFolder: "/test/capture", bwrap: { path: "/test/bwrap", identity: "fixture-bwrap" },
      });
      expect(getHostShellExecutionPlan("default", "hook")).toMatchObject({ identity: "host-shell-execution-plan/v4:linux:mxc", substrate: "mxc", sandboxed: true });
      expect(getHostShellExecutionPlan("default", "hook").egressProtocolCoverage.rawIp).toBe("unknown");
    } finally {
      setProvenLinuxHolderRoute(undefined);
      setLinuxHolderSupport(undefined);
    }
  });

  it("starts the relay on enabled POSIX shell routes", async () => {
    try {
      const sandbox = await initializeOsSandbox({ allowedDomains: [] }, async () => false);
      expect(sandbox.isCurrent()).toBe(true);
      const lease = openEgressInvocation({ kind: "shell", toolName: "bash", requiresListener: true,
        toolUseId: undefined, context: { approvalSurface: "unavailable", sessionId: undefined, workspaceRoot: undefined } });
      try {
        expect(egressIdentityStrength("shell", { identity: "listener", attributionKey: lease.token })).toBe("shared");
        const relay = await openEgressRelay(lease.token);
        await relay.close();
      } finally { lease.release(); }
    } finally {
      await resetOsSandbox();
    }
  });
});
