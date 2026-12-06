// Reviewer relaxation requires an active gate and a live wrapped-worker registry entry; unwrapped, failed, exited or torn-down workers must remain unconfined in verdicts.
import { afterEach, describe, expect, it } from "vitest";

import {
  __resetActiveSandboxCapabilityForTest,
  __resetWrappedPluginWorkersForTest,
  isWeakSandbox,
  markPluginWorkerWrapped,
  unmarkPluginWorkerWrapped,
  clearWrappedPluginWorkers,
  isPluginWorkerWrapped,
  markPluginChildConfined,
  unmarkPluginChildConfined,
  isPluginChildConfined,
  clearConfinedPluginChildren,
  resolveReviewerSandboxCapability,
  setActiveSandboxCapability,
} from "../sandbox-capability.js";

afterEach(() => {
  __resetActiveSandboxCapabilityForTest();
  __resetWrappedPluginWorkersForTest();
});

describe("resolveReviewerSandboxCapability — plugin-worker substrate awareness", () => {
  it("reports genuine os-sandbox for a plugin tool ONLY when its worker is marked wrapped (gate ON)", () => {
    setActiveSandboxCapability({
      kind: "os-sandbox",
      confidence: "verified",
      platform: "darwin",
      reason: "the sandbox runtime (Seatbelt) active — fs+process+network contained",
      confines: { filesystem: true, process: true, network: true },
    });
    markPluginWorkerWrapped("local-indexer", "embed");

    const cap = resolveReviewerSandboxCapability("plugin", "index_search", undefined, "embed", "local-indexer");
    expect(cap.kind).toBe("os-sandbox");
    expect(isWeakSandbox(cap)).toBe(false); // wrapped → reviewer may relax
    expect(cap.reason).toContain("plugin worker 'local-indexer/embed' sandbox-wrapped");
  });

  it("forces none for a plugin tool whose worker is NOT in the registry, even when the global cap is os-sandbox", () => {
    // Gate ON: process-global cap is os-sandbox…
    setActiveSandboxCapability({
      kind: "os-sandbox",
      confidence: "verified",
      platform: "linux",
      reason: "the sandbox runtime (bwrap) active",
      confines: { filesystem: true, process: true, network: true },
    });
    // …but THIS worker was never wrapped (no host-spawned worker / wrap failed).
    const cap = resolveReviewerSandboxCapability("plugin", "index_search", undefined, "other-worker", "local-indexer");
    expect(cap.kind).toBe("none");
    expect(isWeakSandbox(cap)).toBe(true);
  });

  it("forces none when no workerId is threaded (the historical plugin default is unchanged)", () => {
    setActiveSandboxCapability({
      kind: "os-sandbox",
      confidence: "verified",
      platform: "darwin",
      reason: "the sandbox runtime active",
      confines: { filesystem: true, process: true, network: true },
    });
    markPluginWorkerWrapped("local-indexer", "embed");
    // workerId omitted → resolves to none (every pre-existing plugin call site).
    const cap = resolveReviewerSandboxCapability("plugin", "index_search");
    expect(cap.kind).toBe("none");
  });

  it("forces none after the worker is unmarked (exit/stop clears the registry)", () => {
    setActiveSandboxCapability({
      kind: "os-sandbox",
      confidence: "verified",
      platform: "darwin",
      reason: "the sandbox runtime active",
      confines: { filesystem: true, process: true, network: true },
    });
    markPluginWorkerWrapped("local-indexer", "embed");
    expect(resolveReviewerSandboxCapability("plugin", "index_search", undefined, "embed", "local-indexer").kind).toBe("os-sandbox");

    unmarkPluginWorkerWrapped("local-indexer", "embed");
    expect(isPluginWorkerWrapped("local-indexer", "embed")).toBe(false);
    expect(resolveReviewerSandboxCapability("plugin", "index_search", undefined, "embed", "local-indexer").kind).toBe("none");
  });

  it("forces none after the sandbox is torn down (active cap cleared) even if the marker lingers", () => {
    // Marker present but the active capability is gone (resetOsSandbox cleared it). The resolver re-checks detectSandboxCapability → none (no stale os-sandbox).
    markPluginWorkerWrapped("local-indexer", "embed");
    __resetActiveSandboxCapabilityForTest(); // simulate sandbox torn down
    const cap = resolveReviewerSandboxCapability("plugin", "index_search", undefined, "embed", "local-indexer");
    expect(cap.kind).toBe("none");
  });

  it("clearWrappedPluginWorkers drops every marker (teardown no-leak)", () => {
    markPluginWorkerWrapped("plugin-a", "a");
    markPluginWorkerWrapped("plugin-b", "b");
    clearWrappedPluginWorkers();
    expect(isPluginWorkerWrapped("plugin-a", "a")).toBe(false);
    expect(isPluginWorkerWrapped("plugin-b", "b")).toBe(false);
  });

  it("plugin-scoped key: two plugins sharing a workerId do NOT collide (MAJOR-4 no-leak)", () => {
    setActiveSandboxCapability({
      kind: "os-sandbox",
      confidence: "verified",
      platform: "darwin",
      reason: "the sandbox runtime active",
      confines: { filesystem: true, process: true, network: true },
    });
    // Plugin A wraps a worker named "main"; plugin B has a worker with the SAME id but it was NEVER wrapped. Keying on workerId alone would let B inherit A's os-sandbox signal and falsely relax the reviewer for an UNCONFINED call.
    markPluginWorkerWrapped("plugin-a", "main");
    expect(isPluginWorkerWrapped("plugin-a", "main")).toBe(true);
    expect(isPluginWorkerWrapped("plugin-b", "main")).toBe(false);
    expect(
      resolveReviewerSandboxCapability("plugin", "index_search", undefined, "main", "plugin-b").kind,
    ).toBe("none");
    // A's exit must not flip B (and B was never set): unmark A, B still absent.
    unmarkPluginWorkerWrapped("plugin-a", "main");
    expect(isPluginWorkerWrapped("plugin-a", "main")).toBe(false);
    expect(isPluginWorkerWrapped("plugin-b", "main")).toBe(false);
  });
});

