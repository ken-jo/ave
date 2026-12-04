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
const FALLBACK = { version: "0.0.80", ready: true };
const NO_ACCOUNT = { ...FALLBACK, ready: false };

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
    const plan = await settleWindowsExtensionReadiness({ probe, fallback: { version: "missing", ready: false }, admittedAncestorBackend: () => undefined });
    expect(plan).toMatchObject({ selectedBackend: "mxc", readiness: "ready", uiPolicy: "ui-enabled", egressIdentity: "kernel-channel", proxyOwnerVerified: false });
    expect(probe).toHaveBeenCalledOnce();
  });

  it.each([
    [NO_ACCOUNT, "none", "unavailable"],
    [FALLBACK, "srt-win", "fallback"],
  ] as const)("settles lost container start evidence with account %j", async (fallback, selectedBackend, readiness) => {
    const probe = async () => ({ ...EVIDENCE, uiEnabledRuntimeStarted: false });
    const result = await settleWindowsExtensionReadiness({ probe, fallback, admittedAncestorBackend: () => undefined });
    expect(result).toMatchObject({ selectedBackend, readiness, reason: "runtime-start-failed" });
  });

  it.each([
    ["0.0.80", true, undefined, "srt-win", "fallback"],
    // No fallback and no admitted ancestor: a start with no backend, asked per start, with the deadline as its reason.
    ["0.0.80", false, undefined, "none", "unavailable"],
    ["0.0.81", true, undefined, "none", "unavailable"],
    ["0.0.80", true, "mxc", "none", "rejected"],
    ["0.0.80", true, "srt-win", "none", "rejected"],
  ] as const)("settles a deadline against version=%s ready=%s ancestor=%s", async (version, ready, ancestor, backend, readiness) => {
    vi.useFakeTimers();
    let signal: AbortSignal | undefined;
    const result = settleWindowsExtensionReadiness({
      probe: async captured => { signal = captured; return new Promise(() => {}); },
      fallback: { version, ready }, admittedAncestorBackend: () => ancestor,
    });
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mxcExtensionReadinessMs);
    expect(await result).toMatchObject({ selectedBackend: backend, readiness,
      reason: readiness === "rejected" ? "ancestor-already-admitted" : "readiness-deadline" });
    expect(signal?.aborted).toBe(true);
  });

  it("rechecks ancestor admission when the queued probe settles", async () => {
    let ancestor: "srt-win" | undefined;
    let finish!: (evidence: MxcExtensionStartEvidence) => void;
    const result = settleWindowsExtensionReadiness({ probe: () => new Promise(resolve => { finish = resolve; }), fallback: FALLBACK, admittedAncestorBackend: () => ancestor });
    await Promise.resolve();
    ancestor = "srt-win";
    finish({ ...EVIDENCE, exactRequestAccepted: false });
    expect(await result).toMatchObject({ selectedBackend: "none", readiness: "rejected", reason: "ancestor-already-admitted" });
  });

  it("cancels a queued start without admitting a fallback", async () => {
    const controller = new AbortController();
    const result = settleWindowsExtensionReadiness({ probe: () => new Promise(() => {}), fallback: FALLBACK, admittedAncestorBackend: () => undefined, signal: controller.signal });
    controller.abort();
    expect(await result).toMatchObject({ selectedBackend: "none", readiness: "rejected", reason: "request-rejected" });
  });

  it("settles external capability unavailability but propagates internal contract violations", async () => {
    const input = { fallback: FALLBACK, admittedAncestorBackend: () => undefined };
    expect(await settleWindowsExtensionReadiness({ ...input, probe: async () => { throw new MxcCapabilityUnavailableError("Native runtime unavailable"); } })).toMatchObject({ selectedBackend: "srt-win", reason: "probe-failed" });
    await expect(settleWindowsExtensionReadiness({ ...input, probe: async () => { throw new MxcProcessContractError("Invalid request"); } })).rejects.toThrow("Invalid request");
  });

  it("refuses a Bash-class request before admission with its visible reason", () => {
    expect(planWindowsExtensionHolder({ requested: true, mxc: { state: "unavailable", reason: "bash-incompatible" }, fallback: FALLBACK })).toMatchObject({ selectedBackend: "srt-win", reason: "bash-incompatible" });
    expect(planWindowsExtensionHolder({ requested: true, mxc: { state: "unavailable", reason: "bash-incompatible" }, fallback: FALLBACK, admittedAncestorBackend: "mxc" })).toMatchObject({ selectedBackend: "none", readiness: "rejected" });
  });

  it.each([
    [undefined, "mxc", "ready"],
    ["mxc", "mxc", "ready"],
    ["srt-win", "none", "rejected"],
    ["none", "none", "rejected"],
  ] as const)("selects available MXC beneath an admitted %s ancestor only when that ancestor is MXC", (ancestor, backend, readiness) => {
    const plan = planWindowsExtensionHolder({ requested: true, mxc: { state: "available" }, fallback: FALLBACK,
      ...(ancestor !== undefined ? { admittedAncestorBackend: ancestor } : {}) });
    expect(plan).toMatchObject({ selectedBackend: backend, readiness });
    if (readiness === "rejected") expect(plan.reason).toBe("ancestor-already-admitted");
  });

  it("requires the reparse-substitution refusal observation in the release-gate record", () => {
    expect(classifyMxcReleaseGate({ ...RELEASE_GATE, reparseSubstitutionRefused: false }))
      .toEqual({ state: "unavailable", reason: "native-validation-required" });
  });
});
