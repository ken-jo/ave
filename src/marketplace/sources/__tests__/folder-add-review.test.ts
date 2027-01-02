import { makeTreeWritableSync } from "../../../__tests__/support/tmp-dir-teardown.js";
import { sha256Hex } from "../../../lib/hex-digest-equal.js";
import { promises as fsPromises } from "node:fs";
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readLocalAgentPlugin, studioZip } from "../../../studio/package.js";
import { FakeVolume, nodeFolders, TEST_FOLDER_LIMITS, writeFolderFiles } from "../../__tests__/fixtures/folder-fs.js";
import { folderService, type FolderServiceHarness } from "../../__tests__/fixtures/folder-service.js";
import { contentInstallRecords } from "../../app/ports.js";

import { ContentStore, stageContentPackage, stageLocalAgentPlugin, stagedConsent, type ContentActivation, type StagedContent } from "../../content/store.js";
import { ContentLedger, installPayloadDir } from "../../content/ledger.js";
import { bindFolderAgentPluginProjection } from "../../content/installed-agent-plugin-projection.js";
import { EMPTY_MARKETPLACE_POLICY } from "../policy.js";
import { InstalledContentService } from "../../content/service.js";
import { AgentProfileStore } from "../../../main/agent-profile-store.js";
import { PersonaPromptStore } from "../../../main/persona-prompt-store.js";
import { SkillStore } from "../../../main/skill-store.js";
import * as agentPluginManifest from "../../../plugins/agent-plugin-manifest.js";
import * as portableMcp from "../../../mcp/portable-mcp.js";
import { agentPluginComponentDigests } from "../../../plugins/contribution-approval-digest.js";
import { deriveAgentPluginComponents } from "../../content/agent-plugin-components.js";
import { resolveFolderRoot } from "../../net/source-input.js";
import { FolderTree } from "../folder-tree.js";
import * as authority from "../../../main/storage/feature-namespace.js";
import { seedableSettingsFile } from "../../../__tests__/support/settings-file.js";

vi.mock("../../../shared/windows-path-facts.js", async (original) =>
  (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));

const MANIFEST = JSON.stringify({
  $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  name: "bundle", version: "1.0.0", description: "Before review",
});
const DESCRIPTOR = JSON.stringify({
  schemaVersion: 2, kind: "agent-plugin", name: "bundle", version: "1.0.0", minAppVersion: "0.12.0",
  payload: { manifest: "plugin.json", components: { skills: [], mcpServers: {}, prompts: [], agents: [], routineTemplates: [], hooks: [] } },
});
const REVIEWED_DIAGNOSTICS = ["skills/old/SKILL.md: Component location has the wrong kind"];

function expectedPayloadDigest(files: Array<{ path: string; data: Buffer; executable: boolean }>): string {
  return sha256Hex([...files]
    .sort((left, right) => Buffer.compare(Buffer.from(left.path), Buffer.from(right.path)))
    .map(({ path, data, executable }) => `${executable ? "100755" : "100644"} ${sha256Hex(data)} ${path}\n`)
    .join(""));
}

let root: string;
let harness: FolderServiceHarness;

beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "ave-folder-add-review-")); });
afterEach(async () => {
  vi.restoreAllMocks();
  try { await harness?.service.close(); }
  finally { makeTreeWritableSync(root); await rm(root, { recursive: true, force: true }); }
});

async function useVolume(fs: FakeVolume, now?: () => Date) {
  harness = await folderService({ root, folders: { fs, platform: fs.platform, limits: TEST_FOLDER_LIMITS }, ...(now ? { now } : {}) });
  return harness;
}

async function preview(input = "/bundle", acknowledge?: ["network-folder"]) {
  const result = await harness.service.previewSource({ input, auth: "none", ...(acknowledge ? { acknowledge } : {}) });
  if (result.type !== "package" || result.kind !== "agent-plugin") throw new Error("Expected a direct Agent Plugin preview");
  return result;
}

it.each([false, true])("registers and pins one reviewed capture after byte and diagnostic drift (authored=%s)", async (authored) => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST)
    .file("/bundle/README.md", "Before").dir("/bundle/skills/old/SKILL.md");
  if (authored) fs.file("/bundle/ave-package.json", DESCRIPTOR);
  const { service, syncer } = await useVolume(fs);
  const reviewed = await preview();
  const payloadOpens = fs.paths("open").filter((path) => path === "/bundle/README.md");
  fs.file("/bundle/README.md", "After").remove("/bundle/skills/old").dir("/bundle/skills/new/SKILL.md");
  fs.calls.length = 0;

  const added = await service.addSource({ previewId: reviewed.previewId, id: "team-bundle", label: "Team bundle" });
  expect(added.pinnedCommit).toBe(reviewed.commit);
  expect(added).toMatchObject({ id: "team-bundle", label: "Team bundle", diagnostics: REVIEWED_DIAGNOSTICS });
  expect(reviewed).toMatchObject({ diagnostics: REVIEWED_DIAGNOSTICS });
  expect(payloadOpens).toHaveLength(1);
  expect(fs.paths("open")).toEqual([]);
  expect(fs.paths("readdir")).not.toContain("/bundle");
  expect(await syncer.readSnapshot("team-bundle")).toMatchObject({
    sourceId: "team-bundle", commit: reviewed.commit, marketplace: { name: "team-bundle", displayName: "Team bundle" },
  });

  // An independently authorized refresh reads the current folder.
  const refreshed = await syncer.sync("team-bundle");
  expect(refreshed).toMatchObject({ status: "ok", changed: true });
  expect(refreshed.pinnedCommit).not.toBe(reviewed.commit);
  expect(fs.paths("open")).toContain("/bundle/README.md");
});

it("expires and drops an unused review, including its diagnostics", async () => {
  let now = Date.parse("2026-10-02T00:00:00.000Z");
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST).dir("/bundle/skills/old/SKILL.md");
  const { service, registry, workRoot } = await useVolume(fs, () => new Date(now));
  const reviewed = await preview();
  now = Date.parse(reviewed.expiresAt);
  fs.calls.length = 0;
  await expect(service.addSource({ previewId: reviewed.previewId })).rejects.toMatchObject({ code: "PLAN_EXPIRED" });
  expect(fs.calls).toEqual([]);
  expect(registry.get("bundle")).toBeUndefined();
  expect(await readdir(workRoot)).toEqual([]);
  expect(reviewed).toMatchObject({ diagnostics: REVIEWED_DIAGNOSTICS });
});

it("accepts a ticket once and refuses a second ticket for the same folder without replacing its pin", async () => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST);
  const { service, registry, workRoot } = await useVolume(fs);
  const first = await preview();
  fs.file("/bundle/plugin.json", MANIFEST.replace("Before review", "Second review"));
  const second = await preview();
  const results = await Promise.allSettled([
    service.addSource({ previewId: first.previewId, id: "first" }),
    service.addSource({ previewId: first.previewId, id: "replay" }),
  ]);
  expect(results).toEqual(expect.arrayContaining([
    { status: "fulfilled", value: expect.objectContaining({ pinnedCommit: first.commit }) },
    { status: "rejected", reason: expect.objectContaining({ code: "PLAN_EXPIRED" }) },
  ]));
  await expect(service.addSource({ previewId: second.previewId, id: "second" })).rejects.toMatchObject({ code: "SOURCE_ID_TAKEN" });
  expect(await registry.readState("first")).toMatchObject({ pinnedCommit: first.commit });
  expect(registry.get("second")).toBeUndefined();
  expect(await readdir(workRoot)).toEqual([]);
});

it("refuses a replaced root before reading any content or writing an entry", async () => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST);
  const { service, registry } = await useVolume(fs);
  const reviewed = await preview();
  fs.dir("/bundle").file("/bundle/plugin.json", MANIFEST);
  fs.calls.length = 0;
  await expect(service.addSource({ previewId: reviewed.previewId })).rejects.toMatchObject({
    code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "moved" },
  });
  expect(fs.paths("open")).toEqual([]);
  expect(registry.get("bundle")).toBeUndefined();
});

it("refuses a remapped confirmed drive before touching either endpoint", async () => {
  const drives = { "Z:": "\\Device\\Mup\\before.example\\share" };
  const fs = new FakeVolume("win32", { drives }).file("Z:\\bundle\\plugin.json", MANIFEST);
  const { service, registry } = await useVolume(fs);
  const reviewed = await preview("Z:\\bundle", ["network-folder"]);
  drives["Z:"] = "\\Device\\Mup\\after.example\\share";
  fs.calls.length = 0;
  await expect(service.addSource({ previewId: reviewed.previewId })).rejects.toMatchObject({
    code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "moved" },
  });
  expect(fs.calls.every(({ op }) => op === "queryDosDevice")).toBe(true);
  expect(registry.get("bundle")).toBeUndefined();
});

it.each([
  { path: "Z:\\bundle", authored: true },
  { path: "\\\\files.example\\share\\bundle", authored: false },
])("keeps network consent on the existing adapter for $path", async ({ path, authored }) => {
  const fs = new FakeVolume("win32", { drives: { "Z:": "\\Device\\Mup\\files.example\\share" } })
    .file(`${path}\\plugin.json`, MANIFEST).dir(`${path}\\skills\\old\\SKILL.md`);
  if (authored) fs.file(`${path}\\ave-package.json`, DESCRIPTOR);
  const { service } = await useVolume(fs);
  await expect(service.previewSource({ input: path, auth: "none" })).resolves.toMatchObject({ type: "confirm" });
  expect(fs.calls.every(({ op }) => op === "queryDosDevice")).toBe(true);
  const reviewed = await preview(path, ["network-folder"]);
  await expect(service.addSource({ previewId: reviewed.previewId })).resolves.toMatchObject({
    pinnedCommit: reviewed.commit, acknowledged: ["network-folder"], diagnostics: REVIEWED_DIAGNOSTICS,
  });
});

it.each([false, true])("refuses a selected-root link before reading payload (authored=%s)", async (authored) => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST).file("/bundle/README.md", "Private payload").link("/alias", "/bundle");
  if (authored) fs.file("/bundle/ave-package.json", DESCRIPTOR);
  const { service } = await useVolume(fs);
  await expect(service.previewSource({ input: "/alias", auth: "none" })).rejects.toMatchObject({ code: "CONTENT_RULE_VIOLATION" });
  expect(fs.paths("open")).not.toContain("/bundle/README.md");
});

