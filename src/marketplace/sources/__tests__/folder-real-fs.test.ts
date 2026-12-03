/** Verify recording-fixture assumptions against real links, case rules and network-consent fences. */
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { marketplaceRefusal, nodeFolders, writeFolderFiles } from "../../__tests__/fixtures/folder-fs.js";
import { folderService } from "../../__tests__/fixtures/folder-service.js";
import type { InstalledRecord } from "../../app/ports.js";
import { resolveFolderRoot } from "../../net/source-input.js";
import { createNodeFolderFs, type FolderFs } from "../folder-fs.js";
import { FolderTree } from "../folder-tree.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";

const SKILL = "---\nname: note\ndescription: A note skill\n---\nWrite notes.\n";
const AUTHORITY = { capabilities: ["notes:read"], requires: { minAppVersion: "0.12.0", hostProtocol: "5" } };
const PLUGIN_JSON = `${JSON.stringify({ name: "alpha", version: "1.0.0", description: "alpha", extensions: { "ai.agent-connector.ave": { displayName: "alpha", entry: "dist/index.js", ...AUTHORITY } } })}\n`;
const PLUGIN_DESCRIPTOR = `${JSON.stringify({ schemaVersion: 2, kind: "plugin", name: "alpha", version: "1.0.0", minAppVersion: "0.12.0", hostProtocol: "5", payload: { authority: AUTHORITY, artifact: { release: { repo: "acme/alpha", sha256: "0".repeat(64) } } } })}\n`;
const windows = process.platform === "win32";

let scratch: string;
let calls: string[];
let nonStatCalls: string[];
beforeEach(() => {
  // Use canonical long paths to avoid platform aliases changing the expected walk.
  scratch = realpathSync.native(mkdtempSync(join(tmpdir(), "ave-folder-real-")));
  calls = [];
  nonStatCalls = [];
});
afterEach(() => {
  // Remove links before their targets without traversing them; Windows junctions need directory removal.
  for (const link of linksMade.splice(0)) {
    if (windows) rmdirSync(link);
    else unlinkSync(link);
  }
  rmSync(scratch, { recursive: true, force: true });
});

const linksMade: string[] = [];
/** Windows junctions avoid symbolic-link privilege requirements. */
function linkDirectory(path: string, target: string): void {
  symlinkSync(target, path, windows ? "junction" : "dir");
  linksMade.push(path);
}

function recorded(): { fs: FolderFs; platform: NodeJS.Platform; limits: ReturnType<typeof nodeFolders>["limits"] } {
  const real = nodeFolders();
  const fs: FolderFs = {
    lstat: (path) => (calls.push(path), real.fs.lstat(path)),
    readlink: (path) => (calls.push(path), nonStatCalls.push(path), real.fs.readlink(path)),
    readdir: (path) => (calls.push(path), nonStatCalls.push(path), real.fs.readdir(path)),
    open: (path) => (calls.push(path), nonStatCalls.push(path), real.fs.open(path)),
    fstat: (handle) => real.fs.fstat(handle),
    read: (handle, maxBytes) => real.fs.read(handle, maxBytes),
    close: (handle) => real.fs.close(handle),
    queryDosDevice: (drive) => (calls.push(drive), real.fs.queryDosDevice(drive)),
  };
  return { fs, platform: real.platform, limits: real.limits };
}

async function previewOf(input: string) {
  mkdirSync(join(scratch, "state"), { recursive: true });
  const harness = await folderService({ root: join(scratch, "state"), folders: recorded() });
  try {
    return await harness.service.previewSource({ input, auth: "none" });
  } finally {
    await harness.service.close();
  }
}

