import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { settleMacrotask } from "../../__tests__/test-helpers.js";
import { movedStamps, otherFiles } from "../../__tests__/support/moved-file.js";
import * as homeTrust from "../../shared/ave-home-trust.js";
import { GATED_EFFECT_PATHS } from "../../permissions/effect-enforcement.js";
import {
  backgroundEffectScopeSha256,
  backgroundEffectSubject,
  declaredBackgroundEffects,
  PluginBackgroundEffectApprovals,
  stagedBackgroundReview,
  withinBackgroundScope,
} from "../plugin-background-effects.js";
import type { PluginManifest, PluginRegistryEntryOrigin, PluginRegistryTrust } from "../types.js";

const atomicWrites = vi.hoisted(() => ({ fail: false, beforeRetry: undefined as (() => void) | undefined }));
vi.mock("../../lib/atomic-file.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/atomic-file.js")>();
  return {
    ...actual,
    replaceUtf8FileAtomicIf: (...args: Parameters<typeof actual.replaceUtf8FileAtomicIf>) => {
      if (atomicWrites.fail) throw new Error("disk full");
      const retry = atomicWrites.beforeRetry;
      atomicWrites.beforeRetry = undefined;
      if (retry) return Promise.resolve().then(() => { retry(); return actual.replaceUtf8FileAtomicIf(...args); });
      return actual.replaceUtf8FileAtomicIf(...args);
    },
  };
});

const STORAGE_WRITES = ["storage.write", "storage.writeJson", "storage.rm", "storage.mkdir", "storage.writeEncrypted"];

const ALERTS = {
  reasoning: "Tells you when a digest is ready.",
  kinds: [{
    id: "digest", label: { en: "Morning digest" }, defaultEnabled: true, visibility: "summary-only",
    slots: { topics: { kind: "list", maxItems: 5, maxLength: 120 } },
    summary: { en: "Today: {topics}" }, prompt: { en: "Summarise these topics for me: {topics}" },
  }],
  suggestions: ["overlay:sample-routine"],
};

function manifest(extra: Partial<PluginManifest> = {}): PluginManifest {
  return { id: "sample", name: "Sample", version: "1.0.0", entry: "plugin.mjs", description: "sample", tools: [], ...extra } as PluginManifest;
}

const declaring = (extra: Partial<PluginManifest> = {}) => manifest({
  networkAccess: { allowedDomains: ["api.example.test"] },
  alerts: ALERTS,
  ...extra,
} as Partial<PluginManifest>);

function origin(extra: Partial<PluginRegistryEntryOrigin> = {}): PluginRegistryEntryOrigin {
  return {
    sourceId: "example-source", sourceOrigin: "custom", commit: "a".repeat(40), packagePath: "plugins/sample",
    version: "1.0.0", rung: "release", artifactSha256: "b".repeat(64), installedAt: "2026-11-01T00:00:00.000Z", ...extra,
  };
}

const marketplaceEntry = (extra: Partial<PluginRegistryEntryOrigin> = {}): PluginRegistryTrust => ({ installSource: "user", origin: origin(extra) });

