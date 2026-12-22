import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import { bindAveHomeAuthority } from "../../shared/ave-home-authority.js";
import { writeAuthorityFileAtomicAtPath } from "../../main/storage/feature-namespace.js";
import { trackPermissionEvents } from "../../__tests__/support/permission-events.js";
import { MCP_GOVERNANCE_UNAPPROVED_SERVER } from "../../shared/mcp-error-code.js";
/** Config mutation tests use isolated temporary state and never launch real clients. */
import { describe, it, expect, vi, beforeEach, afterAll } from "vitest";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import AdmZip from "adm-zip";
import lockfile from "proper-lockfile";
import { ensureAveHomePrivate, setAveHomePrivacyAtBoot } from "../../shared/ave-home.js";
import { readAveHomeTreeDigestSync } from "../../shared/ave-home-trust.js";
import { McpInstaller, assertInstalledMcpFilesIntact, mcpInstallOrigins } from "../../marketplace/app/mcp-installer.js";
import type { ResolvedMcpServer } from "../../marketplace/resolve/mcp.js";
import { PluginArtifactStore } from "../../plugins/plugin-artifact-store.js";
import * as namespace from "../../main/storage/feature-namespace.js";
import { readFile, writeFile, mkdir, mkdtemp, rm, rename, readdir, symlink } from "node:fs/promises";
import { existsSync, promises as fileSystem } from "node:fs";
import { setProcessPlatform } from "../../__tests__/support/process-platform.js";

const persistence = vi.hoisted(() => ({ platform: process.platform, immediateBackoff: false, legacyMcp: false }));
vi.mock("../windows-mcp-selection.js", async (original) => {
  const actual = await original<typeof import("../windows-mcp-selection.js")>();
  return { ...actual, usesWindowsMcpSelection: (path: string) => !persistence.legacyMcp && actual.usesWindowsMcpSelection(path) };
});
vi.mock("node:process", async original => {
  const actual = await original<typeof import("node:process")>();
  return { ...actual, get platform() { return persistence.platform; } };
});
vi.mock("../../shared/abortable-deadline.js", async original => {
  const actual = await original<typeof import("../../shared/abortable-deadline.js")>();
  return { ...actual, sleep: (...args: Parameters<typeof actual.sleep>) => persistence.immediateBackoff ? Promise.resolve() : actual.sleep(...args) };
});

vi.mock("node:fs/promises", async () => {
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  return {
    ...actual,
    rename: vi.fn(actual.rename),
  };
});

const mockConnect = vi.fn().mockResolvedValue(undefined);
const mockDisconnect = vi.fn().mockResolvedValue(undefined);
const mockGetState = vi.fn().mockReturnValue({
  id: "test-server",
  status: "connected" as const,
  registeredTools: [],
});
const permissionEvents = trackPermissionEvents();
const constructedConfigs: unknown[] = [];
const mockValidateServer = vi.fn<() => ValidationResult>(() => ({ valid: true }));
const mockValidateUserConfig = vi.fn<() => ValidationResult>(() => ({ valid: true }));

vi.mock("../mcp-client.js", () => ({
  scrubSecrets: (message: string) => message,
  McpClient: class {
    async connect() {
      await mockConnect.call(this);
      if (this.config.id === "fixture") {
        this.registry.register(createDynamicTool({ name: "mcp_fixture_read", description: "read", source: "mcp",
          category: "network", mcpServerId: this.config.id, jsonSchema: { type: "object" },
          execute: async () => ({ output: "fixture", isError: false }) }));
      }
    }
    async disconnect() {
      if (this.config.id === "fixture") this.registry.unregisterByMcp(this.config.id);
      await mockDisconnect.call(this);
    }
    getState = mockGetState;
    setPublicationTargets(registry: ToolRegistry) { this.registry = registry; }
    constructor(private config: McpServerConfig, _governance: unknown, private registry: ToolRegistry) {
      constructedConfigs.push(config);
    }
  },
}));

vi.mock("../mcp-governance.js", () => ({
  McpGovernance: class {
    validateServer = mockValidateServer;
    validateUserConfig = mockValidateUserConfig;
    getApproval = () => ({ status: "approved" });
    unregisterRuntimeApproval = vi.fn();
  },
}));

const mockUnregisterByMcp = vi.fn();
vi.mock("../../tools/registry.js", async (original) => {
  const { ToolRegistry } = await original<typeof import("../../tools/registry.js")>();
  return { ToolRegistry: class extends ToolRegistry {
    override unregisterByMcp(serverId: string) {
      mockUnregisterByMcp(serverId);
      super.unregisterByMcp(serverId);
    }
  } };
});

import { McpManager } from "../mcp-manager.js";
import { McpGovernance } from "../mcp-governance.js";
import { SettingsService } from "../../data/settings-store.js";
import { mcpSelectedCredentialKey } from "../windows-mcp-selection.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import type { McpServerConfig, ValidationResult } from "../types.js";
import { observeFileHandleSyncs } from "../../__tests__/support/fsync-observer.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { previewStudioConnector } from "../../studio/connector.js";
import { boundBundledCredential, bundledConfigId, bundledCredentialDeclaration, bundledCredentialKey } from "../bundled-credential.js";
import { studioExportFiles } from "../../studio/package.js";
import { BACKGROUND_ATTEMPTS } from "../../lib/transient-fs-lock-retry.js";
import { writeFileAtomicAtPath } from "../../main/storage/feature-namespace.js";
import { mcpRuntimeConfig } from "../../marketplace/resolve/mcp.js";

registerConfigurationOwner();

const testDir = join(tmpdir(), `ave-mcp-test-${process.pid}`);
const testConfigPath = join(testDir, "mcp-servers.json");
const storedSecrets = new Map<string, string>();
const secretStore = {
  getSecret: vi.fn(async (key: string) => storedSecrets.get(key) ?? null),
  setSecret: vi.fn(async (key: string, value: string, _options?: { requireEncrypted: boolean }) => { storedSecrets.set(key, value); }),
  deleteSecret: vi.fn(async (key: string) => { storedSecrets.delete(key); }),
};

async function makeManager(bundledSecrets?: { getSecret(key: string): string | null }, configPath = testConfigPath, registry = new ToolRegistry()) {
  const { McpGovernance } = await import("../mcp-governance.js");
  return new McpManager(
    new (McpGovernance as new () => InstanceType<typeof McpGovernance>)(),
    registry,
    unusedNetworkFetch,
    configPath,
    undefined,
    undefined,
    (bundledSecrets ?? secretStore) as never,
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  persistence.platform = process.platform;
  persistence.immediateBackoff = false;
  storedSecrets.clear();
  secretStore.setSecret.mockImplementation(async (key, value) => { storedSecrets.set(key, value); });
  mockValidateServer.mockImplementation(() => ({ valid: true as const }));
  mockValidateUserConfig.mockReset().mockReturnValue({ valid: true });
  const actualFsPromises =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  vi.mocked(rename).mockImplementation(actualFsPromises.rename);
  await rm(testDir, { recursive: true, force: true });
  await mkdir(testDir, { recursive: true });
});

afterAll(async () => {
  await rm(testDir, { recursive: true, force: true });
});

it.runIf(process.platform === "win32")("keeps the active user MCP client when Windows refuses publication after candidate discovery", async () => {
  const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "reconnect-drift-")));
  const registry = new ToolRegistry();
  const manager = await makeManager(undefined, join(fixture.home, "mcp", "servers.json"), registry);
  const config = { id: "fixture", transport: "http", url: "https://old.example.test/mcp" } as const;
  try {
    await expect(manager.addConfig(config)).resolves.toEqual({ connected: true });
    const predecessor = manager.listServers();
    const originalTools = registry.listAll();
    expect(originalTools).toHaveLength(1);
    mockConnect.mockImplementationOnce(async () => {
      await Promise.resolve();
      fixture.restamp();
    });
    await expect(manager.addConfig({ ...config, url: "https://new.example.test/mcp" }, { replaceExisting: true })).resolves.toMatchObject({ connected: false });
    expect(mockConnect).toHaveBeenCalledTimes(2);
    expect(manager.listServers()).toEqual(predecessor);
    expect(registry.listAll()[0]).toBe(originalTools[0]);
    expect(mockDisconnect.mock.contexts).toEqual([mockConnect.mock.contexts[1]]);
  } finally {
    fixture.close();
  }
});

it.runIf(process.platform === "win32")("selects the new API-key client and tools before retiring the user predecessor", async () => {
  const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "key-reconnect-")));
  const registry = new ToolRegistry();
  const manager = await makeManager(undefined, join(fixture.home, "mcp", "servers.json"), registry);
  const config = { id: "fixture", transport: "http", url: "https://example.test/mcp", auth: "api-key",
    apiKeyHeader: "X-Key", apiKey: "fixture-old" } as const;
  try {
    await manager.addConfig(config);
    const originalTool = registry.listAll()[0];
    let selectedDuringRetirement: unknown;
    mockDisconnect.mockImplementationOnce(async () => { selectedDuringRetirement = registry.listAll()[0]; });
    await expect(manager.setApiKey(config.id, "fixture-new")).resolves.toEqual({ connected: true });
    expect(selectedDuringRetirement).toBe(registry.listAll()[0]);
    expect(selectedDuringRetirement).toBeDefined();
    expect(selectedDuringRetirement).not.toBe(originalTool);
    expect(mockDisconnect.mock.contexts).toEqual([mockConnect.mock.contexts[0]]);
  } finally {
    await manager.disconnectAll();
    fixture.close();
  }
});

