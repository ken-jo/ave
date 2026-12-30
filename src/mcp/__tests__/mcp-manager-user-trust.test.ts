import { setProcessPlatform } from "../../__tests__/support/process-platform.js";
import * as selection from "../windows-mcp-selection.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { setPluginWorkerConfinementRequestedAtBoot, __resetSandboxRequestedAtBootForTest } from "../../permissions/sandbox-capability.js";
import { collectPermissionEvents, watchPermissionEvents } from "../../__tests__/support/permission-events.js";
import { hasMcpHolderDemand } from "../holder-demand.js";
import { makeMcpTrustManager } from "../../__tests__/support/mcp-trust.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
import { realpathSync, promises as fileSystem } from "node:fs";
import { MxcCapabilityUnavailableError } from "../../permissions/mxc-extension-errors.js";
import { openMcpAccess, prepareMcpAccess, readMcpAccess } from "../stdio-access.js";
import { userServerApproval, userServerFingerprint, userServerTrustSecretId } from "../user-server-trust.js";
import { bundledCredentialKey } from "../bundled-credential.js";
import type { McpServerConfig } from "../types.js";
import { agentPluginContributionTrustFile, PluginContributionTrustStore } from "../../plugins/plugin-contribution-trust.js";

const { connect, disconnect, constructed } = vi.hoisted(() => ({ connect: vi.fn(async () => undefined),
  disconnect: vi.fn(async (_wait?: boolean) => undefined), constructed: [] as McpServerConfig[] }));
vi.mock("../mcp-client.js", () => ({
  McpClient: class {
    connect = connect;
    private status = "connected";
    async disconnect(wait?: boolean) {
      await disconnect(wait);
      this.status = "disconnected";
    }
    setPublicationTargets() {}
    constructor(config: McpServerConfig, ...rest: unknown[]) {
      this.isStdio = config.transport === "stdio";
      constructed.push(config);
      this.admit = rest[6] as () => void;
    }
    readonly isStdio: boolean;
    readonly admit: () => void;
    getState() { return { id: "local-notes", status: this.status, registeredTools: [] }; }
  },
  scrubSecrets: (value: string) => value,
}));

let root: string;
let configPath: string;
let policyPath: string;
const stored = new Map<string, string>();
const secrets = { getSecret: vi.fn(async (key: string) => stored.get(key) ?? null),
  setSecret: vi.fn(async (key: string, value: string) => { stored.set(key, value); }),
  deleteSecret: vi.fn(async (key: string) => { stored.delete(key); }) };
const config: McpServerConfig = { id: "local-notes", transport: "stdio", command: "notes-server", args: ["--profile", "team alpha"], env: { PROFILE: "team" } };
function manager() {
  return makeMcpTrustManager(policyPath, configPath, secrets);
}

beforeEach(async () => {
  vi.clearAllMocks();
  disconnect.mockReset();
  connect.mockReset();
  secrets.setSecret.mockReset().mockImplementation(async (key, value) => { stored.set(key, value); });
  secrets.deleteSecret.mockReset().mockImplementation(async (key) => { stored.delete(key); });
  constructed.length = 0;
  stored.clear();
  root = await mkdtemp(join(tmpdir(), "ave-mcp-user-trust-"));
  configPath = join(root, "servers.json");
  policyPath = join(root, "policy.json");
});
afterEach(async () => rm(root, { recursive: true, force: true }));

function policy(allowUserApprovedServers: boolean, servers: unknown[] = []) {
  return { version: "1.0", defaultPolicy: "deny", servers,
    globalRules: { maxServersTotal: 10, blockedUrlPatterns: [], allowedUrlPatterns: [], policyRefreshIntervalMs: 1800000, allowUserApprovedServers } };
}