describe("resolveReviewerSandboxCapability — confined plugin CHILD substrate", () => {
  const SANDBOX = {
    kind: "os-sandbox",
    confidence: "verified",
    platform: "darwin",
    reason: "the sandbox runtime (Seatbelt) active — fs+process+network contained",
    confines: { filesystem: true, process: true, network: true },
  } as const;

  afterEach(() => {
    __resetActiveSandboxCapabilityForTest();
    clearConfinedPluginChildren();
  });

  it("reports genuine os-sandbox for a plugin tool whose OWNER's confined child is marked (no workerId)", () => {
    setActiveSandboxCapability({ ...SANDBOX });
    markPluginChildConfined("sampleassistant");

    const cap = resolveReviewerSandboxCapability(
      "plugin",
      "sampleassistant_list_detectors",
      undefined,
      undefined,
      "sampleassistant",
    );
    expect(cap.kind).toBe("os-sandbox");
    expect(isWeakSandbox(cap)).toBe(false);
    expect(cap.reason).toContain("plugin child 'sampleassistant' sandbox-confined");
  });

  it("forces none for a plugin whose child is NOT marked, even when the global cap is os-sandbox", () => {
    setActiveSandboxCapability({ ...SANDBOX });
    const cap = resolveReviewerSandboxCapability(
      "plugin",
      "meeting_start",
      undefined,
      undefined,
      "meeting",
    );
    expect(cap.kind).toBe("none");
    expect(isWeakSandbox(cap)).toBe(true);
  });

  it("no-leak: a marked child reports none once the sandbox is torn down", () => {
    setActiveSandboxCapability({ ...SANDBOX });
    markPluginChildConfined("sampleassistant");
    __resetActiveSandboxCapabilityForTest(); // capability back to none
    const cap = resolveReviewerSandboxCapability(
      "plugin",
      "sampleassistant_list_detectors",
      undefined,
      undefined,
      "sampleassistant",
    );
    expect(cap.kind).toBe("none");
  });

  it("unmark on child exit drops the relaxation immediately", () => {
    setActiveSandboxCapability({ ...SANDBOX });
    markPluginChildConfined("sampleassistant");
    unmarkPluginChildConfined("sampleassistant");
    expect(isPluginChildConfined("sampleassistant")).toBe(false);
    const cap = resolveReviewerSandboxCapability(
      "plugin",
      "sampleassistant_list_detectors",
      undefined,
      undefined,
      "sampleassistant",
    );
    expect(cap.kind).toBe("none");
  });
});