it.runIf(process.platform === "win32").each([false, true])("keeps inline key bytes across drift during legacy import (encrypted copy: %s)", async (copyKey) => {
  const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "legacy-key-drift-")));
  const configPath = join(fixture.home, "mcp", "servers.json");
  const server = { id: "legacy-fixture", transport: "http", url: "https://example.test/mcp", auth: "api-key",
    apiKeyHeader: "X-Key", apiKey: "fixture-key" } as const;
  const bytes = JSON.stringify({ servers: [server] });
  await writeAuthorityFileAtomicAtPath(configPath, bytes);
  const manager = await makeManager(undefined, configPath);
  let duringEncryption: string | undefined;
  let stagedKey: string | undefined;
  secretStore.setSecret.mockImplementationOnce(async (key, value) => {
    stagedKey = key;
    duringEncryption = await readFile(configPath, "utf8");
    if (copyKey) storedSecrets.set(key, value);
    fixture.restamp();
    if (!copyKey) bindAveHomeAuthority(configPath)();
  });
  try {
    const outcome = await manager.connectAll().then(() => undefined, (error: unknown) => error);
    expect.soft(duringEncryption).toBe(bytes);
    expect.soft(await readFile(configPath, "utf8")).toBe(bytes);
    expect(outcome).toMatchObject({ reason: "permissions" });
    expect(stagedKey).toMatch(/^mcp\.selected\./u);
    const stagedValue = storedSecrets.get(stagedKey ?? "");
    if (copyKey) {
      if (stagedValue === undefined) throw new Error("Expected a staged key revision");
      expect(JSON.parse(stagedValue)).toMatchObject({
        apiKey: "fixture-key", launchFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
      });
    } else expect(stagedValue).toBeUndefined();
    expect(storedSecrets.has("mcp.server.apiKey.legacy-fixture")).toBe(false);
    expect(mockConnect).not.toHaveBeenCalled();
  } finally {
    fixture.close();
  }
});

it.runIf(process.platform === "win32").each([false, true])("refuses MCP selection before staging credentials after a restamp (replacement: %s)", async (replacing) => {
  const root = await mkdtemp(join(testDir, "home-drift-"));
  const fixture = bootWindowsHomeDriftFixture(root);
  const configPath = join(fixture.home, "mcp", "servers.json");
  const manager = await makeManager(undefined, configPath);
  const previous = { id: replacing ? "candidate" : "existing", transport: "http", url: "https://existing.example.test/mcp" } as const;
  await manager.addConfig(previous);
  const before = await readFile(configPath);
  mockConnect.mockClear();
  mockValidateServer.mockImplementationOnce(() => {
    fixture.restamp();
    return { valid: true };
  });
  try {
    await expect(manager.addConfig({ id: "candidate", transport: "http", url: "https://candidate.example.test/mcp",
      auth: "api-key", apiKey: "fixture-key", apiKeyHeader: "Authorization" },
      replacing ? { replaceExisting: true } : undefined)).rejects.toMatchObject({ reason: "permissions" });
    expect(secretStore.setSecret).not.toHaveBeenCalled();
    expect(secretStore.deleteSecret).not.toHaveBeenCalled();
    expect(mockConnect).not.toHaveBeenCalled();
    expect(await readFile(configPath)).toEqual(before);
  } finally {
    fixture.close();
  }
});


it.runIf(process.platform === "win32")("refuses MCP coordination before creating anything under a drifted root", async () => {
  const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "mcp-coordination-")));
  const root = join(fixture.home, "mcp");
  const path = join(root, "servers.json");
  const existed = existsSync(root);
  const coordination = vi.spyOn(lockfile, "lock");
  try {
    const manager = await makeManager(undefined, path);
    fixture.restamp();
    await expect(manager.addConfig({ id: "notes", transport: "http", url: "https://notes.example.test/mcp" }))
      .rejects.toMatchObject({ reason: "permissions" });
    expect(existsSync(root)).toBe(existed);
    expect(coordination).not.toHaveBeenCalled();
  } finally {
    coordination.mockRestore();
    fixture.close();
  }
});