describe("user server launch trust", () => {
  it("saves a valid server without starting it and presents its exact launch identity", async () => {
    const owner = manager();
    await expect(owner.addConfig(config)).resolves.toEqual({ connected: false, requiresTrust: true });
    expect(connect).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ servers: [config] });
    expect(await owner.getManagementState()).toEqual({ policyPath, policyStatus: "absent", userServersAllowed: true, managedServerIds: [], hasApiKey: { [config.id]: false }, servers: {
      [config.id]: { fingerprint: userServerFingerprint(config), trusted: false, arguments: config.args,
        route: "unconfined", argumentCount: 2, environmentKeys: ["PROFILE"], accessRevision: expect.any(String), inheritedSites: [] } } });
    await expect(owner.startServer(config.id)).rejects.toThrow("mcp-trust-required");
  });

  it("starts after one exact trust decision and restores trust across host restarts", async () => {
    const owner = manager();
    await owner.addConfig(config);
    await expect(owner.startServer(config.id, userServerFingerprint(config))).resolves.toEqual({ connected: true });
    expect(connect).toHaveBeenCalledOnce();
    expect(stored.get(userServerTrustSecretId(config.id))).toBe(userServerFingerprint(config));
    const restarted = manager();
    await expect(restarted.startServer(config.id)).resolves.toEqual({ connected: true });
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("requires a new trust decision after arguments change and refuses a stale review", async () => {
    const owner = manager();
    await owner.addConfig(config);
    await owner.startServer(config.id, userServerFingerprint(config));
    const changed = { ...config, args: ["--profile", "different"] };
    await writeFile(configPath, JSON.stringify({ servers: [changed] }));
    await expect(owner.startServer(config.id)).rejects.toThrow("mcp-trust-required");
    await expect(owner.startServer(config.id, userServerFingerprint(config))).rejects.toThrow("mcp-trust-stale");
    expect(connect).toHaveBeenCalledOnce();
  });

  it("lets an organization policy prohibit user trust and override an existing grant", async () => {
    const owner = manager();
    await owner.addConfig(config);
    await owner.startServer(config.id, userServerFingerprint(config));
    await writeFile(policyPath, JSON.stringify(policy(false)));
    const restricted = manager();
    await expect(restricted.startServer(config.id)).rejects.toThrow("runtime approval not admitted by policy");
    await expect(restricted.startServer(config.id, userServerFingerprint(config))).rejects.toThrow("mcp-policy-refused");
    expect(connect).toHaveBeenCalledOnce();
    expect((await restricted.getManagementState()).userServersAllowed).toBe(false);
  });

  it("never replaces an explicit managed revocation with user trust", async () => {
    await writeFile(policyPath, JSON.stringify(policy(true, [{ id: config.id, status: "revoked", transport: "stdio" }])));
    const owner = manager();
    await expect(owner.addConfig(config)).rejects.toThrow();
    expect(connect).not.toHaveBeenCalled();
  });

  it("reconnects after a kill with the existing trust", async () => {
    const owner = manager();
    await owner.addConfig(config);
    await owner.startServer(config.id, userServerFingerprint(config));
    await owner.killSwitch(config.id);
    await expect(owner.startServer(config.id)).resolves.toEqual({ connected: true });
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("undoes remove without exposing the configuration secrets to the renderer", async () => {
    const keyed: McpServerConfig = { ...config, auth: "api-key", apiKeyEnv: "NOTES_API_KEY", apiKey: "throwaway-secret" };
    const owner = manager();
    await owner.addConfig(keyed);
    await owner.startServer(config.id, userServerFingerprint(keyed));
    await owner.removeConfig(config.id);
    expect(await owner.getConfigs()).toEqual([]);
    await owner.undoRemove(config.id);
    expect((await owner.loadFromConfig())[0]).toEqual(keyed);
    expect(await readFile(configPath, "utf8")).not.toContain("throwaway-secret");
    await expect(owner.undoRemove(config.id)).rejects.toThrow("mcp-undo-unavailable");
    expect(connect).toHaveBeenCalledOnce();
  });

  it("redacts a bundled server credential from a user server launch preview", async () => {
    const owner = manager();
    const ref = { kind: "plugin" as const, name: "remote-kit" };
    owner.registerBundledCredentialSource("plugin", { list: () => [{ packageName: ref.name, serverName: "remote", transport: "http",
      url: "https://example.test/mcp", auth: "api-key", apiKeyHeader: "X-Key" }], reconnect: async () => undefined,
      installedPackages: async () => new Set([ref.name]) });
    stored.set(bundledCredentialKey(ref, "remote"), "throwaway-bundled-secret");
    await owner.addConfig({ ...config, args: ["--token=throwaway-bundled-secret"] });
    expect((await owner.getManagementState()).servers[config.id].arguments).toEqual(["[redacted]"]);
  });

  it("redacts a stored credential from arguments in the launch preview", async () => {
    const keyed: McpServerConfig = { ...config, auth: "api-key", apiKeyEnv: "NOTES_API_KEY", apiKey: "throwaway-secret",
      args: ["--token=throwaway-secret", "--encoded=throwaway%2Dsecret"] };
    const owner = manager();
    await owner.addConfig(keyed);
    expect((await owner.getManagementState()).servers[config.id].arguments).toEqual(["[redacted]", "[redacted]"]);
  });
});


describe("user server configuration transactions", () => {
  const keyed: McpServerConfig = { ...config, auth: "api-key", apiKeyEnv: "NOTES_API_KEY", apiKey: "throwaway-original-key" };
  const apiKeyId = "mcp.server.apiKey.local-notes";

  async function connectedOwner() {
    const owner = manager();
    await owner.addConfig(keyed);
    await owner.startServer(keyed.id, userServerFingerprint(keyed));
    return owner;
  }

  it.each(["before", "after"] as const)("rolls back a failed add %s replacement before the identifier can be reused", async (failure) => {
    const owner = manager();
    const writer = owner as unknown as { saveConfigs(configs: McpServerConfig[]): Promise<void> };
    const save = writer.saveConfigs.bind(owner);
    const rename = failure === "before" ? vi.spyOn(fileSystem, "rename").mockRejectedValueOnce(new Error("Configuration write refused"))
      : vi.spyOn(writer, "saveConfigs").mockImplementationOnce(async (configs) => {
        await save(configs); throw new Error("Configuration write refused");
      });
    try {
      await expect(owner.addConfig(keyed)).rejects.toThrow("Configuration write refused");
      expect(stored.has(apiKeyId)).toBe(false);
      expect(stored.has(userServerTrustSecretId(keyed.id))).toBe(false);
      await expect(readFile(configPath)).rejects.toMatchObject({ code: "ENOENT" });
      expect(constructed).toEqual([]);
    } finally { rename.mockRestore(); }
    const replacement: McpServerConfig = { id: keyed.id, transport: "http", url: "https://different.example.test/mcp" };
    await owner.addConfig(replacement);
    await owner.startServer(replacement.id, userServerFingerprint(replacement));
    expect(constructed.at(-1)).toMatchObject({ url: replacement.url });
    expect(constructed.at(-1)).not.toHaveProperty("apiKey");
  });

  it("restores the old key, trust, exact file and connected runtime after a failed key rotation save", async () => {
    const owner = await connectedOwner();
    const before = await readFile(configPath, "utf8");
    const trust = stored.get(userServerTrustSecretId(keyed.id));
    const rename = vi.spyOn(fileSystem, "rename").mockRejectedValueOnce(new Error("Configuration write refused"));
    const audit = collectPermissionEvents();
    try {
      await expect(owner.setApiKey(keyed.id, "throwaway-new-key")).rejects.toThrow("Configuration write refused");
      expect(await readFile(configPath, "utf8")).toBe(before);
      expect(stored.get(apiKeyId)).toBe(keyed.apiKey);
      expect(stored.get(userServerTrustSecretId(keyed.id))).toBe(trust);
      expect(audit.events.map(entry => entry.event)).toContain("mcp_api_key_write_failed");
      expect(disconnect).not.toHaveBeenCalled();
      expect(connect).toHaveBeenCalledOnce();
      expect(owner.listServers()).toMatchObject([{ id: keyed.id, status: "connected" }]);
    } finally { audit.restore(); rename.mockRestore(); }
  });

  it.each(["secret", "config"] as const)("restores key, trust and file for a fresh start after remove %s failure", async (failure) => {
    const owner = await connectedOwner();
    const before = await readFile(configPath, "utf8");
    const trust = stored.get(userServerTrustSecretId(keyed.id));
    const open = fileSystem.open;
    const stage = failure === "config" ? vi.spyOn(fileSystem, "open").mockImplementation(async (path, flags, mode) => {
      if (String(path).startsWith(`${configPath}.`) && String(path).endsWith(".tmp")) throw new Error("Configuration write refused");
      return open(path, flags, mode);
    }) : undefined;
    if (failure === "secret") secrets.deleteSecret.mockImplementationOnce(async (key) => { stored.delete(key); throw new Error("Secret delete refused"); });
    try {
      await expect(owner.removeConfig(keyed.id)).rejects.toThrow(failure === "config" ? "Configuration write refused" : "Secret delete refused");
      expect(await readFile(configPath, "utf8")).toBe(before);
      expect(stored.get(apiKeyId)).toBe(keyed.apiKey);
      expect(stored.get(userServerTrustSecretId(keyed.id))).toBe(trust);
      expect(disconnect).toHaveBeenCalledExactlyOnceWith(true);
      expect(owner.listServers()).toMatchObject([{ id: keyed.id, status: "disconnected" }]);
      await expect(owner.startServer(keyed.id)).resolves.toEqual({ connected: true });
      expect(connect).toHaveBeenCalledTimes(2);
    } finally { stage?.mockRestore(); }
  });

  it.each(["secret", "config"] as const)("leaves a removed server removed after undo %s failure", async (failure) => {
    const owner = await connectedOwner();
    await owner.removeConfig(keyed.id);
    const before = await readFile(configPath, "utf8");
    const rename = failure === "config" ? vi.spyOn(fileSystem, "rename").mockRejectedValueOnce(new Error("Configuration write refused")) : undefined;
    if (failure === "secret") secrets.setSecret.mockImplementationOnce(async (key, value) => { stored.set(key, value); })
      .mockImplementationOnce(async () => { throw new Error("Trust write refused"); });
    try {
      await expect(owner.undoRemove(keyed.id)).rejects.toThrow(failure === "config" ? "Configuration write refused" : "Trust write refused");
      expect(await readFile(configPath, "utf8")).toBe(before);
      expect(stored.has(apiKeyId)).toBe(false);
      expect(stored.has(userServerTrustSecretId(keyed.id))).toBe(false);
      expect(owner.listServers()).toEqual([]);
      expect(connect).toHaveBeenCalledOnce();
    } finally { rename?.mockRestore(); }
  });

  it("restores exact file bytes when a replacement completed before its failure was reported", async () => {
    const owner = await connectedOwner();
    const before = `\n${JSON.stringify({ servers: [{ ...keyed, apiKey: undefined }] })}\n`;
    await writeFile(configPath, before);
    const trust = stored.get(userServerTrustSecretId(keyed.id));
    const writer = owner as unknown as { saveConfigs(configs: McpServerConfig[]): Promise<void> };
    const save = writer.saveConfigs.bind(owner);
    const spy = vi.spyOn(writer, "saveConfigs").mockImplementationOnce(async (configs) => {
      await save(configs);
      throw new Error("Configuration durability failed");
    });
    try {
      await expect(owner.removeConfig(keyed.id)).rejects.toThrow("Configuration durability failed");
      expect(await readFile(configPath, "utf8")).toBe(before);
      expect(stored.get(apiKeyId)).toBe(keyed.apiKey);
      expect(stored.get(userServerTrustSecretId(keyed.id))).toBe(trust);
      expect(disconnect).toHaveBeenCalledExactlyOnceWith(true);
      expect(owner.listServers()).toMatchObject([{ id: keyed.id, status: "disconnected" }]);
      await expect(owner.startServer(keyed.id)).resolves.toEqual({ connected: true });
      expect(connect).toHaveBeenCalledTimes(2);
    } finally { spy.mockRestore(); }
  });

  it("keeps exact trust binding and connects when app logging throws", async () => {
    const owner = manager();
    await owner.addConfig(config);
    const trusted = vi.fn((_entry: Record<string, unknown>) => { throw new Error("Log sink unavailable"); });
    const capture = watchPermissionEvents((entry) => {
      if (entry.event === "mcp_server_trust_requested") trusted(entry);
    });
    try {
      await expect(owner.startServer(config.id, "stale-fingerprint")).rejects.toThrow("mcp-trust-stale");
      expect(stored.has(userServerTrustSecretId(config.id))).toBe(false);
      expect(connect).not.toHaveBeenCalled();
      const fingerprint = userServerFingerprint(config);
      await expect(owner.startServer(config.id, fingerprint)).resolves.toEqual({ connected: true });
      expect(stored.get(userServerTrustSecretId(config.id))).toBe(fingerprint);
      expect(connect).toHaveBeenCalledOnce();
      expect(trusted).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ serverId: config.id }));
    } finally {
      capture.mockRestore();
    }
  });

  it("never restores an orphan key into a surviving replacement when file recovery fails, including after restart", async () => {
    const replacement: McpServerConfig = { id: config.id, transport: "http", url: "https://different.example.test/mcp", auth: "api-key" };
    const approval = { ...userServerApproval(replacement), userConfigFingerprint: undefined, provenance: undefined, requiredAuth: "none" };
    await writeFile(policyPath, JSON.stringify(policy(true, [approval])));
    stored.set(apiKeyId, "throwaway-orphan-key");
    await writeFile(configPath, JSON.stringify({ servers: [] }));
    const owner = manager();
    const writer = owner as unknown as { saveConfigs(configs: McpServerConfig[]): Promise<void> };
    const save = writer.saveConfigs.bind(owner);
    const saveSpy = vi.spyOn(writer, "saveConfigs").mockImplementationOnce(async (configs) => {
      await save(configs); throw new Error("Configuration durability failed");
    });
    const originalRename = fileSystem.rename.bind(fileSystem);
    const renameSpy = vi.spyOn(fileSystem, "rename").mockImplementationOnce(originalRename)
      .mockRejectedValueOnce(new Error("Configuration recovery refused"));
    try {
      await expect(owner.addConfig(replacement)).rejects.toThrow("mcp-config-recovery-required");
      expect(stored.has(apiKeyId)).toBe(false);
      expect(stored.has(userServerTrustSecretId(replacement.id))).toBe(false);
    } finally { saveSpy.mockRestore(); renameSpy.mockRestore(); }
    const restarted = manager();
    expect(await restarted.loadFromConfig()).toEqual([replacement]);
    await expect(restarted.startServer(replacement.id)).rejects.toThrow("mcp-api-key-required");
    expect(constructed).toEqual([]);
  });

  it("blocks further mutations and connections when compensation cannot restore a secret", async () => {
    const owner = await connectedOwner();
    const before = await readFile(configPath, "utf8");
    secrets.setSecret.mockRejectedValue(new Error("Secret storage unavailable"));
    await expect(owner.setApiKey(keyed.id, "throwaway-new-key")).rejects.toThrow("mcp-config-recovery-required");
    expect(await readFile(configPath, "utf8")).toBe(before);
    await expect(owner.addConfig({ id: "other", transport: "http", url: "https://different.example.test/mcp" })).rejects.toThrow("mcp-config-recovery-required");
    await expect(owner.connectServer(keyed)).rejects.toThrow("mcp-config-recovery-required");
    expect(disconnect).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledOnce();
  });
});

