import { afterEach, describe, expect, it, vi } from "vitest";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";
import { MxcCapabilityUnavailableError, MxcProcessContractError } from "../mxc-extension-errors.js";
import { MXC_START_EVIDENCE_FIELDS, type MxcExtensionStartEvidence } from "../mxc-extension-protocol.js";
import {
  classifyMxcExtensionReadiness,
  classifyMxcReleaseGate,
  planWindowsExtensionHolder,
  settleWindowsExtensionReadiness,
  type MxcExtensionReleaseGateEvidence,
} from "../mxc-extension-readiness.js";

// Contract fields 1-5: the holder's own start.
const EVIDENCE: MxcExtensionStartEvidence = {
  installedPayloadVerified: true, baseContainerReady: true, exactRequestAccepted: true,
  uiEnabledRuntimeStarted: true, ancestorQueriesSupported: true,
};
// Contract fields 8-13: the release gate, once per release.
const RELEASE_GATE: MxcExtensionReleaseGateEvidence = {
  ownProxySucceeded: true, otherListenerRefused: true, directEgressRefused: true,
  forgedLabelsAttributed: true, noWorkerPort: true, reparseSubstitutionRefused: true,
};
const provisionedAccount = { fallback: { version: "0.0.80", ready: true } };

afterEach(() => vi.useRealTimers());