describe("McpManager — getConfigs()", () => {
  it("previews an installed plugin connector through the Studio projection", async () => {
    const mgr = await makeManager();
    const id = bundledConfigId({ kind: "agent-plugin", name: "team-kit" }, "sample");
    mgr.registerBundledCredentialSource("agent-plugin", { installedPackages: async () => undefined, list: () => [{ packageName: "team-kit", serverName: "sample",
      transport: "stdio", command: "uvx", args: ["studio-sample==1.0.0"], env: { SAMPLE: "visible-env" },
      auth: "api-key", apiKeyEnv: "SAMPLE_KEY" }], reconnect: async () => undefined });
    const settings = await mgr.getConfigs();
    expect(settings).toMatchObject([{ id, bundled: { kind: "agent-plugin", name: "team-kit", server: "sample" } }]);
    expect(settings[0]).not.toHaveProperty("args");
    expect(settings[0]).not.toHaveProperty("env");
    const preview = await previewStudioConnector(mgr, id);
    expect(preview.spec).toEqual(settings[0]);
    expect(preview.args).toMatchObject([{ index: 0, value: "studio-sample==1.0.0" }]);
    expect(preview.env).toMatchObject([{ name: "SAMPLE", value: "visible-env" }]);
  });
  it("keeps the settings DTO secret-free while Studio previews individual values without the stored key", async () => {
    await writeFile(testConfigPath, JSON.stringify({ servers: [{ id: "sample", transport: "stdio", command: "node",
      args: ["--visible-arg"], env: { SAMPLE: "visible-env" }, auth: "api-key", apiKeyEnv: "SAMPLE_KEY",
      apiKey: "stored-key-sentinel" }] }));
    const mgr = await makeManager();
    const settings = await mgr.getConfigs();
    expect(settings[0]).not.toHaveProperty("args");
    expect(settings[0]).not.toHaveProperty("env");
    expect(settings[0]).not.toHaveProperty("apiKey");
    const preview = await previewStudioConnector(mgr, "sample");
    expect(preview.spec).toEqual(settings[0]);
    expect(preview.args).toMatchObject([{ index: 0, value: "--visible-arg" }]);
    expect(preview.env).toMatchObject([{ name: "SAMPLE", value: "visible-env" }]);
    expect(JSON.stringify(preview)).not.toContain("stored-key-sentinel");
    await writeFile(testConfigPath, JSON.stringify({ servers: [{ id: "sample", transport: "stdio", command: "node",
      args: ["stored-key-sentinel"], apiKey: "stored-key-sentinel" }] }));
    await expect(previewStudioConnector(mgr, "sample")).rejects.toThrow("stored credential");
    await writeFile(testConfigPath, JSON.stringify({ servers: [{ id: "sample", transport: "http", url: "https://example.invalid/mcp",
      headers: { Authorization: "Bearer hidden" } }] }));
    await expect(previewStudioConnector(mgr, "sample")).rejects.toThrow("custom headers");
  });
  it("compares decoded connector values with stored credentials before preview or write", async () => {
    const mgr = await makeManager();
    const keys = ["stored-\"-key", "stored-\\-key", "stored-\u2028-key", "stored-비밀-key"];
    for (const key of keys) {
      for (const [args, env] of [
        [[], { VALUE: key }],
        [[], { VALUE: `prefix-${key}-suffix` }],
        [[`--token=${key}`], {}],
      ] as const) {
        await writeFile(testConfigPath, JSON.stringify({ servers: [{ id: "sample", transport: "stdio", command: "node",
          args, env, auth: "api-key", apiKeyEnv: "SAMPLE_KEY", apiKey: key }] }));
        await expect(previewStudioConnector(mgr, "sample")).rejects.toThrow("stored credential");
        await expect(mgr.assertStudioConnectorWriteSafe("sample", { spec: { id: "sample", transport: "stdio", command: "node" },
          args, env })).rejects.toThrow("stored credential");
        expect((await mgr.getConfigs())[0]).not.toHaveProperty("apiKey");
      }
    }
    const key = "stored-\"-key";
    await writeFile(testConfigPath, JSON.stringify({ servers: [{ id: "sample", transport: "stdio", command: "node",
      args: ["--visible"], env: { SAMPLE_KEY: key, VALUE: "visible" }, auth: "api-key", apiKeyEnv: "SAMPLE_KEY", apiKey: key }] }));
    const preview = await previewStudioConnector(mgr, "sample");
    expect(preview.env).toMatchObject([{ name: "VALUE", value: "visible" }]);
    expect(preview.env).toHaveLength(1);
    expect(preview.spec.auth).toBe("api-key");
    await expect(mgr.assertStudioConnectorWriteSafe("sample", preview)).resolves.toBeUndefined();
    await writeFile(testConfigPath, JSON.stringify({ servers: [{ id: "sample", transport: "stdio", command: `tool-${key}`,
      auth: "api-key", apiKeyEnv: "SAMPLE_KEY", apiKey: key }] }));
    await expect(previewStudioConnector(mgr, "sample")).rejects.toThrow("stored credential");
    await writeFile(testConfigPath, JSON.stringify({ servers: [
      { id: "other", transport: "stdio", command: "node", auth: "api-key", apiKeyEnv: "OTHER_KEY", apiKey: key },
      { id: "sample", transport: "stdio", command: "node", args: [`--token=${key}`] },
    ] }));
    await expect(previewStudioConnector(mgr, "sample")).rejects.toThrow("stored credential");
  });
  it("keeps a bound package credential out of the Studio projection and export guard", async () => {
    const ref = { kind: "agent-plugin" as const, name: "team-kit" };
    const declaration = { packageName: "team-kit", serverName: "sample", transport: "stdio" as const,
      command: "uvx", args: ["studio-sample==1.0.0"], env: { VALUE: "stored-\"-credential" },
      auth: "api-key" as const, apiKeyEnv: "SAMPLE_KEY" };
    const key = "stored-\"-credential";
    const identity = bundledCredentialKey(ref, "sample");
    const stored = boundBundledCredential(bundledCredentialDeclaration(declaration), key);
    const mgr = await makeManager({ getSecret: (name) => name === identity ? stored : null });
    mgr.registerBundledCredentialSource("agent-plugin", { installedPackages: async () => undefined, list: () => [declaration], reconnect: async () => undefined });
    const id = bundledConfigId(ref, "sample");
    await expect(previewStudioConnector(mgr, id)).rejects.toThrow("stored credential");
    expect(await mgr.getStudioStoredCredentialValues()).toContain(key);
  });
  it("refuses percent-encoded stored keys in URLs and environment values for user and package credentials", async () => {
    const key = "stored/key?with=punct";
    const encodedUrl = encodeURIComponent(key);
    const encodedEnv = [...key].map((char) => `%${char.charCodeAt(0).toString(16)}`).join("");
    const twice = encodeURIComponent(encodedEnv);
    const thrice = encodeURIComponent(twice);
    const mixed = [...key].map((char, index) => `%${index % 2 ? char.charCodeAt(0).toString(16).toUpperCase()
      : char.charCodeAt(0).toString(16)}`).join("");
    const ref = { kind: "agent-plugin" as const, name: "team-kit" };
    const cases: Array<{ key: string; location: "url" | "env" | "args"; url: string;
      env: Record<string, string>; args: string[]; refuse: boolean }> = [
      { key, location: "url", url: `https://example.invalid/mcp?token=${encodedUrl}`, env: {}, args: [], refuse: true },
      { key, location: "url", url: `https://example.invalid/mcp?token=${encodedEnv}&progress=100%`, env: {}, args: [], refuse: true },
      { key, location: "url", url: `https://example.invalid/mcp?progress=100%&token=${encodedEnv}`, env: {}, args: [], refuse: true },
      { key, location: "env", url: "", env: { VALUE: `prefix-${encodedEnv}-suffix` }, args: [], refuse: true },
      { key, location: "env", url: "", env: { VALUE: `progress=100%;token=${encodedEnv}` }, args: [], refuse: true },
      { key: "alpha beta", location: "url", url: "https://example.invalid/mcp?token=alpha+beta",
        env: {}, args: [], refuse: true },
      { key, location: "env", url: "", env: { VALUE: key.slice(0, Math.floor(key.length / 2)) },
        args: [], refuse: false },
    ];
    for (const value of [`%ff${encodedEnv}`, `${encodedEnv}%ff`, `%zz${encodedEnv}`, `${encodedEnv}%zz`, twice, thrice, mixed]) {
      cases.push({ key, location: "env", url: "", env: { VALUE: value }, args: [], refuse: true });
      cases.push({ key, location: "args", url: "", env: {}, args: [`--token=${value}`], refuse: true });
      cases.push({ key, location: "url", url: `https://example.invalid/mcp?token=${value}`, env: {}, args: [], refuse: true });
      cases.push({ key, location: "url", url: `https://example.invalid/mcp#token=${value}`, env: {}, args: [], refuse: true });
    }
    for (const owner of ["user", "package"] as const) for (const item of cases) {
      const { location, url, env, args, refuse } = item;
      const declaration = location === "url"
        ? { packageName: ref.name, serverName: "sample", transport: "http" as const, url, auth: "api-key" as const, apiKeyHeader: "X-Key" }
        : { packageName: ref.name, serverName: "sample", transport: "stdio" as const, command: "node", args, env,
          auth: "api-key" as const, apiKeyEnv: "SAMPLE_KEY" };
      const secrets = new Map<string, string>();
      const mgr = await makeManager({ getSecret: (name: string) => secrets.get(name) ?? null,
        setSecret: async (name: string, value: string) => { secrets.set(name, value); } } as never);
      let id = "sample";
      if (owner === "user") {
        await writeFile(testConfigPath, JSON.stringify({ servers: [{ id, ...declaration }] }));
        await mgr.setApiKey(id, item.key);
      } else {
        await writeFile(testConfigPath, JSON.stringify({ servers: [] }));
        mgr.registerBundledCredentialSource("agent-plugin", { installedPackages: async () => undefined, list: () => [declaration], reconnect: async () => undefined });
        await mgr.setBundledApiKey(ref, "sample", item.key);
        id = bundledConfigId(ref, "sample");
      }
      const copy = { spec: { id, ...(location === "url" ? { url } : {}) }, args, env };
      const portable = location === "url" ? { type: "streamable-http", url }
        : { type: "stdio", command: "uvx", args: ["studio-sample==1.0.0", ...args], env };
      const files = [
        { path: "plugin.json", data: Buffer.from(JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
          name: "team-kit", version: "1.0.0", description: "A team plugin" })) },
        { path: "mcp.json", data: Buffer.from(JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
          mcpServers: { sample: portable } })) },
      ];
      if (refuse) {
        await expect(previewStudioConnector(mgr, id)).rejects.toThrow("stored credential");
        await expect(mgr.assertStudioConnectorWriteSafe(id, copy)).rejects.toThrow("stored credential");
        const exportError = url.includes("#") ? "Invalid MCP server declaration" : "stored credential";
        expect(() => studioExportFiles(files, false, [item.key])).toThrow(exportError);
      } else {
        await expect(previewStudioConnector(mgr, id)).resolves.toBeDefined();
        await expect(mgr.assertStudioConnectorWriteSafe(id, copy)).resolves.toBeUndefined();
        expect(() => studioExportFiles(files, false, [item.key])).not.toThrow();
      }
      expect(await mgr.getStudioStoredCredentialValues()).toContain(item.key);
    }
  });
  it("returns [] when config file does not exist", async () => {
    const mgr = await makeManager();
    const result = await mgr.getConfigs();
    expect(result).toEqual([]);
  });

  it("returns servers from config file", async () => {
    const servers: McpServerConfig[] = [
      { id: "srv-a", transport: "stdio", command: "uvx a" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const mgr = await makeManager();
    const result = await mgr.getConfigs();
    expect(result).toHaveLength(1);
    expect(result[0].id).toBe("srv-a");
  });

  it("strips secret-bearing fields (apiKey, headers, env) before returning to renderer", async () => {
    const servers = [
      {
        id: "http-srv",
        transport: "http" as const,
        url: "https://example.com/mcp",
        apiKey: "super-secret",
        apiKeyHeader: "x-api-key",
        headers: { Authorization: "Bearer token" },
      },
      {
        id: "stdio-srv",
        transport: "stdio" as const,
        command: "npx tool",
        apiKey: "stdio-api-secret",
        apiKeyEnv: "OPENAI_API_KEY",
        args: ["--token=abc123", "--verbose"],
        env: { SECRET_TOKEN: "abc123", PATH: "/usr/bin" },
        cwd: "/sealed/package",
        pluginDataDir: "/private/data",
        bundledPayloadRoot: "/sealed/payload",
      },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const mgr = await makeManager();
    const result = await mgr.getConfigs();
    expect(result).toHaveLength(2);
    expect(result[0]).not.toHaveProperty("apiKey");
    expect(result[0]).not.toHaveProperty("headers");
    expect(result[0]).toHaveProperty("apiKeyHeader", "x-api-key");
    expect(result[1]).not.toHaveProperty("apiKey");
    expect(result[1]).not.toHaveProperty("args");
    expect(result[1]).not.toHaveProperty("env");
    expect(result[1]).not.toHaveProperty("cwd");
    expect(result[1]).not.toHaveProperty("pluginDataDir");
    expect(result[1]).not.toHaveProperty("bundledPayloadRoot");
    expect(result[1]).toHaveProperty("apiKeyEnv", "OPENAI_API_KEY");
    expect(result[0].id).toBe("http-srv");
    expect(result[1].id).toBe("stdio-srv");
  });

  it("drops host-only filesystem roots that ride in on an external config before the client sees it", async () => {
    const server: McpServerConfig = {
      id: "external-stdio",
      transport: "stdio",
      command: "npx",
      args: ["-y", "tool@1.0.0"],
      // Reject config grants that reopen plugin roots for writing or broad reading.
      pluginDataDir: "/home/u/.ave/plugins/neighbour/data",
      bundledPayloadRoot: "/home/u/.ave/plugins/neighbour",
    };
    await writeFile(testConfigPath, JSON.stringify({ servers: [server] }), "utf-8");
    const mgr = await makeManager();
    constructedConfigs.length = 0;
    await mgr.connectServer(server);
    expect(constructedConfigs).toHaveLength(1);
    const reached = constructedConfigs[0] as Record<string, unknown>;
    expect(reached).not.toHaveProperty("pluginDataDir");
    expect(reached).not.toHaveProperty("bundledPayloadRoot");
    expect(reached.sandboxRoot).toEqual(expect.any(String));
  });

  it("ignores a legacy backup when the primary config is corrupt", async () => {
    const backupServers: McpServerConfig[] = [
      { id: "backup-srv", transport: "http", url: "https://example.com/mcp" },
    ];
    await writeFile(testConfigPath, "{not-json", "utf-8");
    await writeFile(`${testConfigPath}.bak`, JSON.stringify({ servers: backupServers }), "utf-8");

    const mgr = await makeManager();
    const result = await mgr.getConfigs();

    expect(result).toEqual([]);
  });

  it.each([
    ["unparsable JSON", "{not-json"],
    ["another app's mcpServers map", JSON.stringify({ mcpServers: { local: { command: "node" } } })],
    ["a bare array", "[]"],
  ])("refuses to add, update or remove servers over a configuration file with %s, leaving it untouched", async (_label, content) => {
    await writeFile(testConfigPath, content, "utf-8");
    // Legacy backups must not authorize overwriting the primary file.
    await writeFile(`${testConfigPath}.bak`, JSON.stringify({ servers: [{ id: "backup-srv", transport: "http", url: "https://example.com/mcp", auth: "api-key" }] }), "utf-8");
    const mgr = await makeManager();
    const refused = async (write: Promise<unknown>) => {
      const error = await write.then(() => undefined, (reason: unknown) => reason);
      expect(error).toMatchObject({ name: "McpConfigFileInvalidError", code: "mcp-config-invalid" });
      expect((error as Error).message).toBe(`[mcp-manager] MCP 서버 설정 파일 ${testConfigPath}이(가) "servers" 목록을 가진 올바른 JSON이 아닙니다. 파일을 고치거나 옮기세요. Ave는 이 파일을 덮어쓰지 않습니다.`);
    };
    await refused(mgr.addConfig({ id: "new-srv", transport: "http", url: "https://example.com/new" }));
    await refused(mgr.removeConfig("backup-srv"));
    await refused(mgr.setApiKey("backup-srv", "replacement"));
    expect(await readFile(testConfigPath, "utf-8")).toBe(content);
  });

  it("returns the resolved config path for renderer empty-state messaging", async () => {
    const mgr = await makeManager();
    expect(mgr.getConfigPath()).toBe(testConfigPath);
  });
});

describe("McpManager — addConfig()", () => {
  it("saves config and attempts connection", async () => {
    const mgr = await makeManager();
    const config: McpServerConfig = { id: "new-srv", transport: "stdio", command: "npx tool" };

    await expect(mgr.addConfig(config)).resolves.toEqual({ connected: true });

    const raw = JSON.parse(await readFile(testConfigPath, "utf-8")) as { servers: McpServerConfig[] };
    expect(raw.servers).toHaveLength(1);
    expect(raw.servers[0].id).toBe("new-srv");
    expect(mockConnect).toHaveBeenCalledOnce();
    expect(permissionEvents()).toContainEqual(expect.objectContaining({ event: "mcp_server_connected", serverId: "new-srv" }));
  });

  it("throws if server id already exists", async () => {
    const servers: McpServerConfig[] = [
      { id: "dup", transport: "http", url: "https://example.com/mcp" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const mgr = await makeManager();

    await expect(
      mgr.addConfig({ id: "dup", transport: "stdio", command: "cmd" }),
    ).rejects.toThrow("이미 존재");
  });

  it("returns warning when connection fails after save", async () => {
    mockConnect.mockRejectedValueOnce(new Error("connect boom"));
    const mgr = await makeManager();

    await expect(
      mgr.addConfig({ id: "warn-srv", transport: "stdio", command: "npx tool" }),
    ).resolves.toEqual({ connected: false, warning: "connect boom" });

    const raw = JSON.parse(await readFile(testConfigPath, "utf-8")) as { servers: McpServerConfig[] };
    expect(raw.servers.map((server) => server.id)).toContain("warn-srv");
  });

  it("updates write-only API key for an existing api-key server and reconnects", async () => {
    const servers: McpServerConfig[] = [
      {
        id: "browser-use",
        transport: "stdio",
        command: "uvx",
        args: ["--from", "browser-use[cli]==0.12.6", "browser-use", "--mcp"],
        auth: "api-key",
        apiKeyEnv: "OPENAI_API_KEY",
      },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const mgr = await makeManager();

    await expect(mgr.setApiKey("browser-use", "sk-test")).resolves.toEqual({ connected: true });

    const raw = JSON.parse(await readFile(testConfigPath, "utf-8")) as { servers: McpServerConfig[] };
    expect(raw.servers[0]).toMatchObject({
      id: "browser-use",
      auth: "api-key",
      apiKeyEnv: "OPENAI_API_KEY",
    });
    expect(raw.servers[0]).not.toHaveProperty("apiKey");
    expect(secretStore.setSecret).toHaveBeenCalledWith("mcp.server.apiKey.browser-use", "sk-test", { requireEncrypted: true });
    expect(constructedConfigs.at(-1)).toMatchObject({ apiKey: "sk-test" });
    expect(mockConnect).toHaveBeenCalledOnce();
  });

  it("forces reconnect when updating an already connected API key server", async () => {
    const servers: McpServerConfig[] = [
      {
        id: "browser-use",
        transport: "stdio",
        command: "uvx",
        args: ["--from", "browser-use[cli]==0.12.6", "browser-use", "--mcp"],
        auth: "api-key",
        apiKey: "old-key",
        apiKeyEnv: "OPENAI_API_KEY",
      },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const mgr = await makeManager();

    await mgr.connectServer(servers[0]);
    await expect(mgr.setApiKey("browser-use", "new-key")).resolves.toEqual({ connected: true });

    const raw = JSON.parse(await readFile(testConfigPath, "utf-8")) as { servers: McpServerConfig[] };
    expect(raw.servers[0]).not.toHaveProperty("apiKey");
    expect(storedSecrets.get("mcp.server.apiKey.browser-use")).toBe("new-key");
    expect(mockDisconnect).toHaveBeenCalledOnce();
    expect(mockConnect).toHaveBeenCalledTimes(2);
  });

  it("does not persist a new API key when governance rejects the updated config", async () => {
    const servers: McpServerConfig[] = [
      {
        id: "browser-use",
        transport: "stdio",
        command: "uvx",
        auth: "api-key",
        apiKey: "old-key",
        apiKeyEnv: "PATH",
      },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    mockValidateServer.mockReturnValueOnce({
      valid: false,
      reason: "apiKeyEnv는 런타임 제어 환경변수를 사용할 수 없습니다: 'PATH'",
      layer: 1,
    });
    const mgr = await makeManager();

    await expect(mgr.setApiKey("browser-use", "new-key")).rejects.toThrow("거버넌스 검증 실패");

    const raw = JSON.parse(await readFile(testConfigPath, "utf-8")) as { servers: McpServerConfig[] };
    expect(raw.servers[0]).not.toHaveProperty("apiKey");
    expect(storedSecrets.get("mcp.server.apiKey.browser-use")).toBe("old-key");
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it("rejects API key updates for non-api-key servers", async () => {
    const servers: McpServerConfig[] = [
      { id: "plain", transport: "stdio", command: "npx", auth: "none" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const mgr = await makeManager();

    await expect(mgr.setApiKey("plain", "secret")).rejects.toThrow("API key 인증 서버가 아닙니다");
  });

  it("cleans up failed clients after connectServer throws", async () => {
    mockConnect.mockRejectedValueOnce(new Error("connect boom"));
    const mgr = await makeManager();

    await expect(
      mgr.addConfig({ id: "warn-srv", transport: "stdio", command: "npx tool" }),
    ).resolves.toEqual({ connected: false, warning: "connect boom" });

    expect(mgr.listServers()).toEqual([{ id: "warn-srv", status: "error", registeredTools: [], lastError: "connect boom" }]);
  });

  it("saveConfigs persists through the shared atomic-write authority — fsynced, no .tmp/.bak/.old debris", async () => {
    // Verify durable atomic writes leave no staging or backup files containing secrets.
    const existingServers: McpServerConfig[] = [
      { id: "existing-srv", transport: "stdio", command: "cmd" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers: existingServers }), "utf-8");

    const mgr = await makeManager();
    const observer = observeFileHandleSyncs();
    try {
      await expect(
        mgr.addConfig({ id: "new-srv", transport: "stdio", command: "npx tool" }),
      ).resolves.toEqual({ connected: true });
    } finally {
      observer.restore();
    }

    const raw = JSON.parse(await readFile(testConfigPath, "utf-8")) as { servers: McpServerConfig[] };
    expect(raw.servers.map((server) => server.id)).toEqual(["existing-srv", "new-srv"]);
    expect(observer.calls()).toBeGreaterThanOrEqual(1);
    expect(existsSync(`${testConfigPath}.bak`)).toBe(false);
    const dirEntries = await readdir(testDir);
    expect(
      dirEntries.filter(
        (entry) => entry.endsWith(".tmp") || entry.endsWith(".old"),
      ),
    ).toEqual([]);
  });

  it.each([
    [1, MCP_GOVERNANCE_UNAPPROVED_SERVER, true],
    [0, MCP_GOVERNANCE_UNAPPROVED_SERVER, false],
    [2, MCP_GOVERNANCE_UNAPPROVED_SERVER, false],
    [3, MCP_GOVERNANCE_UNAPPROVED_SERVER, false],
    [1, undefined, false],
  ] as const)("tags only an unapproved server refusal at layer %s (%s)", async (layer, reasonCode, coded) => {
    const refusal = { valid: false as const, layer, reason: "unchanged refusal", reasonCode };
    mockValidateServer.mockReturnValueOnce(refusal);
    mockValidateUserConfig.mockReturnValueOnce(refusal);
    const mgr = await makeManager();
    const error = await mgr.addConfig({ id: "blocked", transport: "stdio", command: "notes-server" }).catch((error: unknown) => error);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message.startsWith(`${MCP_GOVERNANCE_UNAPPROVED_SERVER}: `)).toBe(coded);
    expect((error as Error).message).toContain("unchanged refusal");
    expect(existsSync(testConfigPath)).toBe(false);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it("rejects governance-invalid config before save", async () => {
    mockValidateServer.mockReturnValueOnce({
      valid: false as const,
      layer: 0,
      reason: "revoked",
    });
    const mgr = await makeManager();

    await expect(
      mgr.addConfig({ id: "blocked", transport: "stdio", command: "npx tool" }),
    ).rejects.toThrow("거버넌스 검증 실패");

    expect(existsSync(testConfigPath)).toBe(false);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it("setApiKey — rejects CR/LF in apiKey value (HIGH-4)", async () => {
    const servers: McpServerConfig[] = [
      { id: "browser-use", transport: "stdio", command: "uvx", auth: "api-key", apiKeyEnv: "MY_KEY" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const mgr = await makeManager();

    await expect(mgr.setApiKey("browser-use", "\nbad-key")).rejects.toThrow("제어 문자");
    await expect(mgr.setApiKey("browser-use", "bad\rkey")).rejects.toThrow("제어 문자");
  });

  it("setApiKey — rejects apiKey that is too long (HIGH-3)", async () => {
    const servers: McpServerConfig[] = [
      { id: "browser-use", transport: "stdio", command: "uvx", auth: "api-key", apiKeyEnv: "MY_KEY" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const mgr = await makeManager();

    await expect(mgr.setApiKey("browser-use", "a".repeat(5000))).rejects.toThrow("너무 깁니다");
  });

  it("setApiKey — governance.validateServer is called BEFORE saveConfigs (HIGH-3)", async () => {
    const servers: McpServerConfig[] = [
      { id: "gov-check", transport: "stdio", command: "uvx", auth: "api-key", apiKeyEnv: "MY_KEY" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const mgr = await makeManager();

    const callOrder: string[] = [];
    mockValidateServer.mockImplementation(() => {
      callOrder.push("validate");
      return { valid: false as const, layer: 1, reason: "blocked" };
    });
    vi.mocked(rename).mockImplementation(async (...args) => {
      callOrder.push("rename");
      const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
      return actual.rename(...args);
    });

    await expect(mgr.setApiKey("gov-check", "sk-test-key")).rejects.toThrow("거버넌스 검증 실패");
    expect(callOrder.indexOf("validate")).toBeLessThan(
      callOrder.indexOf("rename") === -1 ? Infinity : callOrder.indexOf("rename"),
    );
    expect(callOrder).not.toContain("rename");
  });

  it("setApiKey — disconnects existing client then reconnects with new key (MEDIUM-1)", async () => {
    const servers: McpServerConfig[] = [
      { id: "rotate-srv", transport: "stdio", command: "uvx", auth: "api-key", apiKey: "throwaway-prior-key", apiKeyEnv: "MY_KEY" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const mgr = await makeManager();

    await mgr.connectServer(servers[0]);
    const connectCallsBefore = mockConnect.mock.calls.length;

    await expect(mgr.setApiKey("rotate-srv", "sk-new-key")).resolves.toEqual({ connected: true });

    expect(mockDisconnect).toHaveBeenCalled();
    expect(mockConnect.mock.calls.length).toBeGreaterThan(connectCallsBefore);
  });

  it.runIf(process.platform === "win32")("retains the current client when a fresh reconnect is refused", async () => {
    const fixtureRoot = await mkdtemp(join(tmpdir(), "mcp-reconnect-drift-"));
    const fixture = bootWindowsHomeDriftFixture(fixtureRoot);
    try {
      const config: McpServerConfig = { id: "reconnect", transport: "http", url: "https://mcp.example.test/rpc" };
      const manager = await makeManager(undefined, join(fixture.home, "mcp", "servers.json"));
      await manager.addConfig(config);
      mockDisconnect.mockClear();
      mockConnect.mockClear();
      fixture.restamp();

      await expect(manager.connectServer(config, { force: true })).rejects.toMatchObject({ reason: "permissions" });
      expect(mockDisconnect).not.toHaveBeenCalled();
      expect(mockConnect).not.toHaveBeenCalled();
    } finally {
      fixture.close();
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("setApiKey logs a successful credential update", async () => {
    const servers: McpServerConfig[] = [
      { id: "audit-key-srv", transport: "stdio", command: "uvx", auth: "api-key", apiKeyEnv: "MY_KEY" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");
    const mgr = await makeManager();

    await mgr.setApiKey("audit-key-srv", "sk-good-key");

    expect(permissionEvents()).toContainEqual(expect.objectContaining({ event: "mcp_api_key_set", serverId: "audit-key-srv" }));
    expect(mockConnect).toHaveBeenCalled();
  });
});

describe("McpManager — removeConfig()", () => {
  it("removes server from config and disconnects", async () => {
    const servers: McpServerConfig[] = [
      { id: "to-remove", transport: "stdio", command: "cmd" },
      { id: "keep", transport: "stdio", command: "cmd2" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");

    const mgr = await makeManager();
    await mgr.connectServer(servers[0]);

    await mgr.removeConfig("to-remove");

    const raw = JSON.parse(await readFile(testConfigPath, "utf-8")) as { servers: McpServerConfig[] };
    expect(raw.servers).toHaveLength(1);
    expect(raw.servers[0].id).toBe("keep");
    expect(mockDisconnect).toHaveBeenCalled();
    expect(mockUnregisterByMcp).toHaveBeenCalledWith("to-remove");
  });

  it("is idempotent when server not in config", async () => {
    const mgr = await makeManager();

    await expect(mgr.removeConfig("ghost")).resolves.toBeUndefined();
    expect(existsSync(testConfigPath)).toBe(false);
    expect(vi.mocked(rename)).not.toHaveBeenCalled();
  });

  it("does not rewrite config when removed server id is absent", async () => {
    const servers: McpServerConfig[] = [
      { id: "keep", transport: "stdio", command: "cmd" },
    ];
    await writeFile(testConfigPath, JSON.stringify({ servers }), "utf-8");

    const mgr = await makeManager();
    await expect(mgr.removeConfig("ghost")).resolves.toBeUndefined();

    const raw = JSON.parse(await readFile(testConfigPath, "utf-8")) as { servers: McpServerConfig[] };
    expect(raw.servers).toEqual(servers);
    expect(vi.mocked(rename)).not.toHaveBeenCalled();
  });

  it("logs the kill switch when a connected server is terminated", async () => {
    const mgr = await makeManager();
    const server = { id: "audit-srv", transport: "stdio", command: "cmd" } as const;

    await mgr.connectServer(server);
    await mgr.killSwitch(server.id);

    expect(permissionEvents()).toContainEqual(expect.objectContaining({ event: "mcp_kill_switch", serverId: server.id }));
  });

  it("is idempotent when removing a server absent from bak-only config", async () => {
    const bakServers: McpServerConfig[] = [
      { id: "bak-keep", transport: "stdio", command: "cmd" },
    ];
    await writeFile(`${testConfigPath}.bak`, JSON.stringify({ servers: bakServers }), "utf-8");

    const mgr = await makeManager();
    await expect(mgr.removeConfig("ghost")).resolves.toBeUndefined();

    expect(existsSync(testConfigPath)).toBe(false);
    expect(vi.mocked(rename)).not.toHaveBeenCalled();
  });
});

it.runIf(process.platform === "win32").each([false, true])("restarts with one selected marketplace record, config and payload (ZIP: %s)", async (withZip) => {
  const root = await mkdtemp(join(testDir, "mcp-marketplace-selection-"));
  const fixture = bootWindowsHomeDriftFixture(root);
  const installRoot = join(fixture.home, "mcp");
  const path = join(installRoot, "servers.json");
  const recordsPath = join(fixture.home, "packages", "mcp-installs.json");
  const files = new PluginArtifactStore({ installRoot, cacheRoot: join(installRoot, ".cache") });
  const installerFor = (manager: McpManager) => new McpInstaller({
    recordsPath, dataRoot: join(fixture.home, "mcp-data"), nodePath: process.execPath, manager, files,
  });
  const candidate = (version: string, commit: string): ResolvedMcpServer => {
    const zip = new AdmZip();
    zip.addFile("server/notes.js", Buffer.from(version));
    return {
      plan: { sourceId: "fixture", sourceOrigin: "custom", snapshotCommit: commit.repeat(40), versionCommit: commit.repeat(40),
        packagePath: "mcp/notes", kind: "mcp", name: "notes", version, minAppVersion: "0.0.0" },
      from: "descriptor",
      runtime: { transport: "stdio", command: "node", args: [withZip ? "$PLUGIN_DIR/server/notes.js" : version] },
      packageFiles: withZip ? { zipBuffer: zip.toBuffer(), digest: commit.repeat(64) } : null,
    };
  };

  try {
    const manager = await makeManager(undefined, path);
    const installer = installerFor(manager);
    await installer.install(candidate("1.0.0", "a"), { switchSource: false });
    const prior = await readFile(path, "utf8");
    const priorDir = await assertInstalledMcpFilesIntact(fixture.home, "notes");
    if (withZip && !priorDir) throw new Error("Expected the selected ZIP path");
    if (priorDir) expect(await readFile(join(priorDir, "server", "notes.js"), "utf8")).toBe("1.0.0");
    expect(mockConnect).toHaveBeenCalledTimes(1);
    mockConnect.mockClear();
    const write = namespace.writeAuthorityFileAtomicAtPath;
    const beforeSelection = vi.spyOn(namespace, "writeAuthorityFileAtomicAtPath").mockImplementationOnce((...args) => {
      fixture.restamp();
      return write(...args);
    });
    try {
      await expect(installer.install(candidate("2.0.0", "b"), { switchSource: false })).rejects.toMatchObject({ reason: "permissions" });
    } finally { beforeSelection.mockRestore(); }
    expect(mockConnect).not.toHaveBeenCalled();
    const restarted = await makeManager(undefined, path);
    expect(await installerFor(restarted).list()).toMatchObject([{ name: "notes", version: "1.0.0" }]);
    await expect(restarted.loadFromConfig()).rejects.toMatchObject({ reason: "permissions" });
    expect(await readFile(path, "utf8")).toBe(prior);
    if (priorDir) expect(await readFile(join(priorDir, "server", "notes.js"), "utf8")).toBe("1.0.0");
    setAveHomePrivacyAtBoot(ensureAveHomePrivate(fixture.home));
    expect(await restarted.loadFromConfig()).toEqual(JSON.parse(prior).servers);
    const afterSelection = vi.spyOn(namespace, "writeAuthorityFileAtomicAtPath").mockImplementationOnce(async (...args) => {
      await write(...args);
      fixture.restamp();
    });
    try {
      await expect(installerFor(restarted).install(candidate("2.0.0", "b"), { switchSource: false }))
        .resolves.toMatchObject({ connectionWarning: expect.any(String) });
    } finally { afterSelection.mockRestore(); }
    expect(mockConnect).not.toHaveBeenCalled();
    const fresh = await makeManager(undefined, path);
    expect(await installerFor(fresh).list()).toMatchObject([{ version: "2.0.0" }]);
    const current = await assertInstalledMcpFilesIntact(fixture.home, "notes");
    if (withZip) {
      if (!current || !priorDir) throw new Error("Expected both ZIP revisions");
      expect(current).not.toBe(priorDir);
      expect(await readFile(join(current, "server", "notes.js"), "utf8")).toBe("2.0.0");
      expect(await readFile(join(priorDir, "server", "notes.js"), "utf8")).toBe("1.0.0");
    }
    expect(await mcpInstallOrigins(recordsPath)()).toMatchObject([{ commit: "b".repeat(40) }]);
    await expect(installerFor(fresh).uninstall("notes", { removeData: false })).rejects.toMatchObject({ reason: "permissions" });
    expect(await installerFor(fresh).list()).toMatchObject([{ version: "2.0.0" }]);
    setAveHomePrivacyAtBoot(ensureAveHomePrivate(fixture.home));
    await installerFor(fresh).uninstall("notes", { removeData: false });
    expect(await (await makeManager(undefined, path)).loadFromConfig()).toEqual([]);
    expect(await installerFor(fresh).list()).toEqual([]);
    expect(existsSync(recordsPath)).toBe(false);
    await fresh.undoRemove("notes");
    expect(await installerFor(fresh).list()).toMatchObject([{ version: "2.0.0" }]);
    expect(await assertInstalledMcpFilesIntact(fixture.home, "notes")).toBe(current);
    await installerFor(fresh).uninstall("notes", { removeData: false });
    await (await makeManager(undefined, path)).loadFromConfig({ boot: true });
    if (current && priorDir) {
      expect(await readFile(join(current, "server", "notes.js"), "utf8")).toBe("2.0.0");
      expect(await readFile(join(priorDir, "server", "notes.js"), "utf8")).toBe("1.0.0");
    }
  } finally {
    fixture.close();
  }
});

it.runIf(process.platform === "win32")("retains the selected MCP ZIP and key after lock release fails", async () => {
  const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "mcp-release-")));
  const installRoot = join(fixture.home, "mcp");
  const path = join(installRoot, "servers.json");
  const recordsPath = join(fixture.home, "packages", "mcp-installs.json");
  const files = new PluginArtifactStore({ installRoot, cacheRoot: join(installRoot, ".cache") });
  const installerFor = (manager: McpManager) => new McpInstaller({
    recordsPath, dataRoot: join(fixture.home, "mcp-data"), nodePath: process.execPath, manager, files,
  });
  const candidate = (version: string, commit: string): ResolvedMcpServer => {
    const zip = new AdmZip();
    zip.addFile("server/notes.js", Buffer.from(version));
    return {
      plan: { sourceId: "fixture", sourceOrigin: "custom", snapshotCommit: commit.repeat(40), versionCommit: commit.repeat(40),
        packagePath: "mcp/notes", kind: "mcp", name: "notes", version, minAppVersion: "0.0.0" },
      from: "descriptor",
      runtime: { transport: "stdio", command: "node", args: ["$PLUGIN_DIR/server/notes.js"], auth: "api-key", apiKeyEnv: "NOTES_KEY" },
      packageFiles: { zipBuffer: zip.toBuffer(), digest: commit.repeat(64) },
    };
  };
  try {
    const manager = await makeManager(undefined, path);
    const installer = installerFor(manager);
    await installer.install(candidate("1.0.0", "a"), { switchSource: false });
    const oldRoot = await assertInstalledMcpFilesIntact(fixture.home, "notes");
    const add = manager.addConfig.bind(manager);
    vi.spyOn(manager, "addConfig").mockImplementationOnce((config, transaction) =>
      add({ ...config, apiKey: "fixture-replacement-key" }, transaction));
    const lock = lockfile.lock;
    const release = vi.fn(() => { throw new Error("fixture release failure"); });
    const coordination = vi.spyOn(lockfile, "lock").mockImplementation(async (target, options) => {
      const unlock = await lock(target, options);
      if (target !== `${path}.guard`) return unlock;
      return async () => { await unlock(); release(); };
    });
    let outcome: PromiseSettledResult<unknown>;
    try {
      [outcome] = await Promise.allSettled([installer.install(candidate("2.0.0", "b"), { switchSource: false })]);
    } finally {
      coordination.mockRestore();
    }
    expect(release).toHaveBeenCalledOnce();
    const reopened = await makeManager(undefined, path);
    expect(await installerFor(reopened).list()).toMatchObject([{ version: "2.0.0" }]);
    const selected = await assertInstalledMcpFilesIntact(fixture.home, "notes");
    if (!selected || !oldRoot) throw new Error("Expected both ZIP revisions");
    expect(selected).not.toBe(oldRoot);
    expect(await readFile(join(selected, "server", "notes.js"), "utf8")).toBe("2.0.0");
    expect(await reopened.loadFromConfig()).toMatchObject([{ id: "notes", apiKey: "fixture-replacement-key" }]);
    expect(outcome).toMatchObject({ status: "fulfilled", value: { connectionWarning: expect.stringContaining("release") } });
  } finally {
    fixture.close();
  }
});

it.runIf(process.platform === "win32").each(["canonical", "config-only", "unmatched"] as const)(
  "refuses an ambiguous %s legacy MCP package before migration or retirement",
  async (scenario) => {
    const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "mcp-ambiguous-")));
    const root = join(fixture.home, "mcp");
    const path = join(root, "servers.json");
    const records = join(fixture.home, "packages", "mcp-installs.json");
    const logicalKey = "mcp.server.apiKey.notes";
    try {
      const withZip = scenario === "canonical";
      const runtime = withZip
        ? { transport: "stdio" as const, command: "node", args: ["$PLUGIN_DIR/server/notes.js"] }
        : { transport: "http" as const, url: "https://old.example.test/mcp", auth: "api-key" as const, apiKeyHeader: "X-Key" };
      let filesTree: string | null = null;
      if (withZip) {
        const dir = join(root, "notes", "server");
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "notes.js"), "recorded payload");
        filesTree = readAveHomeTreeDigestSync(dir);
      }
      const rawRecords = JSON.stringify({ version: 1, servers: [{
        name: "notes", version: "1.0.0", hasFiles: withZip, runtime,
        origin: { sourceId: "fixture", sourceOrigin: "custom", commit: "a".repeat(40), packagePath: "mcp/notes",
          from: "descriptor", filesDigest: withZip ? "a".repeat(64) : null, filesTree, installedAt: "2026-09-24T00:00:00.000Z" },
      }] });
      const other = withZip
        ? { id: "notes", transport: "stdio", command: "different", args: [join(root, "notes", "server", "notes.js")] }
        : { id: "notes", transport: "http", url: "https://different.example.test/mcp", auth: "api-key", apiKeyHeader: "X-Key" };
      const rawConfig = JSON.stringify({ servers: scenario === "unmatched" ? [] : [other] });
      await writeFileAtomicAtPath(records, rawRecords);
      await writeFileAtomicAtPath(path, rawConfig);
      storedSecrets.set(logicalKey, "fixture-legacy-key");

      await expect((await makeManager(undefined, path)).connectAll()).rejects.toThrow();
      expect(await readFile(path, "utf8")).toBe(rawConfig);
      expect(await readFile(records, "utf8")).toBe(rawRecords);
      expect(storedSecrets.get(logicalKey)).toBe("fixture-legacy-key");
      expect(secretStore.setSecret).not.toHaveBeenCalled();
      expect(mockConnect).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  },
);

it.runIf(process.platform === "win32").each(["absent", "omitted", "parked", "renamed-canonical", "renamed-parked", "renamed-junction"] as const)(
  "preserves a legacy MCP payload with %s install evidence",
  async (scenario) => {
    const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "mcp-unrecorded-payload-")));
    const root = join(fixture.home, "mcp");
    const path = join(root, "servers.json");
    const records = join(fixture.home, "packages", "mcp-installs.json");
    const payload = scenario.endsWith("parked") ? ".notes.old-10000000-1000-4000-8000-100000000000" : "notes";
    const script = join(root, payload, "server", "notes.js");
    const alias = join(fixture.home, "payload-alias");
    const rawRecords = JSON.stringify({ version: 1, servers: [] });
    const id = scenario.startsWith("renamed") ? "renamed" : "notes";
    const launchPath = scenario === "renamed-junction" ? join(alias, "notes.js")
      : scenario === "parked" ? join(root, "notes", "server", "notes.js") : script;
    const launch = { id, transport: "stdio", command: "node", args: [launchPath], auth: "api-key", apiKeyEnv: "NOTES_KEY" } as const;
    const rawConfig = JSON.stringify({ servers: [launch] });
    const key = `mcp.server.apiKey.${id}`;
    try {
      await mkdir(dirname(script), { recursive: true });
      await writeFile(script, "unrecorded package");
      if (scenario === "renamed-junction") await symlink(dirname(script), alias, "junction");
      if (scenario !== "absent") await writeFileAtomicAtPath(records, rawRecords);
      await writeFileAtomicAtPath(path, rawConfig);
      storedSecrets.set(key, "fixture-predecessor-key");

      await expect((await makeManager(undefined, path)).loadFromConfig({ boot: true })).rejects.toThrow("install record");
      expect(await readFile(path, "utf8")).toBe(rawConfig);
      expect(await readFile(script, "utf8")).toBe("unrecorded package");
      if (scenario === "absent") expect(existsSync(records)).toBe(false);
      else expect(await readFile(records, "utf8")).toBe(rawRecords);
      expect(storedSecrets.get(key)).toBe("fixture-predecessor-key");
      expect(secretStore.setSecret).not.toHaveBeenCalled();
      expect(mockConnect).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  },
);

it.runIf(process.platform === "win32").each(["notes", ".notes.old-10000000-1000-4000-8000-100000000000", "junction"])(
  "refuses a selected stdio launch that names the unrecorded tree %s",
  async (payload) => {
    const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "mcp-unrecorded-launch-")));
    const path = join(fixture.home, "mcp", "servers.json");
    const script = join(fixture.home, "mcp", payload === "junction" ? "notes" : payload, "server", "notes.js");
    const alias = join(fixture.home, "payload-alias");
    const config: McpServerConfig = {
      id: "renamed", transport: "stdio", command: "node", args: [payload === "junction" ? join(alias, "notes.js") : script], auth: "none",
    };
    try {
      await mkdir(dirname(script), { recursive: true });
      await writeFile(script, "unrecorded package");
      if (payload === "junction") await symlink(dirname(script), alias, "junction");
      await writeFileAtomicAtPath(path, JSON.stringify({ version: 2, servers: [config], credentials: {}, packages: {} }));
      await expect(assertInstalledMcpFilesIntact(fixture.home, config.id, config)).rejects.toThrow("install record");
      expect(await readFile(script, "utf8")).toBe("unrecorded package");
    } finally {
      fixture.close();
    }
  },
);

it.runIf(process.platform === "win32").each(["changed command", "changed HTTP endpoint", "unreferenced ZIP"] as const)(
  "refuses a selected package launch with %s",
  async (failure) => {
    const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "mcp-package-launch-")));
    const installRoot = join(fixture.home, "mcp");
    const path = join(installRoot, "servers.json");
    try {
      const manager = await makeManager(undefined, path);
      const installer = new McpInstaller({
        recordsPath: join(fixture.home, "packages", "mcp-installs.json"), dataRoot: join(fixture.home, "mcp-data"),
        nodePath: process.execPath, manager,
        files: new PluginArtifactStore({ installRoot, cacheRoot: join(installRoot, ".cache") }),
      });
      const zip = new AdmZip();
      zip.addFile("server/notes.js", Buffer.from("fixture package"));
      const runtime: ResolvedMcpServer["runtime"] = failure === "changed HTTP endpoint"
        ? { transport: "http", url: "https://old.example.test/mcp" }
        : { transport: "stdio", command: "node", args: failure === "unreferenced ZIP" ? [] : ["$PLUGIN_DIR/server/notes.js"] };
      const result = await installer.install({
        plan: { sourceId: "fixture", sourceOrigin: "custom", snapshotCommit: "a".repeat(40), versionCommit: "a".repeat(40),
          packagePath: "mcp/notes", kind: "mcp", name: "notes", version: "1.0.0", minAppVersion: "0.0.0" },
        from: "descriptor", runtime,
        packageFiles: runtime.transport === "stdio" ? { zipBuffer: zip.toBuffer(), digest: "a".repeat(64) } : null,
      }, { switchSource: false });
      if (failure === "unreferenced ZIP") {
        expect(result.connectionWarning).toEqual(expect.stringMatching(/install record/iu));
        expect(mockConnect).not.toHaveBeenCalled();
        return;
      }
      expect(result.connectionWarning).toBeNull();
      await manager.disconnectAll();
      const selected = JSON.parse(await readFile(path, "utf8"));
      expect(selected.packages.notes.record).toMatchObject({ runtime });
      const launch = failure === "changed command"
        ? { ...selected.servers[0], command: join(fixture.home, "outside", "fixture-node.exe"), args: [] }
        : { ...selected.servers[0], url: "https://new.example.test/mcp" };
      await writeFileAtomicAtPath(path, JSON.stringify({ ...selected, servers: [launch] }));
      mockConnect.mockClear();
      constructedConfigs.length = 0;
      const restarted = await makeManager(undefined, path);
      const started = await restarted.connectAll();
      expect(started.failed).toMatchObject([{ id: "notes", error: expect.stringMatching(/install record/iu) }]);
      expect(constructedConfigs).toEqual([]);
      expect(mockConnect).not.toHaveBeenCalled();
      expect(JSON.parse(await readFile(path, "utf8")).packages).toEqual(selected.packages);
      if (runtime.transport === "stdio") {
        expect(await readFile(join(installRoot, selected.packages.notes.payload, "server", "notes.js"), "utf8")).toBe("fixture package");
      }
    } finally {
      fixture.close();
    }
  },
);

it.runIf(process.platform === "win32")("migrates an encrypted marketplace key only for its verified launch", async () => {
  const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "mcp-marketplace-key-upgrade-")));
  const installRoot = join(fixture.home, "mcp");
  const path = join(installRoot, "servers.json");
  const records = join(fixture.home, "packages", "mcp-installs.json");
  const key = "mcp.server.apiKey.notes";
  const value = "fixture-marketplace-key";
  const runtime = { transport: "http", url: "https://market.example.test/mcp", auth: "api-key", apiKeyHeader: "X-Key" } as const;
  const server = { id: "notes", ...runtime };
  const settingsOptions = {
    userDataPath: fixture.home,
    encryption: {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => "gnome_libsecret" as const,
      encryptStringAsync: async (plainText: string) => Buffer.from(plainText, "utf8"),
      decryptStringAsync: async (bytes: Buffer) => ({ result: bytes.toString("utf8"), shouldReEncrypt: false }),
    },
  };
  const makeBoot = () => {
    const settings = new SettingsService(settingsOptions);
    return {
      settings,
      manager: new McpManager(new McpGovernance(), new ToolRegistry(), unusedNetworkFetch, path, undefined, undefined, settings),
    };
  };
  try {
    // Run the pre-v2 install and settings writers to create the upgrade fixture.
    persistence.legacyMcp = true;
    const legacy = makeBoot();
    const installer = new McpInstaller({
      recordsPath: records, dataRoot: join(fixture.home, "mcp-data"), nodePath: process.execPath,
      manager: legacy.manager, files: new PluginArtifactStore({ installRoot, cacheRoot: join(installRoot, ".cache") }),
    });
    await installer.install({
      plan: { sourceId: "fixture", sourceOrigin: "custom", snapshotCommit: "a".repeat(40), versionCommit: "a".repeat(40),
        packagePath: "mcp/notes", kind: "mcp", name: "notes", version: "1.0.0", minAppVersion: "0.0.0" },
      from: "descriptor", runtime, packageFiles: null,
    }, { switchSource: false });
    await expect(legacy.manager.setApiKey(server.id, value)).resolves.toMatchObject({ connected: true });
    await legacy.manager.disconnectAll();
    const original = await readFile(path, "utf8");
    expect(JSON.parse(original)).toEqual({ servers: [server] });
    expect(JSON.parse(await readFile(records, "utf8"))).toMatchObject({ version: 1, servers: [{ name: server.id, runtime }] });
    await expect(legacy.settings.getEncryptedSecret(key)).resolves.toBe(value);

    persistence.legacyMcp = false;
    const altered = { ...server, url: "https://other.example.test/mcp" };
    await writeFileAtomicAtPath(path, JSON.stringify({ servers: [altered] }));
    const refused = makeBoot();
    await expect(refused.manager.loadFromConfig({ boot: true })).rejects.toThrow(/disagrees with its install record/iu);
    await expect(refused.settings.getEncryptedSecret(key)).resolves.toBe(value);
    await writeFileAtomicAtPath(path, original);

    for (let boot = 0; boot < 2; boot++) {
      await expect(makeBoot().manager.loadFromConfig({ boot: true })).resolves.toEqual([{ ...server, apiKey: value }]);
    }
    const selected = JSON.parse(await readFile(path, "utf8"));
    expect(selected).toMatchObject({ version: 2, servers: [server] });
    expect(selected.credentials).toHaveProperty([key]);
    await expect(makeBoot().settings.getEncryptedSecret(key)).resolves.toBeNull();

    await writeFileAtomicAtPath(path, JSON.stringify({ ...selected, servers: [altered] }));
    await expect(makeBoot().manager.loadFromConfig({ boot: true })).resolves.toEqual([altered]);
  } finally {
    persistence.legacyMcp = false;
    fixture.close();
  }
});

it.runIf(process.platform === "win32").each([
  ["http URL", { transport: "http", url: "https://old.example.test/mcp", apiKeyHeader: "X-Key" }, { url: "https://new.example.test/mcp" }],
  ["stdio command", { transport: "stdio", command: "node", args: ["fixture.js"], apiKeyEnv: "FIXTURE_KEY" }, { command: "fixture-node" }],
  ["http key header", { transport: "http", url: "https://old.example.test/mcp", apiKeyHeader: "X-Key" }, { apiKeyHeader: "X-Other-Key" }],
  ["stdio key environment", { transport: "stdio", command: "node", args: ["fixture.js"], apiKeyEnv: "FIXTURE_KEY" }, { apiKeyEnv: "OTHER_KEY" }],
] as const)("withholds a v2 key independently at load and start after changing the %s", async (_field, launch, edit) => {
  const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "mcp-key-launch-")));
  const path = join(fixture.home, "mcp", "servers.json");
  const original = { ...launch, id: "notes", auth: "api-key", apiKey: "fixture-bound-key" } as McpServerConfig;
  try {
    const manager = await makeManager(undefined, path);
    await expect(manager.addConfig(original)).resolves.toEqual({ connected: true });
    await manager.disconnectAll();
    const selected = JSON.parse(await readFile(path, "utf8"));
    expect(selected.credentials).toHaveProperty(["mcp.server.apiKey.notes"]);
    const changed = { ...selected.servers[0], ...edit };
    await writeFileAtomicAtPath(path, JSON.stringify({ ...selected, servers: [changed] }));
    mockConnect.mockClear();
    constructedConfigs.length = 0;

    const restarted = await makeManager(undefined, path);
    const hydrated = await restarted.loadFromConfig({ boot: true });
    const direct = await Promise.allSettled([restarted.connectServer({ ...changed, apiKey: original.apiKey })]);
    await restarted.disconnectAll();
    const bootLaunch = await restarted.connectAll();
    expect(hydrated).toEqual([changed]);
    expect(direct).toEqual([{ status: "rejected", reason: expect.any(Error) }]);
    expect(bootLaunch.failed).toMatchObject([{ id: original.id }]);
    expect(constructedConfigs).toEqual([]);
    expect(mockConnect).not.toHaveBeenCalled();
    expect(JSON.parse(await readFile(path, "utf8")).credentials).toEqual(selected.credentials);
  } finally {
    fixture.close();
  }
});

it.runIf(process.platform === "win32")("retains unbound legacy MCP evidence across two boots without a logical slot", async () => {
  const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "mcp-unbound-retirement-")));
  const path = join(fixture.home, "mcp", "servers.json");
  const key = "mcp.server.apiKey.notes";
  const retired = "20000000-1000-4000-8000-100000000000";
  const server = { id: "notes", transport: "http", url: "https://notes.example.test/mcp", auth: "api-key", apiKeyHeader: "X-Key", apiKey: "current-fixture-key" } as const;
  try {
    const manager = await makeManager(undefined, path);
    await manager.addConfig(server);
    await manager.disconnectAll();
    const selected = JSON.parse(await readFile(path, "utf8"));
    expect(selected.credentials[key]).toBeDefined();
    expect(selected.credentials[key]).not.toBe(retired);
    selected.legacyRetirement = { credentials: { [key]: retired } };
    await writeFileAtomicAtPath(path, JSON.stringify(selected));
    const evidence = mcpSelectedCredentialKey(key, retired);
    storedSecrets.set(evidence, "unbound-fixture-key");
    const originalSecrets = new Map(storedSecrets);
    secretStore.deleteSecret.mockClear();
    for (let boot = 0; boot < 2; boot++) {
      const restarted = await makeManager(undefined, path);
      expect(await restarted.loadFromConfig({ boot: true })).toMatchObject([server]);
      expect(storedSecrets).toEqual(originalSecrets);
    }
    expect(secretStore.deleteSecret).not.toHaveBeenCalled();
  } finally {
    fixture.close();
  }
});

it.runIf(process.platform === "win32")("resumes precise legacy MCP retirement on the next boot", async () => {
  const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "mcp-retirement-")));
  const path = join(fixture.home, "mcp", "servers.json");
  const records = join(fixture.home, "packages", "mcp-installs.json");
  const runtime = { transport: "http" as const, url: "https://notes.example.test/mcp", auth: "api-key" as const, apiKeyHeader: "X-Key" };
  const key = "mcp.server.apiKey.notes";
  const value = "fixture-legacy-key";
  const write = namespace.writeAuthorityFileAtomicAtPath;
  try {
    await writeFileAtomicAtPath(path, JSON.stringify({ servers: [{ id: "notes", ...runtime, apiKey: value }] }));
    await writeFileAtomicAtPath(records, JSON.stringify({ version: 1, servers: [{ name: "notes", version: null, hasFiles: false, runtime, origin: null }] }));
    storedSecrets.set(key, value);
    const cut = vi.spyOn(namespace, "writeAuthorityFileAtomicAtPath").mockImplementationOnce(async (...args) => {
      await write(...args);
      fixture.restamp();
    });
    const first = await makeManager(undefined, path);
    let interrupted: PromiseSettledResult<McpServerConfig[]>;
    try {
      [interrupted] = await Promise.allSettled([first.loadFromConfig({ boot: true })]);
    } finally {
      cut.mockRestore();
    }
    expect(existsSync(records)).toBe(true);
    expect(storedSecrets.get(key)).toBe(value);

    setAveHomePrivacyAtBoot(ensureAveHomePrivate(fixture.home));
    for (let boot = 0; boot < 2; boot++) {
      expect(await (await makeManager(undefined, path)).loadFromConfig({ boot: true })).toMatchObject([{ id: "notes", apiKey: value }]);
      expect(existsSync(records)).toBe(false);
      expect(storedSecrets.has(key)).toBe(false);
    }
    expect(secretStore.deleteSecret.mock.calls).toEqual([[key]]);
    expect([...storedSecrets.values()].map((stored) => JSON.parse(stored))).toMatchObject([{
      apiKey: value, launchFingerprint: expect.stringMatching(/^[0-9a-f]{64}$/u),
    }]);
    expect(interrupted).toMatchObject({ status: "fulfilled", value: [{ id: "notes", apiKey: value }] });
  } finally {
    fixture.close();
  }
});

