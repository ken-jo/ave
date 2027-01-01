/** Installing a server from the marketplace approves it, through the real installer, MCP manager and policy file. */
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import AdmZip from "adm-zip";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import { sha256Hex } from "../../lib/hex-digest-equal.js";
import { writeAuthorityFileAtomicAtPath } from "../../main/storage/feature-namespace.js";
import { McpInstaller } from "../../marketplace/app/mcp-installer.js";
import type { McpInstallPress, McpServerReview } from "../../marketplace/app/ports.js";
import type { ResolvedMcpServer } from "../../marketplace/resolve/mcp.js";
import { __resetSandboxRequestedAtBootForTest, setPluginWorkerConfinementRequestedAtBoot } from "../../permissions/sandbox-capability.js";
import { PluginArtifactStore } from "../../plugins/plugin-artifact-store.js";
import type { McpRuntimeSpec } from "../../plugins/types.js";
import { ToolRegistry } from "../../tools/registry.js";
import { McpGovernance } from "../mcp-governance.js";
import { McpManager } from "../mcp-manager.js";
import type { McpLaunchRoute, McpServerConfig } from "../types.js";
import { userServerApproval, userServerFingerprint } from "../user-server-trust.js";

const { started, shownHostStarts, asked, host } = vi.hoisted(() => ({ shownHostStarts: [] as unknown[], started: [] as McpServerConfig[], asked: [] as unknown[], host: { route: undefined as McpLaunchRoute | undefined } }));
vi.mock("../stdio-route.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../stdio-route.js")>();
  return { ...actual, stdioRoute: (...args: Parameters<typeof actual.stdioRoute>) => host.route ?? actual.stdioRoute(...args) };
});
vi.mock("../mcp-client.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../mcp-client.js")>();
  class ProgramClient {
    private status = "disconnected";
    readonly isStdio = true;
    constructor(private readonly config: McpServerConfig, access?: { hostStartShown?: boolean }) { shownHostStarts.push(access?.hostStartShown); }
    async connect(_session?: unknown, options?: { requested?: boolean }) { this.status = "connected"; started.push(this.config); asked.push(options?.requested); }
    async disconnect() { this.status = "disconnected"; }
    setPublicationTargets() {}
    getState() { return { id: this.config.id, status: this.status, registeredTools: [] }; }
  }
  return { ...actual, McpClient: new Proxy(actual.McpClient, {
    construct: (target, args) => args[0].transport === "stdio" ? new ProgramClient(args[0], args.at(-1)) : Reflect.construct(target, args),
  }) };
});

registerConfigurationOwner();
withSourceHostResources();

const PUBLIC_URL = "https://93.184.216.34/mcp";
const stored = new Map<string, string>();
const secrets = {
  getSecret: async (key: string) => stored.get(key) ?? null,
  setSecret: async (key: string, value: string) => { stored.set(key, value); },
  deleteSecret: async (key: string) => { stored.delete(key); },
};
let root: string;
let home: string;
let close = () => {};
let server: Server | undefined;

beforeEach(async () => {
  stored.clear();
  host.route = undefined;
  asked.length = 0;
  shownHostStarts.length = 0;
  started.length = 0;
  root = await mkdtemp(join(tmpdir(), "ave-mcp-install-"));
  if (process.platform === "win32") ({ home, close } = bootWindowsHomeDriftFixture(root));
  else {
    home = join(root, "home");
    vi.stubEnv("AVE_HOME", home);
    close = () => { vi.unstubAllEnvs(); };
  }
  setPluginWorkerConfinementRequestedAtBoot(false);
});
afterEach(async () => {
  __resetSandboxRequestedAtBootForTest();
  await new Promise<void>((resolve) => { if (server) { server.closeAllConnections(); server.close(() => resolve()); } else resolve(); });
  server = undefined;
  close();
  await rm(root, { recursive: true, force: true });
});

const RULES = { maxServersTotal: 10, blockedUrlPatterns: [], allowedUrlPatterns: [], policyRefreshIntervalMs: 1_800_000 };
const LISTED = { id: "notes", name: "notes", status: "approved", transport: "stdio", allowedCommands: [process.execPath],
  requiredAuth: "none", tlsRequired: false, allowedCapabilities: ["tools"] };
