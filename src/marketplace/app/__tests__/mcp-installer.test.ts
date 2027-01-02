/** Verifies server ownership, atomic replacement, data retention and rollback. */
import AdmZip from "adm-zip";
import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { McpServerConfig } from "../../../mcp/types.js";
import { PluginArtifactStore } from "../../../plugins/plugin-artifact-store.js";
import type { ResolvedMcpServer } from "../../resolve/mcp.js";
import { assertInstalledMcpFilesIntact, installedMcpFolders, McpInstaller, mcpInstallOrigins } from "../mcp-installer.js";
import { setAppRelaunchRequested } from "../../../main/app-relaunch-state.js";
import { AveHomeConfigurationRefusedWriteError, WindowsAveHomeDaclRefusedError } from "../../../shared/ave-home.js";
import { hasMarketplaceInstallInFlight } from "../install-lifecycle.js";

const SNAPSHOT = "a".repeat(40);

const recordWrites = vi.hoisted(() => ({ fail: false }));
vi.mock("../../../main/storage/feature-namespace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../main/storage/feature-namespace.js")>();
  return {
    ...actual,
    writeAuthorityFileAtomicAtPath: async (...args: Parameters<typeof actual.writeAuthorityFileAtomicAtPath>) => {
      if (recordWrites.fail) throw new Error("disk full");
      return actual.writeAuthorityFileAtomicAtPath(...args);
    },
  };
});

class FakeManager {
  constructor(private readonly configPath: string) {}
  getConfigPath() { return this.configPath; }

  configs = new Map<string, McpServerConfig>();
  failNextAdd = false;
  disconnectedNextAdd: string | null = null;
  blocked = new Set<string>();
  validateConfig(config: McpServerConfig) {
    return this.blocked.has(config.id) ? { valid: false as const, reason: `Unapproved server: '${config.id}'`, layer: 1 } : { valid: true as const };
  }
  policyFileRefuses() { return true; }
  serverLimitReached() { return null; }
  async reviewInstall() { return { isolation: "off" as const, approves: true, needsReview: false, inUse: false }; }
  async matchesInstallRecord() { return true; }
  async getConfigs() {
    return [...this.configs.values()];
  }
  async addConfig(config: McpServerConfig, transaction?: { replaceExisting?: boolean; afterSave?: () => Promise<void> }) {
    if (this.failNextAdd) {
      this.failNextAdd = false;
      throw new Error("connect refused");
    }
    if (this.configs.has(config.id) && !transaction?.replaceExisting) throw new Error(`${config.id} exists`);
    await transaction?.afterSave?.();
    this.configs.set(config.id, config);
    const warning = this.disconnectedNextAdd;
    this.disconnectedNextAdd = null;
    return warning ? { connected: false, warning } : { connected: true };
  }
  readonly ended: boolean[] = [];
  async removeConfig(id: string, _recorded?: unknown, options?: { ended?: boolean }): Promise<boolean | undefined> {
    this.ended.push(options?.ended === true);
    const isolation = this.configs.get(id)?.sandboxEnabled;
    this.configs.delete(id);
    return isolation;
  }
}

function serverZip(script: string): Buffer {
  const zip = new AdmZip();
  zip.addFile("server/run.sh", Buffer.from(script), "", 0o755);
  zip.addFile("server/README.md", Buffer.from("docs"), "", 0o644);
  return zip.toBuffer();
}

function resolved(version: string, options: { files?: Buffer; sourceId?: string } = {}): ResolvedMcpServer {
  return {
    plan: {
      sourceId: options.sourceId ?? "acme",
      sourceOrigin: "custom",
      snapshotCommit: SNAPSHOT,
      versionCommit: "b".repeat(40),
      packagePath: "mcp/notes",
      kind: "mcp",
      name: "notes",
      version,
      minAppVersion: "0.0.0",
    },
    from: "descriptor",
    runtime: options.files
      ? { transport: "stdio", command: "$PLUGIN_DIR/server/run.sh", args: ["--data", "$DATA_DIR"] }
      : { transport: "stdio", command: "npx", args: ["-y", `notes-mcp@${version}`] },
    packageFiles: options.files ? { zipBuffer: options.files, digest: "c".repeat(64) } : null,
  };
}