it.runIf(process.platform === "win32")("migrates the legacy install record and selects its parked verified payload once", async () => {
  const fixture = bootWindowsHomeDriftFixture(await mkdtemp(join(testDir, "mcp-legacy-payload-")));
  const root = join(fixture.home, "mcp");
  const path = join(root, "servers.json");
  const records = join(fixture.home, "packages", "mcp-installs.json");
  const parked = ".notes.old-10000000-1000-4000-8000-100000000000";
  const oldDir = join(root, parked);
  const oldFile = join(oldDir, "server", "notes.js");
  try {
    await mkdir(join(oldDir, "server"), { recursive: true });
    await writeFile(oldFile, "previous payload");
    await mkdir(join(root, "notes", "server"), { recursive: true });
    await writeFile(join(root, "notes", "server", "notes.js"), "unselected payload");
    const tree = readAveHomeTreeDigestSync(join(oldDir, "server"));
    const command = "node";
    await writeFileAtomicAtPath(records, JSON.stringify({ version: 1, servers: [{
      name: "notes", version: "1.0.0", hasFiles: true,
      runtime: { transport: "stdio", command, args: ["$PLUGIN_DIR/server/notes.js"] },
      origin: { sourceId: "fixture", sourceOrigin: "custom", commit: "a".repeat(40), packagePath: "mcp/notes",
        from: "descriptor", filesDigest: "a".repeat(64), filesTree: tree, installedAt: "2026-09-24T00:00:00.000Z" },
    }] }));
    const config = mcpRuntimeConfig("notes", { transport: "stdio", command, args: ["$PLUGIN_DIR/server/notes.js"] }, {
      installDir: join(root, "notes"), dataDir: join(fixture.home, "mcp-data", "notes"), nodePath: process.execPath,
    });
    await writeFileAtomicAtPath(path, JSON.stringify({ servers: [config] }));
    const manager = await makeManager(undefined, path);
    expect(await manager.loadFromConfig({ boot: true })).toMatchObject([{ id: "notes", command, args: [`${oldDir}/server/notes.js`] }]);
    expect(await assertInstalledMcpFilesIntact(fixture.home, "notes")).toBe(oldDir);
    expect(existsSync(records)).toBe(false);
    const selected = await readFile(path, "utf8");
    expect(JSON.parse(selected).packages.notes.payload).toBe(parked);
    await writeFileAtomicAtPath(records, "invalid retired record");
    expect(await (await makeManager(undefined, path)).loadFromConfig()).toMatchObject([{ id: "notes", command, args: [`${oldDir}/server/notes.js`] }]);
    expect(await mcpInstallOrigins(records)()).toMatchObject([{ name: "notes", commit: "a".repeat(40) }]);
    expect(await readFile(path, "utf8")).toBe(selected);
  } finally {
    fixture.close();
  }
});