it("drops a pending capture on close and cleans prepared files when registration fails", async () => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST);
  const { service, registry, workRoot } = await useVolume(fs);
  const reviewed = await preview();
  const sourceRoot = join(root, "marketplaces");
  await mkdir(join(sourceRoot, "sources.json"), { recursive: true });
  await expect(service.addSource({ previewId: reviewed.previewId })).rejects.toThrow();
  expect(registry.get("bundle")).toBeUndefined();
  expect(await readdir(join(sourceRoot, "bundle", "snapshots"))).toEqual([]);
  expect(await readdir(join(sourceRoot, "bundle"))).toEqual(["snapshots"]);

  const pending = await preview();
  await service.close();
  await expect(service.addSource({ previewId: pending.previewId })).rejects.toMatchObject({ code: "PLAN_EXPIRED" });
  expect(await readdir(workRoot)).toEqual([]);
});

it.skipIf(process.platform === "win32")("keeps the accepted pin after a registry directory sync failure and restart", async () => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST);
  const { service } = await useVolume(fs);
  const reviewed = await preview();
  const syncFailure = new Error("injected registry directory sync failure");
  const sourceRoot = join(root, "marketplaces");
  const sync = vi.fn().mockRejectedValue(syncFailure);
  const open = fsPromises.open;
  const spy = vi.spyOn(fsPromises, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === sourceRoot && args[1] === "r") handle.sync = sync;
    return handle;
  });
  try {
    await expect(service.addSource({ previewId: reviewed.previewId })).rejects.toMatchObject({ committed: true, cause: syncFailure });
    expect(sync).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
  }
  await service.close();

  const restarted = await useVolume(fs);
  expect(restarted.registry.get("bundle")).toMatchObject({ id: "bundle" });
  expect(await restarted.registry.readState("bundle")).toMatchObject({ pinnedCommit: reviewed.commit });
  expect(await restarted.syncer.readSnapshot("bundle")).toMatchObject({ commit: reviewed.commit });
});

it.each([false, true])("preserves captured authored policy and absence after replacement (present=%s)", async (present) => {
  const policyPath = "policy/revocations.json";
  const conditionalPath = "policy/revocations-by-app.json";
  const rule = { kind: "skill", name: "retired", versions: "*", reason: "Before", at: "2026-10-02T00:00:00.000Z", action: "disable" };
  const conditionalRule = { ...rule, appVersions: "0.12.0", successors: { plugins: [], hostKinds: [] } };
  const policy = (entry: typeof rule) => JSON.stringify({ schemaVersion: 1, revocations: [entry] });
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST).file("/bundle/ave-package.json", DESCRIPTOR);
  if (present) fs.file(`/bundle/${policyPath}`, policy(rule)).file(`/bundle/${conditionalPath}`, policy(conditionalRule));
  const { service, syncer } = await useVolume(fs);
  const capture = FolderTree.prototype.readAgentPluginPackage;
  const spy = vi.spyOn(FolderTree.prototype, "readAgentPluginPackage").mockImplementation(async function (this: FolderTree, path) {
    const result = await capture.call(this, path);
    fs.file(`/bundle/${policyPath}`, policy({ ...rule, reason: "After" }));
    fs.file(`/bundle/${conditionalPath}`, policy({ ...conditionalRule, reason: "After" }));
    return result;
  });
  try {
    const reviewed = await preview();
    await service.addSource({ previewId: reviewed.previewId });
    const files = [{ path: "plugin.json", data: Buffer.from(MANIFEST), executable: false }];
    expect(await syncer.readSnapshot("bundle")).toMatchObject({
      commit: reviewed.commit, packages: [{ treeSha256: expectedPayloadDigest(files) }],
      revocations: present ? [rule] : [], conditionalRevocations: present ? [conditionalRule] : [],
    });
    for (const path of [policyPath, conditionalPath]) {
      expect(fs.paths("open").filter((opened) => opened === `/bundle/${path}`)).toHaveLength(present ? 1 : 0);
    }
  } finally {
    spy.mockRestore();
  }
});

it.each([false, true])("keeps the accepted pin and diagnostics on unchanged refresh (authored=%s)", async (authored) => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST).dir("/bundle/skills/old/SKILL.md");
  if (authored) fs.file("/bundle/ave-package.json", DESCRIPTOR);
  const { service, syncer } = await useVolume(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  const snapshot = await syncer.readSnapshot(added.id);
  expect(added.diagnostics).toEqual(REVIEWED_DIAGNOSTICS);
  expect(await syncer.sync(added.id)).toMatchObject({ status: "ok", changed: false, pinnedCommit: reviewed.commit });
  expect(await syncer.readSnapshot(added.id)).toEqual(snapshot);
});

const EMPTY_MCP = '{"$schema":"https://agent-plugins.org/schemas/1.0.0/mcp.schema.json","mcpServers":{}}';
const EMPTY_REVOCATIONS = '{"schemaVersion":1,"revocations":[]}';

describe.each([false, true])("direct Agent Plugin digest (authored=%s)", (authored) => {
  it.each([
    { fixture: "plain", files: {} },
    { fixture: "admitted internal link", files: { "server/empty.json": EMPTY_MCP }, link: { path: "mcp.json", target: "server/empty.json" } },
    { fixture: "omitted escaping link", files: {}, link: { path: "._outside", target: "../outside.json" } },
    { fixture: "wrong-kind entry", files: {}, directory: "skills/old/SKILL.md", diagnostic: REVIEWED_DIAGNOSTICS[0] },
    { fixture: "revocation sidecars present", requiresDescriptor: true, files: { "policy/revocations.json": EMPTY_REVOCATIONS, "policy/revocations-by-app.json": EMPTY_REVOCATIONS } },
    { fixture: "revocation sidecars absent", files: {}, directory: "policy" },
    { fixture: "empty component directory", files: {}, directory: "skills" },
  ].filter((test) => authored || !test.requiresDescriptor))("keeps one payload digest through Add, refresh and install planning for $fixture", async ({ files, link, directory, diagnostic }) => {
    const fs = new FakeVolume("linux").file("/outside.json", EMPTY_MCP);
    if (authored) fs.file("/bundle/ave-package.json", DESCRIPTOR);
    const payload = { "plugin.json": MANIFEST, ...files };
    for (const [path, bytes] of Object.entries(payload)) fs.file(`/bundle/${path}`, bytes);
    if (link) fs.link(`/bundle/${link.path}`, link.target);
    if (directory) fs.dir(`/bundle/${directory}`);
    const expected: Record<string, string> = {};
    for (const [path, bytes] of Object.entries(payload)) {
      if (bytes !== undefined) expected[path] = bytes;
    }
    delete expected["policy/revocations.json"];
    delete expected["policy/revocations-by-app.json"];
    if (link?.path === "mcp.json") expected["mcp.json"] = EMPTY_MCP;
    const expectedDigest = expectedPayloadDigest(Object.entries(expected).map(([path, data]) => ({ path, data: Buffer.from(data), executable: false })));
    const { service, syncer } = await useVolume(fs);
    const capture = vi.spyOn(FolderTree.prototype, "readAgentPluginPackage");
    try {
      const reviewed = await preview();
      expect(reviewed.diagnostics).toEqual(diagnostic ? [diagnostic] : []);
      expect(capture).toHaveBeenCalledTimes(1);

      const added = await service.addSource({ previewId: reviewed.previewId });
      expect(capture).toHaveBeenCalledTimes(1);
      expect(added).toMatchObject({ pinnedCommit: reviewed.commit, diagnostics: reviewed.diagnostics });
      const snapshot = await syncer.readSnapshot(added.id);
      expect(snapshot).toMatchObject({ commit: reviewed.commit, packages: [{ treeSha256: expectedDigest }] });

      expect(await syncer.sync(added.id)).toMatchObject({ status: "ok", changed: false, pinnedCommit: reviewed.commit });
      expect(await syncer.readSnapshot(added.id)).toEqual(snapshot);
      expect(capture).toHaveBeenCalledTimes(2);

      const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
      expect(plan).toMatchObject({ planId: expect.any(String), snapshotCommit: reviewed.commit });
      expect(capture).toHaveBeenCalledTimes(3);
      for (const result of capture.mock.results) {
        if (result.type !== "return") throw new Error("Expected a folder capture");
        const captured: Awaited<ReturnType<FolderTree["readAgentPluginPackage"]>> = await result.value;
        expect(captured.files.map(({ path }) => path).sort()).toEqual(Object.keys(expected).sort());
      }
      expect(fs.paths("lstat")).not.toContain("/outside.json");
    } finally {
      capture.mockRestore();
    }
  });
});

it("uses the same payload for an indexed Agent Plugin snapshot, plan and content staging", async () => {
  const fs = new FakeVolume("linux").file("/market/marketplace.json", JSON.stringify({
    schemaVersion: 2, name: "team", displayName: "Team", packages: [{ kind: "agent-plugin", name: "bundle", path: "packages/bundle" }],
  })).file("/market/packages/bundle/ave-package.json", DESCRIPTOR)
    .file("/market/packages/bundle/plugin.json", MANIFEST)
    .file("/market/packages/bundle/server/empty.json", EMPTY_MCP)
    .link("/market/packages/bundle/mcp.json", "server/empty.json");
  const { service, syncer, content } = await useVolume(fs);
  const reviewed = await service.previewSource({ input: "/market", auth: "none" });
  if (reviewed.type !== "marketplace") throw new Error("Expected a marketplace preview");
  const added = await service.addSource({ previewId: reviewed.previewId });
  const expectedDigest = expectedPayloadDigest([
    { path: "plugin.json", data: Buffer.from(MANIFEST), executable: false },
    { path: "mcp.json", data: Buffer.from(EMPTY_MCP), executable: false },
    { path: "server/empty.json", data: Buffer.from(EMPTY_MCP), executable: false },
  ]);
  expect(await syncer.readSnapshot(added.id)).toMatchObject({
    commit: reviewed.commit, packages: [{ path: "packages/bundle", treeSha256: expectedDigest }],
  });
  expect(await syncer.sync(added.id)).toMatchObject({ status: "ok", changed: false, pinnedCommit: reviewed.commit });
  const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
  await service.executeInstall(plan.planId);
  expect(content[0]?.contentSha256).toBe(expectedDigest);
  expect(content[0]?.files.map(({ path }) => path)).toEqual(["mcp.json", "plugin.json", "server/empty.json"]);
});

