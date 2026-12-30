import { link, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi, type MockInstance } from "vitest";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import * as native from "../../main/windows-folder-capture.js";
import * as pathKind from "../../main/windows-paths/path-kind-launcher.js";
import { FakeVolume } from "../../marketplace/__tests__/fixtures/folder-fs.js";
import * as adapter from "../../marketplace/sources/folder-fs.js";
import { AGENT_PLUGINS_SCHEMA_URL, AVE_EXTENSION_NAMESPACE } from "../../plugins/public-contract.js";
import { StudioCaptureError } from "../../shared/plugin-studio.js";
import { importStudioPackage } from "../import.js";
import { readLocalAgentPlugin, studioExportFiles } from "../package.js";

const ROOT = "C:\\selected";
const PAYLOAD = `${ROOT}\\README.md`;
const MANIFEST = JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "folder-fixture", version: "1.0.0", description: "Notes" });
const windows = it.runIf(process.platform === "win32");
withSourceHostResources();

const folderCaptures = [
  ["preview", readLocalAgentPlugin],
  ["draft import", importStudioPackage],
] as const;

async function withVolume(run: (volume: FakeVolume, hold: MockInstance<typeof native.holdWindowsFolderSelection>) => Promise<void>, noId = false, caseSensitive = false, root = ROOT) {
  const volume = new FakeVolume("win32", { caseSensitive, drives: {
    "C:": "\\Device\\HarddiskVolume1", "X:": "\\??\\Y:\\mapped", "Y:": "\\Device\\Mup\\host\\share",
  } });
  volume.file(`${root}\\plugin.json`, MANIFEST).file(`${root}\\README.md`, "payload");
  const query = vi.spyOn(pathKind, "queryDosDevice").mockImplementation(volume.queryDosDevice.bind(volume));
  const stat = async (path: string) => {
    const info = await volume.lstat(path);
    return { ...info, ino: noId ? 0n : info.ino, mtimeNs: 1n, ctimeNs: info.ctimeNs ?? 1n, nlink: info.nlink ?? 1n };
  };
  const hold = vi.spyOn(native, "holdWindowsFolderSelection").mockImplementation(async path => {
    if (noId) throw new StudioCaptureError("capture-volume-evidence", "Native folder admission returned exit 7");
    const info = await stat(path);
    return {
      stat: { ...info, kind: "directory", executable: false },
      name: "selected", readFile: async () => Buffer.alloc(0), finish: async () => {}, close: async () => {},
    };
  });
  const factory = vi.spyOn(adapter, "createNodeFolderFs").mockImplementation(options => ({
    proveWindowsVolume: options.proveWindowsKind,
    lstat: stat,
    readdir: volume.readdir.bind(volume),
    async readdirKinds(path: string) {
      return volume.entryKinds(path);
    },
    async readlink(path) {
      if (options.proveWindowsKind) {
        const { MarketplaceError } = await import("../../marketplace/errors.js");
        throw new MarketplaceError("CONTENT_RULE_VIOLATION", "Link refused", { detail: { reason: "unproved-link", path } });
      }
      return volume.readlink(path);
    },
    open: volume.open.bind(volume),
    fstat: async handle => {
      const info = await volume.fstat(handle);
      return { mtimeNs: 1n, ctimeNs: 1n, nlink: 1n, ...info, ino: noId ? 0n : info.ino };
    },
    read: volume.read.bind(volume),
    close: volume.close.bind(volume),
    queryDosDevice: options.queryDosDevice,
  }));
  try {
    await run(volume, hold);
  } finally {
    factory.mockRestore();
    hold.mockRestore();
    query.mockRestore();
  }
}