async function policyFile(globalRules: object | undefined, servers: object[] = []) {
  await writeFile(join(root, "policy.json"), JSON.stringify({ version: "1.0", defaultPolicy: "deny", servers, ...(globalRules ? { globalRules } : {}) }));
}

function open(networkFetch: typeof fetch = unusedNetworkFetch) {
  const installRoot = join(home, "mcp");
  const governance = new McpGovernance(join(root, "policy.json"));
  const manager = new McpManager(governance, new ToolRegistry(), networkFetch, join(installRoot, "servers.json"),
    undefined, undefined, secrets);
  const installer = new McpInstaller({
    recordsPath: join(home, "packages", "mcp-installs.json"), dataRoot: join(home, "mcp-data"), nodePath: process.execPath, manager,
    files: new PluginArtifactStore({ installRoot, cacheRoot: join(installRoot, ".cache") }),
  });
  return { governance, manager, installer };
}

const program = (label: string): McpRuntimeSpec => ({ transport: "stdio", command: process.execPath, args: ["notes.js", label] });
function release(version: string, runtime = program(version)): ResolvedMcpServer {
  const commit = "a".repeat(40);
  return {
    plan: { sourceId: "fixture", sourceOrigin: "custom", snapshotCommit: commit, versionCommit: commit,
      packagePath: "mcp/notes", kind: "mcp", name: "notes", version, minAppVersion: "0.0.0" },
    from: "descriptor", runtime, packageFiles: null,
  };
}
const press = (definition: McpRuntimeSpec = program("1.0.0"), shownBefore: McpInstallPress["shownBefore"] = null, hostStartShown = false): McpInstallPress => ({ definition, shownBefore, hostStartShown });
const outdated = { code: "PLAN_EXPIRED", detail: { reason: "package-changed" } };
const refused = (reason: string) => ({ code: "PACKAGE_POLICY_BLOCKED", detail: { reason } });

const savedServers = async (): Promise<McpServerConfig[]> =>
  existsSync(join(home, "mcp", "servers.json")) ? JSON.parse(await readFile(join(home, "mcp", "servers.json"), "utf8")).servers : [];
const trusted = async (manager: McpManager) => (await manager.getManagementState()).servers.notes?.trusted;
async function choose(manager: McpManager, mode: "on" | "off") {
  const { fingerprint, image } = (await manager.getManagementState()).servers.notes ?? {};
  if (!image) throw new Error("Expected a reviewed image");
  await manager.startServer("notes", fingerprint, mode === "off" ? { mode, image: image.identity } : { mode }, () => true);
}

