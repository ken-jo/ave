import { testSurface } from "../../__tests__/support/approval-surface.js";
import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";

useConfigurationOwner();

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setFixtureOwner } from "../../__tests__/support/fixture-owner.js";
import { AveHomeConfigurationUntrustedError, ensureAveHomePrivate, _resetAveHomePrivacyForTest } from "../../shared/ave-home.js";
import { canonicalizePathForMatch } from "../sensitive-paths.js";
import { withLocalityDecision } from "../../shared/local-path-io.js";
import { setWindowsDriveQueryForTest } from "../../shared/windows-drive-locality.js";
import { migrateAveHomeConfiguration } from "../../shared/ave-home-configuration.js";
import { createPermissionManager } from "../../boot/conversation.js";
import { SettingsService } from "../../data/settings-store.js";
import { unavailableSecretEncryption } from "../../__tests__/support/host-runtime.js";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { setReviewerForTest } from "../../__tests__/support/reviewer-judge.js";
import { allowOnceCardAnswer } from "../../__tests__/support/approval-card-answer.js";
import { createDynamicTool } from "../../tools/base.js";
import { ToolExecutor } from "../../tools/executor.js";
import { ToolRegistry } from "../../tools/registry.js";
import { userPermissionContext } from "../../tools/__tests__/tool-context-fixture.js";
import { VerdictCache } from "../reviewer/verdict-cache.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST, type ApprovalRequest } from "../approval-gate.js";
import { permissionSettingsPath, readPermissionSettings } from "../permission-settings-store.js";
import { permissionsFilePath } from "../permissions-store.js";
import { _resetAveHomeTrustForTest, evaluateAveHomeTrustAtBoot, readAveHomeInputSync } from "../../shared/ave-home-trust.js";
import { writeUtf8FileAtomicSync } from "../../lib/atomic-file.js";

vi.unmock("../../shared/windows-drive-locality.js");
vi.mock("../permission-settings-store.js", async (importOriginal) => {
  const store = await importOriginal<typeof import("../permission-settings-store.js")>();
  return { ...store, readPermissionSettings: vi.fn(store.readPermissionSettings) };
});

let directory: string;
let project: string;
let policyPath: string;
const caches: VerdictCache[] = [];
const gates: ApprovalGate[] = [];

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "ave-policy-admission-"));
  project = join(directory, "project");
  const home = join(directory, "home");
  mkdirSync(project);
  const initial = JSON.stringify({ permissions: { additionalDirectories: [] } });
  if (process.platform === "win32") {
    // The product refuses a configuration home that is not owner-only and protected, so provision it
    // the way the other win32 home tests do rather than with a bare mkdir (which inherits the temp
    // DACL and is rejected). ensureAveHomePrivate stamps the protected owner-only descriptor and
    // creates the home; migrate moves the settings file into the config boundary, matching production.
    setFixtureOwner(directory);
    vi.stubEnv("AVE_HOME", home);
    expect(ensureAveHomePrivate(home).enforcement).toBe("win32-dacl");
    writeFileSync(join(home, "settings.json"), initial);
    migrateAveHomeConfiguration(home);
    policyPath = permissionSettingsPath();
  } else {
    mkdirSync(home, { mode: 0o700 });
    vi.stubEnv("AVE_HOME", home);
    policyPath = permissionSettingsPath();
    writeFileSync(policyPath, initial);
  }
});

afterEach(async () => {
  for (const gate of gates.splice(0)) gate.disposeAll();
  for (const cache of caches.splice(0)) await cache.flush();
  vi.unstubAllEnvs();
  _resetAveHomeTrustForTest();
  _resetAveHomePrivacyForTest();
  await cleanupTmpDir(directory);
});

function probe(category: "read" | "write" = "read") {
  const execute = vi.fn(async () => ({ output: "executed", isError: false }));
  const registry = new ToolRegistry();
  registry.register(createDynamicTool({ name: "policy_probe", description: "Permission configuration admission probe", source: "builtin", category,
    jsonSchema: { type: "object", properties: {} }, isReadOnly: () => category === "read", execute }));
  return { registry, execute };
}

const options = () => ({ sessionId: "policy-admission-session", executionCwd: project, permissionContext: userPermissionContext() });

