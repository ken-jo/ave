import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginContributionTrustStore } from "../plugin-contribution-trust.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { deferred } from "../../__tests__/support/deferred.js";
import * as authority from "../../shared/ave-home-authority.js";

vi.mock("../../shared/ave-home-authority.js", async original => ({ ...await original<typeof authority>() }));

const roots: string[] = [];
withSourceHostResources();

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("PluginContributionTrustStore", () => {
  const approved = {
    pluginId: "sampleportal",
    pluginVersion: "1.0.0",
    generationId: "1".repeat(64),
    localId: "checkin_policy",
    fingerprint: "a".repeat(64),
  };

  it("restores only the exact owner/version/generation/local-id/fingerprint tuple", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-contribution-trust-"));
    roots.push(root);
    const path = join(root, "hooks.json");
    await new PluginContributionTrustStore("hook", path).approve(approved, "c".repeat(64));

    const restored = new PluginContributionTrustStore("hook", path);
    expect(restored.isApproved(approved)).toBe(true);
    expect(restored.isApproved({ ...approved, pluginVersion: "2.0.0" })).toBe(false);
    expect(restored.isApproved({ ...approved, generationId: "2".repeat(64) })).toBe(false);
    expect(restored.isApproved({ ...approved, fingerprint: "b".repeat(64) })).toBe(false);
  });

  it("does not expose an approval in memory when durable persistence fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-contribution-trust-fail-"));
    roots.push(root);
    const trustDir = join(root, "trust");
    mkdirSync(trustDir);
    const store = new PluginContributionTrustStore("hook", join(trustDir, "hooks.json"));
    rmSync(trustDir, { recursive: true });
    writeFileSync(trustDir, "not-a-directory");

    await expect(store.approve(approved, "c".repeat(64))).rejects.toThrow();
    expect(store.isApproved(approved)).toBe(false);
  });

  it("does not revoke an in-memory approval when durable persistence fails", async () => {
    const root = mkdtempSync(join(tmpdir(), "ave-contribution-trust-revoke-fail-"));
    roots.push(root);
    const trustDir = join(root, "trust");
    mkdirSync(trustDir);
    const store = new PluginContributionTrustStore("hook", join(trustDir, "hooks.json"));
    await store.approve(approved, "c".repeat(64));
    rmSync(trustDir, { recursive: true });
    writeFileSync(trustDir, "not-a-directory");

    await expect(store.revoke(approved)).rejects.toThrow();
    expect(store.isApproved(approved)).toBe(true);
  });

  function trustFile(body: unknown): string {
    const root = mkdtempSync(join(tmpdir(), "ave-contribution-trust-version-"));
    roots.push(root);
    const path = join(root, "hooks.json");
    writeFileSync(path, JSON.stringify(body));
    return path;
  }

  it("blocks dispatch during a delayed revoke and refuses an approval superseded while staged", async () => {
    const path = trustFile({ version: 3, kind: "hook", approvals: [] });
    const store = new PluginContributionTrustStore("hook", path);
    const digest = "c".repeat(64);
    const replace = authority.replaceAveHomeAuthorityFileIfAsync;
    const writer = vi.spyOn(authority, "replaceAveHomeAuthorityFileIfAsync");
    const delayed = deferred<void>();
    try {
      await store.approve(approved, digest);
      writer.mockImplementationOnce(async (...args) => {
        await delayed.promise;
        return replace(...args);
      });
      const revocation = store.revoke(approved);
      expect(store.isApproved(approved)).toBe(false);
      expect(new PluginContributionTrustStore("hook", path).isApproved(approved)).toBe(true);
      delayed.resolve();
      await revocation;
      expect(new PluginContributionTrustStore("hook", path).isApproved(approved)).toBe(false);

      writer.mockImplementationOnce(async (...args) => {
        await store.revoke(approved);
        return replace(...args);
      });
      await expect(store.approve(approved, digest)).rejects.toThrow("changed before trust publication");
      expect(store.isApproved(approved)).toBe(false);
      expect(new PluginContributionTrustStore("hook", path).isApproved(approved)).toBe(false);
    } finally {
      delayed.resolve();
      writer.mockRestore();
    }
  });

  it("loads a version-2 file with no approval digests and fills one only for the exact identity", async () => {
    const path = trustFile({ version: 2, kind: "hook", approvals: [approved] });
    const store = new PluginContributionTrustStore("hook", path);
    expect(store.record(approved)).toEqual({ ...approved, approvalDigest: null });
    await store.recordDigest({ ...approved, generationId: "2".repeat(64) }, "d".repeat(64));
    expect(store.record(approved)?.approvalDigest).toBeNull();
    await store.recordDigest(approved, null);
    expect(store.record(approved)?.approvalDigest).toBeNull();
    await store.recordDigest(approved, "d".repeat(64));
    // A digest once recorded is never replaced.
    await store.recordDigest(approved, "e".repeat(64));
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 3, kind: "hook", approvals: [{ ...approved, approvalDigest: "d".repeat(64) }] });
  });

  it("round-trips version 3 with its carried source, and refuses malformed records", async () => {
    const path = trustFile({ version: 3, kind: "hook", approvals: [] });
    await new PluginContributionTrustStore("hook", path).approve(approved, "c".repeat(64), "9".repeat(64));
    expect(new PluginContributionTrustStore("hook", path).record(approved)).toEqual({ ...approved, approvalDigest: "c".repeat(64), carriedFrom: "9".repeat(64) });

    for (const body of [
      { version: 2, kind: "hook", approvals: [{ ...approved, approvalDigest: null }] },
      { version: 3, kind: "hook", approvals: [approved] },
      { version: 3, kind: "hook", approvals: [{ ...approved, approvalDigest: "not-a-digest" }] },
      { version: 3, kind: "hook", approvals: [{ ...approved, approvalDigest: null, carriedFrom: "x" }] },
      { version: 3, kind: "hook", approvals: [{ ...approved, approvalDigest: null, localScope: { child: "..", physicalPath: tmpdir() } }] },
      { version: 3, kind: "mcpServer", approvals: [] },
      { version: 4, kind: "hook", approvals: [] },
    ]) {
      expect(() => new PluginContributionTrustStore("hook", trustFile(body))).toThrow(/invalid hook plugin contribution trust/u);
    }
  });

  it("reads local admission scope from saved receipts and requires review for older unscoped receipts", async () => {
    const path = trustFile({ version: 3, kind: "hook", approvals: [] });
    const digest = "c".repeat(64);
    const pluginId = "linked/local-agent-plugin/package";
    const scopeHash = sha256Hex(pluginId);
    const receipt = { ...approved, pluginId, pluginVersion: "local", generationId: scopeHash, fingerprint: scopeHash };
    const owner = {
      ...approved, pluginId: "local-agent-plugin/package",
      localExecution: { sourceId: "linked", receiptScope: { child: "package", physicalPath: tmpdir() } },
    };
    const store = new PluginContributionTrustStore("hook", path);
    await store.approve(receipt, digest);
    const legacy = new PluginContributionTrustStore("hook", path);
    legacy.bindLocalGeneration(owner, digest);
    expect(legacy.localRecord(owner)).toBeUndefined();
    expect(legacy.record(receipt)?.approvalDigest).toBe(digest);

    await legacy.approveLocal(owner, digest);
    const reopened = new PluginContributionTrustStore("hook", path);
    const visited: unknown[] = [];
    await reopened.reconcileLocalReceipts((item) => {
      visited.push(item);
      return false;
    });
    expect(visited).toEqual([{
      sourceId: "linked", pluginId: owner.pluginId, localId: owner.localId, digest, scope: owner.localExecution.receiptScope,
    }]);
    expect(new PluginContributionTrustStore("hook", path).record(receipt)).toBeUndefined();
  });

  it("reconciles an explicit local revoke even after its generation binding was retired", async () => {
    const path = trustFile({ version: 3, kind: "hook", approvals: [] });
    const owner = {
      ...approved, pluginId: "local-agent-plugin/package",
      localExecution: { sourceId: "linked", receiptScope: { child: "", physicalPath: tmpdir() } },
    };
    const sibling = { ...owner, localId: "sibling" };
    const digest = "c".repeat(64);
    const store = new PluginContributionTrustStore("hook", path);
    await store.approveLocal(owner, digest);
    await store.approveLocal(sibling, digest);
    store.forgetLocalGeneration(owner);
    const reconcile = vi.spyOn(store, "reconcileLocalReceipts");
    await store.revokeLocal(owner);
    expect(reconcile).toHaveBeenCalledOnce();
    const reopened = new PluginContributionTrustStore("hook", path);
    reopened.bindLocalGeneration(owner, digest);
    reopened.bindLocalGeneration(sibling, digest);
    expect(reopened.localRecord(owner)).toBeUndefined();
    expect(reopened.localRecord(sibling)).toBeDefined();
  });

  it("serializes local revocations and blocks dispatch while their receipts are pending", async () => {
    const path = trustFile({ version: 3, kind: "hook", approvals: [] });
    const owner = {
      ...approved, pluginId: "local-agent-plugin/package",
      localExecution: { sourceId: "linked", receiptScope: { child: "", physicalPath: tmpdir() } },
    };
    const sibling = { ...owner, localId: "sibling" };
    const digest = "c".repeat(64);
    const store = new PluginContributionTrustStore("hook", path);
    await store.approveLocal(owner, digest);
    await store.approveLocal(sibling, digest);
    const replace = authority.replaceAveHomeAuthorityFileIfAsync;
    const delayed = deferred<void>();
    const writer = vi.spyOn(authority, "replaceAveHomeAuthorityFileIfAsync").mockImplementationOnce(async (...args) => {
      await delayed.promise;
      return replace(...args);
    });
    try {
      const first = store.revokeLocal(owner);
      const second = store.revokeLocal(sibling);
      expect(store.localRecord(owner)).toBeUndefined();
      expect(store.localRecord(sibling)).toBeUndefined();
      expect(writer).toHaveBeenCalledOnce();
      expect(JSON.parse(readFileSync(path, "utf8")).approvals).toHaveLength(2);
      delayed.resolve();
      await Promise.all([first, second]);
      expect(JSON.parse(readFileSync(path, "utf8")).approvals).toEqual([]);
      expect(store.localRecord(owner)).toBeUndefined();
      expect(store.localRecord(sibling)).toBeUndefined();
    } finally {
      delayed.resolve();
      writer.mockRestore();
    }
  });

  it("keeps source reconciliation evidence separate from local MCP launch approval", async () => {
    const path = trustFile({ version: 3, kind: "mcpServer", approvals: [] });
    const owner = {
      ...approved, pluginId: "local-agent-plugin/package",
      localExecution: { sourceId: "linked", receiptScope: { child: "package", physicalPath: tmpdir() } },
    };
    const launchDigest = "c".repeat(64);
    const declarationDigest = "d".repeat(64);
    const store = new PluginContributionTrustStore("mcpServer", path);
    await store.approveLocal(owner, launchDigest, declarationDigest);

    const reopened = new PluginContributionTrustStore("mcpServer", path);
    await reopened.reconcileLocalReceipts(receipt => receipt.declarationDigest === declarationDigest);
    reopened.bindLocalGeneration(owner, declarationDigest);
    expect(reopened.localRecord(owner)).toBeUndefined();
    reopened.bindLocalGeneration(owner, launchDigest);
    expect(reopened.localRecord(owner)?.approvalDigest).toBe(launchDigest);
  });
});