it("disables an escaping component without touching its target", async () => {
  const fs = new FakeVolume("linux").file("/bundle/ave-package.json", DESCRIPTOR).file("/bundle/plugin.json", MANIFEST);
  const { service, syncer } = await useVolume(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  fs.file("/outside.json", EMPTY_MCP).link("/bundle/mcp.json", "../outside.json");
  const changed = await preview();
  expect(changed.diagnostics).toEqual(["mcp.json: Component link was excluded (link-outside-folder). MCP servers disabled"]);
  await expect(syncer.sync(added.id)).resolves.toMatchObject({ status: "ok", pinnedCommit: changed.commit });
  await expect(service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" })).resolves.toMatchObject({
    notInstalled: changed.diagnostics, components: { mcpServers: {} },
  });
  expect(fs.paths("lstat")).not.toContain("/outside.json");
});

it("keeps the same captured payload for the snapshot and plan after a later source edit", async () => {
  const fs = new FakeVolume("linux").file("/bundle/ave-package.json", DESCRIPTOR).file("/bundle/plugin.json", MANIFEST)
    .file("/bundle/README.md", "Reviewed");
  const { service, content } = await useVolume(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  const original = FolderTree.prototype.readAgentPluginPackage;
  const capture = vi.spyOn(FolderTree.prototype, "readAgentPluginPackage").mockImplementation(async function (this: FolderTree, ...args) {
    const captured = await original.apply(this, args);
    fs.file("/bundle/README.md", "Changed");
    return captured;
  });
  try {
    const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle", snapshotCommit: reviewed.commit });
    expect(capture).toHaveBeenCalledTimes(1);
    fs.calls.length = 0;
    await service.executeInstall(plan.planId);
    expect(content[0]?.files.find(({ path }) => path === "README.md")?.data.toString()).toBe("Reviewed");
    expect(fs.calls).toEqual([]);
    await expect(service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle", snapshotCommit: reviewed.commit }))
      .rejects.toMatchObject({ code: "PLAN_EXPIRED" });
  } finally {
    capture.mockRestore();
  }
});

async function indexedPreview() {
  const reviewed = await harness.service.previewSource({ input: "/market", auth: "none" });
  if (reviewed.type !== "marketplace") throw new Error("Expected marketplace preview");
  return reviewed;
}

it.each([false, true])("plans an install for an unchanged case-variant descriptor (indexed=%s)", async (indexed) => {
  const fs = new FakeVolume("linux", { caseSensitive: false });
  const base = indexed ? "/market/packages/bundle" : "/bundle";
  fs.file(`${base}/AVE-PACKAGE.JSON`, DESCRIPTOR).file(`${base}/plugin.json`, MANIFEST);
  if (indexed) fs.file("/market/marketplace.json", JSON.stringify({
    schemaVersion: 2, name: "team", displayName: "Team", packages: [{ kind: "agent-plugin", name: "bundle", path: "packages/bundle" }],
  }));
  const { service, syncer } = await useVolume(fs);
  const reviewed = indexed ? await indexedPreview() : await preview();
  const opens = fs.paths("open");
  expect(opens.filter((path) => path === `${base}/AVE-PACKAGE.JSON`)).toHaveLength(1);
  expect(opens.filter((path) => path === `${base}/plugin.json`)).toHaveLength(1);
  const added = await service.addSource({ previewId: reviewed.previewId });
  expect(await syncer.sync(added.id)).toMatchObject({ status: "ok", changed: false, pinnedCommit: reviewed.commit });
  await expect(service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" })).resolves.toHaveProperty("planId");
});

it("plans an install for an indexed descriptor linked to a regular in-folder file", async () => {
  const fs = new FakeVolume("linux").file("/market/marketplace.json", JSON.stringify({
    schemaVersion: 2, name: "team", displayName: "Team", packages: [{ kind: "agent-plugin", name: "bundle", path: "packages/bundle" }],
  })).file("/market/packages/bundle/plugin.json", MANIFEST)
    .file("/market/packages/bundle/server/metadata.json", DESCRIPTOR)
    .link("/market/packages/bundle/ave-package.json", "server/metadata.json");
  const { service, syncer } = await useVolume(fs);
  const reviewed = await indexedPreview();
  expect(fs.paths("open").filter((path) => path === "/market/packages/bundle/server/metadata.json")).toHaveLength(1);
  const added = await service.addSource({ previewId: reviewed.previewId });
  expect(await syncer.sync(added.id)).toMatchObject({ status: "ok", changed: false, pinnedCommit: reviewed.commit });
  await expect(service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" })).resolves.toHaveProperty("planId");
});

it("installs the descriptorless folder it reviews with an invalid skill", async () => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST).file("/bundle/skills/demo/SKILL.md", "not a skill");
  const { service, syncer, content } = await useVolume(fs);
  const reviewed = await preview();
  expect(reviewed.diagnostics?.[0]).toContain("skills/demo/SKILL.md:");
  const added = await service.addSource({ previewId: reviewed.previewId });
  expect(await syncer.sync(added.id)).toMatchObject({ status: "ok", changed: false, pinnedCommit: reviewed.commit });
  const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
  await service.executeInstall(plan.planId);
  expect(content).toHaveLength(1);
});

it("installs an authored folder whose declared skill entry is an admitted link", async () => {
  const skill = "---\nname: demo\ndescription: Demo skill\n---\nA benign skill.\n";
  const catalog = JSON.parse(DESCRIPTOR);
  catalog.payload.components = deriveAgentPluginComponents([
    { path: "plugin.json", data: Buffer.from(MANIFEST) },
    { path: "skills/demo/SKILL.md", data: Buffer.from(skill) },
    { path: "server/skill.md", data: Buffer.from(skill) },
  ]);
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST)
    .file("/bundle/ave-package.json", JSON.stringify(catalog))
    .file("/bundle/server/skill.md", skill).dir("/bundle/skills/demo")
    .link("/bundle/skills/demo/SKILL.md", "../../server/skill.md");
  const { service, syncer, content } = await useVolume(fs);
  const reviewed = await preview();
  expect(fs.paths("open").filter((path) => path === "/bundle/server/skill.md")).toHaveLength(1);
  const added = await service.addSource({ previewId: reviewed.previewId });
  expect(await syncer.sync(added.id)).toMatchObject({ status: "ok", changed: false, pinnedCommit: reviewed.commit });
  const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
  await service.executeInstall(plan.planId);
  expect(content).toHaveLength(1);
});

it("accepts the reviewed mixed index and lets a later refresh see its edit", async () => {
  const index = (packages: object[]) => JSON.stringify({ schemaVersion: 2, name: "team", displayName: "Team", packages });
  const plugins = [{ kind: "agent-plugin", name: "bundle", path: "packages/bundle" }];
  const fs = new FakeVolume("linux").file("/market/marketplace.json", index([
    ...plugins, { kind: "skill", name: "note", path: "packages/note" },
  ])).file("/market/packages/bundle/plugin.json", MANIFEST).file("/market/packages/bundle/ave-package.json", DESCRIPTOR)
    .file("/market/packages/note/ave-package.json", JSON.stringify({
      schemaVersion: 2, kind: "skill", name: "note", version: "1.0.0", minAppVersion: "0.12.0", payload: { entry: "SKILL.md" },
    })).file("/market/packages/note/SKILL.md", "---\nname: note\ndescription: Notes\n---\nWrite a note.");
  const { service, syncer } = await useVolume(fs);
  const reviewed = await indexedPreview();
  expect(reviewed.counts).toEqual({ "agent-plugin": 1, skill: 1 });
  fs.file("/market/marketplace.json", index(plugins));
  fs.calls.length = 0;
  const added = await service.addSource({ previewId: reviewed.previewId, id: "team-custom" });
  expect(fs.paths("open")).toEqual([]);
  expect(added).toMatchObject({ pinnedCommit: reviewed.commit, marketplace: { name: "team" }, packageCount: 2 });
  await expect(syncer.sync(added.id)).resolves.toMatchObject({ status: "ok", changed: true });
  expect((await syncer.readSnapshot(added.id))?.packages.map(({ name }) => name)).toEqual(["bundle"]);
});

it("keeps the last good policy when a present sidecar is denied", async () => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST)
    .file("/bundle/policy/revocations.json", EMPTY_REVOCATIONS).dir("/bundle/policy");
  const { service, syncer } = await useVolume(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  fs.remove("/bundle/policy/revocations.json").file("/outside.json", EMPTY_REVOCATIONS)
    .link("/bundle/policy/revocations.json", "../../outside.json");
  await expect(syncer.sync(added.id)).resolves.toMatchObject({
    status: "failed", pinnedCommit: reviewed.commit, message: expect.stringContaining("policy/revocations.json"),
  });
  expect(fs.paths("lstat")).not.toContain("/outside.json");
});

it("keeps the last good rules when a present sidecar has an unreadable absolute link target", async () => {
  const slot = "/bundle/policy/revocations.json";
  const rule = { kind: "skill", name: "retired", versions: "*", reason: "Retired", at: "2026-10-02T00:00:00.000Z", action: "disable" };
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST)
    .file(slot, JSON.stringify({ schemaVersion: 1, revocations: [rule] }));
  const { service, syncer } = await useVolume(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  fs.remove(slot).file("/unreadable/rules.json", EMPTY_REVOCATIONS)
    .fail("/unreadable", "EACCES").link(slot, "/unreadable/rules.json");

  await expect(syncer.sync(added.id)).resolves.toMatchObject({
    status: "failed", code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "permission", path: "/unreadable" },
    pinnedCommit: reviewed.commit,
  });
  await expect(syncer.readSnapshot(added.id)).resolves.toMatchObject({ commit: reviewed.commit, revocations: [rule] });
});

it("excludes an indexed descriptor that escapes to a sibling package", async () => {
  const fs = new FakeVolume("linux").file("/market/marketplace.json", JSON.stringify({
    schemaVersion: 2, name: "team", displayName: "Team", packages: [{ kind: "agent-plugin", name: "bundle", path: "packages/bundle" }],
  })).file("/market/packages/bundle/plugin.json", MANIFEST)
    .file("/market/packages/sibling/metadata.json", DESCRIPTOR)
    .link("/market/packages/bundle/ave-package.json", "../sibling/metadata.json");
  const { service } = await useVolume(fs);
  const reviewed = await indexedPreview();
  expect(reviewed.counts).toEqual({});
  expect(reviewed.diagnostics).toEqual(["agent-plugin/bundle: ave-package.json: required metadata was refused (link-outside-folder)"]);
  fs.calls.length = 0;
  const added = await service.addSource({ previewId: reviewed.previewId });
  expect(added.pinnedCommit).toBe(reviewed.commit);
  expect(fs.paths("open")).toEqual([]);
});

