import { writePermissionSettingsFixture } from "../../../__tests__/support/permission-settings-fixture.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginRuntime, createNoopHostApiForTests } from "../../runtime.js";

const removeRetainedPluginGeneration = vi.hoisted(() => vi.fn(async () => undefined));
const readBootIdentifier = vi.hoisted(() => vi.fn<() => string | undefined>());
vi.mock("../../plugin-contributions.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../plugin-contributions.js")>(),
  removeRetainedPluginGeneration,
}));
vi.mock("../../../permissions/windows-directory-read-supervisor.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../../permissions/windows-directory-read-supervisor.js")>(),
  windowsDirectoryReadBootIdentifier: readBootIdentifier,
}));
import { derivePluginChildEnvelope } from "../../isolation/out-of-process-plugin.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { pluginChildEntryPath } from "../../../__tests__/support/plugin-child-entry.js";
import { initializeAveHomeFixture } from "../../../__tests__/support/ave-home-privacy.js";
import { setFixtureOwner } from "../../../__tests__/support/fixture-owner.js";
import { _resetAveHomePrivacyForTest } from "../../../shared/ave-home.js";
import { setAveHomeConfigurationOwner } from "../../../shared/ave-home-configuration-access.js";
import * as settings from "../../../permissions/permission-settings-store.js";
import { readPluginDirectoryReadGrants } from "../../../permissions/plugin-directory-read-grant-store.js";
import { capturePluginDirectoryReadGrants } from "../../../permissions/plugin-directory-read-grants.js";
import { liveDirectoryReadSupervisor } from "../../../permissions/windows-directory-read-supervisor.js";
import { bindTestPluginRuntimeGeneration, stopTestPluginRuntimes } from "../../__tests__/test-helpers.js";

const PLUGIN_ID = "sandbox-candidate";
const FIRST_BOOT = "01234567-89ab-4def-8123-456789abcdef";
const LATER_BOOT = "12345678-9abc-4efa-9234-56789abcdef0";
let root: string;
let previousHome: string | undefined;

function setApproved(directories: string[]): void {
  writePermissionSettingsFixture(join(root, "home"), JSON.stringify({
    permissions: { additionalDirectories: directories },
  }));
}

class WithdrawalRuntime extends PluginRuntime {
  register(path: string, pluginRoot: string, pluginDataDir: string, pluginId = PLUGIN_ID) {
    return this.registerSandboxEnvelope(pluginId, [{ path, access: "write" }], pluginRoot, pluginDataDir);
  }

  attach(stop: () => Promise<void>, retire: () => Error[] = () => [], pluginId = PLUGIN_ID): void {
    this.plugins.set(pluginId, {
      manifest: { id: pluginId, name: "Sandbox Candidate", version: "1.0.0", entry: "index.js", description: "test", tools: [] },
      instance: { handlers: {}, stop },
      methods: new Map(),
      hostEffects: { retire },
    } as never);
  }

  failureKind(pluginId = PLUGIN_ID): string | undefined {
    return this.loadFailureInfo.get(pluginId)?.installFailureKind;
  }

  directoryReadFenced(): boolean {
    return this.directoryReadRevocationFences.has(PLUGIN_ID);
  }

  running(pluginId = PLUGIN_ID): boolean {
    return this.plugins.has(pluginId);
  }

  lifecycleAvailable(pluginId = PLUGIN_ID): void {
    this.assertPluginLifecycleAvailable(pluginId);
  }

  quarantine(reason: string, pluginId = PLUGIN_ID): void {
    this.quarantinePluginLifecycle(pluginId, reason);
  }

  releaseWithPayload(runtimeRoot: string, pluginId = PLUGIN_ID): Promise<unknown[]> {
    return this.releaseAttempt({ pluginId, runtimeRoot } as never, "test attempt");
  }

  removeCandidatePayload(generationId: string, pluginId = PLUGIN_ID): Promise<boolean> {
    return this.removeRetainedGenerationPayload(pluginId, generationId);
  }

