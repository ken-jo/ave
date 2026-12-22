import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../windows-extension-start-integrity.js", () => ({
  commitWindowsExtensionStart: (spend: () => unknown) => spend(),
}));
import { buildMxcConfinedChildRequest } from "../mxc-confined-child-request.js";
import { MXC_FIXTURE_BOOTSTRAP, MXC_FIXTURE_IMAGE_IDENTITY } from "../../__tests__/support/mxc-supervisor.js";
import {
  admitMxcExtensionStart, consumeMxcExtensionAdmission, createMxcExtensionAdmission,
  type MxcExtensionAdmission,
} from "../mxc-extension-admission.js";
import { invalidateWindowsBackendEvidence } from "../windows-confinement-evidence.js";
import { DependencySealMismatchError, MxcCapabilityUnavailableError } from "../mxc-extension-errors.js";
import { mxcRequestDigest, type MxcExtensionStartEvidence, type MxcExtensionStartRecord } from "../mxc-extension-protocol.js";
import { planWindowsExtensionHolder } from "../mxc-extension-readiness.js";
import { TOOL_TIMEOUT_POLICY } from "../../shared/tool-timeout-policy.js";

// Fields 1-5: what the holder's own start reports on its ready frame.
const START: MxcExtensionStartEvidence = {
  installedPayloadVerified: true, baseContainerReady: true, exactRequestAccepted: true,
  uiEnabledRuntimeStarted: true, ancestorQueriesSupported: true,
};
function identity(proxyPort = 43210) {
  return {
    holder: Object.freeze({}), executableIdentity: "a".repeat(64),
    bootPlan: planWindowsExtensionHolder({ requested: true, mxc: { state: "available" } }),
    request: buildMxcConfinedChildRequest({ bootstrap: MXC_FIXTURE_BOOTSTRAP, imageIdentity: MXC_FIXTURE_IMAGE_IDENTITY, command: "C:\\runtime\\runtime.exe", args: ["D:\\work\\entry.js"],
      cwd: "D:\\work", home: "D:\\work\\home", temp: "D:\\work\\temp",
      grants: { readwrite: ["D:\\work"], readonly: ["C:\\runtime", "C:\\Windows", MXC_FIXTURE_BOOTSTRAP], denied: [] },
      baseEnv: { SYSTEMROOT: "C:\\Windows", LOCALAPPDATA: "C:\\profile\\AppData\\Local" }, proxyUrl: `http://127.0.0.1:${proxyPort}` }),
  };
}
type Identity = ReturnType<typeof identity>;

/** A holder's own start: spends the receipt at the native boundary, then reports what its ready frame carried. */
function ownStart(receipt: MxcExtensionAdmission, captured: Identity, record?: (own: MxcExtensionStartRecord) => MxcExtensionStartRecord | undefined) {
  return async (): Promise<MxcExtensionStartRecord | undefined> => {
    consumeMxcExtensionAdmission(receipt, captured);
    const own = { requestDigest: mxcRequestDigest(captured.request), evidence: START };
    return record ? record(own) : own;
  };
}

afterEach(() => vi.useRealTimers());

describe("native request admission receipt", () => {
  it("authorizes one exact request once", () => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    consumeMxcExtensionAdmission(receipt, captured);
    expect(() => consumeMxcExtensionAdmission(receipt, captured)).toThrow(/does not match/);
  });

  it("revokes an unspent holder receipt after shared backend loss", () => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    invalidateWindowsBackendEvidence("container");
    expect(() => consumeMxcExtensionAdmission(receipt, captured)).toThrow(/does not match/);
  });

  it("rejects a structurally forged receipt even with a globally ready plan", () => {
    expect(() => consumeMxcExtensionAdmission({} as MxcExtensionAdmission, identity())).toThrow(/does not match/);
  });

  it.each(["holder", "executable", "boot", "proxy", "command", "filesystem"] as const)("binds receipt to its %s and burns mismatches", field => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    const changed = { ...captured, request: structuredClone(captured.request) };
    if (field === "holder") changed.holder = {};
    if (field === "executable") changed.executableIdentity = "b".repeat(64);
    if (field === "boot") changed.bootPlan = { ...captured.bootPlan };
    if (field === "proxy") changed.request.network!.runtimeConfig!.networkProxy = "http://127.0.0.1:43211";
    if (field === "command") changed.request.command += " changed";
    if (field === "filesystem") changed.request.filesystem!.readwritePaths = ["D:\\other"];
    expect(() => consumeMxcExtensionAdmission(receipt, changed)).toThrow(/does not match/);
    expect(() => consumeMxcExtensionAdmission(receipt, captured)).toThrow(/does not match/);
  });

  it("refuses a caller-labelled executable", () => {
    expect(() => createMxcExtensionAdmission({ ...identity(), executableIdentity: "runtime.exe" })).toThrow(/measured executable/);
  });

  it("rejects mutation of the sealed plan after the receipt", () => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    captured.bootPlan = Object.assign(captured.bootPlan, { reason: "runtime-unavailable" });
    expect(() => consumeMxcExtensionAdmission(receipt, captured)).toThrow(/does not match/);
  });
});