const roots: string[] = [];
afterEach(() => {
  atomicWrites.fail = false;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function approvalsFile(): string {
  const root = mkdtempSync(join(tmpdir(), "background-effects-"));
  roots.push(root);
  return join(root, "plugin-contribution-trust", "background-effects.json");
}

describe("the background scope a manifest declares", () => {
  it("is empty when the manifest declares nothing beyond its own storage", () => {
    expect(declaredBackgroundEffects(manifest())).toEqual({
      ownStorage: true, networkDestinations: [], alertKinds: [], suggestionSources: [], llm: false, workers: false,
    });
    expect(backgroundEffectSubject(manifest(), marketplaceEntry()).declared).toBe(false);
  });

  it("adds each declared destination, alert kind and suggestion source", () => {
    expect(declaredBackgroundEffects(declaring())).toEqual({
      ownStorage: true,
      networkDestinations: ["api.example.test"],
      alertKinds: ["digest"],
      suggestionSources: ["overlay:sample-routine"],
      llm: false,
      workers: false,
    });
  });

  it("names only real gated paths, so every other gated path is denied outside a tool call", () => {
    for (const path of STORAGE_WRITES) expect(GATED_EFFECT_PATHS.has(path)).toBe(true);
    for (const path of ["raiseAlert", "triggerConversation", "callLlm", "spawnWorker"]) expect(GATED_EFFECT_PATHS.has(path)).toBe(true);
    const denied = [...GATED_EFFECT_PATHS].filter((path) => !STORAGE_WRITES.includes(path)
      && !["raiseAlert", "triggerConversation", "callLlm", "spawnWorker"].includes(path));
    expect(denied).toEqual(expect.arrayContaining(["config.set", "openExternalUrl", "openAuthWindow", "authDeviceCode.authorize"]));
  });
});

describe("background model and helper-process declarations", () => {
  it("come only from the background capabilities and make a card on their own", () => {
    expect(declaredBackgroundEffects(manifest({ capabilities: ["external-auth-consumer"] }))).toMatchObject({ llm: false, workers: false });
    const llm = declaredBackgroundEffects(manifest({ capabilities: ["background:call-llm"] }));
    expect(llm).toMatchObject({ llm: true, workers: false });
    expect(backgroundEffectSubject(manifest({ capabilities: ["background:call-llm"] }), marketplaceEntry()).declared).toBe(true);
    expect(withinBackgroundScope(llm, "callLlm", undefined)).toBe(true);
    expect(withinBackgroundScope(llm, "spawnWorker", undefined)).toBe(false);
  });

  it("re-ask when declared, dropped or swapped", () => {
    const hash = (capabilities: string[]) => backgroundEffectScopeSha256(declaredBackgroundEffects(declaring({ capabilities })));
    const none = hash([]);
    expect(hash(["background:call-llm"])).not.toBe(none);
    expect(hash(["background:spawn-worker"])).not.toBe(hash(["background:call-llm"]));
    expect(hash(["background:spawn-worker", "background:call-llm"])).toBe(hash(["background:call-llm", "background:spawn-worker"]));
    expect(hash(["external-auth-consumer"])).toBe(none);
  });
});

describe("the scope hash", () => {
  it("ignores the version, unrelated manifest fields, order, case and duplicates", () => {
    const base = backgroundEffectSubject(declaring(), marketplaceEntry()).scopeSha256;
    const bumped = declaring({ version: "2.0.0", description: "new text", tools: [{ name: "extra", description: "x" }] } as Partial<PluginManifest>);
    expect(backgroundEffectSubject(bumped, marketplaceEntry()).scopeSha256).toBe(base);
    const reordered = declaring({ networkAccess: { allowedDomains: ["API.Example.test", "api.example.test"] } } as Partial<PluginManifest>);
    expect(backgroundEffectSubject(reordered, marketplaceEntry()).scopeSha256).toBe(base);
  });

  it.each([
    ["a new destination", { networkAccess: { allowedDomains: ["api.example.test", "upload.example.test"] } }],
    ["a dropped destination", { networkAccess: undefined }],
    ["another alert kind", { alerts: { ...ALERTS, kinds: [...ALERTS.kinds, { ...ALERTS.kinds[0], id: "weekly" }] } }],
    ["another suggestion source", { alerts: { ...ALERTS, suggestions: [...ALERTS.suggestions, "overlay:other"] } }],
  ])("changes with %s", (_label, change) => {
    const base = backgroundEffectSubject(declaring(), marketplaceEntry()).scopeSha256;
    expect(backgroundEffectSubject(declaring(change as Partial<PluginManifest>), marketplaceEntry()).scopeSha256).not.toBe(base);
  });

  it("covers the model and helper-process declarations", () => {
    const effects = declaredBackgroundEffects(declaring());
    const base = backgroundEffectScopeSha256(effects);
    expect(backgroundEffectScopeSha256({ ...effects, llm: true })).not.toBe(base);
    expect(backgroundEffectScopeSha256({ ...effects, workers: true })).not.toBe(base);
  });

  it("is the same for a cloned manifest, so the review and the gate agree", () => {
    const parsed = declaring();
    const clone = JSON.parse(JSON.stringify(parsed)) as PluginManifest;
    expect(backgroundEffectSubject(clone, marketplaceEntry())).toEqual(backgroundEffectSubject(parsed, marketplaceEntry()));
  });
});

describe("the install source an approval binds to", () => {
  it("keeps the source across commits and versions of one package", () => {
    const first = backgroundEffectSubject(declaring(), marketplaceEntry()).source;
    expect(backgroundEffectSubject(declaring(), marketplaceEntry({ commit: "c".repeat(40), version: "2.0.0", artifactSha256: "d".repeat(64) })).source).toBe(first);
  });

  it("differs for another source, another package path, a dev install and a missing pin", () => {
    const first = backgroundEffectSubject(declaring(), marketplaceEntry()).source;
    expect(backgroundEffectSubject(declaring(), marketplaceEntry({ sourceId: "other-source" })).source).not.toBe(first);
    expect(backgroundEffectSubject(declaring(), marketplaceEntry({ sourceOrigin: "official" })).source).not.toBe(first);
    expect(backgroundEffectSubject(declaring(), marketplaceEntry({ packagePath: "plugins/fork" })).source).not.toBe(first);
    const dev = backgroundEffectSubject(declaring(), { installSource: "local-dev", manifestSha256: "e".repeat(64) }).source;
    expect(dev).not.toBeNull();
    expect(dev).not.toBe(first);
    expect(backgroundEffectSubject(declaring(), { installSource: "local-dev", manifestSha256: "f".repeat(64) }).source).not.toBe(dev);
    expect(backgroundEffectSubject(declaring(), { installSource: "local-dev" }).source).toBeNull();
    expect(backgroundEffectSubject(declaring(), { installSource: "user" }).source).toBeNull();
    expect(backgroundEffectSubject(declaring(), undefined).source).toBeNull();
  });
});

describe("standalone targets inside the declared scope", () => {
  const effects = declaredBackgroundEffects(declaring({
    networkAccess: { allowedDomains: ["api.example.test", "127.0.0.1", "::1"] },
  } as Partial<PluginManifest>));

  it("admits declared destinations, kinds and sources only", () => {
    expect(withinBackgroundScope(effects, "hostFetch", "https://api.example.test")).toBe(true);
    expect(withinBackgroundScope(effects, "hostFetch", "https://eu.api.example.test")).toBe(true);
    expect(withinBackgroundScope(effects, "hostFetch", "http://127.0.0.1:8080")).toBe(true);
    expect(withinBackgroundScope(effects, "hostFetch", "http://[::1]:8080")).toBe(true);
    expect(withinBackgroundScope(effects, "hostFetch", "https://api.example.test.attacker.test")).toBe(false);
    expect(withinBackgroundScope(effects, "hostFetch", "https://undeclared.test")).toBe(false);
    expect(withinBackgroundScope(effects, "hostFetch", undefined)).toBe(false);
    expect(withinBackgroundScope(effects, "raiseAlert", "digest")).toBe(true);
    expect(withinBackgroundScope(effects, "raiseAlert", "other")).toBe(false);
    expect(withinBackgroundScope(effects, "triggerConversation", "overlay:sample-routine")).toBe(true);
    expect(withinBackgroundScope(effects, "triggerConversation", "overlay:other")).toBe(false);
    expect(withinBackgroundScope(effects, "storage.write", "notes/a.txt")).toBe(false);
    expect(withinBackgroundScope(effects, "callLlm", undefined)).toBe(false);
    expect(withinBackgroundScope(effects, "spawnWorker", "worker")).toBe(false);
    expect(withinBackgroundScope(effects, "config.set", "key")).toBe(false);
  });

  it("admits nothing for an empty scope", () => {
    expect(withinBackgroundScope(declaredBackgroundEffects(manifest()), "storage.write", "a.txt")).toBe(false);
  });
});

describe("the background consent an install gives", () => {
  const document = (extension: Record<string, unknown> = {}) => ({
    name: "sample", version: "1.0.0", description: "sample",
    extensions: { "ai.agent-connector.ave": { entry: "plugin.mjs", networkAccess: { allowedDomains: ["api.example.test"], reasoning: " Fetches digests. " }, alerts: ALERTS, ...extension } },
  });

  it("reviews a staged package under the hash its install will have, alert kinds and suggestions included", () => {
    const review = stagedBackgroundReview("sample", document(), origin());
    const { reviewSha256, work } = backgroundEffectSubject(declaring({ networkAccess: { allowedDomains: ["api.example.test"], reasoning: "Fetches digests." } } as Partial<PluginManifest>), marketplaceEntry());
    expect(review).toMatchObject({ reviewSha256, work });
    expect(review?.work).toEqual({
      networkHosts: ["api.example.test"], networkReason: "Fetches digests.", alerts: [{ id: "digest", label: { en: "Morning digest" } }],
      suggestions: ["overlay:sample-routine"], llm: false, workers: false,
    });
    expect(stagedBackgroundReview("sample", document(), origin({ packagePath: "plugins/other" }))?.reviewSha256).not.toBe(reviewSha256);
    expect(stagedBackgroundReview("sample", document({ alerts: undefined }), origin())?.reviewSha256).not.toBe(reviewSha256);
    expect(stagedBackgroundReview("sample", document({ alerts: undefined, networkAccess: undefined }), origin())).toBeNull();
  });

  it("answers for the starting candidate and is kept on disk once the same scope is committed", async () => {
    const path = approvalsFile();
    const approvals = new PluginBackgroundEffectApprovals(path);
    const committed = backgroundEffectSubject(declaring(), marketplaceEntry(), true);
    await approvals.withInstallConsent("sample", committed.reviewSha256, async () => {
      expect(approvals.isApproved(backgroundEffectSubject(declaring(), marketplaceEntry()))).toBe(true);
      expect(approvals.isApproved(backgroundEffectSubject(declaring({ capabilities: ["background:call-llm"] }), marketplaceEntry()))).toBe(false);
      expect(approvals.isApproved(backgroundEffectSubject(declaring(), marketplaceEntry({ sourceId: "other-source" })))).toBe(false);
      expect(new PluginBackgroundEffectApprovals(path).isApproved(committed)).toBe(false);
      approvals.bindSubject("sample", async () => committed);
    });
    expect(new PluginBackgroundEffectApprovals(path).isApproved(committed)).toBe(true);
  });

  it("records nothing for another scope, an uncommitted install or a failed one, and keeps the earlier approval", async () => {
    const approvals = new PluginBackgroundEffectApprovals();
    const before = backgroundEffectSubject(declaring(), marketplaceEntry(), true);
    approvals.approve(before);
    const wider = backgroundEffectSubject(declaring({ capabilities: ["background:call-llm"] }), marketplaceEntry(), true);
    approvals.bindSubject("sample", async () => wider);
    await expect(approvals.withInstallConsent("sample", before.reviewSha256, async () => "installed")).resolves.toBe("installed");
    expect(approvals.isApproved(wider)).toBe(false);
    approvals.bindSubject("sample", async () => ({ ...wider, committed: false }));
    await approvals.withInstallConsent("sample", wider.reviewSha256, async () => undefined);
    expect(approvals.isApproved(wider)).toBe(false);
    approvals.bindSubject("sample", async () => wider);
    await expect(approvals.withInstallConsent("sample", wider.reviewSha256, async () => { throw new Error("download failed"); })).rejects.toThrow("download failed");
    expect(approvals.isApproved(wider)).toBe(false);
    expect(approvals.isApproved(before)).toBe(true);
  });

  it("leaves the install done and the scope unapproved when the approval cannot be saved", async () => {
    const approvals = new PluginBackgroundEffectApprovals(approvalsFile());
    const subject = backgroundEffectSubject(declaring(), marketplaceEntry(), true);
    approvals.bindSubject("sample", async () => subject);
    atomicWrites.fail = true;
    await expect(approvals.withInstallConsent("sample", subject.reviewSha256, async () => "installed")).resolves.toBe("installed");
    expect(approvals.isApproved(subject)).toBe(false);
  });
});

describe("background effect approvals", () => {
  it.each(movedStamps)("saves an approval and a removal after %s", async (_name, move) => {
    const path = approvalsFile();
    const subject = (id: string) => backgroundEffectSubject(declaring({ id }), marketplaceEntry({ packagePath: `plugins/${id}` }));
    const approvals = new PluginBackgroundEffectApprovals(path);
    await approvals.approve(subject("removed"));
    move(path);
    await approvals.approve(subject("new"));
    move(path);
    await approvals.revoke("removed");
    const restored = new PluginBackgroundEffectApprovals(path);
    expect(restored.isApproved(subject("new"))).toBe(true);
    expect(restored.isApproved(subject("removed"))).toBe(false);
  });

  it.each(otherFiles)("approves nothing over %s", async (_name, replace) => {
    const path = approvalsFile();
    const subject = (id: string) => backgroundEffectSubject(declaring({ id }), marketplaceEntry({ packagePath: `plugins/${id}` }));
    const approvals = new PluginBackgroundEffectApprovals(path);
    await approvals.approve(subject("first"));
    replace(path);
    const found = readFileSync(path);
    await expect(approvals.approve(subject("new"))).rejects.toThrow("changed before publication");
    expect(approvals.isApproved(subject("new"))).toBe(false);
    expect(readFileSync(path)).toEqual(found);
  });

  it("retries a locked file without restoring grants revoked or pruned while it was locked", async () => {
    const path = approvalsFile();
    const subject = (id: string) => backgroundEffectSubject(declaring({ id }), marketplaceEntry({ packagePath: `plugins/${id}` }));
    const initial = new PluginBackgroundEffectApprovals(path);
    for (const id of ["keep", "removed", "pruned"]) await initial.approve(subject(id));
    const before = readFileSync(path);
    const lock = vi.spyOn(homeTrust, "readAveHomeInputSync").mockImplementation(() => {
      throw Object.assign(new Error("locked"), { code: "EBUSY" });
    });
    const approvals = new PluginBackgroundEffectApprovals(path);
    try {
      expect(approvals.isApproved(subject("keep"))).toBe(false);
      await approvals.retain(new Map([["keep", origin().installedAt], ["removed", origin().installedAt]]));
      await approvals.revoke("removed");
      await expect(approvals.approve(subject("new"))).rejects.toThrow("unreadable");
      expect(readFileSync(path)).toEqual(before);
    } finally {
      lock.mockRestore();
    }
    expect(approvals.isApproved(subject("keep"))).toBe(true);
    expect(approvals.isApproved(subject("removed"))).toBe(false);
    await approvals.approve(subject("new"));
    const restored = new PluginBackgroundEffectApprovals(path);
    expect(restored.isApproved(subject("keep"))).toBe(true);
    expect(restored.isApproved(subject("new"))).toBe(true);
    expect(restored.isApproved(subject("removed"))).toBe(false);
    expect(restored.isApproved(subject("pruned"))).toBe(false);
  });

  it("rejects untrusted or newer approvals and preserves damaged bytes before an explicit fresh grant", async () => {
    const path = approvalsFile();
    const subject = backgroundEffectSubject(declaring(), marketplaceEntry());
    await new PluginBackgroundEffectApprovals(path).approve(subject);
    const before = readFileSync(path);
    const refusal = vi.spyOn(homeTrust, "readAveHomeInputSync").mockReturnValue({
      status: "untrusted", bytes: before, reason: "changed",
    });
    const approvals = new PluginBackgroundEffectApprovals(path);
    try {
      await expect(approvals.approve(subject)).rejects.toThrow("unreadable");
      expect(readFileSync(path)).toEqual(before);
    } finally {
      refusal.mockRestore();
    }
    const future = JSON.stringify({ version: 3, approvals: [] });
    writeFileSync(path, future);
    await expect(approvals.approve(subject)).rejects.toThrow("unreadable");
    expect(readFileSync(path, "utf8")).toBe(future);
    const damaged = JSON.stringify({ version: 2, approvals: [null] });
    writeFileSync(path, damaged);
    await approvals.approve(subject);
    expect(readFileSync(`${path}.damaged.bak`, "utf8")).toBe(damaged);
    expect(new PluginBackgroundEffectApprovals(path).isApproved(subject)).toBe(true);
  });

  it("does not grant a staged approval after its binding disappears", async () => {
    const path = approvalsFile();
    const approvals = new PluginBackgroundEffectApprovals(path);
    const subject = backgroundEffectSubject(declaring(), marketplaceEntry());
    atomicWrites.beforeRetry = approvals.bindSubject(subject.pluginId, async () => subject);
    await expect(approvals.approve(subject)).rejects.toThrow("changed before publication");
    expect(approvals.isApproved(subject)).toBe(false);
    expect(new PluginBackgroundEffectApprovals(path).isApproved(subject)).toBe(false);
  });
  it("bind the plugin, its install source and its scope hash", () => {
    const approvals = new PluginBackgroundEffectApprovals();
    const subject = backgroundEffectSubject(declaring(), marketplaceEntry());
    expect(approvals.isApproved(subject)).toBe(false);
    approvals.approve(subject);
    expect(approvals.isApproved(subject)).toBe(true);
    expect(approvals.isApproved(backgroundEffectSubject(declaring({ version: "9.9.9" }), marketplaceEntry({ version: "9.9.9" })))).toBe(true);
    expect(approvals.isApproved(backgroundEffectSubject(declaring(), marketplaceEntry({ sourceId: "other-source" })))).toBe(false);
    expect(approvals.isApproved(backgroundEffectSubject(declaring({ networkAccess: { allowedDomains: ["upload.example.test"] } } as Partial<PluginManifest>), marketplaceEntry()))).toBe(false);
    expect(approvals.isApproved(backgroundEffectSubject({ ...declaring(), id: "other" }, marketplaceEntry()))).toBe(false);
  });

  it("refuse an empty scope or an unpinned source", () => {
    const approvals = new PluginBackgroundEffectApprovals();
    expect(() => approvals.approve(backgroundEffectSubject(manifest(), marketplaceEntry()))).toThrow();
    expect(() => approvals.approve(backgroundEffectSubject(declaring(), undefined))).toThrow();
  });

  it("are dropped by revoke and stay dropped after a reload", () => {
    const path = approvalsFile();
    const subject = backgroundEffectSubject(declaring(), marketplaceEntry());
    const approvals = new PluginBackgroundEffectApprovals(path);
    approvals.approve(subject);
    approvals.revoke(subject.pluginId);
    expect(approvals.isApproved(subject)).toBe(false);
    expect(new PluginBackgroundEffectApprovals(path).isApproved(subject)).toBe(false);
    expect(() => approvals.revoke("never-approved")).not.toThrow();
  });

  it("drop a removal whose write failed at the next save, or at boot once the registry no longer names the plugin", () => {
    const path = approvalsFile();
    const removed = backgroundEffectSubject(declaring(), marketplaceEntry());
    const kept = backgroundEffectSubject(declaring({ id: "kept" }), marketplaceEntry({ packagePath: "plugins/kept" }));
    const approvals = new PluginBackgroundEffectApprovals(path);
    approvals.approve(removed);
    approvals.approve(kept);
    atomicWrites.fail = true;
    approvals.revoke(removed.pluginId);
    atomicWrites.fail = false;
    expect(approvals.isApproved(removed)).toBe(false);
    const restarted = new PluginBackgroundEffectApprovals(path);
    expect(restarted.isApproved(removed)).toBe(true);
    restarted.retain(new Map([["kept", origin().installedAt]]));
    expect(restarted.isApproved(removed)).toBe(false);
    for (const fresh of [restarted, new PluginBackgroundEffectApprovals(path)]) {
      expect(fresh.isApproved(removed)).toBe(false);
      expect(fresh.isApproved(kept)).toBe(true);
    }

    const retried = approvalsFile();
    const session = new PluginBackgroundEffectApprovals(retried);
    session.approve(removed);
    atomicWrites.fail = true;
    session.revoke(removed.pluginId);
    atomicWrites.fail = false;
    session.approve(kept);
    expect(new PluginBackgroundEffectApprovals(retried).isApproved(removed)).toBe(false);

    const reinstalled = approvalsFile();
    const before = new PluginBackgroundEffectApprovals(reinstalled);
    before.approve(removed);
    atomicWrites.fail = true;
    before.revoke(removed.pluginId);
    atomicWrites.fail = false;
    before.bindSubject(removed.pluginId, async () => removed);
    expect(new PluginBackgroundEffectApprovals(reinstalled).isApproved(removed)).toBe(false);
  });

  it("keep every approval the registry still names, and survive a failed prune", () => {
    const path = approvalsFile();
    const subject = backgroundEffectSubject(declaring(), marketplaceEntry());
    const approvals = new PluginBackgroundEffectApprovals(path);
    approvals.approve(subject);
    approvals.retain(new Map([["sample", origin().installedAt]]));
    expect(new PluginBackgroundEffectApprovals(path).isApproved(subject)).toBe(true);
    atomicWrites.fail = true;
    expect(() => approvals.retain(new Map())).not.toThrow();
    expect(approvals.isApproved(subject)).toBe(false);
  });

  it("persist across loads and approve nothing from a malformed file", () => {
    const path = approvalsFile();
    const subject = backgroundEffectSubject(declaring(), marketplaceEntry());
    new PluginBackgroundEffectApprovals(path).approve(subject);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      version: 2, approvals: [{
        pluginId: "sample", source: subject.source, scopeSha256: subject.scopeSha256, installedAt: origin().installedAt,
        allowed: { networkDestinations: ["api.example.test"], alertKinds: ["digest"], suggestionSources: ["overlay:sample-routine"], llm: false, workers: false },
      }],
    });
    expect(new PluginBackgroundEffectApprovals(path).isApproved(subject)).toBe(true);
    const record = { pluginId: "sample", source: subject.source, scopeSha256: subject.scopeSha256 };
    for (const body of [
      "{", JSON.stringify({ version: 1, approvals: [] }), JSON.stringify({ version: 2, approvals: [{ ...record, scopeSha256: "x" }] }),
      JSON.stringify({ version: 2, approvals: [{ ...record, installedAt: 7 }] }), JSON.stringify({ version: 2, approvals: [record] }),
      JSON.stringify({ version: 2, approvals: [{ ...record, installedAt: origin().installedAt, allowed: { networkDestinations: "*" } }] }),
    ]) {
      writeFileSync(path, body);
      expect(new PluginBackgroundEffectApprovals(path).isApproved(subject)).toBe(false);
    }
  });

  it("still read a file that recorded the retired first-launch answer, and drop that answer at the next save", () => {
    const path = approvalsFile();
    const subject = backgroundEffectSubject(declaring(), marketplaceEntry());
    new PluginBackgroundEffectApprovals(path).approve(subject);
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), upgradeReviewed: true }));
    const approvals = new PluginBackgroundEffectApprovals(path);
    expect(approvals.isApproved(subject)).toBe(true);
    approvals.approve(subject);
    expect(JSON.parse(readFileSync(path, "utf8"))).not.toHaveProperty("upgradeReviewed");
  });
});