  failBoot(stop: () => Promise<void>, runtimeRoot: string, pluginId = PLUGIN_ID): Promise<void> {
    this.attach(stop, () => [], pluginId);
    const plugin = this.plugins.get(pluginId)!;
    plugin.pluginRoot = runtimeRoot;
    plugin.hostEffects = { retire: () => [], isPreparing: () => false } as never;
    return this.failBootPlugin(pluginId, plugin, "test start failure");
  }
}

function runtime(registryPath?: string): WithdrawalRuntime {
  return new WithdrawalRuntime({
    installReceiptCacheRoot: join(root, "receipts"),
    childEntryPath: pluginChildEntryPath(),
    hostRoot: root,
    manifestPaths: [],
    registryPath,
    encryption: unavailableSecretEncryption,
    createHostApi: createNoopHostApiForTests,
  });
}

beforeEach(async () => {
  readBootIdentifier.mockReset();
  root = mkdtempSync(join(tmpdir(), "ave-sandbox-withdrawal-"));
  setFixtureOwner(root);
  previousHome = process.env.AVE_HOME;
  process.env.AVE_HOME = join(root, "home");
  await initializeAveHomeFixture(process.env.AVE_HOME);
});

afterEach(() => {
  _resetAveHomePrivacyForTest();
  if (previousHome === undefined) delete process.env.AVE_HOME;
  else process.env.AVE_HOME = previousHome;
  rmSync(root, { recursive: true, force: true });
});

describe("generation payload after unverified termination", () => {
  const generationId = "a".repeat(64);
  const payload = () => join(root, "receipts", PLUGIN_ID, "generations", generationId, "payload");

  it("releases an attempt's payload normally and keeps it once the lifecycle is quarantined", async () => {
    const subject = runtime();
    removeRetainedPluginGeneration.mockClear();
    await subject.releaseWithPayload(payload());
    expect(removeRetainedPluginGeneration).toHaveBeenCalledWith(join(root, "receipts"), PLUGIN_ID, generationId);
    removeRetainedPluginGeneration.mockClear();
    // A possibly-alive child runs from this payload: its cwd and entry code stay with the retained lease.
    subject.quarantine("Plugin child termination is unverified");
    await subject.releaseWithPayload(payload());
    expect(removeRetainedPluginGeneration).not.toHaveBeenCalled();
  });

  it("keeps a generation candidate's payload while quarantined (the one removal every cleanup path uses)", async () => {
    const subject = runtime();
    removeRetainedPluginGeneration.mockClear();
    expect(await subject.removeCandidatePayload(generationId)).toBe(true);
    subject.quarantine("Plugin child termination is unverified");
    expect(await subject.removeCandidatePayload(generationId)).toBe(false);
    expect(removeRetainedPluginGeneration).toHaveBeenCalledOnce();
  });

  it("keeps a boot plugin's payload when its stop fails, and removes it after a clean stop", async () => {
    const subject = runtime();
    removeRetainedPluginGeneration.mockClear();
    await subject.failBoot(async () => { throw new Error("Plugin child termination is unverified"); }, payload());
    expect(removeRetainedPluginGeneration).not.toHaveBeenCalled();
    const other = runtime();
    await other.failBoot(async () => {}, payload());
    expect(removeRetainedPluginGeneration).toHaveBeenCalledOnce();
  });
});