windows.each(folderCaptures)("follows contained links in filesystem order and reads aliases once in %s", async (_name, capture) => {
  await withVolume(async volume => {
    volume.dir(`${ROOT}\\server\\deep\\child`)
      .file(`${ROOT}\\server\\deep\\note.txt`, "resolved")
      .link(`${ROOT}\\server\\hop`, "deep\\child")
      .link(`${ROOT}\\server\\alias.txt`, "hop\\..\\note.txt");
    const result = await capture(ROOT);
    expect(result.files.find(({ path }) => path === "server/alias.txt")?.data.toString()).toBe("resolved");
    expect(volume.paths("read").filter(path => path.endsWith("\\note.txt"))).toHaveLength(1);
  });
});

windows("omits escape and unreadable link targets without probing outside the package", async () => {
  await withVolume(async volume => {
    const target = `${ROOT}\\server\\target.txt`;
    volume.link(`${ROOT}\\server\\escape.txt`, "..\\..\\outside.txt")
      .link(`${ROOT}\\server\\blocked.txt`, "target.txt")
      .file(target, "readable directly");
    volume.hook = ({ op, path }) => {
      if (op === "open" && path === target) {
        throw Object.assign(new Error("Denied link target"), { code: "EACCES" });
      }
    };
    volume.link(`${ROOT}\\skills`, "..\\outside-skills");
    const result = await readLocalAgentPlugin(ROOT);
    expect(result.evidence.omissions).toEqual(expect.arrayContaining([
      { path: "server/escape.txt", kind: "link", reason: "link-outside-folder" },
      { path: "skills", kind: "link", reason: "link-outside-folder" },
      { path: "server/blocked.txt", kind: "link", reason: "permission" },
      { path: "server/target.txt", kind: "unreadable", reason: "permission" },
    ]));
    expect(result.files.some(({ path }) => path === "README.md")).toBe(true);
    expect(volume.paths().some(path => /^C:\\outside/u.test(path))).toBe(false);
  });
});

windows.each(folderCaptures)("projects refused component paths in %s", async (_name, capture) => {
  await withVolume(async volume => {
    const manifest = Buffer.from(JSON.stringify({
      ...JSON.parse(MANIFEST),
      extensions: { [AVE_EXTENSION_NAMESPACE]: {
        mcpAuth: { deniedCommand: { auth: "api-key", apiKeyEnv: "EXAMPLE_API_KEY" } },
      } },
    }));
    const mcp = Buffer.from(JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        deniedCommand: { type: "stdio", command: "./server/denied.cmd" },
        deniedCwd: { type: "stdio", command: "./server/surviving.cmd", cwd: `\${PLUGIN_ROOT}/server/denied-cwd` },
        surviving: { type: "stdio", command: "./server/surviving.cmd" },
      },
    }));
    const skill = (name: string) => Buffer.from(`---\nname: ${name}\ndescription: Notes\n---\nBody\n`);
    for (const { path, data } of studioExportFiles([
      { path: "plugin.json", data: manifest }, { path: "mcp.json", data: mcp },
      { path: "server/denied.cmd", data: Buffer.from("fixture") },
      { path: "server/surviving.cmd", data: Buffer.from("fixture") },
      { path: "skills/denied/SKILL.md", data: skill("denied") },
      { path: "skills/surviving/SKILL.md", data: skill("surviving") },
    ], false, [])) volume.file(`${ROOT}\\${path.replaceAll("/", "\\")}`, data);
    volume.link(`${ROOT}\\server\\denied.cmd`, "C:\\outside\\command.cmd")
      .link(`${ROOT}\\server\\denied-cwd`, "C:\\outside\\cwd")
      .link(`${ROOT}\\skills\\denied\\SKILL.md`, "C:\\outside\\SKILL.md")
      .file(`${ROOT}\\skills\\denied\\references\\notes.md`, "skip with the skill");
    const result = await capture(ROOT);
    const paths = result.files.map(file => file.path);
    expect(paths).toContain("skills/surviving/SKILL.md");
    expect(paths.some(path => path.startsWith("skills/denied/"))).toBe(false);
    const capturedMcp = result.files.find(file => file.path === "mcp.json")?.data.toString();
    expect(capturedMcp && Object.keys(JSON.parse(capturedMcp).mcpServers)).toEqual(["surviving"]);
    expect(result.files.find(file => file.path === "plugin.json")?.data.toString()).not.toContain("mcpAuth");
    volume.link(`${ROOT}\\mcp.json`, "C:\\outside\\mcp.json");
    const withoutMcp = await capture(ROOT);
    if ("descriptor" in withoutMcp) expect(withoutMcp.descriptor.payload.components).toMatchObject({ mcpServers: {} });
    expect(withoutMcp.files.some(file => file.path === "mcp.json")).toBe(false);

    volume.link(`${ROOT}\\plugin.json`, "C:\\outside\\plugin.json")
      .file(`${ROOT}\\.claude-plugin\\plugin.json`, JSON.stringify({ name: "legacy" }));
    await expect(capture(ROOT)).rejects.toMatchObject({ detail: { reason: "link-outside-folder" } });
    expect(volume.paths().some(path => path.startsWith("C:\\outside"))).toBe(false);
  });
});