describe("production permission configuration admission", () => {
  it.each(["strict", "auto", "allow"] as const)("denies actual reads, network rules and remembered grants before review in %s", async mode => {
    const manager = await createPermissionManager();
    manager.setMode(mode);
    manager.setRules([{ pattern: "policy_probe", action: "allow" }, { pattern: "Network(example.test:443)", action: "allow" }]);
    const classify = vi.fn(() => ({ level: "low" as const, reason: "Must not override corrupt policy" }));
    const cache = new VerdictCache(join(directory, "cache.jsonl"));
    caches.push(cache);
    setReviewerForTest(manager, { classifier: { classify }, cache });
    writeFileSync(policyPath, "{invalid policy");
    expect(readPermissionSettings().fault?.kind).toBe("file-unreadable");
    const current = probe();
    const executor = new ToolExecutor(current.registry, undefined, manager);
    const results = await executor.executeAll([{ id: "read", name: "policy_probe", input: {} }], options());
    expect(results[0].is_error).toBe(true);
    expect(results[0].content).toContain("Permission settings are unreadable");
    expect(current.execute).not.toHaveBeenCalled();
    const denied = manager.checkDetailed("policy_probe", "builtin", "read");
    expect(manager.resolveRememberedPermission(denied, "Previous explicit grant")).toMatchObject({ decision: "deny", reasonCode: "policy-unreadable" });
    const network = await manager.checkNetworkPermission({ host: "example.test", port: 443, source: "builtin", network: "public", ruleScopes: ["user"] }, { headless: true });
    expect(network.permission).toMatchObject({ decision: "deny", reasonCode: "policy-unreadable" });
    expect(classify).not.toHaveBeenCalled();
  });

  it("invalidates issued authority on a live policy fault and permits fresh calls after actual policy repair", async () => {
    const manager = await createPermissionManager();
    manager.setMode("allow");
    const initial = manager.checkDetailed("policy_probe", "builtin", "read");
    const epoch = manager.getPolicyEpoch();
    writeFileSync(policyPath, JSON.stringify({ permissions: null }));
    expect(manager.getPolicyEpoch()).not.toBe(epoch);
    expect(manager.recheckPermission(initial)).toMatchObject({ decision: "deny", reasonCode: "policy-changed" });
    const faultEpoch = manager.getPolicyEpoch();
    expect(manager.checkDetailed("policy_probe", "builtin", "read")).toMatchObject({ decision: "deny", reasonCode: "policy-unreadable" });
    writeFileSync(policyPath, JSON.stringify({ permissions: { additionalDirectories: [] } }));
    expect(manager.getPolicyEpoch()).not.toBe(faultEpoch);
    expect(manager.checkDetailed("policy_probe", "builtin", "read").decision).toBe("allow");
    expect(manager.getPolicyEpoch().split(":")).toHaveLength(3);
  });

  it("an ordinary application preference save cannot erase the separate permission policy fault", async () => {
    const manager = await createPermissionManager();
    manager.setMode("allow");
    writeFileSync(policyPath, "{invalid permission policy");
    const service = new SettingsService({ userDataPath: join(directory, "app-data"), encryption: unavailableSecretEncryption });
    await service.patch({ system: { ...service.get("system"), hardwareAcceleration: false } });
    expect(manager.checkDetailed("policy_probe", "builtin", "read")).toMatchObject({ decision: "deny", reasonCode: "policy-unreadable" });
  });

  it("denies corruption after authentic human approval and tool start before the handler", async () => {
    const manager = await createPermissionManager();
    manager.setMode("strict");
    const current = probe("write");
    const issuedCards: ApprovalRequest[] = [];
    const contents = { isDestroyed: () => false, send: (channel: string, card: ApprovalRequest) => {
      if (channel === IPC_APPROVAL_REQUEST) {
        issuedCards.push(card);
        queueMicrotask(() => gate.resolveFromDesktopRenderer(card.id, allowOnceCardAnswer(card), testSurface(contents)));
      }
    } };
    const gate = new ApprovalGate(testSurface(contents));
    gates.push(gate);
    const executor = new ToolExecutor(current.registry, undefined, manager, undefined, gate);
    const onToolStart = vi.fn(() => writeFileSync(policyPath, "{policy changed after approval"));
    const result = await executor.executeAll([{ id: "human-approved", name: "policy_probe", input: {} }], { ...options(), callbacks: { onToolStart } });
    expect(issuedCards).toHaveLength(1);
    expect(onToolStart).toHaveBeenCalledOnce();
    expect(result[0].is_error).toBe(true);
    expect(result[0].content).toContain("Permission policy changed");
    expect(current.execute).not.toHaveBeenCalled();
  });
});