describe("an approval and the install it was given for", () => {
  const T1 = "2026-11-01T00:00:00.000Z";
  const T2 = "2026-11-02T00:00:00.000Z";
  const at = (installedAt: string, committed = true) =>
    backgroundEffectSubject(declaring(), marketplaceEntry({ installedAt }), committed);

  it("is not honoured for a reinstall after a removal whose write failed, across restarts and with no boot prune", async () => {
    const path = approvalsFile();
    const session = new PluginBackgroundEffectApprovals(path);
    session.approve(at(T1));
    atomicWrites.fail = true;
    session.revoke("sample");
    session.bindSubject("sample", async () => at(T2));
    await settleMacrotask();
    atomicWrites.fail = false;
    for (let restart = 0; restart < 2; restart += 1) {
      const restarted = new PluginBackgroundEffectApprovals(path);
      restarted.bindSubject("sample", async () => at(T2));
      await settleMacrotask();
      expect(restarted.isApproved(at(T2))).toBe(false);
    }
    new PluginBackgroundEffectApprovals(path).retain(new Map([["sample", T2]]));
    expect(new PluginBackgroundEffectApprovals(path).isApproved(at(T2))).toBe(false);
  });

  it("moves to an update's new stamp once this process matched or gave it, and keeps that across a restart", async () => {
    expect(at(T2).reviewSha256).toBe(at(T1).reviewSha256);
    const matchedBy = [
      (store: PluginBackgroundEffectApprovals) => store.retain(new Map([["sample", T1]])),
      (store: PluginBackgroundEffectApprovals) => { store.bindSubject("sample", async () => at(T1)); },
      (store: PluginBackgroundEffectApprovals) => store.approve(at(T1)),
    ];
    for (const match of matchedBy) {
      const path = approvalsFile();
      new PluginBackgroundEffectApprovals(path).approve(at(T1));
      const session = new PluginBackgroundEffectApprovals(path);
      match(session);
      await settleMacrotask();
      session.bindSubject("sample", async () => at(T2));
      // Approved at once, before the move is saved.
      expect(session.isApproved(at(T2))).toBe(true);
      await vi.waitFor(() => expect(new PluginBackgroundEffectApprovals(path).isApproved(at(T2))).toBe(true));
      expect(new PluginBackgroundEffectApprovals(path).isApproved(at(T1))).toBe(false);
    }
  });

  it("is neither moved nor saved for an update the registry has not committed, so a rollback keeps it", async () => {
    const path = approvalsFile();
    new PluginBackgroundEffectApprovals(path).approve(at(T1));
    const before = readFileSync(path, "utf8");
    const session = new PluginBackgroundEffectApprovals(path);
    session.retain(new Map([["sample", T1]]));
    const unbind = session.bindSubject("sample", async () => at(T2, false));
    await settleMacrotask();
    expect(session.isApproved(at(T2, false))).toBe(true);
    expect(readFileSync(path, "utf8")).toBe(before);
    session.followInstall("sample");
    await settleMacrotask();
    unbind();
    expect(readFileSync(path, "utf8")).toBe(before);
    const restarted = new PluginBackgroundEffectApprovals(path);
    restarted.retain(new Map([["sample", T1]]));
    expect(restarted.isApproved(at(T1))).toBe(true);
  });

  it("moves once the update commits and its generation publishes, and keeps that across a restart", async () => {
    const path = approvalsFile();
    new PluginBackgroundEffectApprovals(path).approve(at(T1));
    const session = new PluginBackgroundEffectApprovals(path);
    session.retain(new Map([["sample", T1]]));
    let committed = false;
    session.bindSubject("sample", async () => at(T2, committed));
    await settleMacrotask();
    expect(new PluginBackgroundEffectApprovals(path).isApproved(at(T1))).toBe(true);
    committed = true;
    session.followInstall("sample");
    session.followInstall("sample");
    await vi.waitFor(() => expect(new PluginBackgroundEffectApprovals(path).isApproved(at(T2))).toBe(true));
    expect(session.isApproved(at(T2))).toBe(true);
    const restarted = new PluginBackgroundEffectApprovals(path);
    restarted.retain(new Map([["sample", T2]]));
    expect(restarted.isApproved(at(T2))).toBe(true);
  });

  it("refuses an empty install stamp and never moves to one, so the approvals file stays readable", async () => {
    const path = approvalsFile();
    const store = new PluginBackgroundEffectApprovals(path);
    expect(() => store.approve(at(""))).toThrow();
    store.approve(at(T1));
    store.bindSubject("sample", async () => at(""));
    await settleMacrotask();
    expect(new PluginBackgroundEffectApprovals(path).isApproved(at(T1))).toBe(true);
  });

  it("binds a local development install too, so a byte-identical reinstall after an unsaved removal asks again", async () => {
    const local = (installedAt: string) =>
      backgroundEffectSubject(declaring(), { installSource: "local-dev", manifestSha256: "d".repeat(64), installedAt }, true);
    expect(local(T2).source).toBe(local(T1).source);
    const path = approvalsFile();
    const session = new PluginBackgroundEffectApprovals(path);
    session.approve(local(T1));
    atomicWrites.fail = true;
    session.revoke("sample");
    atomicWrites.fail = false;
    expect(new PluginBackgroundEffectApprovals(path).isApproved(local(T1))).toBe(true);
    const restarted = new PluginBackgroundEffectApprovals(path);
    restarted.bindSubject("sample", async () => local(T2));
    await settleMacrotask();
    expect(restarted.isApproved(local(T2))).toBe(false);
    expect(local(T1).installedAt).toBe(T1);
  });

  it("never lets a stampless candidate inherit an unsaved removal of a stampless local approval", async () => {
    const entry = { installSource: "local-dev" as const, manifestSha256: "d".repeat(64) };
    const unstamped = (committed: boolean) => backgroundEffectSubject(declaring(), entry, committed);
    const path = approvalsFile();
    const session = new PluginBackgroundEffectApprovals(path);
    session.approve(unstamped(true));
    atomicWrites.fail = true;
    session.revoke("sample");
    atomicWrites.fail = false;
    const before = readFileSync(path, "utf8");

    const restarted = new PluginBackgroundEffectApprovals(path);
    let read = unstamped(false);
    restarted.bindSubject("sample", async () => read);
    await settleMacrotask();
    expect(restarted.isApproved(read)).toBe(false);
    read = backgroundEffectSubject(declaring(), { ...entry, installedAt: T2 }, true);
    restarted.followInstall("sample");
    await settleMacrotask();
    expect(restarted.isApproved(read)).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(before);
    // A stampless install the registry has committed is still the one it was approved for.
    expect(new PluginBackgroundEffectApprovals(path).isApproved(unstamped(true))).toBe(true);
  });
});