describe("per-start admission (fields 1-5) on the holder's own start", () => {
  it("admits a start whose ready frame carries all five fields for this request", async () => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    const start = vi.fn(ownStart(receipt, captured));
    await expect(admitMxcExtensionStart(receipt, { ...captured, start })).resolves.toBeUndefined();
    // One start, with its own evidence.
    expect(start).toHaveBeenCalledOnce();
  });

  it("refuses a start that carried no ready-frame evidence", async () => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    await expect(admitMxcExtensionStart(receipt, { ...captured, start: ownStart(receipt, captured, () => undefined) }))
      .rejects.toThrow(/no ready-frame evidence/);
  });

  it("refuses another holder's start evidence", async () => {
    const captured = identity();
    const other = identity(43211);
    const receipt = createMxcExtensionAdmission(captured);
    await expect(admitMxcExtensionStart(receipt, { ...captured,
      start: ownStart(receipt, captured, () => ({ requestDigest: mxcRequestDigest(other.request), evidence: START })) }))
      .rejects.toThrow(/another holder's start/);
  });

  it.each([
    ["installedPayloadVerified", "runtime-unavailable"],
    ["baseContainerReady", "runtime-unavailable"],
    ["exactRequestAccepted", "request-rejected"],
    ["uiEnabledRuntimeStarted", "runtime-start-failed"],
    ["ancestorQueriesSupported", "ancestor-policy-unsupported"],
  ] as const)("refuses a start whose %s was not observed", async (field, reason) => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    await expect(admitMxcExtensionStart(receipt, { ...captured,
      start: ownStart(receipt, captured, own => ({ ...own, evidence: { ...START, [field]: false } })) }))
      .rejects.toThrow(`Native admission readiness failed: ${reason}`);
  });

  it("refuses at the readiness deadline, cancels the start and never selects another backend", async () => {
    vi.useFakeTimers();
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    let startSignal: AbortSignal | undefined;
    const refused = expect(admitMxcExtensionStart(receipt, { ...captured,
      start: signal => { startSignal = signal; return new Promise(() => {}); } }))
      .rejects.toThrow(/Native admission readiness failed: readiness-deadline$/u);
    await vi.advanceTimersByTimeAsync(TOOL_TIMEOUT_POLICY.mxcExtensionReadinessMs);
    await refused;
    expect(startSignal?.aborted).toBe(true);
    // The receipt went with the refusal: a late start cannot spend it.
    expect(() => consumeMxcExtensionAdmission(receipt, captured)).toThrow(/does not match/);
  });

  it.each([
    new MxcCapabilityUnavailableError("Required native containment is unavailable"),
    new DependencySealMismatchError(),
  ])("preserves the start refusal %s through readiness", async failure => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    await expect(admitMxcExtensionStart(receipt, { ...captured, start: async () => { throw failure; } })).rejects.toBe(failure);
    expect(() => consumeMxcExtensionAdmission(receipt, captured)).toThrow(/does not match/);
  });

  it("refuses a cancelled start", async () => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    const controller = new AbortController();
    const refused = expect(admitMxcExtensionStart(receipt, { ...captured, signal: controller.signal, start: () => new Promise(() => {}) }))
      .rejects.toThrow("Extension start was cancelled");
    controller.abort();
    await refused;
  });

  it("refuses evidence from a start that never passed admission at the native boundary", async () => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    await expect(admitMxcExtensionStart(receipt, { ...captured,
      start: async () => ({ requestDigest: mxcRequestDigest(captured.request), evidence: START }) }))
      .rejects.toThrow(/did not pass admission/);
  });

  it("refuses a request or plan changed while the start was pending", async () => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    await expect(admitMxcExtensionStart(receipt, { ...captured, start: async () => {
      const own = await ownStart(receipt, captured)();
      captured.request.command += " mutated";
      return own;
    } })).rejects.toThrow(/changed during readiness/);
  });

  it("is single use: a second start cannot borrow the first start's admission", async () => {
    const captured = identity();
    const receipt = createMxcExtensionAdmission(captured);
    await admitMxcExtensionStart(receipt, { ...captured, start: ownStart(receipt, captured) });
    const again = vi.fn(async () => ({ requestDigest: mxcRequestDigest(captured.request), evidence: START }));
    await expect(admitMxcExtensionStart(receipt, { ...captured, start: again })).rejects.toThrow(/does not match/);
    expect(again).not.toHaveBeenCalled();
    // Nor another holder with the same request.
    await expect(admitMxcExtensionStart(createMxcExtensionAdmission(captured), { ...captured, holder: {}, start: again })).rejects.toThrow(/does not match/);
  });
});