it.each(["strict", "rule", "unrecognized"])("keeps readable policy active while a live %s reviewer setting fails closed at review", async mode => {
  const manager = await createPermissionManager();
  manager.setMode("auto");
  const classify = vi.fn(() => ({ level: "low" as const, reason: "Previous valid reviewer" }));
  const cache = new VerdictCache(join(directory, "mode-fault-cache.jsonl"));
  caches.push(cache);
  setReviewerForTest(manager, { classifier: { classify }, cache });
  const previous = manager.checkDetailed("network_probe", "builtin", "network", undefined, { sessionId: "reviewer-settings-session" });
  writeFileSync(policyPath, JSON.stringify({ permissions: { additionalDirectories: [project], reviewer: { mode } } }));
  expect(readPermissionSettings().fault?.kind).toBe("reviewer-mode-invalid");
  expect(readPermissionSettings().permissions.additionalDirectories).toEqual([project]);
  expect(manager.checkDetailed("ordinary_read", "builtin", "read")).toMatchObject({ decision: "allow", reasonCode: "ordinary-read" });
  expect(manager.recheckPermission(previous)).toMatchObject({ decision: "deny", reasonCode: "policy-changed" });
  for (const headless of [false, true]) {
    const initial = manager.checkDetailed("network_probe", "builtin", "network", undefined, { sessionId: "reviewer-settings-session", headless, rationaleAvailable: true });
    const review = await manager.dispatchReviewer("network_probe", { invocationId: `live-invalid-mode-${headless}`, sessionId: "reviewer-settings-session", source: "builtin", category: "network", pathFields: [], finalInput: {}, executionCwd: project, allowedDirectories: [project], sensitivePathsAdjacent: [], trustOrigin: "llm-tool-arg", permissionDecision: initial, rationaleAvailable: true });
    expect(review).toMatchObject({ outcome: "error", verdict: { level: "high" }, judge: { source: "fallback", fallback: "error" } });
    expect(manager.resolveReviewedPermission(initial, review)).toMatchObject({ decision: headless ? "deny" : "ask", reasonCode: headless ? "no-approver" : "reviewer-human-required" });
  }
  expect(classify).not.toHaveBeenCalled();
});

