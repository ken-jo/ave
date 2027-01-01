/** Choices a person makes for a package's server, through the marketplace installer and the MCP manager. */
import AdmZip from "adm-zip";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { makeMcpTrustManager } from "../../__tests__/support/mcp-trust.js";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { writeAuthorityFileAtomicAtPath } from "../../main/storage/feature-namespace.js";
import { McpInstaller } from "../../marketplace/app/mcp-installer.js";
import type { ResolvedMcpServer } from "../../marketplace/resolve/mcp.js";
import { __resetSandboxRequestedAtBootForTest, setPluginWorkerConfinementRequestedAtBoot } from "../../permissions/sandbox-capability.js";
import { PluginArtifactStore } from "../../plugins/plugin-artifact-store.js";
import type { McpManager } from "../mcp-manager.js";
import type { McpServerConfig } from "../types.js";

const { connected, folders } = vi.hoisted(() => ({ connected: [] as McpServerConfig[], folders: [] as unknown[] }));
vi.mock("../mcp-client.js", () => ({
  McpClient: class {
    private status = "disconnected";
    async connect() { this.status = "connected"; connected.push(this.config); folders.push(this.options[11]?.folders); }
    async disconnect() { this.status = "disconnected"; }
    setPublicationTargets() {}
    private readonly options: ({ folders?: unknown } | undefined)[];
    constructor(private readonly config: McpServerConfig, ...options: ({ folders?: unknown } | undefined)[]) { this.options = options; this.isStdio = config.transport === "stdio"; }
    readonly isStdio: boolean;
    getState() { return { id: this.config.id, status: this.status, registeredTools: [] }; }
  },
  scrubSecrets: (value: string) => value,
}));

registerConfigurationOwner();
withSourceHostResources();

const stored = new Map<string, string>();
const secrets = {
  getSecret: async (key: string) => stored.get(key) ?? null,
  setSecret: async (key: string, value: string) => { stored.set(key, value); },
  deleteSecret: async (key: string) => { stored.delete(key); },
};
let root: string;
let home: string;
let close = () => {};

beforeEach(async () => {
  stored.clear();
  connected.length = 0;
  folders.length = 0;
  root = await mkdtemp(join(tmpdir(), "ave-mcp-update-"));
  if (process.platform === "win32") ({ home, close } = bootWindowsHomeDriftFixture(root));
  else {
    home = join(root, "home");
    vi.stubEnv("AVE_HOME", home);
    close = () => { vi.unstubAllEnvs(); };
  }
  await writeFile(join(root, "policy.json"), JSON.stringify({
    version: "1.0", defaultPolicy: "deny",
    servers: [{ id: "notes", name: "notes", status: "approved", transport: "stdio", allowedCommands: [process.execPath],
      requiredAuth: "none", tlsRequired: false, allowedCapabilities: ["tools"] }],
    globalRules: { maxServersTotal: 10, blockedUrlPatterns: [], allowedUrlPatterns: [], policyRefreshIntervalMs: 1_800_000, allowUserApprovedServers: true },
  }));
  setPluginWorkerConfinementRequestedAtBoot(false);
});
afterEach(async () => {
  __resetSandboxRequestedAtBootForTest();
  close();
  await rm(root, { recursive: true, force: true });
});

function open() {
  const installRoot = join(home, "mcp");
  const manager = makeMcpTrustManager(join(root, "policy.json"), join(installRoot, "servers.json"), secrets);
  const installer = new McpInstaller({
    recordsPath: join(home, "packages", "mcp-installs.json"), dataRoot: join(home, "mcp-data"), nodePath: process.execPath, manager,
    files: new PluginArtifactStore({ installRoot, cacheRoot: join(installRoot, ".cache") }),
  });
  return { manager, installer };
}

function release(version: string, commit: string): ResolvedMcpServer {
  const zip = new AdmZip();
  zip.addFile("server/notes.js", Buffer.from(version));
  return {
    plan: { sourceId: "fixture", sourceOrigin: "custom", snapshotCommit: commit.repeat(40), versionCommit: commit.repeat(40),
      packagePath: "mcp/notes", kind: "mcp", name: "notes", version, minAppVersion: "0.0.0" },
    from: "descriptor",
    runtime: { transport: "stdio", command: "$NODE", args: ["$PLUGIN_DIR/server/notes.js"] },
    packageFiles: { zipBuffer: zip.toBuffer(), digest: commit.repeat(64) },
  };
}

async function savedServer(): Promise<McpServerConfig> {
  return JSON.parse(await readFile(join(home, "mcp", "servers.json"), "utf8")).servers[0];
}

async function choose(manager: McpManager, choice: "on" | "off" | "inherit"): Promise<void> {
  const { fingerprint, image } = (await manager.getManagementState()).servers.notes ?? {};
  if (!image) throw new Error("Expected a reviewed image");
  await manager.startServer("notes", fingerprint, choice === "off" ? { mode: "off", image: image.identity } : { mode: choice }, () => true);
}

const choices = [["on", true], ["off", false]] as const;
const replacements = [["an update", "2.0.0"], ["a reinstall", "1.0.0"], ["a return to an older version", "0.9.0"]] as const;