it("rejects authored mismatches and diagnoses a malformed descriptorless MCP document", async () => {
  const catalog = JSON.parse(DESCRIPTOR);
  catalog.payload.components.skills = [{ name: "demo", hasScripts: false, digest: "a".repeat(64) }];
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST)
    .file("/bundle/ave-package.json", JSON.stringify(catalog)).file("/bundle/skills/demo", "stray");
  await useVolume(fs);
  await expect(preview()).rejects.toMatchObject({ message: expect.stringContaining("components differ") });
  fs.file("/bundle/ave-package.json", DESCRIPTOR).file("/bundle/mcp.json", "not JSON");
  await expect(preview()).rejects.toMatchObject({ message: expect.stringContaining("mcp.json") });
  fs.remove("/bundle/ave-package.json");
  await expect(preview()).resolves.toMatchObject({ diagnostics: [
    "skills/demo: File is directly under skills/ and was ignored during discovery",
    "mcp.json: Invalid MCP configuration document",
  ] });
});

it.each([false, true])("projects permitted directory aliases, executable modes and hidden files (authored=%s)", async (authored) => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST)
    .file("/bundle/server/Worker.json", "{}", { executable: true }).file("/bundle/server/.hidden.json", "{}")
    .file("/bundle/.DS_Store", "omit").file("/bundle/server/._ignored", "omit")
    .link("/bundle/skills", "server");
  if (authored) fs.file("/bundle/ave-package.json", DESCRIPTOR);
  const { service, syncer, content } = await useVolume(fs);
  const reviewed = await preview();
  expect(reviewed.diagnostics).toHaveLength(2);
  expect(fs.paths("open").filter((path) => path === "/bundle/server/Worker.json")).toHaveLength(1);
  expect(fs.paths("open")).not.toContain("/bundle/.DS_Store");
  const added = await service.addSource({ previewId: reviewed.previewId });
  const expected = [
    { path: "plugin.json", data: Buffer.from(MANIFEST), executable: false },
    { path: "server/.hidden.json", data: Buffer.from("{}"), executable: false },
    { path: "server/Worker.json", data: Buffer.from("{}"), executable: true },
  ];
  expect(await syncer.readSnapshot(added.id)).toMatchObject({ packages: [{ treeSha256: expectedPayloadDigest(expected) }] });
  const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
  expect(plan).toMatchObject({ snapshotCommit: reviewed.commit, notInstalled: reviewed.diagnostics });
  await service.executeInstall(plan.planId);
  expect(content[0]?.files).toEqual(expected);
});

it.each([
  ["Config.json", "config.json"], ["café.json", "cafe\u0301.json"],
])("refuses portable directory and file collisions for %s and %s", async (first, second) => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST).file("/bundle/ave-package.json", DESCRIPTOR)
    .file(`/bundle/server/${first}`, "{}");
  const { service, syncer } = await useVolume(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  fs.dir(`/bundle/server/${second}`);
  const error = { message: expect.stringContaining("collides") };
  await expect(preview()).rejects.toMatchObject(error);
  await expect(syncer.sync(added.id)).resolves.toMatchObject({ ...error, status: "failed", pinnedCommit: reviewed.commit });
  await expect(service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" })).rejects.toMatchObject(error);
});

it("reviews an explained authored omission against the original index declaration", async () => {
  const skill = "---\nname: demo\ndescription: Demo skill\n---\nWrite notes.\n";
  const skills = [{ name: "demo", hasScripts: false, digest: sha256Hex(`SKILL.md\0${sha256Hex(skill)}`) }];
  const descriptor = JSON.parse(DESCRIPTOR);
  descriptor.payload.components.skills = skills;
  const { components } = descriptor.payload;
  const fs = new FakeVolume("linux").file("/market/marketplace.json", JSON.stringify({
    schemaVersion: 2, name: "team", displayName: "Team", packages: [{
      kind: "agent-plugin", name: "bundle", path: "bundle",
      versions: [{ version: "1.0.0", commit: "1".repeat(40), minAppVersion: "0.12.0", components, publishedAt: "2026-10-02T00:00:00.000Z" }],
    }],
  })).file("/market/bundle/ave-package.json", JSON.stringify(descriptor)).file("/market/bundle/plugin.json", MANIFEST)
    .link("/market/bundle/skills/demo/SKILL.md", "../../../outside.md");
  const { service } = await useVolume(fs);
  const reviewed = await indexedPreview();
  expect(reviewed.counts).toEqual({ "agent-plugin": 1 });
  const added = await service.addSource({ previewId: reviewed.previewId });
  const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
  expect(plan).toMatchObject({ components: { skills: [] }, notInstalled: [expect.stringContaining("skills/demo/SKILL.md")] });
  expect(fs.paths("lstat")).not.toContain("/market/outside.md");
});

it("uses the held record for update review after a valid skill becomes invalid", async () => {
  const entry = "/bundle/skills/demo/SKILL.md";
  const skill = "---\nname: demo\ndescription: Demo skill\n---\nWrite notes.\n";
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST).file(entry, skill);
  const { service, installers, content } = await useVolume(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  const key = { sourceId: added.id, kind: "agent-plugin" as const, name: "bundle" };
  const plan = await service.planInstall(key);
  const installed = await service.executeInstall(plan.planId);
  const baseline = content[0];
  if (baseline?.content.kind !== "agent-plugin") throw new Error("Expected installed Agent Plugin baseline");
  vi.spyOn(installers.content, "list").mockResolvedValue([{ ...key, version: installed.version, originCommit: plan.versionCommit, digest: baseline.contentSha256 }]);
  vi.spyOn(installers.content, "baseline").mockResolvedValue(stagedConsent(baseline));
  vi.spyOn(installers.content, "installedFiles").mockResolvedValue(baseline.files);
  vi.spyOn(installers.content, "installedComponents").mockResolvedValue(baseline.content.components);
  fs.file(entry, "Invalid skill");
  const update = await service.planUpdate(key);
  expect(update).toMatchObject({
    components: { skills: [] },
    notInstalled: [expect.stringContaining("skills/demo/SKILL.md")],
    commitRange: { from: reviewed.commit, to: expect.not.stringMatching(reviewed.commit) },
  });
});

it.each([true, false])("bounds the captured payload independently of authored metadata (at limit=%s)", async (atLimit) => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST).file("/bundle/ave-package.json", DESCRIPTOR)
    .file("/bundle/server/data.bin", Buffer.alloc(8 * 1024 * 1024 - Buffer.byteLength(MANIFEST) + (atLimit ? 0 : 1)));
  await useVolume(fs);
  if (atLimit) {
    await expect(preview()).resolves.toMatchObject({ type: "package" });
    expect(fs.paths("open").filter((path) => path === "/bundle/ave-package.json")).toHaveLength(1);
  } else {
    await expect(preview()).rejects.toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason: "limit" } });
  }
});

it("proves both policy aliases inside the source and excludes their listed paths", async () => {
  const plain = '{"schemaVersion":1,"revocations":[]}';
  const fs = new FakeVolume("linux", { caseSensitive: false }).file("/bundle/PLUGIN.JSON", MANIFEST)
    .file("/bundle/server/first.json", plain).file("/bundle/server/second.json", plain)
    .link("/bundle/POLICY/REVOCATIONS.JSON", "../server/first.json")
    .link("/bundle/POLICY/REVOCATIONS-BY-APP.JSON", "../server/second.json");
  const { service, syncer } = await useVolume(fs);
  const reviewed = await preview();
  expect(fs.paths("open").filter((path) => path === "/bundle/server/first.json")).toHaveLength(1);
  expect(fs.paths("open").filter((path) => path === "/bundle/server/second.json")).toHaveLength(1);
  const added = await service.addSource({ previewId: reviewed.previewId });
  const expected = { "plugin.json": MANIFEST, "server/first.json": plain, "server/second.json": plain };
  expect(await syncer.readSnapshot(added.id)).toMatchObject({
    packages: [{ treeSha256: expectedPayloadDigest(Object.entries(expected).map(([path, data]) => ({ path, data: Buffer.from(data), executable: false }))) }],
    revocations: [], conditionalRevocations: [],
  });
});

it("records an absent sidecar independently inside a contained policy directory alias", async () => {
  const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST)
    .file("/bundle/server/rules/revocations.json", EMPTY_REVOCATIONS).link("/bundle/policy", "server/rules");
  const { syncer, service } = await useVolume(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  expect(await syncer.readSnapshot(added.id)).toMatchObject({
    commit: reviewed.commit,
    packages: [{ treeSha256: expectedPayloadDigest([
      { path: "plugin.json", data: Buffer.from(MANIFEST), executable: false },
      { path: "server/rules/revocations.json", data: Buffer.from(EMPTY_REVOCATIONS), executable: false },
    ]) }],
    revocations: [], conditionalRevocations: [],
  });
});

it.each([
  { kind: "symlink", name: "README.md", target: "server\\docs\\note.md", installed: "README.md" },
  { kind: "junction", name: "server\\alias", target: "\\\\?\\C:\\bundle\\server\\docs", installed: "server/alias/note.md" },
])("materializes a contained Windows $kind from one target read", async ({ name, target, installed }) => {
  const fs = new FakeVolume("win32", { drives: { "C:": "\\Device\\HarddiskVolume3" } })
    .file("C:\\bundle\\plugin.json", MANIFEST).file("C:\\bundle\\server\\docs\\note.md", "Reviewed")
    .link(`C:\\bundle\\${name}`, target);
  const { service, content } = await useVolume(fs);
  const reviewed = await preview("C:\\bundle");
  expect(reviewed.diagnostics ?? []).toEqual([]);
  expect(fs.paths("read").filter((path) => path === "C:\\bundle\\server\\docs\\note.md")).toHaveLength(1);
  const added = await service.addSource({ previewId: reviewed.previewId });
  fs.calls.length = 0;
  const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
  expect(fs.paths("read").filter((path) => path === "C:\\bundle\\server\\docs\\note.md")).toHaveLength(1);
  fs.remove("C:\\bundle");
  fs.calls.length = 0;
  await service.executeInstall(plan.planId);
  expect(fs.calls).toEqual([]);
  expect(content[0]?.files).toContainEqual({ path: installed, data: Buffer.from("Reviewed"), executable: false });
});

