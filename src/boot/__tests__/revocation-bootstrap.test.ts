import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
/** Load each package’s revocations from its bound source and pin before plugins start. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vitest";
import { feedRevocationsFromSnapshots } from "../steps/revocation-bootstrap.js";
import { installPayloadDir, type LedgerEntry } from "../../marketplace/content/ledger.js";
import { InstalledContentService } from "../../marketplace/content/service.js";
import { ContentStore } from "../../marketplace/content/store.js";
import { treeDigest } from "../../marketplace/resolve/plugin-ladder.js";
import { revocationRegistry } from "../../plugins/revocation/revocation-registry.js";

const PIN = "a".repeat(40);

describe("feedRevocationsFromSnapshots", () => {
  withSourceHostResources();

  let home: string;
  let events: ReturnType<typeof collectPermissionEvents>["events"];

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ave-revocation-boot-"));
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    events = capture.events;
  });

  afterEach(() => {
    revocationRegistry.resetForTesting();
    rmSync(home, { recursive: true, force: true });
  });

  const origin = (sourceId: string) => ({
    sourceId,
    sourceOrigin: "custom",
    commit: PIN,
    packagePath: "plugins/x",
    version: "1.0.0",
    rung: "tree",
    artifactSha256: "d".repeat(64),
    installedAt: "2026-09-23T00:00:00.000Z",
  });

  function writeSource(id: string, revocations: unknown[], conditionalRevocations: unknown[] = []) {
    const dir = join(home, "marketplaces", id);
    mkdirSync(join(dir, "snapshots"), { recursive: true });
    writeFileSync(join(dir, "state.json"), JSON.stringify({ pinnedCommit: PIN, enabled: true }));
    writeFileSync(
      join(dir, "snapshots", `${PIN}.json`),
      JSON.stringify({ sourceId: id, commit: PIN, fetchedAt: "2026-09-24T00:00:00.000Z", marketplace: { name: id, displayName: id }, packages: [], revocations, conditionalRevocations, diagnostics: [], formatVersion: 2 }),
    );
  }

  function writePlugins(): string {
    const registryPath = join(home, "plugins", "registry.json");
    mkdirSync(join(home, "plugins"), { recursive: true });
    writeFileSync(registryPath, JSON.stringify({
      version: 1,
      plugins: [
        { id: "meeting", manifestPath: "meeting/plugin.json", enabled: true, installSource: "user", origin: origin("acme") },
        { id: "sampleportal", manifestPath: "sampleportal/plugin.json", enabled: true, installSource: "user", origin: origin("ave") },
        { id: "sideloaded", manifestPath: "sideloaded/plugin.json", enabled: true, installSource: "user" },
      ],
    }));
    return registryPath;
  }

  const bad = (name: string, source: string) => ({ kind: "plugin", name, versions: "<2.0.0", reason: `${name} revoked by ${source}`, at: "2026-09-24T00:00:00Z", action: "disable" });

  it("applies a cached conditional policy only at the running app minimum", async () => {
    const pluginRegistryPath = writePlugins();
    writeSource("acme", [], [{ ...bad("meeting", "acme"), appVersions: "0.12.0", successors: { plugins: [], hostKinds: [] } }]);
    for (const appVersion of ["0.11.0", "0.12.0"]) {
      await feedRevocationsFromSnapshots({ appVersion, home, pluginRegistryPath });
      expect(revocationRegistry.evaluate("plugin", "meeting", "1.0.0").kind).toBe(appVersion === "0.11.0" ? "allow" : "block");
    }
  });

  it("blocks an installed plugin only by the source it is bound to", async () => {
    const pluginRegistryPath = writePlugins();
    writeSource("acme", [bad("meeting", "acme"), bad("sampleportal", "acme"), bad("sideloaded", "acme")]);
    writeSource("ave", []);

    await feedRevocationsFromSnapshots({ appVersion: "0.12.0", home, pluginRegistryPath });

    expect(revocationRegistry.evaluate("plugin", "meeting", "1.0.0")).toEqual({ kind: "block", sourceId: "acme", action: "disable", reason: "meeting revoked by acme" });
    expect(revocationRegistry.evaluate("plugin", "meeting", "2.0.0")).toEqual({ kind: "allow" });
    // A source cannot revoke packages bound elsewhere or installed without a source.
    expect(revocationRegistry.evaluate("plugin", "sampleportal", "1.0.0")).toEqual({ kind: "allow" });
    expect(revocationRegistry.evaluate("plugin", "sideloaded", "1.0.0")).toEqual({ kind: "allow" });
    expect(events).toContainEqual({ event: "revocations_loaded", ruleCount: 1, unreadableCount: 0 });
  });

  it("feeds what it can read when a snapshot is unreadable, and never throws", async () => {
    const pluginRegistryPath = writePlugins();
    writeSource("ave", [bad("sampleportal", "ave")]);
    mkdirSync(join(home, "marketplaces", "acme"), { recursive: true });
    writeFileSync(join(home, "marketplaces", "acme", "state.json"), "{ not json");

    await expect(feedRevocationsFromSnapshots({ appVersion: "0.12.0", home, pluginRegistryPath })).resolves.toBeUndefined();

    expect(revocationRegistry.evaluate("plugin", "sampleportal", "1.0.0")).toMatchObject({ kind: "block", sourceId: "ave" });
    expect(revocationRegistry.evaluate("plugin", "meeting", "1.0.0")).toEqual({ kind: "allow" });
    expect(events).toContainEqual({ event: "revocations_loaded", ruleCount: 1, unreadableCount: 1 });
  });

  it.runIf(process.platform === "win32")("blocks a recovered predecessor revoked by its pinned source", async () => {
    const root = join(home, "packages");
    const files = [{ path: "SKILL.md", data: Buffer.from("---\nname: meeting\ndescription: Meeting notes\n---\nTake meeting notes.\n"), executable: false }];
    const { sourceId, commit, installedAt } = origin("acme");
    const previous: LedgerEntry = {
      kind: "skill",
      name: "meeting",
      version: "1.0.0",
      origin: { sourceId, sourceOrigin: "custom", commit, packagePath: "skills/meeting", version: "1.0.0", contentSha256: treeDigest(files), installedAt },
    };
    const installId = "00000000-0000-4000-8000-000000000001";
    const candidate: LedgerEntry = {
      ...previous,
      version: "2.0.0",
      origin: { ...previous.origin, sourceId: "other", version: "2.0.0", installId, payloadDir: installPayloadDir("skill", "meeting", installId) },
    };
    const dir = join(root, previous.kind, previous.name, previous.version);
    mkdirSync(dir, { recursive: true });
    for (const file of files) writeFileSync(join(dir, file.path), file.data);
    writeFileSync(join(root, "ledger.json"), JSON.stringify({
      version: 1, packages: [candidate], pendingInstall: { installId, previous },
    }));
    writeSource("acme", [{ ...bad("meeting", "acme"), kind: "skill" }]);
    writeSource("other", []);

    await feedRevocationsFromSnapshots({ appVersion: "0.12.0", home, pluginRegistryPath: join(home, "plugins", "registry.json") });
    const store = await ContentStore.open({
      root,
      activation: { async activate() { throw new Error("Unexpected activation"); }, async deactivate() {}, async approveComponents() {} },
    });
    expect((await store.load()).loaded.map(({ entry }) => entry)).toEqual([previous]);
    const service = new InstalledContentService(store, "test", (kind, name, version) => {
      const decision = revocationRegistry.evaluate(kind, name, version);
      return decision.kind === "block" ? decision.reason : null;
    });
    await service.reload();
    expect(service.installedInstructions()).toEqual([]);
    expect(service.installed().broken).toEqual([{ kind: "skill", name: "meeting", problem: "meeting revoked by acme" }]);
  });

  it("reports a pinned source whose snapshot file is gone as unreadable, not as revoking nothing", async () => {
    const pluginRegistryPath = writePlugins();
    writeSource("ave", []);
    mkdirSync(join(home, "marketplaces", "acme"), { recursive: true });
    writeFileSync(join(home, "marketplaces", "acme", "state.json"), JSON.stringify({ pinnedCommit: PIN, enabled: true }));

    await feedRevocationsFromSnapshots({ appVersion: "0.12.0", home, pluginRegistryPath });

    expect(events).toContainEqual({ event: "revocations_loaded", ruleCount: 0, unreadableCount: 1 });
  });

  it("feeds an empty set on a fresh home, so the gates know they were fed", async () => {
    await feedRevocationsFromSnapshots({ appVersion: "0.12.0", home, pluginRegistryPath: join(home, "plugins", "registry.json") });
    expect(revocationRegistry.replace([])).toBe(false);
  });
});
