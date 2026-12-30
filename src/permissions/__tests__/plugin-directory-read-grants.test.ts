import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { configureHostResources } from "../../main/host-resources.js";
import { setAveHomeConfigurationOwner } from "../../shared/ave-home-configuration-access.js";
import {
  approvePluginDirectoryReadGrant, beginPluginDirectoryReadRevocation, finishPluginDirectoryReadRevocations, inspectBootDirectoryReadRevocations,
  readPluginDirectoryReadGrants, recordPluginDirectoryReadSupervisor, recordPluginDirectoryReadSupervisorRelease,
} from "../plugin-directory-read-grant-store.js";
import { readPermissionSettings, writePermissionSettings } from "../permission-settings-store.js";
import {
  capturePluginDirectoryReadGrants, partitionPluginDirectoryReadPaths, samePluginDirectoryReadIdentity,
} from "../plugin-directory-read-grants.js";
import { holdPluginDirectoryReadRoot } from "../windows-plugin-directory-read-hold.js";

vi.mock("../windows-directory-read-supervisor.js", () => ({
  windowsDirectoryReadBootIdentifier: () => "01234567-89ab-4def-8123-456789abcdef",
}));

const principal = {
  pluginId: "fixture-indexer",
  installSourceIdentity: "fixture-installed-source",
  approvedScopeHash: "a".repeat(64),
  workerId: "index-worker",
};
const directory = {
  canonicalPath: String.raw`D:\fixture\approved`,
  volumeIdentity: "fixture-volume",
  directoryIdentity: "b".repeat(48),
  ancestorIdentities: ["c".repeat(48), "d".repeat(48)],
};
const authority = { isCurrent: () => true, refresh: async () => true };