describe("user server credential clearing", () => {
  const keyed: McpServerConfig = { ...config, auth: "api-key", apiKeyEnv: "NOTES_API_KEY", apiKey: "throwaway-reset-key" };
  it("exposes presence only, clears the key, stops the server and preserves reviewed launch trust", async () => {
    const owner = manager();
    await owner.addConfig(keyed);
    await owner.startServer(keyed.id, userServerFingerprint(keyed));
    const trust = stored.get(userServerTrustSecretId(keyed.id));
    const management = await owner.getManagementState();
    expect(management.hasApiKey[keyed.id]).toBe(true);
    expect(JSON.stringify(management)).not.toContain(keyed.apiKey);
    await owner.clearApiKey(keyed.id);
    expect(stored.has("mcp.server.apiKey.local-notes")).toBe(false);
    expect(stored.get(userServerTrustSecretId(keyed.id))).toBe(trust);
    expect((await owner.getManagementState()).hasApiKey[keyed.id]).toBe(false);
    expect(owner.listServers()).toEqual([]);
    expect(disconnect).toHaveBeenCalledOnce();
    await expect(owner.startServer(keyed.id)).rejects.toThrow("mcp-api-key-required");
    await expect(owner.setApiKey(keyed.id, "throwaway-replacement-key")).resolves.toEqual({ connected: true });
    expect(stored.get(userServerTrustSecretId(keyed.id))).toBe(trust);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("preserves the credential and running server if a clear transaction cannot save", async () => {
    const owner = manager();
    await owner.addConfig(keyed);
    await owner.startServer(keyed.id, userServerFingerprint(keyed));
    const before = await readFile(configPath, "utf8");
    const rename = vi.spyOn(fileSystem, "rename").mockRejectedValueOnce(new Error("Configuration write refused"));
    try {
      await expect(owner.clearApiKey(keyed.id)).rejects.toThrow("Configuration write refused");
      expect(await readFile(configPath, "utf8")).toBe(before);
      expect(stored.get("mcp.server.apiKey.local-notes")).toBe(keyed.apiKey);
      expect(disconnect).not.toHaveBeenCalled();
      expect(owner.listServers()).toMatchObject([{ id: keyed.id, status: "connected" }]);
    } finally { rename.mockRestore(); }
  });
});

describe("local route review", () => {
  const local = { ...config, command: process.execPath };
  async function reviewOff() {
    const owner = manager();
    await owner.addConfig(local);
    const { fingerprint, image } = (await owner.getManagementState()).servers[local.id];
    if (!image) throw new Error("Expected a reviewed image");
    return { owner, approve: (present = () => true) => owner.startServer(local.id, fingerprint, { mode: "off", image: image.identity }, present) };
  }

  it.each([true, false])("keeps isolation %s on a command import, but removes the previous approval", async (sandboxEnabled) => {
    const { owner, approve } = await reviewOff();
    if (sandboxEnabled) await owner.startServer(local.id, userServerFingerprint(local), { mode: "on" }, () => true);
    else await approve();
    expect((await owner.getManagementState()).servers[local.id].trusted).toBe(true);
    connect.mockClear();
    const replacement = { ...config, command: "replacement", auth: "none" as const };
    await expect(owner.addConfig(replacement, { replaceExisting: true, keepIsolation: "import" }))
      .resolves.toEqual({ connected: false, requiresTrust: true });
    expect(connect).not.toHaveBeenCalled();
    if (!sandboxEnabled) expect(disconnect).toHaveBeenCalledWith(true);
    expect(stored.has(userServerTrustSecretId(local.id))).toBe(false);
    const reopened = manager();
    expect(await reopened.loadFromConfig()).toEqual([{ ...replacement, sandboxEnabled }]);
    expect((await reopened.getManagementState()).servers[local.id].trusted).toBe(false);
  });

  it("replaces only the imported command's package and trust in a Windows selection", async () => {
    const original = { ...config, sandboxEnabled: false };
    const other = { ...config, id: "other" };
    const key = userServerTrustSecretId(config.id);
    const otherKey = userServerTrustSecretId(other.id);
    const revision = "11111111-1111-1111-1111-111111111111";
    const packages = { [config.id]: { record: { name: config.id } }, other: { record: { name: other.id } } };
    await writeFile(configPath, JSON.stringify({
      version: 2, servers: [original, other], packages, credentials: { [key]: revision, [otherKey]: revision },
    }));
    const windows = vi.spyOn(selection, "usesWindowsMcpSelection").mockReturnValue(true);
    try {
      const changed = { ...config, command: "replacement" };
      await manager().addConfig(changed, { replaceExisting: true, keepIsolation: "import" });
      expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({
        version: 2, servers: [{ ...changed, sandboxEnabled: false }, other],
        packages: { other: packages.other }, credentials: { [otherKey]: revision },
      });
      expect(connect).not.toHaveBeenCalled();
    } finally {
      windows.mockRestore();
    }
  });

  it("preserves a concurrent edit during rollback staging", async () => {
    const { owner, approve } = await reviewOff();
    const edited = JSON.stringify({ servers: [{ ...local, args: ["external"] }] });
    const writer = owner as unknown as { saveConfigs(configs: McpServerConfig[], validate?: () => void): Promise<void> };
    const save = writer.saveConfigs.bind(owner);
    vi.spyOn(writer, "saveConfigs").mockImplementationOnce(async (...args) => {
      await save(...args);
      throw new Error("Configuration durability failed");
    });
    let stages = 0;
    const open = fileSystem.open;
    const stage = vi.spyOn(fileSystem, "open").mockImplementation(async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      if (String(path).startsWith(`${configPath}.`) && String(path).endsWith(".tmp") && ++stages === 2) await writeFile(configPath, edited);
      return handle;
    });
    try {
      await expect(approve()).rejects.toThrow();
      expect(stages).toBe(2);
      expect(await readFile(configPath, "utf8")).toBe(edited);
      await expect(approve()).rejects.toThrow("mcp-config-recovery-required");
    } finally { stage.mockRestore(); }
  });

  it("removes the same definition when Stop clears the client first", async () => {
    const { owner, approve } = await reviewOff();
    await approve();
    const exit = deferred<void>();
    const stopping = deferred<void>();
    disconnect.mockImplementationOnce(async () => { stopping.resolve(); await exit.promise; });
    const stop = owner.killSwitch(local.id);
    await stopping.promise;
    const remove = owner.removeConfig(local.id);
    exit.resolve();
    await Promise.all([stop, remove]);
    expect(disconnect).toHaveBeenCalledOnce();
    expect(owner.listServers()).toEqual([]);
    expect(await owner.getConfigs()).toEqual([]);
  });

  it("refuses a replacement while Remove waits for exit", async () => {
    const { owner, approve } = await reviewOff();
    await approve();
    const exit = deferred<void>();
    const stopping = deferred<void>();
    disconnect.mockImplementationOnce(async () => { stopping.resolve(); await exit.promise; });
    const remove = owner.removeConfig(local.id);
    await stopping.promise;
    try {
      await expect(owner.startServer(local.id, undefined, undefined, () => true)).rejects.toThrow("mcp-stop-timeout");
      expect(connect).toHaveBeenCalledOnce();
    } finally { exit.resolve(); }
    await remove;
    expect(owner.listServers()).toEqual([]);
    expect(await owner.getConfigs()).toEqual([]);
  });

  it("waits for host exit before Remove without locking other config changes", async () => {
    const { owner, approve } = await reviewOff();
    await approve();
    const exit = deferred<void>();
    const stopping = deferred<void>();
    disconnect.mockImplementationOnce(async () => { stopping.resolve(); await exit.promise; throw new Error("exit unverified"); });
    const remove = owner.removeConfig(local.id).then(() => "removed", (error: Error) => error.message);
    await stopping.promise;
    try {
      expect(await owner.getConfigs()).toMatchObject([{ id: local.id }]);
      await expect(owner.addConfig({ ...local, id: "other" })).resolves.toMatchObject({ requiresTrust: true });
    } finally { exit.resolve(); }
    expect(await remove).toBe("exit unverified");
    expect(owner.listServers()).toHaveLength(1);
    await expect(owner.removeConfig(local.id)).rejects.toThrow("exit unverified");
    const restarted = manager();
    await restarted.removeConfig(local.id);
    expect(await restarted.getConfigs()).toMatchObject([{ id: "other" }]);
  });

  it.each(["edit", "owner", "policy"])("refuses a route change after staging loses the %s check", async (cause) => {
    const { owner, approve } = await reviewOff();
    const original = await readFile(configPath, "utf8");
    const edited = JSON.stringify({ servers: [{ ...local, args: ["new"] }] });
    let present = true;
    const open = fileSystem.open;
    const stage = vi.spyOn(fileSystem, "open").mockImplementation(async (path, flags, mode) => {
      const handle = await open(path, flags, mode);
      if (String(path).startsWith(`${configPath}.`) && String(path).endsWith(".tmp")) {
        if (cause === "edit") await writeFile(configPath, edited);
        if (cause === "owner") present = false;
        if (cause === "policy") {
          await writeFile(policyPath, JSON.stringify(policy(false)));
          (owner as unknown as { governance: { reloadPolicy(): void } }).governance.reloadPolicy();
        }
      }
      return handle;
    });
    try {
      await expect(approve(() => present)).rejects.toThrow(/mcp-(trust-stale|owner-required|policy-refused)/);
      expect(await readFile(configPath, "utf8")).toBe(cause === "edit" ? edited : original);
      expect(stored.has(userServerTrustSecretId(local.id))).toBe(false);
      expect(connect).not.toHaveBeenCalled();
    } finally { stage.mockRestore(); }
  });

  it("reads one Windows selection per management request and picks up trust changes on refresh", async () => {
    const owner = manager();
    const other = { ...local, id: "other-notes" };
    const key = userServerTrustSecretId(local.id);
    const revision = "11111111-1111-1111-1111-111111111111";
    const document = (credentials: Record<string, string>) =>
      JSON.stringify({ version: 2, servers: [local, other], credentials, packages: {} });
    stored.set(selection.mcpSelectedCredentialKey(key, revision), userServerFingerprint(local));
    await writeFile(configPath, document({ [key]: revision }));
    const windows = vi.spyOn(selection, "usesWindowsMcpSelection").mockReturnValue(true);
    const parseSelection = vi.spyOn(selection, "parseMcpSelection");
    const reread = vi.spyOn(selection, "readMcpSelection");
    try {
      expect((await owner.getManagementState()).servers).toMatchObject({
        [local.id]: { trusted: true }, [other.id]: { trusted: false },
      });
      expect(parseSelection).toHaveBeenCalledOnce();
      await writeFile(configPath, document({}));
      expect((await owner.getManagementState()).servers[local.id].trusted).toBe(false);
      expect(parseSelection).toHaveBeenCalledTimes(2);
      expect(reread).not.toHaveBeenCalled();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      reread.mockRestore();
      parseSelection.mockRestore();
      windows.mockRestore();
    }
  });

  it("never combines a superseded trust receipt with a replacement selector", async () => {
    const owner = manager();
    const key = userServerTrustSecretId(local.id);
    const document = (revision: string) => JSON.stringify({ version: 2, servers: [local], credentials: { [key]: revision }, packages: {} });
    await writeFile(configPath, document("11111111-1111-1111-1111-111111111111"));
    const windows = vi.spyOn(selection, "usesWindowsMcpSelection").mockReturnValue(true);
    secrets.getSecret.mockImplementationOnce(async () => {
      await writeFile(configPath, document("22222222-2222-2222-2222-222222222222"));
      return userServerFingerprint(local);
    });
    const spawn = vi.fn();
    connect.mockImplementationOnce(async function (this: { admit(): void }) { this.admit(); spawn(); });
    try {
      await expect(owner.connectServer(local)).rejects.toThrow("no longer selected");
      expect(spawn).not.toHaveBeenCalled();
    } finally { windows.mockRestore(); }
  });

  it.each(["darwin", "linux", "win32"] as const)("rechecks an inherited definition inside the ordinary create callback on %s", async platform => {
    const host = process.platform;
    // Only the boot configuration path selects the versioned credential store on Windows.
    vi.stubEnv("AVE_HOME", root);
    const path = selection.mcpSelectionPath(root);
    setProcessPlatform(platform);
    try {
      const owner = makeMcpTrustManager(policyPath, path, secrets);
      await owner.addConfig(config);
      const spawn = vi.fn();
      connect.mockImplementationOnce(async function (this: { admit(): void }) {
        const saved = JSON.parse(await readFile(path, "utf8"));
        saved.servers[0].sandboxEnabled = true;
        await writeFile(path, JSON.stringify(saved));
        this.admit();
        spawn();
      });
      const reason = platform === "win32" ? "MCP configuration is no longer selected" : "mcp-trust-stale";
      await expect(owner.startServer(config.id, userServerFingerprint(config))).rejects.toThrow(reason);
      expect(connect).toHaveBeenCalledOnce();
      expect(spawn).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      setProcessPlatform(host);
    }
  });

  it("holds an Off predecessor across Stop until verified exit before a route edit", async () => {
    const { owner, approve } = await reviewOff();
    await approve();
    const exit = deferred<void>();
    const stopping = deferred<void>();
    disconnect.mockImplementationOnce(async () => {
      stopping.resolve();
      await exit.promise;
    });
    const stop = owner.killSwitch(local.id);
    await stopping.promise;
    const edit = owner.startServer(local.id, userServerFingerprint({ ...local, sandboxEnabled: false }), { mode: "on" }, () => true);
    try {
      await new Promise(resolve => setImmediate(resolve));
      expect(owner.listServers()).toHaveLength(1);
      expect(disconnect).toHaveBeenCalledExactlyOnceWith(true);
    } finally { exit.resolve(); await stop; await edit; }
    expect(owner.listServers()).toHaveLength(0);
  });

  it.each(["Stop", "shutdown"])("saves required isolation but blocks launch if %s cannot prove exit", async action => {
    const { owner, approve } = await reviewOff();
    await approve();
    disconnect.mockRejectedValueOnce(new Error("mcp-stop-unverified: exit unverified"));
    await expect(action === "Stop" ? owner.killSwitch(local.id) : owner.disconnectAll()).rejects.toThrow("exit unverified");
    await expect(owner.startServer(local.id, userServerFingerprint({ ...local, sandboxEnabled: false }),
      { mode: "on" }, () => true)).resolves.toMatchObject({ connected: false, warning: expect.stringContaining("mcp-stop-unverified") });
    expect(owner.listServers()).toHaveLength(1);
    expect((await owner.getConfigs())[0].sandboxEnabled).toBe(true);
    expect(connect).toHaveBeenCalledOnce();
  });

  it("identifies forced local isolation independently of organization policy", async () => {
    const { approve } = await reviewOff();
    setPluginWorkerConfinementRequestedAtBoot(true, true);
    try { await expect(approve()).rejects.toThrow("mcp-isolation-forced"); }
    finally { __resetSandboxRequestedAtBootForTest(); }
  });

  it("rejects invalid or HTTP overrides at save and disk load", async () => {
    const owner = manager();
    for (const raw of [{ ...config, sandboxEnabled: "false" }, { id: "remote", transport: "http", url: "https://example.test", sandboxEnabled: true }]) {
      await expect(owner.addConfig(raw as unknown as McpServerConfig)).rejects.toThrow();
      await writeFile(configPath, JSON.stringify({ servers: [raw] }));
      expect(await owner.loadFromConfig()).toEqual([]);
    }
  });
  it("saves a required route without a holder and rejects a concurrent stale edit", async () => {
    const owner = manager();
    await owner.addConfig(config);
    const approve = () => owner.startServer(config.id, userServerFingerprint(config), { mode: "on" }, () => true);
    const outcomes = await Promise.allSettled([approve(), approve()]);
    expect(outcomes[0]).toEqual({ status: "fulfilled", value: { connected: false, pending: "restart" } });
    expect(outcomes[1]).toMatchObject({ status: "rejected", reason: expect.objectContaining({ message: expect.stringContaining("mcp-trust-stale") }) });
    expect(connect).not.toHaveBeenCalled();
    expect((await owner.loadFromConfig())[0]).toMatchObject({ sandboxEnabled: true });
  });
  it("derives boot demand only from an approved exact required route without writing credentials", async () => {
    const owner = manager();
    await owner.addConfig(config);
    const demand = () => hasMcpHolderDemand(secrets.getSecret, configPath);
    expect(await demand()).toBe(false);
    await owner.startServer(config.id, userServerFingerprint(config), { mode: "on" }, () => true);
    const original = await readFile(configPath, "utf8");
    secrets.setSecret.mockClear();
    expect(await demand()).toBe(true);
    expect(await readFile(configPath, "utf8")).toBe(original);
    const modified = { ...config, sandboxEnabled: true, args: ["changed"] };
    await writeFile(configPath, JSON.stringify({ servers: [modified] }));
    expect(await demand()).toBe(false);
    expect(secrets.setSecret).not.toHaveBeenCalled();
  });
  it("never accepts a plaintext copy of a saved host choice", async () => {
    const owner = manager();
    const local = { ...config, command: process.execPath };
    await owner.addConfig(local);
    const { fingerprint, image } = (await owner.getManagementState()).servers[local.id];
    if (!image) throw new Error("Expected a reviewed image");
    await owner.startServer(local.id, fingerprint, { mode: "off", image: image.identity }, () => true);
    const reopened = makeMcpTrustManager(policyPath, configPath, { ...secrets, getEncryptedSecret: async () => null });
    expect((await reopened.getManagementState()).servers[local.id].trusted).toBe(false);
    await expect(reopened.startServer(local.id, undefined, undefined, () => true)).rejects.toThrow("mcp-trust-required");
  });
  it("retires an unconfined server on key rotation and waits for the next local start", async () => {
    const owner = manager();
    const keyed: McpServerConfig = { ...config, command: process.execPath, auth: "api-key", apiKeyEnv: "NOTES_API_KEY", apiKey: "throwaway-original" };
    await owner.addConfig(keyed);
    const { fingerprint, image } = (await owner.getManagementState()).servers[keyed.id];
    if (!image) throw new Error("Expected a reviewed image");
    await owner.startServer(keyed.id, fingerprint, { mode: "off", image: image.identity }, () => true);
    await expect(owner.setApiKey(keyed.id, "throwaway-replacement")).resolves.toEqual({ connected: false, warning: "mcp-owner-required" });
    expect(disconnect).toHaveBeenCalledWith(true);
    expect(connect).toHaveBeenCalledTimes(1);
    await expect(owner.startServer(keyed.id, undefined, undefined, () => true)).resolves.toEqual({ connected: true });
    expect(constructed.at(-1)?.apiKey).toBe("throwaway-replacement");
  });
  it("keeps a concurrent file edit when the route receipt is being saved", async () => {
    const owner = manager();
    await owner.addConfig(config);
    const edited = { ...config, args: ["changed"] };
    secrets.setSecret.mockImplementationOnce(async (key, value) => {
      stored.set(key, value);
      await writeFile(configPath, JSON.stringify({ servers: [edited] }));
    });
    await expect(owner.startServer(config.id, userServerFingerprint(config), { mode: "on" }, () => true)).rejects.toThrow();
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ servers: [edited] });
    expect(stored.has(userServerTrustSecretId(config.id))).toBe(false);
  });
  it("requires the separate host review and a live local start, including after restart", async () => {
    const owner = manager();
    const local = { ...config, command: process.execPath };
    await owner.addConfig(local);
    const { fingerprint, image } = (await owner.getManagementState()).servers[local.id];
    if (!image) throw new Error("Expected a reviewed image");
    expect(image.path).toBeTruthy();
    await expect(owner.startServer(local.id, fingerprint, { mode: "off", image: image.identity }, () => false)).rejects.toThrow("mcp-owner-required");
    await owner.startServer(local.id, fingerprint, { mode: "off", image: image.identity }, () => true);
    const restarted = manager();
    const saved = (await restarted.loadFromConfig())[0];
    expect(saved.sandboxEnabled).toBe(false);
    await expect(restarted.connectServer(saved)).rejects.toThrow("mcp-owner-required");
    await expect(restarted.startServer(local.id, undefined, undefined, () => true)).resolves.toEqual({ connected: true });
    expect(connect).toHaveBeenCalledTimes(2);
    await writeFile(configPath, JSON.stringify({ servers: [{ ...saved, args: [] }] }));
    await expect(restarted.startServer(local.id, undefined, undefined, () => true)).rejects.toThrow("mcp-trust-required");
  });
});