windows.each(folderCaptures)("classifies network link text before probing any target in %s", async (_name, capture) => {
  await withVolume(async volume => {
    for (const [name, target] of Object.entries({
      forward: "//host/share/payload", unc: "\\\\host\\share\\payload", mapped: "Y:\\payload", chained: "X:\\payload",
    })) volume.link(`${ROOT}\\server\\${name}`, target);
    // An opaque reparse entry can look like a directory if the OS follows it during lstat.
    const originalStat = volume.lstat.bind(volume);
    const forward = `${ROOT}\\server\\forward`;
    const probe = vi.spyOn(volume, "lstat").mockImplementation(path =>
      path === forward ? Promise.resolve({ kind: "directory", dev: 7n, ino: 1n, size: 0, executable: false }) : originalStat(path));
    const result = await capture(ROOT);
    const omissions = "evidence" in result
      ? result.evidence.omissions.map(({ path, reason }) => ({ path, reason }))
      : result.diagnostics.filter(({ group }) => group === "lost").map(({ path, message }) => ({ path, reason: message }));
    expect(omissions).toEqual(["chained", "forward", "mapped", "unc"].map(name => ({
      path: `server/${name}`, reason: "link-to-network",
    })));
    expect(volume.paths("queryDosDevice")).toEqual(expect.arrayContaining(["X:", "Y:"]));
    expect(volume.calls.filter(({ op, path }) => op !== "queryDosDevice" && !path.startsWith("C:\\"))).toEqual([]);
    expect(probe).not.toHaveBeenCalledWith(forward);
  });
});

windows.each(folderCaptures)("captures a volume without a usable file identity through the ordinary adapter in %s", async (_name, capture) => {
  await withVolume(async (volume, hold) => {
    const result = await capture(ROOT);
    expect(result.files.find(({ path }) => path === "README.md")?.data.toString()).toBe("payload");
    expect(volume.paths("read").filter(path => path === PAYLOAD)).toHaveLength(1);
    expect(hold).not.toHaveBeenCalled();
  }, true);
});

windows.each(folderCaptures)("captures a .zip-named directory without a usable file identity in %s", async (_name, capture) => {
  const root = "C:\\package.zip";
  await withVolume(async (volume, hold) => {
    const stat = vi.spyOn(native, "statWindowsFolderEntry").mockImplementation(async path => {
      expect(path).toMatch(/^C:\\package\.zip\\\.ave-selection-/u);
      await volume.lstat(path);
      throw new Error("Probe should reference an absent child");
    });
    try {
      const result = await capture(root);
      expect(result.files.find(({ path }) => path === "README.md")?.data.toString()).toBe("payload");
      expect(volume.paths("read").filter(path => path === `${root}\\README.md`)).toHaveLength(1);
      expect(hold).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
    }
  }, true, false, root);
});