describe("plugin directory read authority", () => {
  let directoryPath: string;
  let path: string;
  beforeAll(() => configureHostResources({ resourcePath: resolve("resources"), isPackaged: false }));
  beforeEach(() => {
    directoryPath = mkdtempSync(join(tmpdir(), "ave-plugin-directory-reads-"));
    path = join(directoryPath, "settings.json");
    setAveHomeConfigurationOwner({ hasSingleInstanceLock: () => true });
  });
  afterEach(() => {
    setAveHomeConfigurationOwner(undefined);
    rmSync(directoryPath, { recursive: true, force: true });
  });

  it.runIf(process.platform === "win32")("keeps only pending IDs and detects replacement or in-place edits without a grant event", async () => {
    const grant = await approvePluginDirectoryReadGrant(principal, directory, authority, path);
    await beginPluginDirectoryReadRevocation(grant.grantId, path);
    const original = readFileSync(path);
    const unchanged = await inspectBootDirectoryReadRevocations(path);
    expect(unchanged?.()).toEqual([{ pluginId: grant.pluginId, grantId: grant.grantId }]);
    const edited = await inspectBootDirectoryReadRevocations(path);
    expect(edited).toBeTypeOf("function");
    writeFileSync(path, Buffer.concat([original, Buffer.from(" ")]));
    expect(edited?.()).toBeUndefined();
    const replaced = await inspectBootDirectoryReadRevocations(path);
    expect(replaced).toBeTypeOf("function");
    renameSync(path, join(directoryPath, "old.json"));
    writeFileSync(path, original);
    expect(replaced?.()).toBeUndefined();
  });

  it.runIf(process.platform === "win32")("does not reuse an empty scan after a settings file appears", async () => {
    const absent = await inspectBootDirectoryReadRevocations(path);
    expect(absent).toBeTypeOf("function");
    await writePermissionSettings({ additionalDirectories: [] }, path);
    expect(absent?.()).toBeUndefined();
  });

  it("uses only a dedicated approval and preserves the workspace ceiling", async () => {
    await writePermissionSettings({ additionalDirectories: [directory.canonicalPath] }, path);
    expect(capturePluginDirectoryReadGrants(principal, path).grants).toEqual([]);
    const grant = await approvePluginDirectoryReadGrant(principal, directory, authority, path);
    expect(readPluginDirectoryReadGrants(path)).toEqual([grant]);
    expect(readPermissionSettings(path).permissions.additionalDirectories).toHaveLength(1);
    expect(capturePluginDirectoryReadGrants(principal, path).grants[0]).toMatchObject(directory);
  });

  it("fences existing and new starts at the persisted revocation before clearing the journal", async () => {
    const grant = await approvePluginDirectoryReadGrant(principal, directory, authority, path);
    const snapshot = capturePluginDirectoryReadGrants(principal, path);
    await beginPluginDirectoryReadRevocation(grant.grantId, path);
    expect(snapshot.assertCurrent).toThrow("plugin-read-root-revocation-pending");
    expect(() => capturePluginDirectoryReadGrants(principal, path)).toThrow("plugin-read-root-revocation-pending");
    await expect(approvePluginDirectoryReadGrant(principal, directory, authority, path)).rejects.toThrow("plugin-read-root-revocation-pending");
    await finishPluginDirectoryReadRevocations([grant.grantId], path);
    expect(snapshot.assertCurrent).toThrow("plugin-read-root-changed");
    expect(capturePluginDirectoryReadGrants(principal, path).grants).toEqual([]);
  });

  it("keeps an approved launch and delegated read paths current through supervisor registration", async () => {
    const grant = await approvePluginDirectoryReadGrant(principal, directory, authority, path);
    const snapshot = capturePluginDirectoryReadGrants(principal, path);
    const holder = { pid: 52, creationTime: "100" };
    const worker = { pid: 53, creationTime: "200" };
    await recordPluginDirectoryReadSupervisor([grant.grantId], holder, path);
    expect(() => snapshot.assertCurrent()).not.toThrow();
    await recordPluginDirectoryReadSupervisor([grant.grantId], worker, path);
    expect(partitionPluginDirectoryReadPaths([directory.canonicalPath], principal.workerId, snapshot))
      .toEqual({ approved: [directory.canonicalPath], ordinary: [] });
    expect(readPluginDirectoryReadGrants(path)[0]).toMatchObject({ supervisors: [holder, worker],
      holderBootIdentifier: "01234567-89ab-4def-8123-456789abcdef" });
  });

  it("keeps a revocation pending when the previous supervisor release cannot be established", async () => {
    const grant = await approvePluginDirectoryReadGrant(principal, directory, authority, path);
    const { supervisors: _, ...untracked } = grant;
    writeFileSync(path, JSON.stringify({ permissions: { pluginDirectoryReadGrants: [{ ...untracked, revocationPending: true }] } }));
    await expect(finishPluginDirectoryReadRevocations([grant.grantId], path)).rejects.toThrow("plugin-read-root-revocation-pending");
    expect(() => capturePluginDirectoryReadGrants(principal, path)).toThrow("plugin-read-root-revocation-pending");
  });

  it("keeps the fence until each launch has a matching verified release", async () => {
    const grant = await approvePluginDirectoryReadGrant(principal, directory, authority, path);
    const predecessor = { pid: 52, creationTime: "100" };
    const successor = { pid: 52, creationTime: "200" };
    await recordPluginDirectoryReadSupervisor([grant.grantId], predecessor, path);
    await recordPluginDirectoryReadSupervisor([grant.grantId], successor, path);
    await beginPluginDirectoryReadRevocation(grant.grantId, path);
    await recordPluginDirectoryReadSupervisorRelease(predecessor, path);
    expect(readPluginDirectoryReadGrants(path)[0].supervisors).toEqual([successor]);
    await expect(finishPluginDirectoryReadRevocations([grant.grantId], path)).rejects.toThrow("plugin-read-root-revocation-pending");
    await recordPluginDirectoryReadSupervisorRelease(successor, path);
    await finishPluginDirectoryReadRevocations([grant.grantId], path);
    expect(capturePluginDirectoryReadGrants(principal, path).grants).toEqual([]);
  });

  it("does not persist a stale confirmation or infer authority from damaged settings", async () => {
    await expect(approvePluginDirectoryReadGrant(principal, directory,
      { isCurrent: () => false, refresh: async () => false }, path)).rejects.toThrow("Approval authority is unavailable");
    expect(readPluginDirectoryReadGrants(path)).toEqual([]);
    writeFileSync(path, JSON.stringify({ permissions: { pluginDirectoryReadGrants: [{}] } }));
    expect(() => readPluginDirectoryReadGrants(path)).toThrow("plugin-read-root-unverified");
  });

  it("binds the directory chain, installation, scope and worker recipient", async () => {
    await approvePluginDirectoryReadGrant(principal, directory, authority, path);
    const snapshot = capturePluginDirectoryReadGrants(principal, path);
    expect(() => capturePluginDirectoryReadGrants({ ...principal, installSourceIdentity: "replacement" }, path))
      .toThrow("plugin-read-root-changed");
    expect(() => capturePluginDirectoryReadGrants({ ...principal, approvedScopeHash: "e".repeat(64) }, path))
      .toThrow("plugin-read-root-changed");
    expect(samePluginDirectoryReadIdentity(directory, { ...directory, ancestorIdentities: directory.ancestorIdentities.slice(1) }))
      .toBe(false);
    expect(partitionPluginDirectoryReadPaths([directory.canonicalPath], principal.workerId, snapshot))
      .toEqual({ approved: [directory.canonicalPath], ordinary: [] });
    for (const [root, worker] of [
      [directory.canonicalPath, "unrelated-worker"],
      [String.raw`D:\fixture`, principal.workerId],
      [String.raw`D:\fixture\approved\child`, principal.workerId],
    ]) {
      expect(() => partitionPluginDirectoryReadPaths([root], worker, snapshot)).toThrow("plugin-read-root-unapproved");
    }
  });

  it.each([
    [String.raw`\\server\share\source`, "plugin-read-root-not-fixed"],
    ["D:\\", "plugin-read-root-protected"],
    [String.raw`D:\fixture\..\source`, "plugin-read-root-unverified"],
  ])("refuses ineligible directory spelling %s before opening a handle", (path, code) => {
    expect(() => holdPluginDirectoryReadRoot(path)).toThrow(code);
  });
});