describe(`folders on this machine (${process.platform})`, () => {
  it("answers a network path with network-folder before any filesystem call", async () => {
    const input = windows ? "\\\\localhost\\share\\market" : "/net/localhost/market";
    const answer = await previewOf(input);
    expect(answer).toMatchObject({ type: "confirm", warnings: [{ warning: "network-folder", address: input }] });
    expect(calls).toEqual([]);
  });

  it("reads a link that stays in the folder, and refuses one that leaves it without opening or listing the target", async () => {
    const market = join(scratch, "market");
    const outside = join(scratch, "outside");
    writeFolderFiles(market, { "ave-package.json": PLUGIN_DESCRIPTOR, "plugin.json": PLUGIN_JSON, "build/index.js": "export default {};\n" });
    writeFolderFiles(outside, { "secret.md": "OUTSIDE\n" });
    linkDirectory(join(market, "dist"), join(market, "build"));
    await expect(previewOf(market)).resolves.toMatchObject({ type: "package", kind: "plugin", name: "alpha", path: market });
    expect(calls).toContain(join(market, "build", "index.js"));

    linkDirectory(join(market, "leak"), outside);
    calls = [];
    const error = await marketplaceRefusal(previewOf(market));
    expect(error).toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason: "link-outside-folder", path: "leak" } });
    expect(nonStatCalls.some((path) => path.startsWith(outside))).toBe(false);
  });

  it("fails a link to a directory the walk also reaches by itself, as a loop (§18.4.5 rule 4)", async () => {
    const market = join(scratch, "market");
    writeFolderFiles(market, { "SKILL.md": SKILL, "shared/notes.md": "notes\n" });
    linkDirectory(join(market, "notes"), join(market, "shared"));
    await expect(previewOf(market)).rejects.toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason: "limit" } });
  });

  it("takes the on-disk spelling where the volume ignores case, and finds nothing where it does not", async () => {
    const market = join(scratch, "Market");
    writeFolderFiles(market, { "SKILL.md": SKILL });
    const typed = join(scratch, "MARKET");
    // Probe the volume case rule rather than assume it from the platform.
    if (existsSync(typed)) {
      await expect(previewOf(typed)).resolves.toMatchObject({ type: "package", path: market, resolvedFrom: typed });
    } else {
      await expect(previewOf(typed)).rejects.toMatchObject({ code: "SOURCE_LOCAL_UNREADABLE", detail: { reason: "not-found" } });
    }
  });

  it("refuses a link into .git as link-to-skipped, with no call on anything beneath it", async () => {
    const market = join(scratch, "market");
    writeFolderFiles(market, { "SKILL.md": SKILL, ".git/config": "PRIVATE CONFIG\n" });
    linkDirectory(join(market, "docs"), join(market, ".git"));
    const error = await marketplaceRefusal(previewOf(market));
    expect(error).toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason: "link-to-skipped", path: "docs", target: ".git" } });
    expect(calls.filter((path) => path.startsWith(`${join(market, ".git")}${sep}`))).toEqual([]);
    expect(JSON.stringify(error)).not.toContain("PRIVATE CONFIG");
  });

  it("reads a hard link as the regular file it is: it names a file, never a directory or another volume (§18.4.5)", async () => {
    const market = join(scratch, "market");
    writeFolderFiles(market, { "SKILL.md": SKILL });
    writeFolderFiles(scratch, { "elsewhere.md": "SHARED BYTES\n" });
    linkSync(join(scratch, "elsewhere.md"), join(market, "notes.md"));
    const { fs, platform, limits } = recorded();
    const root = await resolveFolderRoot(market, platform, fs, false);
    const tree = new FolderTree({ fs, platform, root, readAt: new Date().toISOString(), limits, networkConsented: false });
    const files = (await tree.packageAt("", "skill")).files.map((file) => [file.path, file.data.toString("utf8")]);
    expect(Object.fromEntries(files)).toEqual({ "SKILL.md": SKILL, "notes.md": "SHARED BYTES\n" });
  });
});