describe("where the organization leaves the choice to the person", () => {
  it.each([
    ["no policy file", undefined],
    ["a policy file that allows servers the person approves", { ...RULES, allowUserApprovedServers: true }],
  ])("installs, starts and keeps a pressed server with %s", async (_what, rules) => {
    if (rules) await policyFile(rules);
    const { manager, installer } = open();
    installer.admit("notes", program("1.0.0"), true);

    await expect(installer.install(release("1.0.0"), { switchSource: false, press: press() })).resolves.toMatchObject({ connectionWarning: null });

    expect(started).toHaveLength(1);
    await expect(trusted(manager)).resolves.toBe(true);
    await expect(open().manager.connectAll()).resolves.toMatchObject({ connected: ["notes"] });
  });

  it("does the same for a pasted definition", async () => {
    const { manager, installer } = open();
    await expect(installer.installUnbound("notes", program("1.0.0"), press())).resolves.toEqual({ connectionWarning: null });
    await expect(trusted(manager)).resolves.toBe(true);
  });

  it("gives a pressed install, update and paste the longer start of a person's request, and a start of Ave's own none", async () => {
    const { installer } = open();
    await installer.install(release("1.0.0"), { switchSource: false, press: press() });
    await installer.install(release("2.0.0"), { switchSource: false, press: press(program("2.0.0"), program("1.0.0")) });
    await installer.uninstall("notes", { removeData: true });
    await installer.installUnbound("notes", program("1.0.0"), press());
    expect(asked).toEqual([true, true, true]);
    await open().manager.connectAll();
    expect(asked.at(-1)).toBe(false);
  });

  it("installs nothing that no press stands behind", async () => {
    const { installer } = open();
    expect(() => installer.admit("notes", program("1.0.0"))).toThrow(expect.objectContaining(refused("press-required")));
    await expect(installer.install(release("1.0.0"), { switchSource: false })).rejects.toMatchObject(refused("press-required"));
    await expect(installer.installUnbound("notes", program("1.0.0"))).rejects.toMatchObject(refused("press-required"));
    await expect(savedServers()).resolves.toEqual([]);
    expect(started).toEqual([]);
  });

  it.each([
    ["arguments", program("2.0.0")],
    ["environment", { ...program("1.0.0"), env: { NOTES_MODE: "other" } } as McpRuntimeSpec],
  ] as const)("installs and approves nothing when the %s changed after the press", async (_what, definition) => {
    const { installer } = open();
    await expect(installer.install(release("1.0.0"), { switchSource: false, press: press(definition) })).rejects.toMatchObject(outdated);
    await expect(installer.installUnbound("notes", program("1.0.0"), press(definition))).rejects.toMatchObject(outdated);
    await expect(savedServers()).resolves.toEqual([]);
    expect(started).toEqual([]);
    expect([...stored.values()]).toEqual([]);
  });

  it("asks the approval about the definition that is being saved", async () => {
    const { manager } = open();
    const saved: McpServerConfig = { id: "notes", transport: "stdio", command: process.execPath, args: ["notes.js"] };
    const approve = vi.fn(() => { throw new Error("another definition"); });
    await expect(manager.addConfig(saved, { approve })).rejects.toThrow("another definition");
    expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: process.execPath, args: ["notes.js"] }));
    await expect(savedServers()).resolves.toEqual([]);
    expect(started).toEqual([]);
  });

  it("still refuses a definition that breaks Ave's own rules, without naming an organization", async () => {
    const { installer } = open();
    const runtime: McpRuntimeSpec = { transport: "http", url: "https://notes.ngrok.io/mcp" };
    expect(() => installer.admit("notes", runtime, true)).toThrow(expect.objectContaining(refused("server-rules")));
    await expect(installer.installUnbound("notes", runtime, press(runtime))).rejects.toMatchObject(refused("server-rules"));
  });
});

describe("where a policy file does not say that people may approve servers", () => {
  it.each([
    ["leaves the field out", RULES],
    ["has no rules at all", undefined],
    ["forbids it", { ...RULES, allowUserApprovedServers: false }],
  ])("refuses a pressed server when the file %s", async (_what, rules) => {
    await policyFile(rules);
    const { installer } = open();
    expect(() => installer.admit("notes", program("1.0.0"), true)).toThrow(expect.objectContaining(refused("organization-policy")));
    await expect(installer.install(release("1.0.0"), { switchSource: false, press: press() })).rejects.toMatchObject(refused("organization-policy"));
    await expect(savedServers()).resolves.toEqual([]);
    expect(started).toEqual([]);
  });

  it("refuses when the file cannot be read as a policy", async () => {
    await writeFile(join(root, "policy.json"), "{");
    await expect(open().installer.install(release("1.0.0"), { switchSource: false, press: press() })).rejects.toMatchObject(refused("organization-policy"));
  });

  it("installs a server the file lists, with or without a press, and records no approval of the person", async () => {
    await policyFile(RULES, [LISTED]);
    const { installer } = open();
    await expect(installer.install(release("1.0.0"), { switchSource: false })).resolves.toMatchObject({ connectionWarning: null });
    await expect(installer.install(release("2.0.0"), { switchSource: false, press: press(program("2.0.0"), program("1.0.0")) })).resolves.toMatchObject({ connectionWarning: null });
    const [saved] = await savedServers();
    if (!saved) throw new Error("Expected a saved server");
    expect([...stored.values()]).not.toContain(userServerFingerprint(saved));
    expect(asked).toEqual([false, true]);
  });
});