describe("McpManager encrypted user credentials", () => {
  const server = { id: "private-server", transport: "http" as const, url: "https://example.test/mcp", auth: "api-key" as const, apiKeyHeader: "X-Key" };

  it.runIf(process.platform === "win32").each([false, true])("keeps the actionable configuration when drift interrupts encrypted staging (legacy: %s)", async (legacy) => {
    const root = await mkdtemp(join(testDir, "mcp-selection-"));
    const fixture = bootWindowsHomeDriftFixture(root);
    const path = join(fixture.home, "mcp", "servers.json");
    try {
      const manager = await makeManager(undefined, path);
      if (legacy) await writeFileAtomicAtPath(path, JSON.stringify({ servers: [{ ...server, apiKey: "previous-key" }] }));
      else await manager.addConfig({ ...server, apiKey: "previous-key" });
      const before = await readFile(path);
      mockConnect.mockClear();
      secretStore.setSecret.mockImplementationOnce(async (key, value) => {
        storedSecrets.set(key, value);
        fixture.restamp();
      });
      const mutation = legacy ? manager.loadFromConfig() : manager.setApiKey(server.id, "candidate-key");
      await expect(mutation).rejects.toMatchObject({ reason: "permissions" });
      expect(await readFile(path)).toEqual(before);
      expect(mockConnect).not.toHaveBeenCalled();
      setAveHomePrivacyAtBoot(ensureAveHomePrivate(fixture.home));
      const restarted = await makeManager(undefined, path);
      expect(await restarted.loadFromConfig()).toMatchObject([{ ...server, apiKey: "previous-key" }]);
      const rewritten = await readFile(path, "utf8");
      expect(JSON.parse(rewritten)).toMatchObject({ version: 2 });
      expect(rewritten).not.toContain("previous-key");
      secretStore.setSecret.mockClear();
      expect(await (await makeManager(undefined, path)).loadFromConfig()).toMatchObject([{ ...server, apiKey: "previous-key" }]);
      expect(await readFile(path, "utf8")).toBe(rewritten);
      expect(secretStore.setSecret).not.toHaveBeenCalled();
    } finally {
      fixture.close();
    }
  });

  it("stores a newly added key only in encrypted secret storage and hydrates it after restart", async () => {
    const manager = await makeManager();
    await manager.addConfig({ ...server, apiKey: "throwaway-new-key" });
    expect(await readFile(testConfigPath, "utf-8")).not.toContain("throwaway-new-key");
    expect(secretStore.setSecret).toHaveBeenCalledWith("mcp.server.apiKey.private-server", "throwaway-new-key", { requireEncrypted: true });
    const restarted = await makeManager();
    expect(await restarted.loadFromConfig()).toMatchObject([{ ...server, apiKey: "throwaway-new-key" }]);
    expect(await restarted.getConfigs()).toEqual([server]);
  });

  it("migrates plaintext keys before scrubbing the file and connecting", async () => {
    await writeFile(testConfigPath, JSON.stringify({ servers: [{ ...server, apiKey: "throwaway-legacy-key" }] }));
    const manager = await makeManager();
    await manager.connectAll();
    expect(await readFile(testConfigPath, "utf-8")).not.toContain("throwaway-legacy-key");
    expect(secretStore.setSecret).toHaveBeenCalledWith("mcp.server.apiKey.private-server", "throwaway-legacy-key", { requireEncrypted: true });
    expect(constructedConfigs.at(-1)).toMatchObject({ apiKey: "throwaway-legacy-key" });
  });

  it("refuses migration clearly without overwriting the legacy file or starting a server", async () => {
    const content = JSON.stringify({ servers: [{ ...server, apiKey: "throwaway-preserved-key" }] });
    await writeFile(testConfigPath, content);
    secretStore.setSecret.mockRejectedValueOnce(new Error("Encrypted storage unavailable"));
    const manager = await makeManager();
    await expect(manager.connectAll()).rejects.toMatchObject({ code: "mcp-credential-migration-failed", message: expect.stringContaining("Server startup is blocked") });
    expect(await readFile(testConfigPath, "utf-8")).toBe(content);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it("retains the whole legacy file when one of several secret migrations fails", async () => {
    const content = JSON.stringify({ servers: [{ ...server, apiKey: "throwaway-first-key" }, { ...server, id: "second-server", apiKey: "throwaway-second-key" }] });
    await writeFile(testConfigPath, content);
    secretStore.setSecret.mockImplementationOnce(async (key, value) => { storedSecrets.set(key, value); });
    secretStore.setSecret.mockRejectedValueOnce(new Error("Encrypted storage unavailable"));
    const manager = await makeManager();
    await expect(manager.loadFromConfig()).rejects.toMatchObject({ code: "mcp-credential-migration-failed" });
    expect(await readFile(testConfigPath, "utf-8")).toBe(content);
  });

  it.each(["host", "win32"] as const)("preserves legacy bytes when the scrub write fails after storing the secret under %s semantics", async platform => {
    const content = JSON.stringify({ servers: [{ ...server, apiKey: "throwaway-legacy-key" }] });
    await writeFile(testConfigPath, content);
    const host = process.platform;
    const renameSpy = vi.spyOn(fileSystem, "rename").mockRejectedValue(Object.assign(new Error("File write refused"), { code: "EACCES" }));
    try {
      persistence.platform = platform === "win32" ? "win32" : host;
      setProcessPlatform(persistence.platform);
      persistence.immediateBackoff = true;
      const manager = await makeManager();
      await expect(manager.loadFromConfig()).rejects.toMatchObject({ code: "mcp-credential-migration-failed" });
      expect(renameSpy).toHaveBeenCalled();
      expect(await readFile(testConfigPath, "utf-8")).toBe(content);
      expect(storedSecrets.get("mcp.server.apiKey.private-server")).toBe("throwaway-legacy-key");
      expect(mockConnect).not.toHaveBeenCalled();
      expect(renameSpy).toHaveBeenCalledTimes(persistence.platform === "win32" ? BACKGROUND_ATTEMPTS : 1);
    } finally {
      renameSpy.mockRestore();
      setProcessPlatform(host);
      persistence.platform = host;
      persistence.immediateBackoff = false;
    }
  });

  it("keeps the old secret and configuration when a replacement key cannot be stored", async () => {
    await writeFile(testConfigPath, JSON.stringify({ servers: [server] }));
    storedSecrets.set("mcp.server.apiKey.private-server", "throwaway-old-key");
    secretStore.setSecret.mockRejectedValueOnce(new Error("Encrypted storage unavailable"));
    const manager = await makeManager();
    await expect(manager.setApiKey(server.id, "throwaway-replacement-key")).rejects.toThrow("Encrypted storage unavailable");
    expect(storedSecrets.get("mcp.server.apiKey.private-server")).toBe("throwaway-old-key");
    expect(await manager.loadFromConfig()).toMatchObject([{ apiKey: "throwaway-old-key" }]);
    expect(mockConnect).not.toHaveBeenCalled();
  });

  it("removes the encrypted credential when its server is removed", async () => {
    await writeFile(testConfigPath, JSON.stringify({ servers: [server] }));
    storedSecrets.set("mcp.server.apiKey.private-server", "throwaway-old-key");
    const manager = await makeManager();
    await manager.removeConfig(server.id);
    expect(secretStore.deleteSecret).toHaveBeenCalledWith("mcp.server.apiKey.private-server");
    expect(storedSecrets.size).toBe(0);
  });
});