describe("portable manifest folder admission", () => {
  const schema = "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json";

  it.each(["x", "7notes", "notes.review"])("previews and stages %s with no catalog metadata", async (name) => {
    const folder = join(scratch, "package");
    const manifest = JSON.stringify({ $schema: schema, name, extensions: { "org.example": true }, unexpected: "preserved" });
    writeFolderFiles(folder, { "plugin.json": manifest });
    mkdirSync(join(scratch, "state"), { recursive: true });
    const harness = await folderService({ root: join(scratch, "state"), folders: recorded() });
    try {
      const preview = await harness.service.previewSource({ input: folder, auth: "none" });
      expect(preview).toMatchObject({ type: "package", kind: "agent-plugin", name, versionSynthesized: true, description: null });
      if (preview.type !== "package") throw new Error("Expected a package preview");
      await harness.service.addSource({ previewId: preview.previewId, id: "portable" });
      const plan = await harness.service.planInstall({ sourceId: "portable", kind: "agent-plugin", name });
      await expect(harness.service.executeInstall(plan.planId)).resolves.toMatchObject({ version: preview.version });
      expect(harness.content[0]?.files[0]?.data.toString("utf8")).toBe(manifest);
    } finally {
      await harness.service.close();
    }
  });

  it("keeps an opaque declared version in the source manifest", async () => {
    const folder = join(scratch, "package");
    writeFolderFiles(folder, { "plugin.json": JSON.stringify({ $schema: schema, name: "notes.review", version: "winter edition" }) });
    await expect(previewOf(folder)).resolves.toMatchObject({ type: "package", kind: "agent-plugin", name: "notes.review", versionSynthesized: true, authoredVersion: "winter edition" });
  });

  it("offers an unordered revision even when the installed release outranks its receipt", async () => {
    const folder = join(scratch, "package");
    const key = { sourceId: "portable", kind: "agent-plugin" as const, name: "notes.review" };
    const versions = (version: string) => ({ "plugin.json": JSON.stringify({ $schema: schema, name: key.name, version }) });
    writeFolderFiles(folder, versions("1.0.0"));
    const installed: InstalledRecord[] = [];
    const root = join(scratch, "state");
    mkdirSync(root);
    const { service, content } = await folderService({ root, installed, folders: recorded() });
    try {
      const preview = await service.previewSource({ input: folder, auth: "none" });
      if (preview.type !== "package") throw new Error("Expected a package preview");
      await service.addSource({ previewId: preview.previewId, id: key.sourceId });
      const first = await service.planInstall(key);
      await service.executeInstall(first.planId);
      const original = { ...key, version: "1.0.0", originCommit: first.versionCommit, digest: content[0]?.contentSha256 ?? null };
      installed.push(original);
      writeFolderFiles(folder, versions("winter edition"));
      const refreshed = await service.refresh(key.sourceId);
      expect(refreshed.find((source) => source.id === key.sourceId)?.status).toEqual({ state: "up-to-date" });
      const detail = await service.detail(key);
      expect(detail.entry.state).toMatchObject({ state: "update", from: "1.0.0" });
      expect(detail.versions[0]).toMatchObject({ authoredVersion: "winter edition", generatedReceipt: expect.stringMatching(/^0\.0\.0\+t/u) });
      const changed = await service.planInstall(key);
      expect(changed.action).toEqual({ action: "replace", direction: "changed", from: "1.0.0" });
      await service.executeInstall(changed.planId);
      installed[0] = { ...original, version: changed.version, authoredVersion: content[1]?.plan.authoredVersion, originCommit: changed.versionCommit, digest: content[1]?.contentSha256 ?? null };
      expect(await service.updates()).toEqual([]);
      writeFolderFiles(folder, versions("1.0.0"));
      await service.refresh(key.sourceId);
      expect((await service.planInstall(key)).action).toMatchObject({ action: "replace", direction: "changed" });
    } finally {
      await service.close();
    }
  });

  it("classifies a valid Ave entry despite unknown root fields and foreign process markers", async () => {
    const folder = join(scratch, "package");
    const ave = { entry: "dist/index.js", tools: [], ...AUTHORITY };
    writeFolderFiles(folder, {
      "plugin.json": JSON.stringify({ $schema: schema, name: "alpha", version: "1.0.0", description: "Alpha",
        extensions: { "ai.agent-connector.ave": ave, "org.example": { process: null } }, extra: true }),
      "dist/index.js": "export default {};\n",
    });
    await expect(previewOf(folder)).resolves.toMatchObject({ type: "package", kind: "plugin", name: "alpha" });
  });

  it("installs a folder extension with inert root and foreign namespace keys", async () => {
    const folder = join(scratch, "package");
    const key = { sourceId: "portable", kind: "plugin" as const, name: "alpha" };
    const manifest = JSON.stringify({
      $schema: schema, name: key.name, version: "1.0.0", description: "Alpha",
      ["__proto__"]: { entry: "ignored.js" },
      extensions: {
        "ai.agent-connector.ave": { displayName: "Alpha", entry: "dist/index.js", tools: [], ...AUTHORITY },
        "org.example": { ["__proto__"]: { process: null } },
      },
    });
    writeFolderFiles(folder, { "plugin.json": manifest, "dist/index.js": "export default {};\n" });
    const root = join(scratch, "state");
    mkdirSync(root);
    const { service, plugins } = await folderService({ root, folders: recorded() });
    try {
      const preview = await service.previewSource({ input: folder, auth: "none" });
      expect(preview).toMatchObject({ type: "package", kind: key.kind, name: key.name });
      if (preview.type !== "package") throw new Error("Expected a package preview");
      await service.addSource({ previewId: preview.previewId, id: key.sourceId });
      const plan = await service.planInstall(key);
      await expect(service.executeInstall(plan.planId)).resolves.toMatchObject({ version: "1.0.0" });
      expect(JSON.stringify(plugins[0]?.manifestDocument)).toBe(manifest);
      expect(Object.getPrototypeOf(plugins[0]?.manifestDocument)).toBeNull();
    } finally {
      await service.close();
    }
  });

  it.each([null, false, { command: 123 }])("refuses a malformed Ave process marker (%j)", async (process) => {
    const folder = join(scratch, "package");
    writeFolderFiles(folder, { "plugin.json": JSON.stringify({ $schema: schema, name: "alpha", version: "1.0.0",
      extensions: { "ai.agent-connector.ave": { process, tools: [] } } }) });
    await expect(previewOf(folder)).rejects.toMatchObject({ code: "SOURCE_INDEX_INVALID", message: expect.stringContaining("/process") });
  });

  it("refuses a manifest link escaping the selected folder", async () => {
    const folder = join(scratch, "package");
    writeFolderFiles(folder, { "README.md": "Package\n" });
    writeFolderFiles(scratch, { "outside.json": JSON.stringify({ $schema: schema, name: "x" }) });
    if (windows) linkDirectory(join(folder, "plugin.json"), scratch);
    else {
      const link = join(folder, "plugin.json");
      symlinkSync(join(scratch, "outside.json"), link);
      linksMade.push(link);
    }
    await expect(previewOf(folder)).rejects.toMatchObject({ code: "CONTENT_RULE_VIOLATION", detail: { reason: "link-outside-folder" } });
    expect(nonStatCalls).not.toContain(join(scratch, "outside.json"));
  });

  it("enforces the published descriptor name grammar for an authored folder descriptor", async () => {
    const folder = join(scratch, "package");
    const name = "notes.review";
    writeFolderFiles(folder, { "plugin.json": JSON.stringify({ $schema: schema, name }),
      "ave-package.json": JSON.stringify({ schemaVersion: 2, kind: "agent-plugin", name, version: "1.0.0",
        minAppVersion: "0.12.0", payload: { manifest: "plugin.json", components: { skills: [], mcpServers: {}, prompts: [], agents: [], routines: [], hooks: [] } } }) });
    await expect(previewOf(folder)).rejects.toMatchObject({ code: "SOURCE_INDEX_INVALID", message: expect.stringContaining("/name") });
  });
});