describe("who refused, where a policy file leaves servers to the person", () => {
  it.each<[string, string, object, McpRuntimeSpec]>([
    ["server-rules", "a plain http address", {}, { transport: "http", url: "http://notes.example.com/mcp" }],
    ["server-rules", "a forbidden argument", {}, { ...program("1.0.0"), args: ["--no-sandbox"] } as McpRuntimeSpec],
    ["organization-policy", "an address the file blocks", { blockedUrlPatterns: ["*.example.com"] }, { transport: "http", url: "https://notes.example.com/mcp" }],
  ])("says %s for %s", async (reason, _what, rules, runtime) => {
    await policyFile({ ...RULES, allowUserApprovedServers: true, ...rules });
    expect(() => open().installer.admit("notes", runtime, true)).toThrow(expect.objectContaining(refused(reason)));
  });

  it.each([["without a policy file", false, 10], ["with the limit of a policy file", true, 2]] as const)("names the server limit %s", async (_where, file, max) => {
    if (file) await policyFile({ ...RULES, allowUserApprovedServers: true, maxServersTotal: max });
    const { governance, installer } = open();
    for (let index = 0; index < max; index += 1) {
      governance.registerRuntimeApproval(userServerApproval({ id: `other-${index}`, transport: "stdio", command: process.execPath }));
    }
    expect(() => installer.admit("notes", program("1.0.0"), true)).toThrow(expect.objectContaining({ code: "PACKAGE_POLICY_BLOCKED", detail: { reason: "server-limit", max } }));
    expect(() => installer.admit("other-0", program("2.0.0"), true)).not.toThrow();
    expect(() => installer.admit("notes", { transport: "http", url: "http://notes.example.com/mcp" }, true)).toThrow(expect.objectContaining(refused("server-rules")));
  });

  it("names the organization for any server a file does not leave to the person", async () => {
    await policyFile(RULES);
    expect(() => open().installer.admit("notes", { transport: "http", url: "http://notes.example.com/mcp" }, true))
      .toThrow(expect.objectContaining(refused("organization-policy")));
  });
});

describe("a package that brings its own program", () => {
  const runtime = (version: string): McpRuntimeSpec => ({ transport: "stdio", command: "$PLUGIN_DIR/server/notes.exe", args: [version] });
  function packaged(version: string): ResolvedMcpServer {
    const zip = new AdmZip();
    zip.addFile("server/notes.exe", Buffer.from(version));
    const zipBuffer = zip.toBuffer();
    return { ...release(version, runtime(version)), packageFiles: { zipBuffer, digest: sha256Hex(zipBuffer) } };
  }
  const folders = async () => (await readdir(join(home, "mcp"))).filter((name) => name.startsWith("marketplace-payload-") || name === "notes");

  it("approves the program where it finally lies, on install and on update", async () => {
    const { manager, installer } = open();
    for (const [version, before] of [["1.0.0", null], ["2.0.0", runtime("1.0.0")]] as const) {
      await expect(installer.install(packaged(version), { switchSource: false, press: press(runtime(version), before) })).resolves.toMatchObject({ connectionWarning: null });
      const [saved] = await savedServers();
      if (!saved?.command) throw new Error("Expected a saved command");
      await expect(readFile(saved.command, "utf8")).resolves.toBe(version);
      expect(started.at(-1)).toMatchObject({ command: saved.command, args: [version] });
      expect([...stored.values()]).toContain(userServerFingerprint(saved));
      await expect(trusted(manager)).resolves.toBe(true);
    }
    expect(asked).toEqual([true, true]);
    await expect(open().manager.connectAll()).resolves.toMatchObject({ connected: ["notes"] });
  });

  it.runIf(process.platform === "win32")("names the policy when it lists another path than the installed one", async () => {
    const listed = `${join(home, "mcp", "notes")}/server/notes.exe`;
    await policyFile(RULES, [{ id: "notes", name: "notes", status: "approved", transport: "stdio", allowedCommands: [listed] }]);
    const { installer } = open();
    installer.admit("notes", runtime("1.0.0"), true);
    await expect(installer.install(packaged("1.0.0"), { switchSource: false, press: press(runtime("1.0.0")) })).rejects.toMatchObject(refused("organization-policy"));
    await expect(savedServers()).resolves.toEqual([]);
    await expect(folders()).resolves.toEqual([]);
    expect(started).toEqual([]);
  });
});