it.each([
  { target: "..\\outside.json", denied: "C:\\outside.json", reason: "link-outside-folder" },
  { target: "\\\\remote.example\\share\\manifest.json", denied: "\\\\remote.example\\share", reason: "link-to-network" },
])("refuses an uncontained Windows manifest link with $reason before probing the target", async ({ target, denied, reason }) => {
  const fs = new FakeVolume("win32", { drives: { "C:": "\\Device\\HarddiskVolume3" } })
    .file("C:\\outside.json", MANIFEST).link("C:\\bundle\\plugin.json", target);
  await useVolume(fs);
  await expect(preview("C:\\bundle")).rejects.toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason } });
  expect(fs.calls.some(({ path }) => path.startsWith(denied))).toBe(false);
});

const HEALTHY = "---\nname: healthy\ndescription: Review notes\n---\nUse the captured notes.\n";
const OMITTED = "---\nname: omitted\ndescription: Unavailable notes\n---\nUnavailable.\n";
const HOOKS_PATH = "ai.agent-connector.ave/hooks.json";
const HOOKS = JSON.stringify({ version: 1, hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["node", "./server/run.js"], timeoutMs: 5000 }] }] } });

function recordFixture(route: "portable" | "authored" | "indexed", { executable = true } = {}) {
  const base = route === "indexed" ? "/market/packages/bundle" : "/bundle";
  const expected = [
    { path: "ai.agent-connector.ave/agents/review/AGENTS.md", data: Buffer.from("---\nname: review\ndescription: Review notes\n---\nReview the package.\n"), executable: false },
    { path: HOOKS_PATH, data: Buffer.from(HOOKS), executable: false },
    { path: "ai.agent-connector.ave/prompts/review.md", data: Buffer.from("---\nname: review\ndescription: Review notes\nkind: persona\n---\nReview the notes.\n"), executable: false },
    { path: "ai.agent-connector.ave/routines.json", data: Buffer.from(JSON.stringify({ version: 1, templates: [
      { id: "daily", title: "Daily review", description: "Review notes", trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } },
        execution: "llm-session", prePrompt: "Review the notes." },
    ] })), executable: false },
    { path: "plugin.json", data: Buffer.from(MANIFEST), executable: false },
    { path: "server/.note", data: Buffer.from("Hidden"), executable: false },
    { path: "server/run.js", data: Buffer.from("process.stdout.write('ready');\n"), executable },
    { path: "skills/healthy/SKILL.md", data: Buffer.from(HEALTHY), executable: false },
    { path: "skills/healthy/references/readme.md", data: Buffer.from("Reviewed resource"), executable: false },
  ];
  const fs = new FakeVolume("linux");
  for (const { path, data, executable } of expected) fs.file(`${base}/${path}`, data, { executable });
  fs.file(`${base}/skills/omitted/SKILL.md`, "invalid skill")
    .file(`${base}/skills/omitted/references/ignored.md`, "Excluded resource")
    .file(`${base}/skills/stray.md`, "Unused")
    .dir(`${base}/server/empty/nested`);
  if (route !== "portable") {
    const descriptor = JSON.parse(DESCRIPTOR);
    descriptor.payload.components = deriveAgentPluginComponents([
      ...expected, { path: "skills/omitted/SKILL.md", data: Buffer.from(OMITTED) },
    ]);
    fs.file(`${base}/ave-package.json`, JSON.stringify(descriptor));
  }
  if (route === "indexed") {
    fs.file("/market/marketplace.json", JSON.stringify({ schemaVersion: 2, name: "team", displayName: "Team", packages: [
      { kind: "agent-plugin", name: "bundle", path: "packages/bundle" },
      { kind: "skill", name: "note", path: "packages/note" },
    ] })).file("/market/packages/note/ave-package.json", JSON.stringify({
      schemaVersion: 2, kind: "skill", name: "note", version: "1.0.0", minAppVersion: "0.12.0", payload: { entry: "SKILL.md" },
    })).file("/market/packages/note/SKILL.md", "---\nname: note\ndescription: Notes\n---\nWrite a note.");
  }
  return { fs, expected, base };
}

async function useInstalledStore(fs: FakeVolume) {
  const { service, syncer, installers, workRoot } = await useVolume(fs);
  const activation: ContentActivation = {
    activate: vi.fn<ContentActivation["activate"]>(async (_content, _entry, _previous, _adopt, _dir, _consents, beforePublish) => {
      await beforePublish?.();
      return { retired: Promise.resolve() };
    }),
    deactivate: vi.fn(async () => {}),
    approveComponents: vi.fn(async () => {}),
  };
  const packages = join(root, "packages");
  const open = () => ContentStore.open({ root: packages, activation });
  const store = await open();
  installers.content.install = (staged, options) => store.install(staged, options);
  installers.content.selected = async () => store.list();
  installers.content.list = async () => contentInstallRecords(store);
  installers.content.baseline = async (_kind, name) => store.installedConsent("agent-plugin", name, async () => {
    throw new Error("Record-backed baseline reopened the source descriptor");
  });
  installers.content.installedComponents = async () => {
    const item = (await store.load()).loaded[0];
    if (item?.content.kind !== "agent-plugin") throw new Error("Missing verified fixture plugin");
    return item.content.components;
  };
  installers.content.installedFiles = async () => {
    const item = (await store.load()).loaded[0];
    return item?.content.kind === "agent-plugin" ? [...item.content.files] : null;
  };
  return { service, syncer, installers, workRoot, activation, packages, open, store };
}

it.each(["portable", "authored", "indexed"] as const)("installs and activates the %s folder projection offline after review and restart", async (route) => {
  const { fs, expected, base } = recordFixture(route);
  const { service, syncer, activation, open, store, workRoot } = await useInstalledStore(fs);
  const reviewed = route === "indexed" ? await indexedPreview() : await preview();
  if (reviewed.type === "marketplace") expect(reviewed.counts).toEqual({ "agent-plugin": 1, skill: 1 });
  const added = await service.addSource({ previewId: reviewed.previewId, id: "team" });
  const key = { sourceId: added.id, kind: "agent-plugin" as const, name: "bundle" };
  await expect(syncer.sync(added.id)).resolves.toMatchObject({ status: "ok", changed: false, pinnedCommit: reviewed.commit });
  const plan = await service.planInstall(key);
  const expectedDiagnostics = [
    "skills/omitted/SKILL.md: invalid SKILL.md encoding or YAML",
    "skills/stray.md: File is directly under skills/ and was ignored during discovery",
  ];
  expect(plan.notInstalled).toEqual(expectedDiagnostics);
  expect(plan.components?.skills).toEqual([{ name: "healthy", hasScripts: false,
    digest: sha256Hex([`SKILL.md\0${sha256Hex(HEALTHY)}`, `references/readme.md\0${sha256Hex("Reviewed resource")}`].join("\n")) }]);
  expect(plan.components?.hooks).toHaveLength(1);
  fs.file(`${base}/server/run.js`, "Edited after review");
  fs.remove(route === "indexed" ? "/market" : "/bundle");
  fs.calls.length = 0;
  const parseManifest = vi.spyOn(agentPluginManifest, "parseAgentPluginManifest");
  await service.executeInstall(plan.planId);
  expect(fs.calls).toEqual([]);
  expect(await readdir(workRoot)).toEqual([]);

  const [entry] = store.list();
  const digest = expectedPayloadDigest(expected);
  expect(entry?.origin).toMatchObject({ contentSha256: digest, commit: reviewed.commit, agentPluginReceipt: {
    provenance: "folder-record", projection: { format: 1, executablePaths: ["server/run.js"], skipped: ["skills/omitted", "skills/omitted/SKILL.md", "skills/stray.md"] },
  } });
  expect(activation.activate).toHaveBeenCalledTimes(1);
  const reopened = await open();
  const snapshot = await reopened.load();
  expect(snapshot.broken).toEqual([]);
  const [installed] = snapshot.loaded;
  if (installed?.content.kind !== "agent-plugin") throw new Error("Expected reviewed plugin");
  expect(installed.content.files.toSorted((a, b) => a.path.localeCompare(b.path)))
    .toEqual(expected.toSorted((a, b) => a.path.localeCompare(b.path)));
  expect(await readdir(join(installed.dir, "server"))).toEqual([".note", "run.js"]);
  expect(await readdir(join(installed.dir, "skills"))).toEqual(["healthy"]);
  if (process.platform !== "win32") expect((await stat(join(installed.dir, "server", "run.js"))).mode & 0o777).toBe(0o700);

  const runtime = new InstalledContentService(reopened, "fixture", () => null);
  const prepared = await runtime.prepareReload();
  prepared.publish();
  const skills = new SkillStore({ userDir: join(root, "user-skills") });
  const plugins = runtime.installedAgentPlugins();
  skills.setInstalledAgentPlugins(plugins);
  const agents = new AgentProfileStore({ userDir: join(root, "user-agents") });
  agents.setInstalledAgentPlugins(plugins);
  expect(await agents.load("agent-plugin:bundle:review")).toMatchObject({ body: "Review the package." });
  const prompts = new PersonaPromptStore({ userDir: join(root, "user-prompts") });
  prompts.setInstalledAgentPlugins(plugins);
  expect(await prompts.get("agent-plugin:bundle:review")).toMatchObject({ systemPromptAdd: "Review the notes." });
  expect(runtime.installed().routineTemplates).toMatchObject([{ id: "daily", prePrompt: "Review the notes." }]);
  const active = await skills.load("agent-plugin:bundle:healthy");
  if (!active?.agentPluginOwner) throw new Error("Expected active package skill owner");
  expect(active.body).toBe("Use the captured notes.");
  expect(await skills.load("agent-plugin:bundle:omitted")).toBeNull();
  expect(skills.readAgentPluginResource(active.name, active.agentPluginOwner, "references/readme.md"))
    .toEqual({ path: "references/readme.md", content: "Reviewed resource", bytes: 17 });

  const [approvalDigest] = agentPluginComponentDigests(installed.content.components, expected).hooks;
  const [hook] = installed.content.components.hooks;
  const { installId } = installed.entry.origin;
  if (!approvalDigest || !hook || !installId) throw new Error("Expected verified hook approval and install identity");
  const consent = { kind: "hook" as const, index: 0, digest: hook.digest, approvalDigest };
  await reopened.approveComponents("bundle", installId, [consent]);
  expect(activation.approveComponents).toHaveBeenCalledOnce();
  expect(await reopened.installedConsent("agent-plugin", "bundle", async () => { throw new Error("Unexpected source lookup"); }))
    .toEqual(installed.entry.origin.consent);
  expect(parseManifest).not.toHaveBeenCalled();
  if (process.platform !== "win32") {
    await chmod(join(installed.dir, "server", "run.js"), 0o600);
    expect((await reopened.load()).broken).toHaveLength(1);
    await expect(reopened.approveComponents("bundle", installId, [consent])).rejects.toMatchObject({ code: "PLAN_EXPIRED" });
    const invalid = await runtime.prepareReload();
    invalid.publish();
    expect(runtime.installedAgentPlugins()).toEqual([]);
  }
});