it("keeps one reviewed filesystem folder and rejects an older access review for an npx server", async () => {
  const owner = manager();
  const server = { ...config, command: "npx", args: ["-y", "@modelcontextprotocol/server-filesystem", root] };
  await owner.addConfig(server);
  const initial = (await owner.getManagementState()).servers[server.id];
  const folder = realpathSync.native(root);
  const access = { sites: ["REGISTRY.NPMJS.ORG."], deniedSites: [], folders: [folder] };
  await owner.startServer(server.id, initial.fingerprint, { mode: "on", access, accessRevision: initial.accessRevision }, () => true);
  const reviewed = (await manager().getManagementState()).servers[server.id];
  expect(reviewed.access).toEqual({ sites: ["registry.npmjs.org"], deniedSites: [], folders: [folder] });
  expect(await hasMcpHolderDemand(secrets.getSecret, configPath)).toBe(true);
  expect(await manager().savedWriteFolders()).toEqual([folder]);
  await owner.startServer(server.id, reviewed.fingerprint, { mode: "on", access: { ...access, folders: [] }, accessRevision: reviewed.accessRevision }, () => true);
  await expect(owner.startServer(server.id, reviewed.fingerprint, { mode: "on", access, accessRevision: reviewed.accessRevision }, () => true))
    .rejects.toThrow("mcp-trust-stale");
});