describe("an update", () => {
  async function installed() {
    const opened = open();
    await opened.installer.install(release("1.0.0"), { switchSource: false, press: press() });
    return opened;
  }
  const update = async (installer: McpInstaller) =>
    installer.install(release("2.0.0"), { switchSource: false, press: press(program("2.0.0"), (await installer.review("notes", program("2.0.0"), "fixture")).shownBefore) });

  it("approves the new definition when the window showed the installed one beside it", async () => {
    const { manager, installer } = await installed();
    await expect(update(installer)).resolves.toMatchObject({ connectionWarning: null });
    await expect(trusted(manager)).resolves.toBe(true);
    expect(started.at(-1)).toMatchObject({ args: ["notes.js", "2.0.0"] });
  });

  it("approves nothing when the window showed another old definition", async () => {
    const { manager, installer } = await installed();
    started.length = 0;
    await installer.install(release("2.0.0"), { switchSource: false, press: press(program("2.0.0"), program("0.9.0")) });
    await expect(trusted(manager)).resolves.toBe(false);
    expect(started).toEqual([]);
  });

  it("approves nothing when the settings were edited by hand", async () => {
    await installed();
    const path = join(home, "mcp", "servers.json");
    const document = JSON.parse(await readFile(path, "utf8"));
    document.servers[0].args.push("--extra");
    await writeAuthorityFileAtomicAtPath(path, JSON.stringify(document));
    const { manager, installer } = open();
    await expect(installer.review("notes", program("2.0.0"), "acme")).resolves.toMatchObject({ shownBefore: undefined });
    started.length = 0;
    await update(installer);
    await expect(trusted(manager)).resolves.toBe(false);
    expect(started).toEqual([]);
  });

  it("approves nothing without a press", async () => {
    const { manager, installer } = await installed();
    started.length = 0;
    await installer.install(release("2.0.0"), { switchSource: false });
    await expect(trusted(manager)).resolves.toBe(false);
    expect(started).toEqual([]);
  });

  it("changes nothing when the definition changed after the press", async () => {
    const { manager, installer } = await installed();
    started.length = 0;
    await expect(installer.install(release("2.0.0"), { switchSource: false, press: press(program("3.0.0"), program("1.0.0")) })).rejects.toMatchObject(outdated);
    expect((await installer.list())[0]).toMatchObject({ version: "1.0.0" });
    await expect(savedServers()).resolves.toMatchObject([{ args: ["notes.js", "1.0.0"] }]);
    await expect(trusted(manager)).resolves.toBe(true);
    expect(started).toEqual([]);
  });

  it("tells the window what is installed, whether it is in use and whether the press approves", async () => {
    const first = open();
    await expect(first.installer.review("notes", program("1.0.0"), "fixture")).resolves
      .toEqual({ shownBefore: null, isolation: "off", approves: true, needsReview: false, inUse: false });
    const { manager, installer } = await installed();
    const ask = () => installer.review("notes", program("2.0.0"), "fixture");
    await expect(ask()).resolves.toEqual({ shownBefore: program("1.0.0"), isolation: "off", approves: true, needsReview: false, inUse: true });
    await choose(manager, "off");
    await expect(ask()).resolves.toMatchObject({ isolation: "off", approves: false, needsReview: true });
    await expect(installer.review("notes", program("2.0.0"), "other")).resolves.toMatchObject({ approves: true });
    await expect(installer.review("notes", { transport: "http", url: PUBLIC_URL }, "fixture")).resolves.toMatchObject({ isolation: null, approves: true, needsReview: false });
  });

  it.each<[McpLaunchRoute, McpServerReview["isolation"]]>([
    ["unconfined", "off"], ["contained", "on"], ["checking", "on"], ["approval", "asks"], ["denied", "blocked"], ["restart", "blocked"],
  ])("names the isolation of a start by the route %s: %s", async (route, isolation) => {
    host.route = route;
    await expect(open().installer.review("notes", program("1.0.0"), "fixture")).resolves.toMatchObject({ isolation });
  });

  // Owner answer 2027-01-01: the install page says that the server runs without isolation here, and no start asks afterwards.
  it("remembers for the approved definition that the page spoke of a start without isolation", async () => {
    const { installer } = open();
    await installer.install(release("1.0.0"), { switchSource: false, press: press(program("1.0.0"), null, true) });
    const again = open();
    await again.manager.connectAll();
    expect(shownHostStarts).toEqual([true, true]);
    await expect(trusted(again.manager)).resolves.toBe(true);
    // An update whose page did not say so, and a server approved in Settings, have no such answer.
    const { shownBefore } = await again.installer.review("notes", program("2.0.0"), "fixture");
    await again.installer.install(release("2.0.0"), { switchSource: false, press: press(program("2.0.0"), shownBefore) });
    expect(shownHostStarts.slice(2)).toEqual([false]);
  });

  it("promises no approval where a policy file decides", async () => {
    await policyFile(undefined);
    await expect(open().installer.review("notes", program("1.0.0"), "fixture")).resolves.toMatchObject({ approves: false });
    await policyFile({ ...RULES, allowUserApprovedServers: true });
    await expect(open().installer.review("notes", program("1.0.0"), "fixture")).resolves.toMatchObject({ approves: true });
    await policyFile({ ...RULES, allowUserApprovedServers: true }, [LISTED]);
    const { manager, installer } = open();
    await expect(installer.review("notes", program("1.0.0"), "fixture")).resolves.toMatchObject({ approves: false, needsReview: false });
    await installer.install(release("1.0.0"), { switchSource: false, press: press() });
    expect(stored.size).toBe(0);
    await expect(trusted(manager)).resolves.toBe(true);
  });

  it("approves nothing once a policy file no longer says so", async () => {
    const { governance, manager, installer } = await installed();
    await policyFile(RULES);
    governance.reloadPolicy();
    started.length = 0;
    await installer.install(release("2.0.0"), { switchSource: false, press: press(program("2.0.0"), program("1.0.0")) });
    await expect(trusted(manager)).resolves.toBe(false);
    expect(started).toEqual([]);
  });

  it("keeps isolation on and approves", async () => {
    const { manager, installer } = await installed();
    await choose(manager, "on");
    await update(installer);
    expect((await savedServers())[0]).toMatchObject({ sandboxEnabled: true });
    await expect(trusted(manager)).resolves.toBe(true);
  });

  it("keeps isolation off and leaves the approval to Settings", async () => {
    const { manager, installer } = await installed();
    await choose(manager, "off");
    started.length = 0;
    await update(installer);
    expect((await savedServers())[0]).toMatchObject({ sandboxEnabled: false });
    await expect(trusted(manager)).resolves.toBe(false);
    expect(started).toEqual([]);
  });
});