it.each(["empty fragment", "duplicate header"] as const)(
  "withholds retained HTTP with an invalid %s while keeping its healthy sibling",
  async (invalidField) => {
    const endpoint = "https://mcp.example.test/rpc";
    const invalid = invalidField === "empty fragment"
      ? { url: `${endpoint}#` }
      : { url: endpoint, headers: { "X-Client": "one", "x-client": "two" } };
    const retiredName = "a retired";
    const healthyName = "z healthy";
    const document = (server: typeof invalid) => JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        [retiredName]: { type: "streamable-http", ...server },
        [healthyName]: { type: "streamable-http", url: "https://mcp.example.test/healthy" },
      },
    });
    const bytes = document(invalid);
    const fs = new FakeVolume("linux").file("/bundle/plugin.json", MANIFEST).file("/bundle/mcp.json", bytes);
    const { service, store, packages, open, activation } = await useInstalledStore(fs);
    const discover = portableMcp.discoverPortableMcp;
    // Emulate the earlier admission of this declaration during capture only.
    // The normal installer still computes every digest from the captured bytes and projection.
    const previousDiscovery = vi.spyOn(portableMcp, "discoverPortableMcp").mockImplementation((file, auth, subjects) => {
      if (file?.toString() !== bytes) return discover(file, auth, subjects);
      const result = discover(document({ url: endpoint }), auth, subjects);
      if (!result.ok) throw new Error("Expected a valid MCP envelope");
      result.projected[retiredName] = { transport: "http", ...invalid };
      return result;
    });
    try {
      const reviewed = await preview();
      const added = await service.addSource({ previewId: reviewed.previewId });
      const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
      await service.executeInstall(plan.planId);
    } finally {
      previousDiscovery.mockRestore();
    }

    const [entry] = store.list();
    const receipt = entry?.origin.agentPluginReceipt;
    if (!entry?.origin.installId || receipt?.provenance !== "folder-record") throw new Error("Expected a retained folder receipt");
    const { components } = receipt.projection;
    const retired = components.mcpServers[retiredName];
    if (!retired) throw new Error("Expected the previously accepted HTTP declaration");
    expect(receipt.projection.mcpSubjects).toEqual({ [retiredName]: "mcp.json#@1", [healthyName]: "mcp.json#@2" });
    const ledgerPath = join(packages, "ledger.json");
    const ledgerBefore = await readFile(ledgerPath, "utf8");
    const reopened = await open();
    const runtime = new InstalledContentService(reopened, "fixture", () => null);
    const platform = process.platform === "win32" ? undefined : vi.spyOn(process, "platform", "get").mockReturnValue("win32");
    try {
      (await runtime.prepareReload()).publish();
      expect(runtime.installedAgentPluginRuntime()).toMatchObject([{ generationId: entry.origin.contentSha256 }]);
      const [item] = runtime.installedAgentPluginRuntime();
      expect(item?.content.components.mcpServers).toEqual({ [healthyName]: components.mcpServers[healthyName] });
      expect(item?.content.mcpSubjects).toEqual({ [healthyName]: "mcp.json#@2" });
      expect(item?.content.mcpDiagnostics).toEqual([{ packageName: "bundle", subject: "mcp.json#@1",
        stage: "discovery", reason: "invalid-server", severity: "warning" }]);
      if (!item) throw new Error("Expected the healthy sibling to load");
      const approvalDigest = agentPluginComponentDigests(components, item.content.files).mcpServers[retiredName];
      await expect(reopened.approveComponents(entry.name, entry.origin.installId, [
        { name: retiredName, digest: retired.digest, approvalDigest },
      ])).rejects.toMatchObject({ code: "PLAN_EXPIRED" });
    } finally {
      platform?.mockRestore();
    }
    expect(activation.approveComponents).not.toHaveBeenCalled();
    expect(reopened.list()).toEqual([entry]);
    expect(await readFile(ledgerPath, "utf8")).toBe(ledgerBefore);
  },
);

it.each(["projection", "reference", "marker", "bytes", "link", "wrong-kind"] as const)(
  "rejects an installed folder generation with $0 drift before activation",
  async (tamper) => {
    const { fs } = recordFixture("portable");
    const { service, open, store, packages } = await useInstalledStore(fs);
    const reviewed = await preview();
    const added = await service.addSource({ previewId: reviewed.previewId });
    const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
    await service.executeInstall(plan.planId);
    const [item] = (await store.load()).loaded;
    if (!item) throw new Error("Expected installed projection");
    const ledger = join(packages, "ledger.json");
    const envelope = JSON.parse(await readFile(ledger, "utf8"));
    expect(envelope).toMatchObject(process.platform === "win32"
      ? { version: 3, selectionPublication: "write-through" } : { version: 3, selectionPublication: "rename" });
    const origin = envelope.packages[0].origin;
    const entry = join(item.dir, "skills", "healthy", "SKILL.md");
    makeTreeWritableSync(item.dir);
    // What is added to the folder is no part of the package.
    await mkdir(join(item.dir, "extra"));
    await writeFile(join(item.dir, "extra", "log.txt"), "added");
    expect(await (await open()).load()).toMatchObject({ loaded: [{ entry: { name: "bundle" } }], broken: [] });
    makeTreeWritableSync(item.dir);
    switch (tamper) {
      case "projection": delete origin.agentPluginReceipt.projection; break;
      case "reference": origin.agentPluginReceipt.projection.references.skills[0].resources = []; break;
      case "marker": delete origin.agentPluginReceipt; break;
      case "bytes": await writeFile(entry, "Changed after publication"); break;
      case "link":
        await rm(join(item.dir, "server"), { recursive: true });
        await mkdir(join(item.dir, "shadow"));
        await symlink(join(item.dir, "shadow"), join(item.dir, "server"), process.platform === "win32" ? "junction" : "dir");
        break;
      case "wrong-kind": await rm(entry); await mkdir(entry); break;
    }
    await writeFile(ledger, JSON.stringify(envelope));
    const reopened = await open();
    expect(await reopened.load()).toMatchObject({ loaded: [], broken: [{ entry: { name: "bundle" } }] });
    const runtime = new InstalledContentService(reopened, "fixture", () => null);
    const prepared = await runtime.prepareReload();
    prepared.publish();
    expect(runtime.installedAgentPlugins()).toEqual([]);
  },
);