it.each(choices.flatMap(([choice, saved]) => replacements.map(([what, version]) => [choice, what, version, saved] as const)))(
  "keeps isolation %s across %s and starts nothing before a new approval", async (choice, _what, version, saved) => {
    const { manager, installer } = open();
    await installer.install(release("1.0.0", "a"), { switchSource: false });
    await choose(manager, choice);
    connected.length = 0;

    const result = await installer.install(release(version, "b"), { switchSource: false });

    expect((await savedServer()).sandboxEnabled).toBe(saved);
    expect(connected).toEqual([]);
    expect(result.connectionWarning).not.toBeNull();
    expect((await manager.getManagementState()).servers.notes).toMatchObject({ trusted: false });
    await expect(open().manager.connectAll()).resolves.toMatchObject({ connected: [] });
    expect(connected).toEqual([]);

    await choose(manager, choice);
    expect((await manager.getManagementState()).servers.notes).toMatchObject({ trusted: true });
    expect(connected.every((config) => config.sandboxEnabled === saved)).toBe(true);
  });

it("hands the start of a package without own files its data folder, and none once a person rewrote that start", async () => {
  const { manager, installer } = open();
  const run = release("1.0.0", "a");
  await installer.install({ ...run, packageFiles: null, runtime: { transport: "stdio", command: process.execPath, args: ["notes.js", "$DATA_DIR/notes.db"] } },
    { switchSource: false });
  await choose(manager, "inherit");
  expect(folders.at(-1)).toEqual({ data: join(home, "mcp-data", "notes") });
  expect(folders).not.toContain(undefined);
  const path = join(home, "mcp", "servers.json");
  const file = JSON.parse(await readFile(path, "utf8"));
  file.servers[0] = { ...file.servers[0], args: ["mine.js"] };
  await writeAuthorityFileAtomicAtPath(path, JSON.stringify(file));
  folders.length = 0;
  const rewritten = choose(open().manager, "inherit");
  // Windows binds the start to its record and refuses it. macOS and Linux start it as a server added by hand.
  if (process.platform === "win32") await expect(rewritten).rejects.toThrow("Server package changed");
  else await rewritten;
  expect(folders).toEqual(process.platform === "win32" ? [] : [undefined]);
});

it("starts a pressed install at once with its data folder", async () => {
  const { installer } = open();
  const { packageFiles: _files, ...run } = release("1.0.0", "a");
  const runtime = { transport: "stdio" as const, command: process.execPath, args: ["notes.js", "$DATA_DIR/notes.db"] };
  await expect(installer.install({ ...run, runtime, packageFiles: null }, { switchSource: false, press: { definition: runtime, shownBefore: null, hostStartShown: false } }))
    .resolves.toMatchObject({ connectionWarning: null });
  expect(folders).toEqual([{ data: join(home, "mcp-data", "notes") }]);
});

it("leaves an inherited choice inherited across an update", async () => {
  const { manager, installer } = open();
  await installer.install(release("1.0.0", "a"), { switchSource: false });
  await choose(manager, "inherit");
  await installer.install(release("2.0.0", "b"), { switchSource: false });
  expect(await savedServer()).not.toHaveProperty("sandboxEnabled");
});

it.each(choices)("keeps isolation %s when an update fails", async (choice, saved) => {
  const { manager, installer } = open();
  await installer.install(release("1.0.0", "a"), { switchSource: false });
  await choose(manager, choice);
  connected.length = 0;
  vi.spyOn(manager, "addConfig").mockRejectedValueOnce(new Error("disk full"));
  await expect(installer.install(release("2.0.0", "b"), { switchSource: false })).rejects.toThrow("disk full");
  expect((await savedServer()).sandboxEnabled).toBe(saved);
  expect(connected).toEqual([]);
});

it.each(["another source", "an uninstall and a new install"])("does not hand the choice to the package of the same name from %s", async (how) => {
  const { manager, installer } = open();
  await installer.install(release("1.0.0", "a"), { switchSource: false });
  await choose(manager, "off");
  const next = release("2.0.0", "b");
  if (how === "another source") next.plan.sourceId = "other";
  else await installer.uninstall("notes", { removeData: false });
  await installer.install(next, { switchSource: true });
  expect(await savedServer()).not.toHaveProperty("sandboxEnabled");
});

it.each(choices)("hands a pasted server's isolation %s to the next paste of its name only when it is On", async (choice, saved) => {
  const { manager, installer } = open();
  await installer.installUnbound("notes", { transport: "stdio", command: process.execPath, args: ["first.js"] });
  await choose(manager, choice);
  await installer.installUnbound("notes", { transport: "stdio", command: process.execPath, args: ["second.js"] });
  expect((await savedServer()).sandboxEnabled).toBe(saved || undefined);
});

it.each(choices)("hands isolation %s of a definition the package did not write to its update only when it is On", async (_choice, saved) => {
  const { installer } = open();
  await installer.install(release("1.0.0", "a"), { switchSource: false });
  const path = join(home, "mcp", "servers.json");
  const file = JSON.parse(await readFile(path, "utf8"));
  file.servers[0] = { ...file.servers[0], args: ["another-program.js"], sandboxEnabled: saved };
  await writeAuthorityFileAtomicAtPath(path, JSON.stringify(file));
  await open().installer.install(release("2.0.0", "b"), { switchSource: false });
  expect((await savedServer()).sandboxEnabled).toBe(saved || undefined);
});