describe("McpInstaller", () => {
  let home: string;
  let manager: FakeManager;
  let installer: McpInstaller;
  const recordsPath = () => join(home, "packages", "mcp-installs.json");

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), "ave-mcp-installer-"));
    manager = new FakeManager(join(home, "mcp-servers.json"));
    const files = new PluginArtifactStore({
      installRoot: join(home, "mcp"),
      cacheRoot: join(home, "mcp", ".cache"),
    });
    installer = new McpInstaller({
      recordsPath: recordsPath(),
      dataRoot: join(home, "mcp-data"),
      files,
      manager,
      nodePath: "/usr/bin/node",
      now: () => new Date("2026-09-24T00:00:00.000Z"),
    });
  });

  afterEach(async () => {
    setAppRelaunchRequested(false);
    await rm(home, { recursive: true, force: true });
  });

  it("requires the manager's configuration selector before an install can run", () => {
    const files = new PluginArtifactStore({ installRoot: join(home, "mcp"), cacheRoot: join(home, "mcp", ".cache") });
    const incomplete = { getConfigs: manager.getConfigs.bind(manager), addConfig: manager.addConfig.bind(manager),
      removeConfig: manager.removeConfig.bind(manager), validateConfig: manager.validateConfig.bind(manager) };
    expect(() => new McpInstaller({
      recordsPath: recordsPath(), dataRoot: join(home, "mcp-data"), files,
      manager: incomplete as never, nodePath: process.execPath,
    })).toThrow();
    expect(existsSync(recordsPath())).toBe(false);
    expect(manager.configs.size).toBe(0);
  });

  it("classifies every installer member and refuses every record mutator during relaunch", async () => {
    await installer.install(resolved("1.0.0"), { switchSource: false });
    const before = await readFile(recordsPath(), "utf8");
    const configs = [...manager.configs.values()];
    const mutators = {
      install: () => installer.install(resolved("2.0.0"), { switchSource: false }),
      installUnbound: () => installer.installUnbound("weather", { transport: "http", url: "https://weather.example/mcp" }),
      uninstall: () => installer.uninstall("notes", { removeData: true }),
    };
    const reads = ["baseline", "admit", "review", "list"];
    const internal = ["serial", "runtimeOf", "dataDir", "configFor", "admitConfig", "write", "owned", "swapConfig", "apply", "register"];
    expect(Object.getOwnPropertyNames(McpInstaller.prototype).filter((name) => name !== "constructor").sort())
      .toEqual([...reads, ...internal, ...Object.keys(mutators)].sort());
    setAppRelaunchRequested(true);
    for (const mutate of Object.values(mutators)) {
      await expect(mutate()).rejects.toMatchObject({ code: "relaunch-in-progress" });
      expect(await readFile(recordsPath(), "utf8")).toBe(before);
      expect([...manager.configs.values()]).toEqual(configs);
    }
  });

  it("launches installed package files only while they match the tree their install record holds", async () => {
    await installer.install(resolved("1.0.0", { files: serverZip("#!/bin/sh\necho v1\n") }), { switchSource: false });
    const record = JSON.parse(await readFile(recordsPath(), "utf8")).servers[0];
    expect(record.origin.filesTree).toMatch(/^[0-9a-f]{64}$/);
    await expect(assertInstalledMcpFilesIntact(home, "notes")).resolves.toBeUndefined();
    // The host's own sandbox folder beside the files is allowed.
    await mkdir(join(home, "mcp", "notes", "sandbox"), { recursive: true });
    await expect(assertInstalledMcpFilesIntact(home, "notes")).resolves.toBeUndefined();
    const script = join(home, "mcp", "notes", "server", "run.sh");
    await writeFile(script, "#!/bin/sh\necho planted\n");
    await expect(assertInstalledMcpFilesIntact(home, "notes")).rejects.toThrow(/changed after install/);
    await writeFile(script, "#!/bin/sh\necho v1\n");
    await writeFile(join(home, "mcp", "notes", "server", "extra.js"), "planted");
    await expect(assertInstalledMcpFilesIntact(home, "notes")).rejects.toThrow(/changed after install/);
    await rm(join(home, "mcp", "notes", "server", "extra.js"));
    await mkdir(join(home, "mcp", "notes", "node_modules"));
    await expect(assertInstalledMcpFilesIntact(home, "notes")).rejects.toThrow(/unexpected node_modules/);
    await rm(join(home, "mcp", "notes", "node_modules"), { recursive: true });
    await expect(assertInstalledMcpFilesIntact(home, "notes")).resolves.toBeUndefined();
  });

  it("updates package files without refusing the connection made before the new record is written", async () => {
    await installer.install(resolved("1.0.0", { files: serverZip("#!/bin/sh\necho v1\n") }), { switchSource: false });
    // The manager checks the files while it connects, inside addConfig, as McpManager.connectServer does.
    const checked: string[] = [];
    const add = manager.addConfig.bind(manager);
    vi.spyOn(manager, "addConfig").mockImplementation(async (config, transaction) => {
      await assertInstalledMcpFilesIntact(home, config.id);
      checked.push(config.id);
      return add(config, transaction);
    });
    await installer.install(resolved("2.0.0", { files: serverZip("#!/bin/sh\necho v2\n") }), { switchSource: false });
    expect(checked).toEqual(["notes"]);
    await expect(assertInstalledMcpFilesIntact(home, "notes")).resolves.toBeUndefined();
  });

  it("refuses a record with package files but no tree, and ignores servers it did not install", async () => {
    await installer.install(resolved("1.0.0", { files: serverZip("#!/bin/sh\necho v1\n") }), { switchSource: false });
    const file = JSON.parse(await readFile(recordsPath(), "utf8"));
    delete file.servers[0].origin.filesTree;
    await writeFile(recordsPath(), JSON.stringify(file));
    await expect(assertInstalledMcpFilesIntact(home, "notes")).rejects.toThrow(/no file digest/);
    await expect(assertInstalledMcpFilesIntact(home, "weather")).resolves.toBeUndefined();
  });

  it("names the damaged record file and the fix when the install records do not parse", async () => {
    await installer.install(resolved("1.0.0", { files: serverZip("#!/bin/sh\necho v1\n") }), { switchSource: false });
    await writeFile(recordsPath(), "{not json");
    const refusal = assertInstalledMcpFilesIntact(home, "notes");
    await expect(refusal).rejects.toThrow(`MCP server notes was not started: the MCP install record file ${recordsPath()} is damaged`);
    await expect(refusal).rejects.toThrow("Restore that file from a backup, or delete it and reinstall your marketplace MCP servers, then restart Ave");
  });

  it("counts direct server admission before its queue yields and through connection setup", async () => {
    let release!: () => void;
    let entered!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    vi.spyOn(manager, "addConfig").mockImplementationOnce(async (_config, transaction) => {
      await transaction?.afterSave?.(); entered(); await held; return { connected: true };
    });
    const pending = installer.install(resolved("1.0.0"), { switchSource: false });
    try {
      expect(hasMarketplaceInstallInFlight()).toBe(true);
      await started;
      expect(hasMarketplaceInstallInFlight()).toBe(true);
    } finally {
      release();
      await pending;
    }
    expect(hasMarketplaceInstallInFlight()).toBe(false);
  });

  it("installs package files with their execute bit, fills the tokens, and records the origin", async () => {
    await expect(installer.install(resolved("1.0.0", { files: serverZip("#!/bin/sh\necho v1\n") }), { switchSource: false })).resolves.toEqual({ action: { action: "install" }, connectionWarning: null });
    const script = join(home, "mcp", "notes", "server", "run.sh");
    expect(await readFile(script, "utf8")).toContain("v1");
    if (process.platform !== "win32") {
      expect((await stat(script)).mode & 0o111).not.toBe(0);
      expect((await stat(join(home, "mcp", "notes", "server", "README.md"))).mode & 0o111).toBe(0);
    }
    // `$PLUGIN_DIR` is replaced in the author's text, so the rest of the path keeps its `/`.
    expect(manager.configs.get("notes")).toMatchObject({ command: `${join(home, "mcp", "notes")}/server/run.sh`, args: ["--data", join(home, "mcp-data", "notes")] });
    expect((await stat(join(home, "mcp-data", "notes"))).isDirectory()).toBe(true);
    expect(await installer.list()).toEqual([{ kind: "mcp", name: "notes", version: "1.0.0", sourceId: "acme", originCommit: SNAPSHOT }]);
    expect(await mcpInstallOrigins(recordsPath())()).toEqual([{ kind: "mcp", name: "notes", sourceId: "acme", commit: SNAPSHOT }]);
  });

  it.each([["with its own files", { files: serverZip("#!/bin/sh\n") }], ["started by npx", {}]])(
    "names the folders of an installed package %s, and of no other server", async (_kind, options) => {
      await installer.install(resolved("1.0.0", options), { switchSource: false });
      const config = manager.configs.get("notes");
      if (!config) throw new Error("not installed");
      const data = join(home, "mcp-data", "notes");
      // Windows hands on the program folder with the verified package.
      const program = "files" in options && process.platform !== "win32" ? { program: join(home, "mcp", "notes") } : {};
      await expect(installedMcpFolders(home, config)).resolves.toEqual({ data, ...program });
      // Added by hand: under another name, then under the package's name while its record is still there, then after its removal.
      await expect(installedMcpFolders(home, { ...config, id: "mine" })).resolves.toBeUndefined();
      await expect(installedMcpFolders(home, { id: "notes", transport: "stdio", command: "node", args: ["mine.js"] })).resolves.toBeUndefined();
      await installer.uninstall("notes", { removeData: false });
      expect(existsSync(data)).toBe(true);
      await expect(installedMcpFolders(home, config)).resolves.toBeUndefined();
    });

  it("leaves a server whose id no package can have alone when the install records do not parse", async () => {
    await installer.install(resolved("1.0.0"), { switchSource: false });
    await writeFile(recordsPath(), "{not json");
    await expect(installedMcpFolders(home, { id: "My Server", transport: "stdio", command: "node", args: ["mine.js"] })).resolves.toBeUndefined();
  });

  it("names the data folder for the starts an install makes itself: the first, an update and its roll-back", async () => {
    const starts: unknown[] = [];
    const add = manager.addConfig.bind(manager);
    vi.spyOn(manager, "addConfig").mockImplementation(async (config, transaction) => {
      starts.push([config.transport === "stdio" && config.args, await installedMcpFolders(home, config)]);
      return add(config, transaction);
    });
    const start = (version: string) => {
      const { runtime } = resolved(version);
      return [runtime.transport === "stdio" && runtime.args, { data: join(home, "mcp-data", "notes") }];
    };
    await installer.install(resolved("1.0.0"), { switchSource: false });
    manager.failNextAdd = true;
    await expect(installer.install(resolved("2.0.0"), { switchSource: false })).rejects.toThrow("connect refused");
    // Windows replaces the server in one step and has nothing to start again.
    expect(starts).toEqual([start("1.0.0"), start("2.0.0"), ...(process.platform === "win32" ? [] : [start("1.0.0")])]);
  });

  it("refuses to mark executable a zip entry that extraction did not write as named, and registers nothing", async () => {
    const installDir = join(home, "mcp", "notes");
    const skipping = new McpInstaller({
      recordsPath: recordsPath(),
      dataRoot: join(home, "mcp-data"),
      files: {
        installDirFor: () => installDir,
        extractZipWithCommit: async (_name, _zip, commit) => ({ result: await commit(installDir, ["server/README.md"]) }),
      },
      manager,
      nodePath: "/usr/bin/node",
      now: () => new Date("2026-09-24T00:00:00.000Z"),
    });
    await expect(skipping.install(resolved("1.0.0", { files: serverZip("#!/bin/sh\n") }), { switchSource: false })).rejects.toThrow(/server\/run\.sh" was not extracted as named/);
    expect(manager.configs.size).toBe(0);
    expect(await skipping.list()).toEqual([]);
  });

  it("updates in place and keeps $DATA_DIR; a failed config add restores the previous files and config", async () => {
    await installer.install(resolved("1.0.0", { files: serverZip("v1") }), { switchSource: false });
    await writeFile(join(home, "mcp-data", "notes", "state.db"), "kept");
    await expect(installer.install(resolved("1.1.0", { files: serverZip("v2") }), { switchSource: false })).resolves.toEqual({
      action: { action: "replace", direction: "upgrade", from: "1.0.0" },
      connectionWarning: null,
    });
    expect(await readFile(join(home, "mcp", "notes", "server", "run.sh"), "utf8")).toBe("v2");
    expect(await readFile(join(home, "mcp-data", "notes", "state.db"), "utf8")).toBe("kept");

    manager.failNextAdd = true;
    await expect(installer.install(resolved("1.2.0", { files: serverZip("v3") }), { switchSource: false })).rejects.toThrow("connect refused");
    expect(await readFile(join(home, "mcp", "notes", "server", "run.sh"), "utf8")).toBe("v2");
    expect(manager.configs.has("notes")).toBe(true);
    expect((await installer.list())[0]!.version).toBe("1.1.0");
  });

  it("keeps a server whose first connection failed and says why", async () => {
    manager.disconnectedNextAdd = "Request timeout (10000ms): server/discover";
    await expect(installer.install(resolved("1.0.0"), { switchSource: false })).resolves.toEqual({
      action: { action: "install" },
      connectionWarning: "Request timeout (10000ms): server/discover",
    });
    expect(manager.configs.has("notes")).toBe(true);
    expect((await installer.list())[0]!.version).toBe("1.0.0");
  });

  it("writes nothing for a server the governance policy refuses", async () => {
    manager.blocked.add("notes");
    await expect(installer.install(resolved("1.0.0", { files: serverZip("v1") }), { switchSource: false })).rejects.toMatchObject({ code: "PACKAGE_POLICY_BLOCKED" });
    await expect(installer.installUnbound("notes", { transport: "http", url: "https://notes.example/mcp" })).rejects.toMatchObject({ code: "PACKAGE_POLICY_BLOCKED" });
    expect(() => installer.admit("notes", { transport: "stdio", command: "npx", args: [] })).toThrow(expect.objectContaining({ code: "PACKAGE_POLICY_BLOCKED" }));
    await expect(stat(join(home, "mcp", "notes"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(join(home, "mcp-data", "notes"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(stat(recordsPath())).rejects.toMatchObject({ code: "ENOENT" });
    expect(manager.configs.size).toBe(0);
  });

  it("removes the data directory a failed first install created, and keeps one that held data", async () => {
    manager.failNextAdd = true;
    await expect(installer.install(resolved("1.0.0"), { switchSource: false })).rejects.toThrow("connect refused");
    await expect(stat(join(home, "mcp-data", "notes"))).rejects.toMatchObject({ code: "ENOENT" });

    await mkdir(join(home, "mcp-data", "notes"), { recursive: true });
    await writeFile(join(home, "mcp-data", "notes", "state.db"), "kept");
    manager.failNextAdd = true;
    await expect(installer.install(resolved("1.0.0"), { switchSource: false })).rejects.toThrow("connect refused");
    expect(await readFile(join(home, "mcp-data", "notes", "state.db"), "utf8")).toBe("kept");
  });

  it.each([
    ["win32", "dacl"],
    ["win32", "pending"],
    ["darwin", "pending"],
    ["linux", "pending"],
  ] as const)("handles first-install data on %s after a %s refusal", async (platform, reason) => {
    const data = join(home, "mcp-data", "notes");
    const saved = join(data, "state.db");
    const configPath = join(home, "mcp", "servers.json");
    const refusal = reason === "dacl" ? new WindowsAveHomeDaclRefusedError(configPath, "save the MCP config")
      : new AveHomeConfigurationRefusedWriteError(configPath, "save the MCP config", reason);
    const host = vi.spyOn(process, "platform", "get").mockReturnValue(platform);
    const addConfig = vi.spyOn(manager, "addConfig");
    try {
      addConfig.mockRejectedValueOnce(refusal);
      await expect(installer.install(resolved("1.0.0"), { switchSource: false })).rejects.toBe(refusal);
      if (reason === "dacl") expect((await stat(data)).isDirectory()).toBe(true);
      else await expect(stat(data)).rejects.toMatchObject({ code: "ENOENT" });

      await mkdir(data, { recursive: true });
      await writeFile(saved, "kept");
      addConfig.mockRejectedValueOnce(refusal);
      await expect(installer.install(resolved("1.0.0"), { switchSource: false })).rejects.toBe(refusal);
      expect(await readFile(saved, "utf8")).toBe("kept");
    } finally {
      addConfig.mockRestore();
      host.mockRestore();
    }
  });

  it("removes the previous version's files when the new one runs none", async () => {
    await installer.install(resolved("1.0.0", { files: serverZip("v1") }), { switchSource: false });
    await installer.install(resolved("2.0.0"), { switchSource: false });
    await expect(stat(join(home, "mcp", "notes"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(manager.configs.get("notes")).toMatchObject({ command: "npx", args: ["-y", "notes-mcp@2.0.0"] });
  });

  it("refuses a name the user configured by hand, and another source without switchSource", async () => {
    await manager.addConfig({ id: "notes", transport: "stdio", command: "mine", auth: "none" });
    await expect(installer.install(resolved("1.0.0"), { switchSource: false })).rejects.toMatchObject({ code: "PACKAGE_ID_CONFLICT" });
    expect(manager.configs.get("notes")).toMatchObject({ command: "mine" });

    await manager.removeConfig("notes");
    await installer.install(resolved("1.0.0"), { switchSource: false });
    await expect(installer.install(resolved("1.0.0", { sourceId: "other" }), { switchSource: false })).rejects.toMatchObject({ code: "PACKAGE_ID_CONFLICT" });
    await expect(installer.install(resolved("1.0.0", { sourceId: "other" }), { switchSource: true })).resolves.toEqual({
      action: { action: "switch", fromSource: "acme", from: "1.0.0" },
      connectionWarning: null,
    });
    await expect(installer.installUnbound("notes", { transport: "http", url: "https://notes.example/mcp" })).rejects.toMatchObject({ code: "PACKAGE_ID_CONFLICT" });
  });

  it("ends a server only when the person uninstalls it, not while it is updated", async () => {
    await installer.install(resolved("1.0.0"), { switchSource: false });
    await installer.install(resolved("2.0.0"), { switchSource: false });
    expect(manager.ended).not.toContain(true);
    await installer.uninstall("notes", { removeData: false });
    expect(manager.ended.at(-1)).toBe(true);
  });

  it("keeps the server's config when uninstall cannot rewrite the record", async () => {
    await installer.install(resolved("1.0.0"), { switchSource: false });
    Object.assign(manager.configs.get("notes") ?? {}, { sandboxEnabled: true });
    recordWrites.fail = true;
    try {
      await expect(installer.uninstall("notes", { removeData: false })).rejects.toThrow("disk full");
    } finally {
      recordWrites.fail = false;
    }
    expect(manager.configs.get("notes")).toMatchObject({ command: "npx", args: ["-y", "notes-mcp@1.0.0"], sandboxEnabled: true });
    expect(await installer.list()).toEqual([{ kind: "mcp", name: "notes", version: "1.0.0", sourceId: "acme", originCommit: SNAPSHOT }]);
  });

  it("installs a pasted server unbound, and uninstall keeps or removes $DATA_DIR as asked", async () => {
    await installer.installUnbound("weather", { transport: "http", url: "https://weather.example/mcp" });
    expect(await installer.list()).toEqual([{ kind: "mcp", name: "weather", version: null, sourceId: null, originCommit: null }]);
    await writeFile(join(home, "mcp-data", "weather", "cache"), "x");
    await expect(installer.uninstall("weather", { removeData: false })).resolves.toEqual({ keptDataDir: join(home, "mcp-data", "weather") });
    expect(manager.configs.has("weather")).toBe(false);
    expect(await installer.list()).toEqual([]);

    await installer.installUnbound("weather", { transport: "http", url: "https://weather.example/mcp" });
    await expect(installer.uninstall("weather", { removeData: true })).resolves.toEqual({ keptDataDir: null });
    await expect(stat(join(home, "mcp-data", "weather"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(installer.uninstall("weather", { removeData: true })).rejects.toMatchObject({ code: "PACKAGE_ID_CONFLICT" });
  });

  it("stops on an unreadable record file instead of reading it as empty", async () => {
    await mkdir(join(home, "packages"), { recursive: true });
    await writeFile(recordsPath(), "{ not json");
    await expect(installer.list()).rejects.toThrow();
    await expect(installer.install(resolved("1.0.0"), { switchSource: false })).rejects.toThrow();
    expect(manager.configs.size).toBe(0);
  });
});