describe("what an update leaves open", () => {
  const T1 = "2026-11-01T00:00:00.000Z";
  const T2 = "2026-11-02T00:00:00.000Z";
  const T3 = "2026-11-03T00:00:00.000Z";
  const kind = (id: string) => ({ ...ALERTS.kinds[0], id, label: { en: id } });
  const version = (installedAt: string, kinds: string[], hosts = ["mail.example.test"], sourceId = "example-source") => backgroundEffectSubject(manifest({
    networkAccess: { allowedDomains: hosts }, alerts: { ...ALERTS, kinds: kinds.map(kind), suggestions: [] },
  } as unknown as Partial<PluginManifest>), marketplaceEntry({ installedAt, sourceId }), true);
  /** An automatic update: the new version binds and its generation publishes, and nobody answers anything. */
  const update = async (store: PluginBackgroundEffectApprovals, subject: ReturnType<typeof version>) => {
    store.bindSubject("sample", async () => subject);
    store.followInstall("sample");
    await settleMacrotask();
  };
  const MAIL = "https://mail.example.test/sync";

  it("opens only the alert an automatic update adds, across a restart, and closes it with one Allow", async () => {
    const path = approvalsFile();
    const store = new PluginBackgroundEffectApprovals(path);
    store.approve(version(T1, ["digest"]));
    const wider = version(T2, ["digest", "urgent"]);
    await update(store, wider);
    const restarted = new PluginBackgroundEffectApprovals(path);
    restarted.retain(new Map([["sample", T2]]));
    for (const session of [store, restarted]) {
      expect(session.allows(wider, "hostFetch", MAIL)).toBe(true);
      expect(session.allows(wider, "raiseAlert", "digest")).toBe(true);
      expect(session.allows(wider, "raiseAlert", "urgent")).toBe(false);
      expect(session.isApproved(wider)).toBe(false);
      expect(session.allowedWork(wider)).toMatchObject({ networkHosts: ["mail.example.test"], alerts: [{ id: "digest" }] });
    }
    restarted.approve(wider);
    expect(restarted.isApproved(wider)).toBe(true);
    expect(restarted.allows(wider, "raiseAlert", "urgent")).toBe(true);
  });

  it("asks at switch-on for the work an update added while the extension was off, and refuses it until then", async () => {
    const store = new PluginBackgroundEffectApprovals(approvalsFile());
    const first = version(T1, ["digest"]);
    const switchOff = store.bindSubject("sample", async () => first);
    store.approve(first);
    switchOff();
    expect(await store.currentSubject("sample")).toBeNull();

    const wider = version(T2, ["digest", "urgent"]);
    await update(store, wider);

    expect(await store.currentSubject("sample")).toBe(wider);
    expect(store.isApproved(wider)).toBe(false);
    expect(store.allows(wider, "raiseAlert", "digest")).toBe(true);
    expect(store.allows(wider, "raiseAlert", "urgent")).toBe(false);
  });

  describe("by an update while the extension is off, once Ave restarted before the switch-on", () => {
    /** Off since before this start, updated to `next`, and Ave started once more. */
    const updatedWhileOff = (path: string, next: ReturnType<typeof version>) => {
      const session = new PluginBackgroundEffectApprovals(path);
      session.retain(new Map([["sample", T1]]));
      session.moveTo(next);
      const restarted = new PluginBackgroundEffectApprovals(path);
      restarted.retain(new Map([["sample", T2]]));
      return restarted;
    };

    it("keeps what was allowed and opens only the new work", () => {
      const path = approvalsFile();
      new PluginBackgroundEffectApprovals(path).approve(version(T1, ["digest"]));
      const wider = version(T2, ["digest", "urgent"]);

      const restarted = updatedWhileOff(path, wider);

      expect(restarted.allows(wider, "raiseAlert", "digest")).toBe(true);
      expect(restarted.allows(wider, "raiseAlert", "urgent")).toBe(false);
      expect(restarted.isApproved(wider)).toBe(false);
    });

    it("allows nothing when the approval was withdrawn before the update", () => {
      const path = approvalsFile();
      const before = new PluginBackgroundEffectApprovals(path);
      before.approve(version(T1, ["digest"]));
      before.revoke("sample");
      const same = version(T2, ["digest"]);

      expect(updatedWhileOff(path, same).allowedWork(same)).toBeNull();
    });

    it("allows nothing when the update came from another source", () => {
      const path = approvalsFile();
      new PluginBackgroundEffectApprovals(path).approve(version(T1, ["digest"]));
      const other = version(T2, ["digest"], undefined, "other-source");

      expect(updatedWhileOff(path, other).allowedWork(other)).toBeNull();
    });
  });

  it("asks nothing when an update only removes work, or brings back what was allowed before", async () => {
    const store = new PluginBackgroundEffectApprovals(approvalsFile());
    store.approve(version(T1, ["digest", "urgent"]));
    const smaller = version(T2, ["digest"]);
    await update(store, smaller);
    expect(store.isApproved(smaller)).toBe(true);
    // The person allows something else in between; what they allowed before is still not asked again.
    store.approve(version(T2, ["digest"], ["mail.example.test", "files.example.test"]));
    const back = version(T3, ["digest", "urgent"]);
    await update(store, back);
    expect(store.isApproved(back)).toBe(true);
  });

  it("keeps what was allowed before when the person updates from the page", async () => {
    const store = new PluginBackgroundEffectApprovals(approvalsFile());
    store.approve(version(T1, ["digest", "urgent"]));
    const shown = version(T2, ["digest", "weekly"]);
    await store.withInstallConsent("sample", shown.reviewSha256, async () => { await update(store, shown); });
    expect(store.isApproved(shown)).toBe(true);
    const back = version(T3, ["digest", "urgent", "weekly"]);
    await update(store, back);
    expect(store.isApproved(back)).toBe(true);
  });

  it("counts a host as allowed when an allowed host already covers it, and never the other way round", () => {
    const store = new PluginBackgroundEffectApprovals();
    store.approve(version(T1, [], ["example.test"]));
    expect(store.isApproved(version(T1, [], ["mail.example.test"]))).toBe(true);
    store.revoke("sample");
    store.approve(version(T1, [], ["mail.example.test"]));
    const wider = version(T1, [], ["example.test"]);
    expect(store.isApproved(wider)).toBe(false);
    expect(store.allows(wider, "hostFetch", MAIL)).toBe(true);
    expect(store.allows(wider, "hostFetch", "https://files.example.test/")).toBe(false);
  });

  it("allows nothing from another source", async () => {
    const store = new PluginBackgroundEffectApprovals();
    store.approve(version(T1, ["digest"]));
    const other = version(T2, ["digest"], undefined, "other-source");
    await update(store, other);
    expect(store.allowedWork(other)).toBeNull();
    expect(store.allows(other, "hostFetch", MAIL)).toBe(false);
  });

  it("keeps a record that holds only a hash to that exact scope, until the next approval saves the list", async () => {
    const path = approvalsFile();
    const approved = version(T1, ["digest"]);
    new PluginBackgroundEffectApprovals(path).approve(approved);
    writeFileSync(path, JSON.stringify({ version: 2, approvals: [{ pluginId: "sample", source: approved.source, scopeSha256: approved.scopeSha256, installedAt: T1 }] }));
    const store = new PluginBackgroundEffectApprovals(path);
    store.retain(new Map([["sample", T1]]));
    expect(store.isApproved(approved)).toBe(true);
    const wider = version(T2, ["digest", "urgent"]);
    await update(store, wider);
    expect(store.allows(wider, "hostFetch", MAIL)).toBe(false);
    store.approve(wider);
    const smaller = version(T3, ["digest"]);
    await update(store, smaller);
    expect(store.isApproved(smaller)).toBe(true);
  });
});