// Pins the floor the provisioning above satisfies: a home whose DACL is inherited rather than
// owner-only and protected must never be trusted to read permission settings.
it.runIf(process.platform === "win32")("refuses an unprotected, inherited-ACL configuration home as unverified", () => {
  const unprotected = join(directory, "unprotected-home");
  mkdirSync(unprotected);
  writeFileSync(join(unprotected, "settings.json"), JSON.stringify({ permissions: { additionalDirectories: [] } }));
  vi.stubEnv("AVE_HOME", unprotected);
  let caught: unknown;
  try {
    readPermissionSettings();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(AveHomeConfigurationUntrustedError);
  // Pin the home-root floor specifically, not the sibling "boundary protection is unverified".
  expect((caught as Error).message).toMatch(/home protection is unverified/);
});

describe("unreadable mode change record", () => {
  it.each(["strict", "auto", "allow"] as const)("denies admission in %s even when the reviewer mode is also invalid", async (mode) => {
    const manager = await createPermissionManager();
    manager.setMode(mode);
    manager.setRules([{ pattern: "policy_probe", action: "allow" }]);
    writeFileSync(policyPath, JSON.stringify({ permissions: { additionalDirectories: [], reviewer: { mode: "sometimes" },
      pendingModeChange: { operationId: "not-a-uuid", executionMode: "strict", reviewerMode: "disabled" } } }));
    expect(readPermissionSettings().fault?.kind).toBe("pending-mode-change-malformed");
    expect(manager.checkDetailed("policy_probe", "builtin", "read")).toMatchObject({ decision: "deny", reasonCode: "policy-unreadable" });
  });

  it("keeps the reviewer-only fault from blocking admission when the record is readable", async () => {
    const manager = await createPermissionManager();
    manager.setMode("allow");
    manager.setRules([{ pattern: "policy_probe", action: "allow" }]);
    writeFileSync(policyPath, JSON.stringify({ permissions: { additionalDirectories: [], reviewer: { mode: "sometimes" } } }));
    expect(readPermissionSettings().fault?.kind).toBe("reviewer-mode-invalid");
    expect(manager.checkDetailed("policy_probe", "builtin", "read").decision).toBe("allow");
  });
});

describe("interrupted mode change at boot", () => {
  it("finishes the recorded change before the manager reads its mode", async () => {
    // Writing both stores needs a committed configuration boundary; the Windows setup above already made one.
    if (process.platform !== "win32") {
      const home = join(directory, "home");
      setFixtureOwner(directory);
      migrateAveHomeConfiguration(home, ensureAveHomePrivate(home));
    }
    writeUtf8FileAtomicSync(permissionsFilePath(), JSON.stringify({ version: 1, rules: [], mode: "auto", updatedAt: new Date().toISOString() }));
    writeUtf8FileAtomicSync(permissionSettingsPath(), JSON.stringify({ permissions: { additionalDirectories: [], reviewer: { mode: "disabled", fallbackOnError: "deny" },
      pendingModeChange: { operationId: "6f1c2a8e-4b3d-4e5f-9a7b-1c2d3e4f5a6b", executionMode: "strict", reviewerMode: "disabled" } } }));
    const manager = await createPermissionManager();
    expect(manager.getMode()).toBe("strict");
    expect(readPermissionSettings().permissions.pendingModeChange).toBeUndefined();
    expect(readPermissionSettings().permissions.reviewer.mode).toBe("disabled");
  });

  it("keeps the recorded change for a later boot while the mode file waits for review", async () => {
    if (process.platform !== "win32") {
      const home = join(directory, "home");
      setFixtureOwner(directory);
      migrateAveHomeConfiguration(home, ensureAveHomePrivate(home));
    }
    writeUtf8FileAtomicSync(permissionsFilePath(), JSON.stringify({ version: 1, rules: [], mode: "auto", updatedAt: new Date().toISOString() }));
    // Changed outside Ave: the file now waits for home content review and has no authority.
    writeFileSync(permissionsFilePath(), JSON.stringify({ version: 1, rules: [], mode: "allow", updatedAt: new Date().toISOString() }));
    writeUtf8FileAtomicSync(permissionSettingsPath(), JSON.stringify({ permissions: { additionalDirectories: [], reviewer: { mode: "disabled", fallbackOnError: "deny" },
      pendingModeChange: { operationId: "6f1c2a8e-4b3d-4e5f-9a7b-1c2d3e4f5a6b", executionMode: "strict", reviewerMode: "disabled" } } }));
    evaluateAveHomeTrustAtBoot(join(directory, "home"));
    expect(readAveHomeInputSync(permissionsFilePath()).status).toBe("untrusted");
    const manager = await createPermissionManager();
    expect(manager.getMode()).not.toBe("allow");
    expect(readPermissionSettings().permissions.pendingModeChange).toMatchObject({ executionMode: "strict" });
  });
});

describe("how often one call reads the permission settings", () => {
  it("reads them once for the decision and again for the look before the run, which sees a change in between", async () => {
    const manager = await createPermissionManager();
    const reads = vi.mocked(readPermissionSettings);
    reads.mockClear();
    const first = manager.checkDetailed("policy_probe", "builtin", "read");
    expect(reads).toHaveBeenCalledTimes(1);
    expect(first.reasonCode).not.toBe("admission-denied");

    reads.mockClear();
    const unchanged = manager.recheckPermission(first);
    expect(reads.mock.calls.length).toBeGreaterThan(0);
    expect(reads.mock.calls.length).toBeLessThanOrEqual(3);
    expect(unchanged.decision).toBe(first.decision);

    writeFileSync(policyPath, "{ broken");
    const changed = manager.recheckPermission(unchanged);
    expect(changed).toMatchObject({ decision: "deny", reasonCode: "policy-changed" });
  });

  it("gives both policy identities of one moment from one reading, and reads again for the next question", async () => {
    const manager = await createPermissionManager();
    const reads = vi.mocked(readPermissionSettings);
    reads.mockClear();
    const before = manager.getPolicyEpoch();
    expect(reads).toHaveBeenCalledTimes(1);
    writeFileSync(policyPath, "{ broken");
    expect(manager.getPolicyEpoch()).not.toBe(before);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it("does not keep a reading that threw", async () => {
    const manager = await createPermissionManager();
    const reads = vi.mocked(readPermissionSettings);
    const before = manager.getPolicyEpoch();
    reads.mockClear();
    reads.mockImplementationOnce(() => { throw new Error("busy"); });
    const during = manager.getPolicyEpoch();
    expect(during).not.toBe(before);
    expect(reads).toHaveBeenCalledTimes(2);
  });

  it.runIf(process.platform === "win32")("answers that the settings could not be read when a drive query fails during the reading", async () => {
    const manager = await createPermissionManager();
    const before = manager.getPolicyEpoch();
    const failure = new Error("drive query failed");
    const read = vi.fn(() => canonicalizePathForMatch("Q:\\settings.json"));
    setWindowsDriveQueryForTest(() => { throw failure; });
    try {
      // The failure ends the whole decision, even where the reading itself caught it.
      expect(() => withLocalityDecision(() => { try { read(); } catch { /* as the manager does */ } })).toThrow(failure);
      vi.mocked(readPermissionSettings).mockImplementationOnce(read as never);
      expect(manager.getPolicyEpoch()).not.toBe(before);
      expect(read.mock.results.map(({ type, value }) => [type, value])).toEqual([["throw", failure], ["throw", failure]]);
    } finally {
      setWindowsDriveQueryForTest();
    }
  });
});