it("lists the saved folders of a contributed server and fails when the server configuration cannot be read", async () => {
  await manager().addConfig({ ...config, command: process.execPath });
  const { servers } = await manager().getManagementState();
  const folder = join(realpathSync.native(root), "shared");
  await mkdir(folder);
  const review = servers[config.id];
  await manager().startServer(config.id, review.fingerprint, { mode: "on", accessRevision: review.accessRevision,
    access: { sites: [], deniedSites: [], folders: [folder] } }, () => true);
  const receipt = stored.get(userServerTrustSecretId(config.id));
  if (!receipt) throw new Error("Expected a saved receipt");
  await writeFile(configPath, JSON.stringify({ servers: [] }));
  expect(await manager().savedWriteFolders()).toEqual([]);
  const file = agentPluginContributionTrustFile("mcpServer");
  const owner = { pluginId: "sample", pluginVersion: "1.0.0", generationId: "a".repeat(64), localId: "server", fingerprint: "b".repeat(64) };
  try {
    const store = new PluginContributionTrustStore("mcpServer", file);
    store.approve(owner, "c".repeat(64));
    store.setMcpAccess(owner, receipt);
    expect(await manager().savedWriteFolders()).toEqual([folder]);
  } finally { await rm(file, { force: true }); }
  await writeFile(configPath, "{ broken");
  await expect(manager().savedWriteFolders()).rejects.toThrow("cannot be read");
});

