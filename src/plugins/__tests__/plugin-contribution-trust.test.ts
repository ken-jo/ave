import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginContributionTrustStore } from "../plugin-contribution-trust.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";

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

  it("restores only the exact owner/version/generation/local-id/fingerprint tuple", () => {
    const root = mkdtempSync(join(tmpdir(), "ave-contribution-trust-"));
    roots.push(root);
    const path = join(root, "hooks.json");
    new PluginContributionTrustStore("hook", path).approve(approved, "c".repeat(64));

    const restored = new PluginContributionTrustStore("hook", path);
    expect(restored.isApproved(approved)).toBe(true);
    expect(restored.isApproved({ ...approved, pluginVersion: "2.0.0" })).toBe(false);
    expect(restored.isApproved({ ...approved, generationId: "2".repeat(64) })).toBe(false);
    expect(restored.isApproved({ ...approved, fingerprint: "b".repeat(64) })).toBe(false);
  });

  it("does not expose an approval in memory when durable persistence fails", () => {
    const root = mkdtempSync(join(tmpdir(), "ave-contribution-trust-fail-"));
    roots.push(root);
    const trustDir = join(root, "trust");
    mkdirSync(trustDir);
    const store = new PluginContributionTrustStore("hook", join(trustDir, "hooks.json"));
    rmSync(trustDir, { recursive: true });
    writeFileSync(trustDir, "not-a-directory");

    expect(() => store.approve(approved, "c".repeat(64))).toThrow();
    expect(store.isApproved(approved)).toBe(false);
  });

  it("does not revoke an in-memory approval when durable persistence fails", () => {
    const root = mkdtempSync(join(tmpdir(), "ave-contribution-trust-revoke-fail-"));
    roots.push(root);
    const trustDir = join(root, "trust");
    mkdirSync(trustDir);
    const store = new PluginContributionTrustStore("hook", join(trustDir, "hooks.json"));
    store.approve(approved, "c".repeat(64));
    rmSync(trustDir, { recursive: true });
    writeFileSync(trustDir, "not-a-directory");

    expect(() => store.revoke(approved)).toThrow();
    expect(store.isApproved(approved)).toBe(true);
  });

  function trustFile(body: unknown): string {
    const root = mkdtempSync(join(tmpdir(), "ave-contribution-trust-version-"));
    roots.push(root);
    const path = join(root, "hooks.json");
    writeFileSync(path, JSON.stringify(body));
    return path;
  }

  it("loads a version-2 file with no approval digests and fills one only for the exact identity", () => {
    const path = trustFile({ version: 2, kind: "hook", approvals: [approved] });
    const store = new PluginContributionTrustStore("hook", path);
    expect(store.record(approved)).toEqual({ ...approved, approvalDigest: null });
    store.recordDigest({ ...approved, generationId: "2".repeat(64) }, "d".repeat(64));
    expect(store.record(approved)?.approvalDigest).toBeNull();
    store.recordDigest(approved, null);
    expect(store.record(approved)?.approvalDigest).toBeNull();
    store.recordDigest(approved, "d".repeat(64));
    // A digest once recorded is never replaced.
    store.recordDigest(approved, "e".repeat(64));
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ version: 3, kind: "hook", approvals: [{ ...approved, approvalDigest: "d".repeat(64) }] });
  });

  it("round-trips version 3 with its carried source, and refuses malformed records", () => {
    const path = trustFile({ version: 3, kind: "hook", approvals: [] });
    new PluginContributionTrustStore("hook", path).approve(approved, "c".repeat(64), "9".repeat(64));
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

  it("reads local admission scope from saved receipts and requires review for older unscoped receipts", () => {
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
    store.approve(receipt, digest);
    const legacy = new PluginContributionTrustStore("hook", path);
    legacy.bindLocalGeneration(owner, digest);
    expect(legacy.localRecord(owner)).toBeUndefined();
    expect(legacy.record(receipt)?.approvalDigest).toBe(digest);

    legacy.approveLocal(owner, digest);
    const reopened = new PluginContributionTrustStore("hook", path);
    const visited: unknown[] = [];
    reopened.reconcileLocalReceipts((item) => {
      visited.push(item);
      return false;
    });
    expect(visited).toEqual([{
      sourceId: "linked", pluginId: owner.pluginId, localId: owner.localId, digest, scope: owner.localExecution.receiptScope,
    }]);
    expect(new PluginContributionTrustStore("hook", path).record(receipt)).toBeUndefined();
  });

  it("reconciles an explicit local revoke even after its generation binding was retired", () => {
    const path = trustFile({ version: 3, kind: "hook", approvals: [] });
    const owner = {
      ...approved, pluginId: "local-agent-plugin/package",
      localExecution: { sourceId: "linked", receiptScope: { child: "", physicalPath: tmpdir() } },
    };
    const sibling = { ...owner, localId: "sibling" };
    const digest = "c".repeat(64);
    const store = new PluginContributionTrustStore("hook", path);
    store.approveLocal(owner, digest);
    store.approveLocal(sibling, digest);
    store.forgetLocalGeneration(owner);
    const reconcile = vi.spyOn(store, "reconcileLocalReceipts");
    store.revokeLocal(owner);
    expect(reconcile).toHaveBeenCalledOnce();
    const reopened = new PluginContributionTrustStore("hook", path);
    reopened.bindLocalGeneration(owner, digest);
    reopened.bindLocalGeneration(sibling, digest);
    expect(reopened.localRecord(owner)).toBeUndefined();
    expect(reopened.localRecord(sibling)).toBeDefined();
  });

  it("keeps source reconciliation evidence separate from local MCP launch approval", () => {
    const path = trustFile({ version: 3, kind: "mcpServer", approvals: [] });
    const owner = {
      ...approved, pluginId: "local-agent-plugin/package",
      localExecution: { sourceId: "linked", receiptScope: { child: "package", physicalPath: tmpdir() } },
    };
    const launchDigest = "c".repeat(64);
    const declarationDigest = "d".repeat(64);
    const store = new PluginContributionTrustStore("mcpServer", path);
    store.approveLocal(owner, launchDigest, declarationDigest);

    const reopened = new PluginContributionTrustStore("mcpServer", path);
    reopened.reconcileLocalReceipts(receipt => receipt.declarationDigest === declarationDigest);
    reopened.bindLocalGeneration(owner, declarationDigest);
    expect(reopened.localRecord(owner)).toBeUndefined();
    reopened.bindLocalGeneration(owner, launchDigest);
    expect(reopened.localRecord(owner)?.approvalDigest).toBe(launchDigest);
  });
});