withSourceHostResources();

it.runIf(windows)("enumerates a pinned Windows directory and refuses a junction to the same directory", async () => {
  const path = join(scratch, "ordinary");
  const junction = join(scratch, "junction");
  writeFolderFiles(path, { "notes.txt": "notes" });
  linkDirectory(junction, path);
  const fs = createNodeFolderFs({ platform: "win32", proveWindowsKind: true, queryDosDevice: async () => null });
  const expected = await fs.lstat(path);
  await expect(fs.readdir(path, expected)).resolves.toEqual(["notes.txt"]);
  await expect(fs.readdir(junction, expected)).rejects.toThrow();

  const original = join(path, "notes.txt");
  const selected = await fs.lstat(original);
  const { readPinnedFile } = fs;
  if (!readPinnedFile) throw new Error("Windows file capture requires the pinned reader");
  await expect(readPinnedFile(original, selected, 10)).resolves.toEqual(Buffer.from("notes"));
  await expect(readPinnedFile(original, { ...selected, ino: selected.ino + 1n }, 10)).rejects.toMatchObject({ code: "capture-stale-object" });
  await expect(readPinnedFile(join(junction, "notes.txt"), selected, 10)).rejects.toMatchObject({ code: "capture-stale-object" });
});

it.skipIf(windows)("captures contained descriptor, manifest and payload directory aliases as regular files", async () => {
  const folder = join(scratch, "package");
  const manifest = JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
    name: "bundle", version: "1.0.0", description: "A bundle" });
  const packageDescriptor = JSON.stringify({ schemaVersion: 2, kind: "agent-plugin", name: "bundle", version: "1.0.0",
    minAppVersion: "0.12.0", payload: { manifest: "plugin.json", components: {
      skills: [], agents: [], prompts: [], mcpServers: {}, routineTemplates: [], hooks: [],
    } } });
  writeFolderFiles(folder, { "server/manifest.json": manifest, "server/descriptor.json": packageDescriptor, "server/docs/readme.md": "notes" });
  symlinkSync("server/manifest.json", join(folder, "plugin.json"));
  symlinkSync("server/descriptor.json", join(folder, "ave-package.json"));
  linksMade.push(join(folder, "plugin.json"), join(folder, "ave-package.json"));
  symlinkSync("docs", join(folder, "server", "alias"), "dir");
  linksMade.push(join(folder, "server", "alias"));
  const root = join(scratch, "state");
  mkdirSync(root);
  const { service, content } = await folderService({ root, folders: recorded() });
  try {
    const preview = await service.previewSource({ input: folder, auth: "none" });
    if (preview.type !== "package") throw new Error("Expected package preview");
    const added = await service.addSource({ previewId: preview.previewId });
    const plan = await service.planInstall({ sourceId: added.id, kind: "agent-plugin", name: "bundle" });
    await service.executeInstall(plan.planId);
    expect(content[0]?.files.map(({ path }) => path)).toEqual([
      "plugin.json", "server/alias/readme.md", "server/descriptor.json", "server/docs/readme.md", "server/manifest.json",
    ]);
  } finally {
    await service.close();
  }
});