it("keeps a private profile through a host-route change and removal while pinning the approved folder", async () => {
  const owner = manager();
  const server = { ...config, command: process.execPath };
  const folder = join(realpathSync.native(root), "approved");
  await mkdir(folder);
  await owner.addConfig(server);
  const review = (await owner.getManagementState()).servers[server.id];
  const scope = { sites: [], deniedSites: [], folders: [folder] };
  const approve = (current: typeof review) => owner.startServer(server.id, current.fingerprint,
    { mode: "on", access: scope, accessRevision: current.accessRevision }, () => true);
  await approve(review);
  const trustKey = userServerTrustSecretId(server.id);
  const receipt = readMcpAccess(stored.get(trustKey) ?? null);
  if (!receipt) throw new Error("Expected a confined access receipt");
  const profile = await openMcpAccess(receipt, () => {});
  const cacheFile = join(profile.home, "cache-marker");
  await writeFile(cacheFile, "keep");
  await rename(folder, `${folder}-old`);
  await mkdir(folder);
  expect(() => profile.assertCurrent()).toThrow("invalid-mcp-access");
  const on = (await owner.getManagementState()).servers[server.id];
  if (!on.image) throw new Error("Expected an executable identity");
  await owner.startServer(server.id, on.fingerprint, { mode: "off", image: on.image.identity }, () => true);
  const off = (await owner.getManagementState()).servers[server.id];
  await approve(off);
  expect(readMcpAccess(stored.get(trustKey) ?? null)?.key).toBe(receipt.key);
  await owner.removeConfig(server.id);
  await owner.addConfig(server);
  await approve((await owner.getManagementState()).servers[server.id]);
  expect(readMcpAccess(stored.get(trustKey) ?? null)?.key).not.toBe(receipt.key);
  expect(await readFile(cacheFile, "utf8")).toBe("keep");
});