describe("the subject a running plugin binds for its review", () => {
  it("answers with the newest live binding and falls back as bindings go", async () => {
    const approvals = new PluginBackgroundEffectApprovals();
    const older = backgroundEffectSubject(declaring(), marketplaceEntry());
    const newer = backgroundEffectSubject(declaring({ networkAccess: { allowedDomains: ["upload.example.test"] } } as Partial<PluginManifest>), marketplaceEntry());
    const unbindOlder = approvals.bindSubject("sample", async () => older);
    const unbindNewer = approvals.bindSubject("sample", async () => newer);
    expect(await approvals.currentSubject("sample")).toBe(newer);
    unbindNewer();
    unbindNewer();
    expect(await approvals.currentSubject("sample")).toBe(older);
    unbindOlder();
    expect(await approvals.currentSubject("sample")).toBeNull();
  });
});

describe("an unreadable approvals file", () => {
  it.each(["null", "[]", "7", "\"x\"", "{\"version\":2,\"approvals\":null}", "{\"version\":2,\"approvals\":[null]}"])(
    "boots with nothing approved for %s",
    (body) => {
      const path = approvalsFile();
      const subject = backgroundEffectSubject(declaring(), marketplaceEntry());
      new PluginBackgroundEffectApprovals(path).approve(subject);
      writeFileSync(path, body);
      let approvals: PluginBackgroundEffectApprovals | undefined;
      expect(() => { approvals = new PluginBackgroundEffectApprovals(path); }).not.toThrow();
      expect(approvals?.isApproved(subject)).toBe(false);
    },
  );
});