describe("plugin directory read revocation at boot", () => {
  function emptyRegistry(home: string) {
    const registryPath = join(home, "plugins", "registry.json");
    mkdirSync(join(home, "plugins"), { recursive: true });
    writeFileSync(registryPath, JSON.stringify({ version: 1, plugins: [] }), { mode: 0o600 });
    return registryPath;
  }

  it.runIf(process.platform === "win32").each(["unchanged", "failed", "replaced"] as const)(
    "starts one discovery and retries at load only if needed (%s)", async mode => {
      setApproved([]);
      const subject = runtime(emptyRegistry(join(root, "home")));
      bindTestPluginRuntimeGeneration(subject);
      const original = settings.inspectSettingsDocument;
      const read = vi.spyOn(settings, "inspectSettingsDocument").mockImplementationOnce(async (...args) => {
        if (mode === "failed") throw new Error("transient read failure");
        const document = await original(...args);
        if (mode === "replaced") setApproved([join(root, "later")]);
        return document;
      });
      try {
        subject.beginDirectoryReadRevocationScan();
        subject.beginDirectoryReadRevocationScan();
        await subject.load();
        subject.beginDirectoryReadRevocationScan();
        await subject.load();
        expect(read).toHaveBeenCalledTimes(mode === "unchanged" ? 1 : 2);
      } finally {
        read.mockRestore();
        await stopTestPluginRuntimes();
      }
    },
  );
  it.runIf(process.platform === "win32")("keeps the crash fence after supervisor exit and clears it with a later OS boot", async () => {
    const home = join(root, "home");
    const principal = {
      pluginId: PLUGIN_ID,
      workerId: "index-worker",
      installSourceIdentity: "fixture-install",
      approvedScopeHash: "a".repeat(64),
    };
    const previousSupervisor = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
    const closed = new Promise<void>(resolve => { previousSupervisor.once("close", () => resolve()); });
    try {
      await once(previousSupervisor, "spawn");
      const supervisor = previousSupervisor.pid === undefined ? undefined : liveDirectoryReadSupervisor(previousSupervisor.pid);
      if (!supervisor) throw new Error("The previous supervisor process identity could not be measured");
      const record = {
        ...principal,
        grantId: "7abaaf21-256c-4a4c-8bd9-5f16f7ec1938",
        canonicalPath: String.raw`D:\sources\approved`,
        volumeIdentity: "fixture-volume",
        directoryIdentity: "b".repeat(48),
        ancestorIdentities: ["c".repeat(48)],
        approvedAt: "2026-12-17T00:00:00.000Z",
        revocationPending: true,
        supervisors: [supervisor],
        holderBootIdentifier: FIRST_BOOT,
      };
      writePermissionSettingsFixture(home, JSON.stringify({ permissions: { pluginDirectoryReadGrants: [record] } }));
      const subject = runtime(emptyRegistry(home));
      bindTestPluginRuntimeGeneration(subject);
      setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
      try {
        await subject.load();
        expect(subject.directoryReadFenced()).toBe(true);
        expect(readPluginDirectoryReadGrants()).toEqual([record]);
        expect(() => capturePluginDirectoryReadGrants(principal)).toThrow("plugin-read-root-revocation-pending");
        await expect(subject.revokeDirectoryReadGrant(PLUGIN_ID, record.grantId)).rejects.toThrow("plugin-read-root-revocation-pending");
        previousSupervisor.stdin.end();
        await closed;
        expect(liveDirectoryReadSupervisor(supervisor.pid)).toBeUndefined();
        readBootIdentifier.mockReturnValue(FIRST_BOOT);
        const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
        try {
          await expect(subject.revokeDirectoryReadGrant(PLUGIN_ID, record.grantId)).rejects.toThrow("plugin-read-root-revocation-pending");
          expect(readPluginDirectoryReadGrants()).toEqual([record]);
          expect(subject.directoryReadFenced()).toBe(true);
        } finally {
          clock.mockRestore();
        }
        readBootIdentifier.mockReturnValue(LATER_BOOT);
        await subject.revokeDirectoryReadGrant(PLUGIN_ID, record.grantId);
        expect(readPluginDirectoryReadGrants()).toEqual([]);
        expect(subject.directoryReadFenced()).toBe(false);
        expect(capturePluginDirectoryReadGrants(principal).grants).toEqual([]);
      } finally {
        try {
          await stopTestPluginRuntimes();
        } finally {
          setAveHomeConfigurationOwner(undefined);
        }
      }
    } finally {
      previousSupervisor.kill();
      await closed;
    }
  });

  it("keeps a grant without holder history retryable and starts the extension without it after a later boot", async () => {
    const home = join(root, "home");
    const principal = {
      pluginId: PLUGIN_ID, workerId: "index-worker", installSourceIdentity: "fixture-install", approvedScopeHash: "a".repeat(64),
    };
    const record = {
      ...principal,
      grantId: "7abaaf21-256c-4a4c-8bd9-5f16f7ec1938",
      canonicalPath: String.raw`D:\sources\approved`,
      volumeIdentity: "fixture-volume",
      directoryIdentity: "b".repeat(48),
      ancestorIdentities: ["c".repeat(48)],
      approvedAt: "2026-12-17T00:00:00.000Z",
      revocationPending: true,
    };
    writePermissionSettingsFixture(home, JSON.stringify({ permissions: { pluginDirectoryReadGrants: [record] } }));
    const registryPath = join(home, "plugins", "registry.json");
    mkdirSync(join(home, "plugins"), { recursive: true });
    writeFileSync(registryPath, JSON.stringify({ version: 1, plugins: [] }), { mode: 0o600 });
    const subject = runtime(registryPath);
    bindTestPluginRuntimeGeneration(subject);
    const manifest = { id: PLUGIN_ID, name: PLUGIN_ID, version: "1.0.0", description: "Fixture", entry: "index.js", tools: [] };
    vi.spyOn(subject, "getPluginManifest").mockReturnValue(manifest);
    const start = vi.spyOn(subject, "addPlugin").mockImplementation(async () => {
      expect(capturePluginDirectoryReadGrants(principal).grants).toEqual([]);
      subject.attach(async () => {});
      return "started";
    });
    setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
    try {
      readBootIdentifier.mockReturnValue(FIRST_BOOT);
      await subject.load();
      expect(readPluginDirectoryReadGrants()).toEqual([{ ...record, holderBootIdentifier: FIRST_BOOT }]);
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
      try {
        await expect(subject.revokeDirectoryReadGrant(PLUGIN_ID, record.grantId)).rejects.toThrow("plugin-read-root-revocation-pending");
        expect(start).not.toHaveBeenCalled();
        expect(subject.directoryReadFenced()).toBe(true);
        expect(() => capturePluginDirectoryReadGrants(principal)).toThrow("plugin-read-root-revocation-pending");
      } finally {
        clock.mockRestore();
      }
      readBootIdentifier.mockReturnValue(LATER_BOOT);
      await subject.revokeDirectoryReadGrant(PLUGIN_ID, record.grantId);
      expect(start).toHaveBeenCalledExactlyOnceWith(PLUGIN_ID);
      expect(subject.running()).toBe(true);
      expect(subject.directoryReadFenced()).toBe(false);
      expect(readPluginDirectoryReadGrants()).toEqual([]);
    } finally {
      try {
        await stopTestPluginRuntimes();
      } finally {
        setAveHomeConfigurationOwner(undefined);
      }
    }
  });

  it("stamps both pending grants on one boot and clears both on the next", async () => {
    const home = join(root, "home");
    const principal = {
      pluginId: PLUGIN_ID, workerId: "index-worker", installSourceIdentity: "fixture-install", approvedScopeHash: "a".repeat(64),
    };
    const records = [
      { grantId: "7abaaf21-256c-4a4c-8bd9-5f16f7ec1938", canonicalPath: String.raw`D:\sources\first`, directoryIdentity: "b".repeat(48) },
      { grantId: "f20bc89a-2c2b-4dc3-a577-28d74ba88589", canonicalPath: String.raw`D:\sources\second`, directoryIdentity: "d".repeat(48) },
    ].map(directory => ({
      ...principal, ...directory, volumeIdentity: "fixture-volume", ancestorIdentities: ["c".repeat(48)],
      approvedAt: "2026-12-17T00:00:00.000Z", revocationPending: true,
    }));
    writePermissionSettingsFixture(home, JSON.stringify({ permissions: { pluginDirectoryReadGrants: records } }));
    const registryPath = join(home, "plugins", "registry.json");
    mkdirSync(join(home, "plugins"), { recursive: true });
    writeFileSync(registryPath, JSON.stringify({ version: 1, plugins: [] }), { mode: 0o600 });
    setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
    try {
      readBootIdentifier.mockReturnValue(FIRST_BOOT);
      const first = runtime(registryPath);
      bindTestPluginRuntimeGeneration(first);
      await first.load();
      expect(readPluginDirectoryReadGrants()).toEqual(records.map(record => ({ ...record, holderBootIdentifier: FIRST_BOOT })));
      expect(first.directoryReadFenced()).toBe(true);
      expect(() => capturePluginDirectoryReadGrants(principal)).toThrow("plugin-read-root-revocation-pending");
      await stopTestPluginRuntimes();

      readBootIdentifier.mockReturnValue(LATER_BOOT);
      const later = runtime(registryPath);
      bindTestPluginRuntimeGeneration(later);
      await later.load();
      expect(readPluginDirectoryReadGrants()).toEqual([]);
      expect(later.directoryReadFenced()).toBe(false);
      expect(capturePluginDirectoryReadGrants(principal).grants).toEqual([]);
    } finally {
      try {
        await stopTestPluginRuntimes();
      } finally {
        setAveHomeConfigurationOwner(undefined);
      }
    }
  });
});