it("names the reason a write folder is refused", async () => {
  const base = realpathSync.native(root);
  const home = join(base, "ave-home");
  const inside = join(home, "mcp-data", "notes");
  await mkdir(inside, { recursive: true });
  await mkdir(join(base, "work"));
  vi.stubEnv("AVE_HOME", home);
  try {
    const review = (folder: string) => prepareMcpAccess({ sites: [], deniedSites: [], folders: [folder] }, "trust", "definition", "");
    for (const folder of [inside, home, base]) await expect(review(folder)).rejects.toThrow("mcp-access-ave-home:");
    await expect(review(join(base, "absent"))).rejects.toThrow("mcp-access-folder-missing:");
    await expect(review(parse(base).root)).rejects.toThrow("invalid-mcp-access:");
    await expect(review("relative")).rejects.toThrow("invalid-mcp-access:");
    expect((await review(join(base, "work"))).scope.folders).toEqual([join(base, "work")]);
  } finally { vi.unstubAllEnvs(); }
});

it("marks isolation's own refusal on the server's row and throws it unchanged", async () => {
  const owner = manager();
  await owner.addConfig(config);
  const refusal = new MxcCapabilityUnavailableError("probe failed");
  connect.mockRejectedValueOnce(refusal);
  await expect(owner.startServer(config.id, userServerFingerprint(config))).rejects.toBe(refusal);
  expect(owner.listServers().find(row => row.id === config.id)).toMatchObject({ status: "error", lastError: "mcp-isolation-refused: probe failed" });
});