describe("extension request readiness", () => {
  it("admits a start on fields 1-5 alone: release-gate fields are not start evidence", () => {
    expect(Object.keys(EVIDENCE).sort()).toEqual([...MXC_START_EVIDENCE_FIELDS].sort());
    expect(MXC_START_EVIDENCE_FIELDS).toHaveLength(5);
    expect(classifyMxcExtensionReadiness(EVIDENCE)).toEqual({ state: "available" });
  });

  it("requires every start observation independently and rejects absent evidence", () => {
    for (const key of MXC_START_EVIDENCE_FIELDS) {
      expect(classifyMxcExtensionReadiness({ ...EVIDENCE, [key]: false }).state, key).toBe("unavailable");
      const absent: Partial<MxcExtensionStartEvidence> = { ...EVIDENCE };
      delete absent[key];
      expect(classifyMxcExtensionReadiness(absent as MxcExtensionStartEvidence).state, key).toBe("unavailable");
    }
  });

  it.each([
    ["ancestorQueriesSupported", "ancestor-policy-unsupported"],
    ["uiEnabledRuntimeStarted", "runtime-start-failed"],
    ["exactRequestAccepted", "native-validation-required"],
  ] as const)("reports the observed %s failure", (key, reason) => {
    expect(classifyMxcExtensionReadiness({ ...EVIDENCE, [key]: false })).toEqual({ state: "unavailable", reason });
  });

  it("requires every release-gate observation independently and rejects absent evidence", () => {
    expect(classifyMxcReleaseGate(RELEASE_GATE)).toEqual({ state: "available" });
    for (const key of Object.keys(RELEASE_GATE) as (keyof MxcExtensionReleaseGateEvidence)[]) {
      const reason = key === "reparseSubstitutionRefused" ? "native-validation-required" : "endpoint-isolation-unverified";
      expect(classifyMxcReleaseGate({ ...RELEASE_GATE, [key]: false }), key).toEqual({ state: "unavailable", reason });
      const absent: Partial<MxcExtensionReleaseGateEvidence> = { ...RELEASE_GATE };
      delete absent[key];
      expect(classifyMxcReleaseGate(absent as MxcExtensionReleaseGateEvidence).state, key).toBe("unavailable");
    }
  });

  it("selects a compatible request without a fallback dependency", async () => {
    const probe = vi.fn(async () => EVIDENCE);
    const plan = await settleWindowsExtensionReadiness({ probe, admittedAncestorBackend: () => undefined });
    expect(plan).toMatchObject({ selectedBackend: "mxc", readiness: "ready", uiPolicy: "ui-enabled", egressIdentity: "kernel-channel", proxyOwnerVerified: false });
    expect(probe).toHaveBeenCalledOnce();
  });

  it("settles lost container start evidence without admitting a backend", async () => {
    const probe = async () => ({ ...EVIDENCE, uiEnabledRuntimeStarted: false });
    const result = await settleWindowsExtensionReadiness({ probe, ...provisionedAccount, admittedAncestorBackend: () => undefined });
    expect(result).toMatchObject({ selectedBackend: "none", readiness: "unavailable", reason: "runtime-start-failed" });
  });

  it.each([
    [undefined, "unavailable"],
    ["mxc", "rejected"],
  ] as const)("settles a deadline with ancestor %s", async (ancestor, readiness) => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const result = settleWindowsExtensionReadiness({
      probe: async captured => { signal = captured; return new Promise(() => {}); },
      ...provisionedAccount, admittedAncestorBackend: () => ancestor,
    });
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mxcExtensionReadinessMs);
    expect(await result).toMatchObject({ selectedBackend: "none", readiness,
      reason: readiness === "rejected" ? "ancestor-already-admitted" : "readiness-deadline" });
    expect(signal?.aborted).toBe(true);
  });

  it("rechecks ancestor admission when the queued probe settles", async () => {
    let ancestor: "mxc" | undefined;
    let finish!: (evidence: MxcExtensionStartEvidence) => void;
    const result = settleWindowsExtensionReadiness({ probe: () => new Promise(resolve => { finish = resolve; }), admittedAncestorBackend: () => ancestor });
    await Promise.resolve();
    ancestor = "mxc";
    finish({ ...EVIDENCE, exactRequestAccepted: false });
    expect(await result).toMatchObject({ selectedBackend: "none", readiness: "rejected", reason: "ancestor-already-admitted" });
  });

  it("cancels a queued start without admitting a fallback", async () => {
    const controller = new AbortController();
    const result = settleWindowsExtensionReadiness({ probe: () => new Promise(() => {}), admittedAncestorBackend: () => undefined, signal: controller.signal });
    controller.abort();
    expect(await result).toMatchObject({ selectedBackend: "none", readiness: "rejected", reason: "request-rejected" });
  });

  it("settles external capability unavailability but propagates internal contract violations", async () => {
    const input = { ...provisionedAccount, admittedAncestorBackend: () => undefined };
    expect(await settleWindowsExtensionReadiness({ ...input, probe: async () => { throw new MxcCapabilityUnavailableError("Native runtime unavailable"); } })).toMatchObject({ selectedBackend: "none", reason: "probe-failed" });
    await expect(settleWindowsExtensionReadiness({ ...input, probe: async () => { throw new MxcProcessContractError("Invalid request"); } })).rejects.toThrow("Invalid request");
  });

  it("refuses a Bash-class request before admission with its visible reason", () => {
    expect(planWindowsExtensionHolder({ requested: true, mxc: { state: "unavailable", reason: "bash-incompatible" } })).toMatchObject({ selectedBackend: "none", reason: "bash-incompatible" });
    expect(planWindowsExtensionHolder({ requested: true, mxc: { state: "unavailable", reason: "bash-incompatible" }, admittedAncestorBackend: "mxc" })).toMatchObject({ selectedBackend: "none", readiness: "rejected" });
  });

  it.each([
    [undefined, "mxc", "ready"],
    ["mxc", "mxc", "ready"],
    ["none", "none", "rejected"],
  ] as const)("selects available MXC beneath an admitted %s ancestor only when that ancestor is MXC", (ancestor, backend, readiness) => {
    const plan = planWindowsExtensionHolder({ requested: true, mxc: { state: "available" },
      ...(ancestor !== undefined ? { admittedAncestorBackend: ancestor } : {}) });
    expect(plan).toMatchObject({ selectedBackend: backend, readiness });
    if (readiness === "rejected") expect(plan.reason).toBe("ancestor-already-admitted");
  });

  it("requires the reparse-substitution refusal observation in the release-gate record", () => {
    expect(classifyMxcReleaseGate({ ...RELEASE_GATE, reparseSubstitutionRefused: false }))
      .toEqual({ state: "unavailable", reason: "native-validation-required" });
  });
});