windows.each(folderCaptures)("captures a readable .zip-named directory after native admission denial in %s", async (_name, capture) => {
  const root = "C:\\package.zip";
  await withVolume(async (volume, hold) => {
    volume.file(`${ROOT}\\plugin.json`, MANIFEST).file(PAYLOAD, "payload");
    const control = await capture(ROOT);
    expect(control.files.find(({ path }) => path === "README.md")?.data).toEqual(Buffer.from("payload"));
    expect(volume.paths("read").filter(path => path === PAYLOAD)).toHaveLength(1);

    const denied = Object.assign(new Error("Native directory admission denied"), { code: "EACCES" });
    const stat = vi.spyOn(native, "statWindowsFolderEntry").mockRejectedValue(denied);
    hold.mockRejectedValue(denied);
    try {
      const result = await capture(root);
      expect(result.files).toEqual(control.files);
      expect(volume.paths("read").filter(path => path === `${root}\\README.md`)).toHaveLength(1);
      expect(stat).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^C:\\package\.zip\\\.ave-selection-/u), expect.any(Array));
    } finally {
      stat.mockRestore();
    }
  }, false, false, root);
});

windows.each(folderCaptures)("keeps the native error for a regular ZIP after held admission denial in %s", async (_name, capture) => {
  const path = "C:\\package.zip";
  await withVolume(async (volume, hold) => {
    volume.file(path, "archive");
    const denied = Object.assign(new Error("Native ZIP admission denied"), { code: "EACCES" });
    const stat = vi.spyOn(native, "statWindowsFolderEntry").mockRejectedValue(new Error("Child probe failed"));
    hold.mockRejectedValue(denied);
    try {
      await expect(capture(path)).rejects.toBe(denied);
      expect(volume.paths("read")).toEqual([]);
    } finally {
      stat.mockRestore();
    }
  });
});

const mutationCases = ["size", "mtime", "identity", "ctime"].flatMap(field =>
  folderCaptures.map(([entry, capture]) => ({ field, entry, capture })));

windows.each(mutationCases)("discards $entry after a $field change during the read", async ({ field, capture }) => {
  await withVolume(async volume => {
    let read = false;
    let checkedAfterRead = false;
    const realFstat = volume.fstat.bind(volume);
    const fstat = vi.spyOn(volume, "fstat").mockImplementation(async handle => {
      const info = await realFstat(handle);
      if (!read || handle.path !== PAYLOAD) return info;
      checkedAfterRead = true;
      if (field === "size") return { ...info, size: info.size + 1 };
      if (field === "identity") return { ...info, ino: info.ino + 1n };
      if (field === "ctime") return { ...info, ctimeNs: 2n };
      return { ...info, mtimeNs: 2n };
    });
    volume.calls.length = 0;
    volume.hook = ({ op, path }) => { if (op === "read" && path === PAYLOAD) read = true; };
    try {
      await expect(capture(ROOT)).rejects.toMatchObject({ code: "capture-stale-object" });
      expect(read).toBe(true);
      expect(checkedAfterRead).toBe(true);
      expect(volume.paths("close")).toContain(PAYLOAD);
    } finally {
      fstat.mockRestore();
    }
  });
});