describe("approved-directory withdrawal", () => {
  it("waits for a spawn still starting to release its confined child", async () => {
    const approved = join(root, "approved");
    const pluginRoot = join(root, "home", "plugins", PLUGIN_ID);
    const dataDir = join(pluginRoot, "data");
    mkdirSync(approved, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    setApproved([approved]);
    const subject = runtime();
    const pending = subject.register(approved, pluginRoot, dataDir);
    setApproved([]);
    let acknowledged = false;
    const retirement = subject.retireSandboxGrantsOutsideCeiling().then((value) => {
      acknowledged = true;
      return value;
    });
    await Promise.resolve();
    expect(pending.assertCurrent).toThrow(/sandbox-grant-outside-ceiling/);
    expect(acknowledged).toBe(false);
    pending.dispose();
    expect(await retirement).toEqual([PLUGIN_ID]);
    expect(subject.failureKind()).toBe("sandbox-grant-outside-ceiling");
  });

  it("preserves a grant covered by an overlapping approved root", async () => {
    const approved = join(root, "approved");
    const nested = join(approved, "nested");
    const chosen = join(nested, "index");
    const pluginRoot = join(root, "home", "plugins", PLUGIN_ID);
    const dataDir = join(pluginRoot, "data");
    mkdirSync(chosen, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    setApproved([approved, nested]);
    const subject = runtime();
    const grant = subject.register(chosen, pluginRoot, dataDir);
    setApproved([nested]);
    expect(await subject.retireSandboxGrantsOutsideCeiling()).toEqual([]);
    expect(grant.assertCurrent).not.toThrow();
    grant.dispose();
  });

  it("retires a replaced directory even when its path remains under an approved root", async () => {
    const approved = join(root, "approved");
    const chosen = join(approved, "index");
    const pluginRoot = join(root, "home", "plugins", PLUGIN_ID);
    const dataDir = join(pluginRoot, "data");
    mkdirSync(approved, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    setApproved([approved]);
    const subject = runtime();
    const grant = subject.register(chosen, pluginRoot, dataDir);
    expect(grant.assertCurrent).not.toThrow();
    mkdirSync(chosen);
    expect(grant.assertCurrent).not.toThrow();
    renameSync(chosen, join(approved, "held"));
    mkdirSync(chosen);
    expect(grant.assertCurrent).toThrow(/sandbox-grant-outside-ceiling/);
    const retirement = subject.retireSandboxGrantsOutsideCeiling();
    grant.dispose();
    expect(await retirement).toEqual([PLUGIN_ID]);
  });

  it("waits for incarnation retirement and reports the withdrawn grant", async () => {
    const approved = join(root, "approved");
    const chosen = join(approved, "index");
    const pluginRoot = join(root, "home", "plugins", PLUGIN_ID);
    const dataDir = join(pluginRoot, "data");
    mkdirSync(chosen, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    setApproved([approved]);
    const subject = runtime();
    const grant = subject.register(chosen, pluginRoot, dataDir);
    let release!: () => void;
    const stopped = new Promise<void>((resolve) => { release = resolve; });
    const stop = vi.fn(async () => { await stopped; grant.dispose(); });
    const retireEffects = vi.fn(() => []);
    subject.attach(stop, retireEffects);
    setApproved([]);
    let acknowledged = false;
    const retirement = subject.retireSandboxGrantsOutsideCeiling().then((value) => {
      acknowledged = true;
      return value;
    });
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    expect(acknowledged).toBe(false);
    expect(retireEffects).toHaveBeenCalledOnce();
    expect(grant.assertCurrent).toThrow(/sandbox-grant-outside-ceiling/);
    release();
    expect(await retirement).toEqual([PLUGIN_ID]);
    expect(subject.running()).toBe(false);
    expect(subject.failureKind()).toBe("sandbox-grant-outside-ceiling");
    const nextSpawn = () => derivePluginChildEnvelope({
      pluginId: PLUGIN_ID,
      sandbox: { write: [{ kind: "userChosenDirectory", configKey: "workspace", why: "Store project data" }] },
      pluginRoot,
      pluginDataDir: dataDir,
      configValue: () => chosen,
    });
    expect(nextSpawn).toThrow(/no workspace root the user approved covers it/);
    setApproved([approved]);
    expect(nextSpawn).not.toThrow();
  });

  it("keeps an in-flight retirement discoverable until the incarnation stops", async () => {
    const approved = join(root, "approved");
    const pluginRoot = join(root, "home", "plugins", PLUGIN_ID);
    const dataDir = join(pluginRoot, "data");
    mkdirSync(approved, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    setApproved([approved]);
    const subject = runtime();
    const grant = subject.register(approved, pluginRoot, dataDir);
    let release!: () => void;
    const stopped = new Promise<void>((resolve) => { release = resolve; });
    const stop = vi.fn(async () => { await stopped; grant.dispose(); });
    subject.attach(stop);
    setApproved([]);
    const first = subject.retireSandboxGrantsOutsideCeiling();
    await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
    let secondFinished = false;
    const second = subject.retireSandboxGrantsOutsideCeiling().then((value) => {
      secondFinished = true;
      return value;
    });
    await Promise.resolve();
    expect(secondFinished).toBe(false);
    release();
    expect(await Promise.all([first, second])).toEqual([[PLUGIN_ID], [PLUGIN_ID]]);
    expect(stop).toHaveBeenCalledOnce();
  });

  it("still stops the incarnation when effect retirement reports an error", async () => {
    const approved = join(root, "approved");
    const pluginRoot = join(root, "home", "plugins", PLUGIN_ID);
    const dataDir = join(pluginRoot, "data");
    mkdirSync(approved, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    setApproved([approved]);
    const subject = runtime();
    const grant = subject.register(approved, pluginRoot, dataDir);
    const stop = vi.fn(async () => { grant.dispose(); });
    subject.attach(stop, () => [new Error("effect cleanup failed")]);
    setApproved([]);
    await expect(subject.retireSandboxGrantsOutsideCeiling()).rejects.toThrow(/sandbox grant retirement failed/);
    expect(stop).toHaveBeenCalledOnce();
    expect(subject.running()).toBe(false);
    expect(subject.failureKind()).toBe("sandbox-grant-outside-ceiling");
  });

  it("reports a quarantined incarnation without waiting for it and keeps retiring the others", async () => {
    const approved = join(root, "approved");
    mkdirSync(approved, { recursive: true });
    setApproved([approved]);
    const subject = runtime();
    const grants = new Map<string, ReturnType<WithdrawalRuntime["register"]>>();
    for (const pluginId of ["unverified-plugin", "verified-plugin"]) {
      const pluginRoot = join(root, "home", "plugins", pluginId);
      const dataDir = join(pluginRoot, "data");
      mkdirSync(dataDir, { recursive: true });
      const grant = subject.register(approved, pluginRoot, dataDir, pluginId);
      grants.set(pluginId, grant);
      subject.attach(async () => {
        if (pluginId === "verified-plugin") { grant.dispose(); return; }
        // The owner could not establish termination: the grant stays, and stop reports it.
        grant.quarantine("Plugin child termination is unverified: unverified-plugin");
        throw new Error("Plugin child termination is unverified: unverified-plugin");
      }, () => [], pluginId);
    }
    setApproved([]);
    const failure = await subject.retireSandboxGrantsOutsideCeiling().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(AggregateError);
    expect(String(((failure as AggregateError).errors as AggregateError[]).flatMap((error) => error.errors.map(String))))
      .toContain("sandbox grant incarnation is quarantined; its grants stay in place: unverified-plugin");
    expect(subject.running("verified-plugin")).toBe(false);
    expect(subject.failureKind("verified-plugin")).toBe("sandbox-grant-outside-ceiling");
    // Fail closed: the quarantined grant stays registered and refuses every later check and replacement.
    expect(grants.get("unverified-plugin")!.assertCurrent).toThrow(/sandbox-grant-outside-ceiling/);
    expect(() => subject.lifecycleAvailable("unverified-plugin")).toThrow(/\(plugin-lifecycle-quarantined\)$/u);
    // A later withdrawal settles at once and reports the same quarantine again rather than hanging.
    await expect(subject.retireSandboxGrantsOutsideCeiling()).rejects.toThrow(/sandbox grant retirement failed/);
    // Restoring the ceiling does not reopen the quarantined grant.
    setApproved([approved]);
    expect(grants.get("unverified-plugin")!.assertCurrent).toThrow(/sandbox-grant-outside-ceiling/);
    expect(await subject.retireSandboxGrantsOutsideCeiling()).toEqual([]);
  });

  it("retires every affected plugin even when an earlier cleanup fails", async () => {
    const approved = join(root, "approved");
    mkdirSync(approved, { recursive: true });
    setApproved([approved]);
    const subject = runtime();
    const stops = [vi.fn(), vi.fn()];
    for (const [index, pluginId] of ["first-plugin", "second-plugin"].entries()) {
      const pluginRoot = join(root, "home", "plugins", pluginId);
      const dataDir = join(pluginRoot, "data");
      mkdirSync(dataDir, { recursive: true });
      const grant = subject.register(approved, pluginRoot, dataDir, pluginId);
      subject.attach(async () => {
        stops[index]!();
        grant.dispose();
      }, () => index === 0 ? [new Error("effect cleanup failed")] : [], pluginId);
    }
    setApproved([]);
    await expect(subject.retireSandboxGrantsOutsideCeiling()).rejects.toThrow(/sandbox grant retirement failed/);
    expect(stops[0]).toHaveBeenCalledOnce();
    expect(stops[1]).toHaveBeenCalledOnce();
    expect(subject.running("first-plugin")).toBe(false);
    expect(subject.running("second-plugin")).toBe(false);
    expect(subject.failureKind("second-plugin")).toBe("sandbox-grant-outside-ceiling");
    expect(await subject.retireSandboxGrantsOutsideCeiling()).toEqual([]);
  });
});