describe("a server at an address", () => {
  async function ownServer(): Promise<{ route: typeof fetch; methods: string[] }> {
    const methods: string[] = [];
    server = createServer((request, response) => {
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", () => {
        if (request.method !== "POST") { response.writeHead(405).end(); return; }
        const { id, method, params } = JSON.parse(body);
        methods.push(method);
        if (id === undefined) { response.writeHead(202).end(); return; }
        const result = method === "initialize" ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "own", version: "1" } }
          : method === "tools/list" ? { tools: [{ name: "look_up", description: "Look up", inputSchema: { type: "object" } }] } : undefined;
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ jsonrpc: "2.0", id, ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }) }));
      });
    });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    return { methods, route: (input, init) => {
      if (String(input) !== PUBLIC_URL) throw new Error(`Unexpected address ${String(input)}`);
      return fetch(`http://127.0.0.1:${port}/mcp`, init);
    } };
  }

  it("connects after one press and offers its tools", async () => {
    const { route, methods } = await ownServer();
    const { manager, installer } = open(route);
    await expect(installer.installUnbound("notes", { transport: "http", url: PUBLIC_URL }, press({ transport: "http", url: PUBLIC_URL }))).resolves.toEqual({ connectionWarning: null });
    expect(methods).toContain("tools/list");
    await expect(trusted(manager)).resolves.toBe(true);
    await manager.killSwitch("notes");
  });

  it("is announced and approved in place of a program whose isolation is off", async () => {
    const { route } = await ownServer();
    const { manager, installer } = open(route);
    await installer.install(release("1.0.0"), { switchSource: false, press: press() });
    await choose(manager, "off");
    const address: McpRuntimeSpec = { transport: "http", url: PUBLIC_URL };
    const { shownBefore, approves } = await installer.review("notes", address, "fixture");
    await installer.install(release("2.0.0", address), { switchSource: false, press: press(address, shownBefore) });
    await expect(trusted(manager)).resolves.toBe(true);
    expect(approves).toBe(true);
    await manager.killSwitch("notes");
  });

  it("does not connect to this computer", async () => {
    const reached = vi.fn();
    server = createServer((_request, response) => { reached(); response.end(); });
    await new Promise<void>((resolve) => server?.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;
    const { installer } = open(fetch);
    const outcome = await installer.installUnbound("notes", { transport: "http", url: `https://127.0.0.1:${port}/mcp` }, press({ transport: "http", url: `https://127.0.0.1:${port}/mcp` }))
      .catch((error: Error) => error);
    expect(outcome).not.toEqual({ connectionWarning: null });
    expect(reached).not.toHaveBeenCalled();
  });
});