windows.each(folderCaptures)("refuses an NTFS hard link before reading its payload in %s", async (_name, capture) => {
  const root = await mkdtemp(join(tmpdir(), "ave-studio-hard-link-"));
  const selected = join(root, "selected");
  const payload = join(selected, "README.md");
  const reads: string[] = [];
  const namedLinkCounts: Array<bigint | undefined> = [];
  const create = adapter.createNodeFolderFs;
  const factory = vi.spyOn(adapter, "createNodeFolderFs").mockImplementation(options => {
    const fs = create(options);
    return {
      ...fs,
      lstat: async path => {
        const stat = await fs.lstat(path);
        if (path === payload && !options.proveWindowsKind) namedLinkCounts.push(stat.nlink);
        return stat;
      },
      read: (handle, maxBytes) => {
        reads.push(handle.path);
        return fs.read(handle, maxBytes);
      },
    };
  });
  try {
    await mkdir(selected);
    await writeFile(join(selected, "plugin.json"), MANIFEST);
    const outside = join(root, "notes.md");
    await writeFile(outside, "fixture notes");
    await link(outside, payload);
    const settled = await Promise.allSettled([capture(selected)]);
    expect(reads).not.toContain(payload);
    expect(settled[0]).toMatchObject({ status: "rejected", reason: { code: "capture-stale-object" } });
    expect(namedLinkCounts).toContain(2n);
  } finally {
    factory.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});

windows.each(folderCaptures)("refuses a file that gains a second link after the first stat in %s", async (_name, capture) => {
  await withVolume(async volume => {
    const stat = volume.lstat.bind(volume);
    let samples = 0;
    const probe = vi.spyOn(volume, "lstat").mockImplementation(async path => {
      const info = await stat(path);
      if (path !== PAYLOAD) return info;
      samples += 1;
      return { ...info, nlink: samples === 1 ? 1n : 2n };
    });
    try {
      const settled = await Promise.allSettled([capture(ROOT)]);
      expect(samples).toBeGreaterThan(1);
      expect(volume.paths("read")).not.toContain(PAYLOAD);
      expect(settled[0]).toMatchObject({ status: "rejected", reason: { code: "capture-stale-object" } });
    } finally {
      probe.mockRestore();
    }
  });
});

windows.each(folderCaptures)("omits refused MCP references outside the draft walk in %s", async (_name, capture) => {
  await withVolume(async volume => {
    const auth = { auth: "api-key", apiKeyEnv: "EXAMPLE_API_KEY" };
    volume.file(`${ROOT}\\plugin.json`, JSON.stringify({
      ...JSON.parse(MANIFEST),
      extensions: { [AVE_EXTENSION_NAMESPACE]: { mcpAuth: { deniedCommand: auth, deniedCwd: auth, healthy: auth } } },
    })).file(`${ROOT}\\mcp.json`, JSON.stringify({
      $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
      mcpServers: {
        deniedCommand: { type: "stdio", command: "./bin/denied.cmd" },
        deniedCwd: { type: "stdio", command: "./server/healthy.cmd", cwd: `\${PLUGIN_ROOT}/data/denied` },
        healthy: { type: "stdio", command: "./server/healthy.cmd" },
      },
    })).file(`${ROOT}\\server\\healthy.cmd`, "fixture")
      .link(`${ROOT}\\bin\\denied.cmd`, "C:\\outside\\denied.cmd")
      .dir(`${ROOT}\\data\\denied`)
      .fail(`${ROOT}\\data`, "EACCES");
    const result = await capture(ROOT);
    const mcp = JSON.parse(result.files.find(file => file.path === "mcp.json")?.data.toString() ?? "{}");
    const manifest = JSON.parse(result.files.find(file => file.path === "plugin.json")?.data.toString() ?? "{}");
    expect(Object.keys(mcp.mcpServers)).toEqual(["healthy"]);
    expect(manifest.extensions[AVE_EXTENSION_NAMESPACE].mcpAuth).toEqual({ healthy: auth });
    expect(volume.paths().some(path => path.startsWith("C:\\outside"))).toBe(false);
    expect(volume.paths("lstat")).toContain(`${ROOT}\\data`);
  });
});

const caseCases = [
  { sample: "case-sensitive missing target", caseSensitive: true, noId: false, target: "NOTE.txt", follows: false },
  { sample: "case-insensitive Windows alias", caseSensitive: false, noId: false, target: "NOTE.txt", follows: true },
  { sample: "case-insensitive alias without identity", caseSensitive: false, noId: true, target: "NOTE.txt", follows: false },
  { sample: "exact target without identity", caseSensitive: false, noId: true, target: "note.txt", follows: true },
].flatMap(sample => folderCaptures.map(([entry, capture]) => ({ ...sample, entry, capture })));

windows.each(caseCases)("checks $sample in $entry", async ({ capture, caseSensitive, noId, target, follows }) => {
  await withVolume(async volume => {
    const note = `${ROOT}\\server\\note.txt`;
    volume.file(note, "fixture notes").link(`${ROOT}\\server\\alias.txt`, target);
    const result = await capture(ROOT);
    const alias = result.files.find(file => file.path === "server/alias.txt");
    expect(alias?.data.toString()).toBe(follows ? "fixture notes" : undefined);
    if (target !== "note.txt" && !noId) expect(volume.paths("lstat")).toContain(`${ROOT}\\server\\${target}`);
    expect(volume.paths("read").filter(path => path === note)).toHaveLength(1);
  }, noId, caseSensitive);
});

const absoluteRootCases = [
  { label: "case-insensitive", targetRoot: "C:\\SELECTED", follows: true, noId: false, caseSensitive: false },
  { label: "case-sensitive", targetRoot: "C:\\SELECTED", follows: false, noId: false, caseSensitive: true },
  { label: "zero-ID", targetRoot: "C:\\SELECTED", follows: false, noId: true, caseSensitive: false },
  { label: "unrelated", targetRoot: "C:\\unrelated", follows: false, noId: false, caseSensitive: false },
].flatMap(fixture => folderCaptures.map(([entry, capture]) => ({ ...fixture, entry, capture })));

windows.each(absoluteRootCases)("checks a $label root prefix on an absolute junction in $entry", async ({
  targetRoot, follows, noId, caseSensitive, capture,
}) => {
  await withVolume(async volume => {
    volume.file(`${ROOT}\\server\\notes\\inside.txt`, "contained notes")
      .file("C:\\unrelated\\server\\notes\\inside.txt", "outside notes")
      .link(`${ROOT}\\server\\alias`, `${targetRoot}\\server\\notes`);
    const result = await capture(ROOT);
    const alias = result.files.find(file => file.path === "server/alias/inside.txt");
    expect(alias?.data.toString()).toBe(follows ? "contained notes" : undefined);
    if (!caseSensitive) expect(volume.paths("lstat").includes(targetRoot)).toBe(follows);
    expect(volume.paths().some(path => path.startsWith(`${targetRoot}\\`))).toBe(false);
  }, noId, caseSensitive);
});

windows("omits a refused legacy MCP declaration and keeps an independent one", async () => {
  await withVolume(async volume => {
    volume.remove(`${ROOT}\\plugin.json`)
      .file(`${ROOT}\\.claude-plugin\\plugin.json`, JSON.stringify({
        name: "legacy-mcp", mcpServers: ["./config/denied.json", "config/healthy.json"],
      }))
      .link(`${ROOT}\\config\\denied.json`, "C:\\outside\\mcp.json")
      .file(`${ROOT}\\config\\healthy.json`, JSON.stringify({ mcpServers: { healthy: { command: "allowed" } } }));
    const result = await importStudioPackage(ROOT);
    const output = JSON.parse(result.files.find(file => file.path === "mcp.json")?.data.toString() ?? "{}");
    expect(Object.keys(output.mcpServers)).toEqual(["healthy"]);
    expect(result.diagnostics).toContainEqual({ group: "lost", path: "config/denied.json", message: "link-outside-folder" });
    expect(volume.paths("readlink")).toContain(`${ROOT}\\config\\denied.json`);
    expect(volume.paths("read")).toContain(`${ROOT}\\config\\healthy.json`);
    expect(volume.paths().some(path => path.startsWith("C:\\outside"))).toBe(false);
  });
});

windows("still rejects a genuinely missing legacy MCP declaration", async () => {
  await withVolume(async volume => {
    volume.remove(`${ROOT}\\plugin.json`).file(`${ROOT}\\.claude-plugin\\plugin.json`, JSON.stringify({
      name: "legacy-mcp", mcpServers: "config/missing.json",
    }));
    await expect(importStudioPackage(ROOT)).rejects.toThrow("mcpServers declared file is missing: config/missing.json");
  });
});