it("preserves an eligible legacy v1 receipt through a current ledger write and reload", async () => {
  // Windows v1 digests were captured without executable bits.
  const { fs } = recordFixture("portable", { executable: process.platform !== "win32" });
  const { service, open, store, packages } = await useInstalledStore(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
  await service.executeInstall(plan.planId);
  const [item] = (await store.load()).loaded;
  if (!item) throw new Error("Expected installed package");
  const ledgerPath = join(packages, "ledger.json");
  const { agentPluginReceipt: _receipt, consent: _consent, ...origin } = item.entry.origin;
  await writeFile(ledgerPath, JSON.stringify({ version: 1, packages: [{ ...item.entry, origin }] }));
  fs.remove("/bundle");
  const reopened = await open();
  expect((await reopened.load()).loaded).toHaveLength(1);
  const ledger = await ContentLedger.open(ledgerPath);
  const [legacy] = reopened.list();
  if (!legacy) throw new Error("Expected recovered legacy receipt");
  await ledger.put(legacy);
  expect(JSON.parse(await readFile(ledgerPath, "utf8"))).toMatchObject({
    ...(process.platform === "win32" ? { version: 3, selectionPublication: "write-through" } : { version: 3, selectionPublication: "rename" }),
    packages: [{ origin: { agentPluginReceipt: { provenance: "legacy-v1" } } }] });
  expect((await (await open()).load()).loaded).toHaveLength(1);
});

it("recovers the previous folder projection from an interrupted install journal", async () => {
  const { fs } = recordFixture("portable");
  const { service, open, store, packages } = await useInstalledStore(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
  await service.executeInstall(plan.planId);
  const [previous] = store.list();
  if (!previous?.origin.installId || !previous.origin.payloadDir) throw new Error("Expected installed generation");
  const ledgerPath = join(packages, "ledger.json");
  const installId = "aabbccdd-0011-4222-8333-445566778899";
  const origin = { ...previous.origin, installId, payloadDir: previous.origin.payloadDir.replace(previous.origin.installId, installId) };
  const candidate = { ...previous, origin };
  await writeFile(ledgerPath, JSON.stringify({ version: 2, packages: [candidate], pendingInstall: { installId, previous } }));
  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  let ledger: ContentLedger;
  try {
    ledger = await ContentLedger.open(ledgerPath);
    expect(ledger.list()).toEqual([previous]);
  } finally {
    platform.mockRestore();
  }
  await ledger.recoverPendingInstall();
  expect(JSON.parse(await readFile(ledgerPath, "utf8"))).toEqual(process.platform === "win32"
    ? { version: 3, packages: [previous], retainedEntries: [candidate], selectionPublication: "rename" } : { version: 3, selectionPublication: "rename", packages: [previous] });
  const reopened = await open();
  expect((await reopened.load()).loaded).toHaveLength(1);
});

it.each(["reinstall", "uninstall"] as const)("keeps an unprovable folder replacement withheld when %s is refused", async (action) => {
  const { fs } = recordFixture("portable");
  const { service, open, store, packages, activation, installers } = await useInstalledStore(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  const key = { sourceId: added.id, kind: "agent-plugin" as const, name: "bundle" };
  await service.executeInstall((await service.planInstall(key)).planId);
  const [previous] = store.list();
  const receipt = previous?.origin.agentPluginReceipt;
  if (!previous || receipt?.provenance !== "folder-record") throw new Error("Expected an installed folder projection");
  const installId = randomUUID();
  const candidate = { ...previous, origin: { ...previous.origin, installId, payloadDir: installPayloadDir(key.kind, key.name, installId) } };
  candidate.origin.agentPluginReceipt = bindFolderAgentPluginProjection(candidate, receipt.projection);
  await cp(store.packageDir(previous), store.packageDir(candidate), { recursive: true });
  await writeFile(join(store.packageDir(previous), "plugin.json"), "Changed after install");
  const ledgerPath = join(packages, "ledger.json");
  const journal = JSON.stringify({ version: 2, packages: [candidate], pendingInstall: { installId, previous } });
  await writeFile(ledgerPath, journal);

  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  try {
    const reopened = await open();
    expect(reopened.list()).toEqual([]);
    expect(contentInstallRecords(reopened)).toMatchObject([{ kind: previous.kind, name: previous.name, sourceId: null, held: true }]);
    expect(reopened.lifecycle()).toMatchObject([{ state: "withheld-ambiguous" }]);
    expect(reopened.list()).toEqual([]);
    expect(await reopened.load()).toEqual({ loaded: [], broken: [] });
    const runtime = new InstalledContentService(reopened, "fixture", () => null);
    (await runtime.prepareReload()).publish();
    expect(runtime.installedAgentPlugins()).toEqual([]);
    expect(activation.activate).toHaveBeenCalledTimes(1);
    expect(await readFile(ledgerPath, "utf8")).toBe(journal);
    expect(await reopened.sweep()).toEqual([]);
    expect(await readFile(join(store.packageDir(candidate), "plugin.json"), "utf8")).not.toBe("Changed after install");

    installers.content.list = async () => contentInstallRecords(reopened);
    installers.content.install = (staged, options) => reopened.install(staged, options);
    const catalogRow = { key, state: { state: "unavailable" } };
    expect((await service.catalog({})).entries).toContainEqual(expect.objectContaining(catalogRow));
    expect((await service.catalog({ installedOnly: true })).entries).toContainEqual(expect.objectContaining({
      ...catalogRow, key: { ...key, sourceId: null },
    }));
    await expect(service.detail(key)).resolves.toMatchObject({ entry: catalogRow, versions: [expect.objectContaining({ candidate: true })] });
    const refused = new Error("Repair ledger selection refused");
    if (action === "reinstall") {
      const unattended = await service.planInstall(key);
      await expect(service.executeInstall(unattended.planId)).rejects.toThrow("Content repair requires review");
      const reviewed = await service.planInstall(key);
      vi.spyOn(authority, "writeAuthorityFileAtomicAtPath").mockRejectedValueOnce(refused);
      await expect(service.executeInstall(reviewed.planId, [], true)).rejects.toBe(refused);
    } else {
      await expect(service.uninstall(key)).rejects.toMatchObject({
        code: "PACKAGE_ID_CONFLICT", message: `agent-plugin bundle is not installed from ${key.sourceId}`,
      });
      vi.spyOn(authority, "writeAuthorityFileAtomicAtPath").mockRejectedValueOnce(refused);
      await expect(reopened.uninstall(key.kind, key.name, EMPTY_MARKETPLACE_POLICY)).rejects.toBe(refused);
    }
    expect(activation.activate).toHaveBeenCalledTimes(action === "reinstall" ? 2 : 1);
    expect(activation.deactivate).toHaveBeenCalledTimes(action === "uninstall" ? 1 : 0);
    expect(await readFile(ledgerPath, "utf8")).toBe(journal);
    const restarted = await open();
    expect(restarted.lifecycle()).toMatchObject([{ state: "withheld-ambiguous" }]);
    expect(restarted.list()).toEqual([]);
    expect(await restarted.load()).toEqual({ loaded: [], broken: [] });
  } finally {
    platform.mockRestore();
  }
});

describe.each([1, 2] as const)("v%i replacement journal", (version) => {
  describe.each(["folder", "git", "zip"] as const)("%s Agent Plugin source", (source) => {
    const actions = source === "folder" && version === 2
      ? ["reinstall", "uninstall", "recover"] as const : ["reinstall", "uninstall"] as const;
    it.each(actions)("preserves journal safety during %s", async (action) => {
      const { fs } = recordFixture("portable");
      const { service, open, store, packages, activation, installers, workRoot } = await useInstalledStore(fs);
      const files = [{ path: "plugin.json", data: Buffer.from(MANIFEST) }];
      let staged: StagedContent | undefined;
      let sourceId: string | null = null;
      if (source === "folder") {
        sourceId = (await service.addSource({ previewId: (await preview()).previewId })).id;
        installers.content.install = async (captured) => {
          staged = captured;
          return store.install(captured);
        };
        await service.executeInstall((await service.planInstall({ sourceId, kind: "agent-plugin", name: "bundle" })).planId);
      } else if (source === "git") {
        sourceId = "fixture-git";
        const commit = "a".repeat(40);
        const tree = {
          ensure: async () => {},
          readFile: async () => Buffer.from(DESCRIPTOR),
          exportPath: async (_path: string, dest: string) => {
            await writeFile(join(dest, "plugin.json"), MANIFEST);
            return [{ path: "plugin.json", size: Buffer.byteLength(MANIFEST), executable: false }];
          },
          revisionTime: async () => "2026-01-01T00:00:00Z",
          synthesizedVersion: async () => "1.0.0",
        };
        staged = await stageContentPackage({
          sourceId, sourceOrigin: "custom", snapshotCommit: commit, versionCommit: commit, packagePath: "packages/bundle",
          kind: "agent-plugin", name: "bundle", version: "1.0.0", minAppVersion: "0.12.0",
          components: deriveAgentPluginComponents(files),
        }, { treeAt: () => tree, direct: false, rootName: "fixture" }, { workRoot });
        await store.install(staged);
      } else {
        const archive = join(root, "bundle.zip");
        await writeFile(archive, studioZip(files));
        staged = stageLocalAgentPlugin((await readLocalAgentPlugin(archive)).files);
        await store.install(staged);
      }

      const [previous] = store.list();
      if (!staged || !previous) throw new Error("Expected staged and installed generations");
      const installId = randomUUID();
      const { agentPluginReceipt, ...origin } = previous.origin;
      const candidate: typeof previous = { ...previous, origin: { ...origin, installId, payloadDir: installPayloadDir(previous.kind, previous.name, installId) } };
      const predecessor: typeof previous = { ...previous, origin: { ...origin } };
      if (version === 2) {
        predecessor.origin.agentPluginReceipt = agentPluginReceipt;
        candidate.origin.agentPluginReceipt = agentPluginReceipt?.provenance === "folder-record"
          ? bindFolderAgentPluginProjection(candidate, agentPluginReceipt.projection) : agentPluginReceipt;
      }
      await cp(store.packageDir(previous), store.packageDir(candidate), { recursive: true });
      if (source === "folder" && version === 2 && action !== "recover") {
        await writeFile(join(store.packageDir(previous), "plugin.json"), "Changed after install");
      }
      const ledgerPath = join(packages, "ledger.json");
      const journal = JSON.stringify({ version, packages: [candidate], pendingInstall: { installId, previous: predecessor } });
      await writeFile(ledgerPath, journal);

      vi.spyOn(process, "platform", "get").mockReturnValue("win32");
      const reopened = await open();
      if (action === "recover") {
        expect(reopened.list()).toEqual([previous]);
        expect(reopened.lifecycle()).toMatchObject([{ state: "settled", generation: previous }]);
        expect((await reopened.load()).loaded.map(({ entry }) => entry)).toEqual([previous]);
        expect(activation.activate).toHaveBeenCalledTimes(1);
        expect(JSON.parse(await readFile(ledgerPath, "utf8"))).toEqual({
          version: 3, packages: [previous], retainedEntries: [candidate], selectionPublication: "rename",
        });
        return;
      }
      expect(await reopened.load()).toEqual({ loaded: [], broken: [] });
      expect(reopened.list()).toEqual([]);
      expect(contentInstallRecords(reopened)).toMatchObject([{ kind: "agent-plugin", name: "bundle", sourceId: null, held: true }]);
      expect(reopened.lifecycle()).toMatchObject([{ state: "withheld-ambiguous", retained: [expect.objectContaining({ kind: candidate.kind }), expect.objectContaining({ kind: predecessor.kind })] }]);
      expect(reopened.list()).toEqual([]);
      installers.content.list = async () => contentInstallRecords(reopened);
      expect((await service.catalog({ installedOnly: true })).entries).toMatchObject([
        { key: { kind: "agent-plugin", name: "bundle", sourceId: null }, state: { state: "unavailable" } },
      ]);
      expect(await reopened.sweep()).toEqual([]);
      expect(await readFile(ledgerPath, "utf8")).toBe(journal);
      expect(await readFile(join(store.packageDir(candidate), "plugin.json"), "utf8")).toBe(MANIFEST);
      expect(activation.activate).toHaveBeenCalledTimes(1);
      const refused = new Error("Repair ledger selection refused");
      vi.spyOn(authority, "writeAuthorityFileAtomicAtPath").mockRejectedValueOnce(refused);
      if (action === "reinstall") {
        await expect(reopened.install(staged, { repair: true })).rejects.toBe(refused);
      } else {
        await expect(reopened.uninstall("agent-plugin", "bundle", EMPTY_MARKETPLACE_POLICY)).rejects.toBe(refused);
      }
      expect(activation.activate).toHaveBeenCalledTimes(action === "reinstall" ? 2 : 1);
      expect(activation.deactivate).toHaveBeenCalledTimes(action === "uninstall" ? 1 : 0);
      expect(await readFile(ledgerPath, "utf8")).toBe(journal);
      const restarted = await open();
      expect(restarted.lifecycle()).toEqual(reopened.lifecycle());
      expect(restarted.list()).toEqual([]);
      expect(await restarted.load()).toEqual({ loaded: [], broken: [] });
    });
  });
});

it.each(([1, 2] as const).flatMap((version) =>
  (["revocation feed", "revocation recheck", "revocation removal"] as const).map((action) => ({ version, action })),
))("keeps a v$version settings-owned journal withheld through $action", async ({ version, action }) => {
  const { SettingsService } = await import("../../../data/settings-store.js");
  const { createContentActivation } = await import("../../../ipc/domains/marketplace-content.js");
  const { unavailableSecretEncryption } = await import("../../../__tests__/support/host-runtime.js");
  const packages = join(root, "packages");
  const profile = join(root, "profile");
  const options = { userDataPath: profile, encryption: unavailableSecretEncryption };
  const connection = { connectionId: "fixture-chat", label: "Fixture", summary: "Messaging fixture", pairing: "one-time-code" as const,
    credentials: [{ key: "token", label: "Token", secret: true }] };
  const connectionFile = { path: "connection.json", data: Buffer.from(JSON.stringify(connection)), executable: false };
  const files = [connectionFile];
  const staged: StagedContent = {
    plan: { kind: "messaging-connection", name: connection.connectionId, version: "1.0.0", sourceId: "fixture",
      sourceOrigin: "custom", snapshotCommit: "a".repeat(40), versionCommit: "a".repeat(40), packagePath: "packages/fixture-chat",
      minAppVersion: "0.12.0" },
    content: { kind: "messaging-connection", connection }, files, contentSha256: expectedPayloadDigest(files),
    minAppVersion: "0.12.0", hostProtocol: null,
  };
  const store = await ContentStore.open({ root: packages, activation: {
    activate: async () => ({ retired: Promise.resolve() }), deactivate: async () => {}, approveComponents: async () => {},
  } });
  const { entry: previous } = await store.install(staged);
  const installId = randomUUID();
  const { kind, name } = previous;
  const candidate = { ...previous, origin: { ...previous.origin, installId, payloadDir: installPayloadDir(kind, name, installId) } };
  await cp(store.packageDir(previous), store.packageDir(candidate), { recursive: true });
  const ledgerPath = join(packages, "ledger.json");
  const journal = JSON.stringify({ version, packages: [candidate], pendingInstall: { installId, previous } });
  await writeFile(ledgerPath, journal);
  await mkdir(profile);
  vi.stubEnv("AVE_HOME", root);
  const path = seedableSettingsFile();
  const original = JSON.stringify({
    appliedMigrations: ["system-app-mode-removed", "built-in-default-models-cleared", "fallback-chain-mid-conversation-marked"],
    marketplace: { installedMessagingConnections: [connection] },
  });
  await writeFile(path, original);
  const key = `${kind}:${name}`;

  const platform = vi.spyOn(process, "platform", "get").mockReturnValue("win32");
  try {
    const makeSettings = () => new SettingsService(options);
    const open = (settings: InstanceType<typeof SettingsService>) => ContentStore.open({ root: packages,
      activation: createContentActivation({ settingsService: settings, getMainWindow: () => null } as Parameters<typeof createContentActivation>[0]),
      settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
    });
    const expectWithheld = (settings: InstanceType<typeof SettingsService>, store: ContentStore) => {
      for (const marketplace of [settings.get("marketplace"), settings.getSaved("marketplace"), settings.getAll().marketplace]) {
        expect.soft(marketplace.installedMessagingConnections).toEqual([]);
        expect(marketplace.contentSelections?.[key]).toBeUndefined();
      }
      expect(store.list()).toEqual([]);
      expect(contentInstallRecords(store)).toMatchObject([{ kind, name }]);
      const selection = settings.getSavedMarketplaceContentSelection();
      expect(selection.status).toBe("verified");
      if (selection.status !== "verified") throw new Error("Expected a verified settings selection view");
      expect(selection.selections[key]).toBeUndefined();
      expect(store.lifecycle()).toContainEqual(expect.objectContaining({
        state: expect.stringMatching(/^(withheld-ambiguous|repairing)$/u), target: expect.objectContaining({ kind, name }),
      }));
    };
    const settings = makeSettings();
    const pending = await open(settings);
    expectWithheld(settings, pending);
    expect(pending.lifecycle()).toMatchObject([{ state: "withheld-ambiguous" }]);
    expect(pending.list()).toEqual([]);
    // biome-ignore lint/correctness/useHookAtTopLevel: This helper opens a folder service fixture.
    const { service, installers, syncer } = await useVolume(new FakeVolume("linux"));
    installers.content.list = async () => contentInstallRecords(pending);
    const feedReads = action === "revocation feed" ? 0 : action === "revocation recheck" ? 1 : 2;
    const selectedReads = feedReads === 0 ? 0 : feedReads + 1;
    let reads = 0;
    installers.content.selected = async () => ++reads <= selectedReads ? [previous] : pending.list();
    const uninstall = vi.fn<typeof installers.content.uninstall>(async (_kind, _name, options) => {
      await pending.uninstall(kind, name, EMPTY_MARKETPLACE_POLICY, options?.expectedSelection);
    });
    installers.content.uninstall = uninstall;
    const feed = vi.spyOn(syncer, "readRevocations").mockResolvedValue([
      { kind, name, versions: "*", action: "uninstall", reason: "Fixture", at: "2026-01-01T00:00:00Z" },
    ]);
    await service.enforceRevocations();
    expect.soft(feed).toHaveBeenCalledTimes(feedReads);
    if (action === "revocation removal") {
      expect.soft(uninstall).toHaveBeenCalledWith(kind, name, { removeData: false, expectedSelection: previous, validateRemoval: expect.any(Function) });
      expect.soft(service.takeRevocationNotice()?.revoked).toMatchObject([{ outcome: "failed", message: "Content selection changed before removal" }]);
    } else {
      expect.soft(uninstall).not.toHaveBeenCalled();
      expect.soft(service.takeRevocationNotice()).toBeNull();
    }
    expect.soft(pending.lifecycle()).toMatchObject([{ state: "withheld-ambiguous" }]);
    expect(await readFile(ledgerPath, "utf8")).toBe(journal);
    const restartedSettings = makeSettings();
    const restarted = await open(restartedSettings);
    expectWithheld(restartedSettings, restarted);
    expect(restarted.lifecycle()).toMatchObject([{ state: "withheld-ambiguous" }]);
    expect(restarted.list()).toEqual([]);
  } finally {
    platform.mockRestore();
    vi.unstubAllEnvs();
  }
});

it("executes an update from its reviewed projection after the source disconnects", async () => {
  const { fs, base } = recordFixture("portable");
  const { service, store } = await useInstalledStore(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  const key = { sourceId: added.id, kind: "agent-plugin" as const, name: "bundle" };
  await service.executeInstall((await service.planInstall(key)).planId);
  fs.file(`${base}/plugin.json`, MANIFEST.replace('"version":"1.0.0"', '"version":"2.0.0"'))
    .file(`${base}/skills/healthy/references/readme.md`, "Updated resource");
  const plan = await service.planUpdate(key);
  expect(plan).toMatchObject({ from: "1.0.0", version: "2.0.0", components: { skills: [{ name: "healthy" }] } });
  expect(plan.versionCommit).not.toBe(reviewed.commit);
  fs.remove(base);
  fs.calls.length = 0;
  await service.executeInstall(plan.planId);
  expect(fs.calls).toEqual([]);
  const [updated] = (await store.load()).loaded;
  expect(updated).toMatchObject({ entry: { version: "2.0.0", origin: { commit: plan.versionCommit } } });
  if (updated?.content.kind !== "agent-plugin") throw new Error("Expected updated plugin");
  expect(updated.content.files.find(({ path }) => path === "skills/healthy/references/readme.md")?.data.toString()).toBe("Updated resource");
});

it("rejects changed staged bytes before recording or activating a folder install", async () => {
  const { fs } = recordFixture("portable");
  const { service, installers, activation, store } = await useInstalledStore(fs);
  const reviewed = await preview();
  const added = await service.addSource({ previewId: reviewed.previewId });
  const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
  const install = installers.content.install;
  installers.content.install = (staged, options) => {
    const file = staged.files.find(({ path }) => path === "server/run.js");
    if (!file) throw new Error("Expected staged server file");
    file.data.fill(0);
    return install(staged, options);
  };
  await expect(service.executeInstall(plan.planId)).rejects.toThrow("staged files do not match the package digest");
  expect(store.list()).toEqual([]);
  expect(activation.activate).not.toHaveBeenCalled();
});

it.skipIf(process.platform === "win32").each(["descriptor", "skill"] as const)(
  "uses the same contained %s link for Studio and Marketplace", async (linked) => {
    const folder = join(root, "bundle");
    const state = join(root, "state");
    const skillPath = "skills/keep/SKILL.md";
    const skill = "---\nname: keep\ndescription: Local notes\n---\nCaptured body.\n";
    await mkdir(state);
    writeFolderFiles(folder, { "plugin.json": MANIFEST, [skillPath]: skill });
    if (linked === "descriptor") {
      const components = deriveAgentPluginComponents([
        { path: "plugin.json", data: Buffer.from(MANIFEST) }, { path: skillPath, data: Buffer.from(skill) },
      ], { version: "1.0.0" });
      const descriptor = { ...JSON.parse(DESCRIPTOR), payload: { manifest: "plugin.json", components } };
      writeFolderFiles(folder, { "server/descriptor.json": JSON.stringify(descriptor) });
      await symlink("server/descriptor.json", join(folder, "ave-package.json"));
    } else {
      await rm(join(folder, skillPath));
      writeFolderFiles(folder, { "server/leaf.md": skill });
      await symlink("../../server/leaf.md", join(folder, skillPath));
    }

    harness = await folderService({ root: state, folders: nodeFolders() });
    const reviewed = await preview(folder);
    const added = await harness.service.addSource({ previewId: reviewed.previewId });
    const plan = await harness.service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
    const studio = await readLocalAgentPlugin(folder);
    expect(plan.components?.skills.map(({ name }) => name)).toEqual(["keep"]);
    expect(studio.descriptor.payload.components).toEqual(plan.components);
    expect(studio.record?.hasAuthoredDescriptor).toBe(linked === "descriptor");
    expect(studio.files.find(({ path }) => path === skillPath)?.data.toString()).toBe(skill);
  },
);

it.skipIf(process.platform === "win32")("stages the filesystem referent when a parent segment follows an intermediate link", async () => {
  const folder = join(root, "bundle");
  const state = join(root, "state");
  await mkdir(state);
  writeFolderFiles(folder, {
    "plugin.json": MANIFEST,
    "server/note.md": "lexical leaf",
    "server/nested/note.md": "filesystem leaf",
  });
  await mkdir(join(folder, "server/nested/inner"));
  await symlink("nested/inner", join(folder, "server/hop"), "dir");
  await symlink("hop/../note.md", join(folder, "server/readme.md"));
  const referent = await readFile(join(folder, "server/readme.md"), "utf8");
  expect(referent).toBe("filesystem leaf");

  const { platform, fs } = nodeFolders();
  await mkdir(join(folder, "server/nested/package"));
  await symlink("hop/../package", join(folder, "server/package-link"), "dir");
  const selected = await resolveFolderRoot(join(folder, "server/package-link"), platform, fs, false);
  expect(selected.path).toBe(await fsPromises.realpath(join(folder, "server/nested/package")));
  await rm(join(folder, "server/package-link"));

  harness = await folderService({ root: state, folders: nodeFolders() });
  const reviewed = await preview(folder);
  const added = await harness.service.addSource({ previewId: reviewed.previewId });
  const plan = await harness.service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
  await harness.service.executeInstall(plan.planId);
  expect(harness.content[0]?.files.find(({ path }) => path === "server/readme.md")?.data.toString()).toBe(referent);
});
