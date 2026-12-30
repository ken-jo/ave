import { bootWindowsHomeDriftFixture } from "../../__tests__/support/windows-home-drift.js";
import { useConfigurationOwner } from "../../__tests__/support/configuration-owner.js";

useConfigurationOwner();

import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createDynamicTool } from "../../tools/base.js";
import { ToolRegistry } from "../../tools/registry.js";
import { PermissionManager } from "../../permissions/permission-manager.js";
import { collectPermissionEvents } from "../../__tests__/support/permission-events.js";
import { deferred } from "../../__tests__/support/deferred.js";
import * as authority from "../../shared/ave-home-authority.js";
import * as folderAccess from "../stdio-access.js";
import {
  dropExtensionStart, getTrustedWindowsRetry, listPendingExtensionStarts, mcpStdioStartKey,
  settlePendingExtensionStarts, TrustedWindowsDesktopRequiredError, trustedWindowsDesktopOwner,
} from "../../permissions/extension-start-consent.js";
import { PluginGenerationCoordinator, type ActivePluginGeneration } from "../../plugins/plugin-generation-coordinator.js";
import { ApprovalGate, IPC_APPROVAL_REQUEST, IPC_APPROVAL_SETTLED } from "../../permissions/approval-gate.js";
import { testSurface } from "../../__tests__/support/approval-surface.js";
import { makeMockWebContents } from "../../__tests__/test-helpers.js";
import { createElicitationResolverFactory } from "../mcp-elicitation-resolver.js";

const disconnect = vi.fn(async () => undefined);
const beforeConnect = vi.fn<(config: { id: string }, admitStart?: () => void) => Promise<void>>();
const constructedConfigs: Array<Record<string, unknown>> = [];
const constructedFetches: unknown[] = [];
let stdioAccess: { access?: { onBlocked(host: string): void } } | undefined;
let discoveryReadOnlyHint = false;
let toolPerServer = false;
let toolWork: (() => Promise<string>) | undefined;
const oauth = vi.hoisted(() => ({ sessions: [] as Array<{ config: { id: string }; credentialKey: string; status: string; fetch: unknown; authenticate: () => Promise<void> }> }));
const sandboxPreparation = vi.hoisted(() => ({ afterMkdir: undefined as ((path: string) => void) | undefined }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    mkdir: async (...args: Parameters<typeof actual.mkdir>) => {
      const result = await actual.mkdir(...args);
      sandboxPreparation.afterMkdir?.(String(args[0]));
      return result;
    },
  };
});
vi.mock("../mcp-oauth.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../mcp-oauth.js")>();
  return {
  ...actual,
  McpOAuthSession: class McpOAuthSession {
    status = "required";
    readonly credentialKey: string;
    readonly fetch = vi.fn();
    constructor(readonly config: { id: string; url: string },
      private readonly dependencies: { secrets: { getSecret(key: string): Promise<string | null> } },
      options: { after?: Promise<void>; stage?: { predecessor?: McpOAuthSession } } = {}) {
      this.credentialKey = actual.tryMcpOAuthCredentialKey(config as Parameters<typeof actual.tryMcpOAuthCredentialKey>[0])!;
      const loadStored = async () => {
        if (await dependencies.secrets.getSecret(this.credentialKey) === "grant") this.status = "authenticated";
      };
      // Like the real session, a hand-off is not awaited by readiness: status stays "required" until it settles.
      if (options.after) void options.after.then(loadStored);
      if (options.stage?.predecessor) this.status = options.stage.predecessor.status;
      this.ready = options.after || options.stage ? Promise.resolve() : loadStored();
      oauth.sessions.push(this);
    }
    private readonly ready: Promise<void>;
    whenReady() { return this.ready; }
    authenticate = vi.fn(async () => { this.status = "authenticated"; });
    getStatus() { return this.status; }
    getBlockedCode() { return undefined; }
    dispose() { this.status = "required"; }
    matchesLaunchPolicy(config: Parameters<typeof actual.tryMcpOAuthCredentialKey>[0]) {
      return actual.tryMcpOAuthCredentialKey(config) === this.credentialKey;
    }
    stageReplacement(config = this.config) { return new McpOAuthSession(config, this.dependencies, { stage: { predecessor: this } }); }
    assertCandidateCurrent() {}
    async publishCandidate() {}
  },
  };
});
vi.mock("../mcp-client.js", () => ({
  McpClient: class {
    constructor(
      private readonly config: { id: string; transport: string },
      _governance: unknown,
      private readonly registry: ToolRegistry,
      networkFetch: unknown,
      _transport?: unknown,
      _inputResolver?: unknown,
      _language?: unknown,
      private readonly admitStart?: () => void,
      ...rest: unknown[]
    ) { constructedConfigs.push(config); constructedFetches.push(networkFetch); stdioAccess = rest[4] as typeof stdioAccess; }
    get isStdio() { return this.config.transport === "stdio"; }
    async connect() {
      await beforeConnect(this.config, this.admitStart);
      this.registry.register(createDynamicTool({
        name: toolPerServer ? `mcp_${this.config.id}_read` : "mcp_sampleportal_portal_read",
        description: "read",
        source: "mcp",
        category: "network",
        mcpReadOnlyHint: discoveryReadOnlyHint,
        mcpServerId: this.config.id,
        jsonSchema: { type: "object", properties: {} },
        execute: async () => ({ output: toolWork ? await toolWork() : this.config.id, isError: false }),
      }));
    }
    disconnect = disconnect;
    getState() {
      return { id: this.config.id, status: "connected" as const, registeredTools: ["mcp_sampleportal_portal_read"] };
    }
    async readResource(uri: string) { return { uri, html: "ok" }; }
    async callTool() { return { text: "ok" }; }
  },
  scrubSecrets: (value: string) => value,
}));

import { McpManager } from "../mcp-manager.js";
import { McpGovernance } from "../mcp-governance.js";
import { PluginMcpTrustStore, prepareBundledMcpProjection, preparePluginMcpGeneration as prepareWithDigests } from "../plugin-mcp-projection.js";

function preparePluginMcpGeneration(generation: ActivePluginGeneration, root: string) {
  return prepareWithDigests(generation, root, new Map(generation.contributions.map((contribution) => [contribution.localId, "d".repeat(64)])));
}
import { SecretDocumentStore } from "../../data/secret-document-store.js";
import { bundledConfigId, bundledCredentialDeclaration, bundledCredentialKey, readBoundBundledCredential } from "../bundled-credential.js";
import { AuthRedirectCatchers } from "../../main/auth-redirect-catcher.js";
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";
import { vouchedInstalledPluginIds } from "../../plugins/registry.js";

const root = mkdtempSync(join(tmpdir(), "ave-mcp-generation-"));

function generation(generationId: string): ActivePluginGeneration {
  return {
    pluginId: "sampleportal",
    pluginVersion: "1.0.0",
    artifactGenerationId: "a".repeat(64),
    generationId,
    manifestSha256: "1".repeat(64),
    receiptSha256: "2".repeat(64),
    state: {},
    contributions: [{
      ownerPluginId: "sampleportal",
      ownerVersion: "1.0.0",
      kind: "mcpServer",
      localId: "portal",
      path: "mcp/portal.json",
      fingerprint: "a".repeat(64),
      files: [{
        path: "mcp/portal.json",
        sha256: "a".repeat(64),
        content: JSON.stringify({ transport: "http", url: "https://portal.example.test/mcp" }),
      }],
    }],
  };
}

afterAll(async () => rm(root, { recursive: true, force: true }));
beforeEach(() => {
  beforeConnect.mockReset().mockResolvedValue(undefined);
  disconnect.mockReset();
  disconnect.mockResolvedValue(undefined);
  constructedConfigs.length = 0;
  constructedFetches.length = 0;
  discoveryReadOnlyHint = false;
  toolWork = undefined;
  oauth.sessions.length = 0;
});

describe("McpManager bundled generation", () => {
  it("keeps a generated server ID only while its bundled owner is known", async ({ onTestFinished }) => {
    const manager = new McpManager(new McpGovernance(join(root, "policy-audit.json")), new ToolRegistry(), unusedNetworkFetch, join(root, "servers-audit.json"));
    const owner = { pluginId: "agent-plugin/meeting-kit", generationId: "run-audit" };
    const projection = prepareBundledMcpProjection({
      pluginId: owner.pluginId, pluginVersion: "1.0.0", generationId: "a".repeat(64), activationId: owner.generationId,
      localId: "notes1910", diagnosticSubject: "mcp.json#notes1910", fingerprint: "b".repeat(64),
    }, { transport: "http", url: "https://example.test/mcp" }, "d".repeat(64));
    const trust = new PluginMcpTrustStore(join(root, "trust-audit.json"));
    trust.approve(projection);
    manager.publishBundledGeneration(await manager.prepareBundledGeneration(owner, [projection], trust));
    const capture = collectPermissionEvents();
    onTestFinished(capture.restore);
    await manager.killSwitch(projection.serverId);
    await manager.killSwitch(projection.serverId);
    expect(capture.events.filter(row => row.event === "mcp_kill_switch").map(row => row.serverId))
      .toEqual([projection.serverId, undefined]);
  });

  it.runIf(process.platform === "win32").each(["current", "replaced", "retired", "stopped"] as const)(
    "allows desktop takeover only for the current bundled stdio generation (%s)", async (state) => {
      const manager = new McpManager(new McpGovernance(join(root, "policy-takeover.json")), new ToolRegistry(),
        unusedNetworkFetch, join(root, "takeover.json"));
      const owner = { pluginId: "stdio-takeover", generationId: state };
      const projection = prepareBundledMcpProjection({ pluginId: owner.pluginId, pluginVersion: "1.0.0",
        generationId: "a".repeat(64), activationId: owner.generationId, localId: "notes", fingerprint: "b".repeat(64) },
      { transport: "stdio", command: "fixture-server" }, "d".repeat(64));
      const trust = new PluginMcpTrustStore(join(root, "trust-takeover.json"));
      trust.approve(projection);
      const key = mcpStdioStartKey(projection.serverId);
      const successorOwner = { ...owner, generationId: "successor" };
      const successor = prepareBundledMcpProjection({ ...projection.owner, activationId: successorOwner.generationId },
        { transport: "stdio", command: "fixture-successor" }, "e".repeat(64));
      const successorKey = mcpStdioStartKey(successor.serverId);
      const admission = { cause: { kind: "unsupported-isolation-backend", code: "mxc-base-container-unavailable" }, generation: "fixture" } as const;
      const offered = deferred<void>();
      const answer = deferred<void>();
      const nativeStart = vi.fn();
      beforeConnect.mockRejectedValueOnce(new TrustedWindowsDesktopRequiredError({ key, identity: "fixture" }, admission, () => "no-backend"))
        .mockImplementationOnce(async (_config, admitStart) => {
          expect(getTrustedWindowsRetry(key)).toEqual(admission);
          offered.resolve();
          await answer.promise;
          admitStart?.();
          nativeStart();
        });
      try {
        const prepared = await manager.prepareBundledGeneration(owner, [projection], trust);
        expect(listPendingExtensionStarts()).toEqual([]);
        manager.publishBundledGeneration(prepared);
        expect(listPendingExtensionStarts()).toMatchObject([{ key, state: "pending" }]);
        await settlePendingExtensionStarts();
        expect(beforeConnect).toHaveBeenCalledOnce();
        if (state === "retired") await manager.disconnectBundledGeneration(owner.pluginId, owner.generationId);
        const retry = trustedWindowsDesktopOwner.run({ sessionId: "desktop" },
          () => settlePendingExtensionStarts({ sessionId: "desktop", attended: true }));
        try {
          await Promise.race([offered.promise, retry]);
          expect(beforeConnect).toHaveBeenCalledTimes(state === "retired" ? 1 : 2);
          if (state === "replaced") {
            trust.approve(successor);
            await expect(manager.prepareBundledGeneration(successorOwner, [successor], trust)).rejects.toThrow("mcp-start-pending");
            await manager.disconnectBundledGeneration(owner.pluginId, owner.generationId);
            beforeConnect.mockRejectedValueOnce(new TrustedWindowsDesktopRequiredError(
              { key: successorKey, identity: "successor" }, admission, () => "no-backend",
            ));
            manager.publishBundledGeneration(await manager.prepareBundledGeneration(successorOwner, [successor], trust));
            expect(listPendingExtensionStarts()).toMatchObject([{ key: successorKey, state: "pending" }]);
          }
          if (state === "stopped") await manager.killSwitch(projection.serverId);
        } finally {
          answer.resolve();
          await retry;
        }
        expect(nativeStart).toHaveBeenCalledTimes(state === "current" ? 1 : 0);
        expect(listPendingExtensionStarts()).toMatchObject(
          state === "replaced" ? [{ key: successorKey, state: "pending" }] : [],
        );
        expect(manager.listServers().some(server => server.id === projection.serverId && server.status === "connected"))
          .toBe(state === "current");
      } finally {
        dropExtensionStart(key);
        dropExtensionStart(successorKey);
        await manager.disconnectBundledGeneration(owner.pluginId, owner.generationId);
        await manager.disconnectBundledGeneration(successorOwner.pluginId, successorOwner.generationId);
      }
    },
  );

  it.runIf(process.platform === "win32").each(["starts", "fails", "is denied", "resumes with confinement"] as const)(
    "stages a bundled stdio candidate that %s with a new credential before retiring the incumbent", async (startup) => {
      const ref = { kind: "plugin", name: "stdio-kit" } as const;
      let credential = "fixture-old";
      const registry = new ToolRegistry();
      const governance = new McpGovernance(join(root, "policy-stdio-reconnect.json"));
      const manager = new McpManager(governance, registry,
        unusedNetworkFetch, join(root, "stdio-reconnect.json"), undefined, undefined, {
          getSecret: async () => credential, setSecret: async (_key, value) => { credential = value; }, deleteSecret: async () => {},
        });
      const owner = { pluginId: ref.name, generationId: "stdio-reconnect" };
      const declaration = { transport: "stdio", command: "fixture-server", auth: "api-key", apiKeyEnv: "FIXTURE_TOKEN" } as const;
      const projection = prepareBundledMcpProjection({ pluginId: owner.pluginId, pluginVersion: "1.0.0",
        generationId: "a".repeat(64), activationId: owner.generationId, localId: "notes", fingerprint: "b".repeat(64) },
      declaration, "d".repeat(64));
      const trust = new PluginMcpTrustStore(join(root, "trust-stdio-reconnect.json"));
      trust.approve(projection);
      const reconnect = async () => { manager.publishBundledGeneration(await manager.prepareBundledGeneration(owner, [projection], trust)); };
      manager.registerBundledCredentialSource(ref.kind, {
        list: () => [{ ...declaration, packageName: ref.name, serverName: "notes" }],
        installedPackages: async () => new Set([ref.name]), reconnect,
      });
      await reconnect();

      const [incumbentTool] = registry.listAll();
      const key = mcpStdioStartKey(projection.serverId);
      const connecting = deferred<void>();
      const finishStart = deferred<void>();
      let confined = false;
      beforeConnect.mockImplementationOnce(async () => {
        connecting.resolve();
        await finishStart.promise;
        if (startup === "fails") throw new Error("Candidate startup failed");
        if (startup === "is denied" || startup === "resumes with confinement") {
          throw new TrustedWindowsDesktopRequiredError({ key, identity: "fixture" }, {
            cause: { kind: "unsupported-isolation-backend", code: "mxc-base-container-unavailable" },
            generation: "fixture",
          }, () => confined ? "confined" : "no-backend");
        }
      });
      const replacing = manager.setBundledApiKey(ref, "notes", "fixture-new");
      try {
        await Promise.race([connecting.promise, replacing]);
        expect(disconnect).not.toHaveBeenCalled();
        expect(registry.listAll()[0]).toBe(incumbentTool);
      } finally {
        finishStart.resolve();
        await replacing;
      }
      if (startup === "resumes with confinement") {
        try {
          expect(listPendingExtensionStarts()).toMatchObject([{ key, state: "pending" }]);
          expect(disconnect).toHaveBeenCalledTimes(1);
          confined = true;
          const retryConnecting = deferred<void>();
          const finishRetry = deferred<void>();
          beforeConnect.mockImplementationOnce(async () => {
            retryConnecting.resolve();
            await finishRetry.promise;
          });
          const toolAtRetirement = vi.fn(() => registry.listAll()[0]);
          disconnect.mockImplementationOnce(async () => { toolAtRetirement(); });
          const retry = trustedWindowsDesktopOwner.run({ sessionId: "desktop" },
            () => settlePendingExtensionStarts({ sessionId: "desktop", attended: true }));
          try {
            await Promise.race([retryConnecting.promise, retry]);
            expect(disconnect).toHaveBeenCalledTimes(1);
            expect(registry.listAll()).toEqual([incumbentTool]);
          } finally {
            finishRetry.resolve();
            await retry;
          }
          expect(beforeConnect).toHaveBeenCalledTimes(3);
          expect(listPendingExtensionStarts()).toEqual([]);
          expect(registry.listAll()).toHaveLength(1);
          const [replacementTool] = registry.listAll();
          expect(replacementTool).not.toBe(incumbentTool);
          expect(disconnect).toHaveBeenCalledTimes(2);
          expect(toolAtRetirement.mock.results[0]?.value).toBe(replacementTool);
        } finally {
          dropExtensionStart(key);
          await manager.disconnectBundledGeneration(owner.pluginId, owner.generationId);
        }
        return;
      }
      if (startup === "is denied") {
        try {
          expect(listPendingExtensionStarts()).toMatchObject([{ key, state: "pending" }]);
          expect(registry.listAll()[0]).toBe(incumbentTool);
          beforeConnect.mockRejectedValueOnce(new Error("Trusted Windows startup denied"));
          await trustedWindowsDesktopOwner.run({ sessionId: "desktop" },
            () => settlePendingExtensionStarts({ sessionId: "desktop", attended: true }));
          expect(beforeConnect).toHaveBeenCalledTimes(3);
          expect(listPendingExtensionStarts()).toEqual([]);
          expect(governance.getApproval(projection.serverId)).toBeDefined();
          expect(manager.listServers()).toContainEqual(expect.objectContaining({ id: projection.serverId, status: "connected" }));
          expect(registry.listAll()).toEqual([incumbentTool]);
        } finally {
          dropExtensionStart(key);
          await manager.disconnectBundledGeneration(owner.pluginId, owner.generationId);
        }
        return;
      }
      expect(await replacing).toMatchObject({ connected: startup === "starts" });
      expect(constructedConfigs.map(config => config.apiKey)).toEqual(["fixture-old", "fixture-new"]);
      expect(registry.listAll()).toHaveLength(1);
      expect(registry.listAll()[0] === incumbentTool).toBe(startup === "fails");
    },
  );

  it.runIf(process.platform === "win32")("keeps the bundled predecessor and its tools when credential reconnect encounters drift", async () => {
    const fixture = bootWindowsHomeDriftFixture(mkdtempSync(join(root, "bundled-reconnect-drift-")));
    const ref = { kind: "plugin", name: "sampleportal" } as const;
    const toolRegistry = new ToolRegistry();
    const stored = new Map<string, string>([[bundledCredentialKey(ref, "portal"), "fixture-old"]]);
    const secrets = {
      getSecret: async (key: string) => stored.get(key) ?? null,
      setSecret: async (key: string, value: string) => { stored.set(key, value); },
      deleteSecret: async (key: string) => { stored.delete(key); },
    };
    const manager = new McpManager(new McpGovernance(join(root, "policy-reconnect.json")), toolRegistry,
      unusedNetworkFetch, join(fixture.home, "mcp", "servers.json"), undefined, undefined, secrets);
    const owner = { pluginId: "sampleportal", generationId: "reconnect" };
    const projection = prepareBundledMcpProjection({ pluginId: owner.pluginId, pluginVersion: "1.0.0",
      generationId: "a".repeat(64), activationId: owner.generationId, localId: "portal", fingerprint: "b".repeat(64) },
    { transport: "http", url: "https://portal.example.test/mcp", auth: "api-key", apiKeyHeader: "X-Token" }, "d".repeat(64));
    const trust = new PluginMcpTrustStore(join(root, "trust-reconnect.json"));
    trust.approve(projection);
    manager.registerBundledCredentialSource(ref.kind, {
      list: () => [{ packageName: ref.name, serverName: "portal", transport: "http", url: "https://portal.example.test/mcp",
        auth: "api-key", apiKeyHeader: "X-Token" }],
      installedPackages: async () => new Set([ref.name]),
      reconnect: async () => {
        await Promise.resolve();
        fixture.restamp();
        manager.publishBundledGeneration(await manager.prepareBundledGeneration(owner, [projection], trust));
      },
    });
    try {
      manager.publishBundledGeneration(await manager.prepareBundledGeneration(owner, [projection], trust));
      const predecessor = manager.listServers();
      const predecessorTools = toolRegistry.listAll();
      expect(predecessorTools).toHaveLength(1);
      await expect(manager.setBundledApiKey(ref, "portal", "fixture-new")).resolves.toMatchObject({ connected: false });
      expect(manager.listServers()).toEqual(predecessor);
      expect(toolRegistry.listAll()).toEqual(predecessorTools);
      expect(disconnect).not.toHaveBeenCalled();
    } finally {
      await manager.disconnectAll();
      fixture.close();
    }
  });

  it.runIf(process.platform === "win32")("refuses a bundled HTTP connection after credential lookup restamps the home", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "bundled-mcp-credential-drift-"));
    const fixture = bootWindowsHomeDriftFixture(fixtureRoot);
    const secrets = {
      getSecret: async () => {
        fixture.restamp();
        return "fixture-key";
      },
      setSecret: vi.fn(),
      deleteSecret: vi.fn(),
    };
    const registry = new ToolRegistry();
    const manager = new McpManager(new McpGovernance(join(fixture.home, "governance", "mcp-policy.json")),
      registry, unusedNetworkFetch, join(fixture.home, "mcp", "servers.json"), undefined, undefined, secrets);
    const owner = { pluginId: "sampleportal", generationId: "credential-generation" };
    const projection = prepareBundledMcpProjection({ ...owner, pluginVersion: "1.0.0",
      activationId: owner.generationId, localId: "portal", fingerprint: "b".repeat(64) },
    { transport: "http", url: "https://portal.example.test/mcp", auth: "api-key", apiKeyHeader: "X-Token" }, "d".repeat(64));
    const trust = new PluginMcpTrustStore();
    trust.approve(projection);

    try {
      await expect(manager.prepareBundledGeneration(owner, [projection], trust)).rejects.toMatchObject({ reason: "permissions" });
      expect(constructedConfigs).toEqual([]);
      expect(registry.listAll()).toEqual([]);
    } finally {
      fixture.close();
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("refuses bundled stdio at the end of sandbox preparation", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "bundled-mcp-sandbox-drift-"));
    const fixture = bootWindowsHomeDriftFixture(fixtureRoot);
    const registry = new ToolRegistry();
    const manager = new McpManager(new McpGovernance(join(fixture.home, "governance", "mcp-policy.json")),
      registry, unusedNetworkFetch, join(fixture.home, "mcp", "servers.json"));
    const owner = { pluginId: "sampleportal", generationId: "sandbox-generation" };
    const projection = prepareBundledMcpProjection({ ...owner, pluginVersion: "1.0.0",
      activationId: owner.generationId, localId: "portal", fingerprint: "b".repeat(64) },
    { transport: "stdio", command: "fixture-program" }, "d".repeat(64));
    const trust = new PluginMcpTrustStore();
    trust.approve(projection);
    sandboxPreparation.afterMkdir = (path) => {
      if (path.endsWith(join("mcp", projection.serverId, "sandbox"))) fixture.restamp();
    };
    try {
      await expect(manager.prepareBundledGeneration(owner, [projection], trust)).rejects.toMatchObject({ reason: "permissions" });
      expect(constructedConfigs).toEqual([]);
      expect(registry.listAll()).toEqual([]);
    } finally {
      sandboxPreparation.afterMkdir = undefined;
      fixture.close();
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it.runIf(process.platform === "win32")("refuses to publish a generation prepared before home permissions drift", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "bundled-mcp-home-drift-"));
    const fixture = bootWindowsHomeDriftFixture(fixtureRoot);
    const registry = new ToolRegistry();
    const manager = new McpManager(new McpGovernance(join(fixture.home, "governance", "mcp-policy.json")),
      registry, unusedNetworkFetch, join(fixture.home, "mcp", "servers.json"));
    const [projection] = preparePluginMcpGeneration(generation("prepared-generation"), fixtureRoot);
    const trust = new PluginMcpTrustStore();
    if (!projection) throw new Error("MCP projection fixture is missing");
    trust.approve(projection);
    const prepared = await manager.prepareBundledGeneration({
      pluginId: "sampleportal", generationId: "prepared-generation",
    }, [projection], trust);
    try {
      expect(prepared.records).toHaveLength(1);
      fixture.restamp();
      expect(() => manager.publishBundledGeneration(prepared)).toThrow(expect.objectContaining({ reason: "permissions" }));
      expect(prepared.published).toBe(false);
      expect(manager.listServers()).toEqual([]);
    } finally {
      await manager.discardBundledGeneration(prepared);
      fixture.close();
      await rm(fixtureRoot, { recursive: true, force: true });
    }
  });

  it("withholds an app plugin's OAuth server until the Authenticate action, then connects it through its session", async () => {
    const stored = new Map<string, string>();
    const secrets = { getSecret: async (key: string) => stored.get(key) ?? null, setSecret: async (key: string, value: string) => { stored.set(key, value); },
      deleteSecret: async (key: string) => { stored.delete(key); }, canStoreEncrypted: async () => true };
    const manager = new McpManager(new McpGovernance(join(root, "policy-oauth.json")), new ToolRegistry(), unusedNetworkFetch,
      join(root, "servers-oauth.json"), undefined, undefined, secrets,
      { secrets, redirectCatchers: new AuthRedirectCatchers(), openAuthorizationUrl: async () => {} });
    const projection = prepareBundledMcpProjection({ pluginId: "remote-kit", pluginVersion: "1.0.0",
      generationId: "a".repeat(64), activationId: "run-oauth", localId: "remote", fingerprint: "b".repeat(64) },
    { transport: "http", url: "https://example.test/mcp", auth: "oauth", oauth: {} }, "d".repeat(64));
    const trust = new PluginMcpTrustStore();
    trust.approve(projection);
    const owner = { pluginId: "remote-kit", generationId: "run-oauth" };
    const prepared = await manager.prepareBundledGeneration(owner, [projection], trust);
    expect(prepared.degraded).toMatchObject([{ code: "credential_required", retryable: true }]);
    expect(prepared.records).toHaveLength(0);
    expect(constructedConfigs).toHaveLength(0);
    await manager.discardBundledGeneration(prepared);
    const stableId = bundledConfigId({ kind: "plugin", name: "remote-kit" }, "remote");
    expect(oauth.sessions).toHaveLength(1);
    expect(oauth.sessions[0].config.id).toBe(stableId);
    await vi.waitFor(() => expect(JSON.parse(stored.get("mcp.oauth.index") ?? "{}")).toEqual({ [stableId]: oauth.sessions[0]!.credentialKey }));
    expect(manager.listServers()).toEqual([{ id: stableId, status: "disconnected", authStatus: "required", registeredTools: [] }]);
    manager.registerBundledCredentialSource("plugin", { installedPackages: async () => new Set(["remote-kit"]),
      list: () => [{ packageName: "remote-kit", serverName: "remote", transport: "http", url: "https://example.test/mcp", auth: "oauth", oauth: {} }],
      reconnect: async () => {
        manager.publishBundledGeneration(await manager.prepareBundledGeneration(owner, [projection], trust));
      },
    });
    expect((await manager.getConfigs()).find((row) => row.id === stableId)).toMatchObject({ auth: "oauth", bundled: { name: "remote-kit" } });
    expect(await manager.authenticate(stableId)).toEqual({ connected: true });
    expect(oauth.sessions).toHaveLength(1);
    expect(constructedFetches).toEqual([oauth.sessions[0].fetch]);
    expect(manager.listServers()).toMatchObject([{ id: projection.serverId, status: "connected", authStatus: "authenticated" }]);
    expect(await manager.authenticate(projection.serverId)).toEqual({ connected: true });
    if (process.platform === "win32") {
      expect(oauth.sessions).toHaveLength(2);
      expect(constructedFetches.at(-1)).toBe(oauth.sessions[1].fetch);
      expect(oauth.sessions.map((entry) => entry.status)).toEqual(["required", "authenticated"]);
    } else {
      expect(oauth.sessions).toHaveLength(1);
    }
  });

  it("indexes a declared bundled grant, under its session's key, when its source can vouch after an index rebuild", async () => {
    const stableId = bundledConfigId({ kind: "plugin", name: "rebuild-kit" }, "remote");
    const stored = new Map<string, string>([["mcp.oauth.index", "{ not json"]]);
    const deleted: string[] = [];
    const secrets = { getSecret: async (key: string) => stored.get(key) ?? null, setSecret: async (key: string, value: string) => { stored.set(key, value); },
      deleteSecret: async (key: string) => { deleted.push(key); stored.delete(key); }, canStoreEncrypted: async () => true };
    const configPath = join(root, "servers-rebuild.json");
    writeFileSync(configPath, JSON.stringify({ servers: [] }));
    const manager = new McpManager(new McpGovernance(join(root, "policy-rebuild.json")), new ToolRegistry(), unusedNetworkFetch,
      configPath, undefined, undefined, secrets,
      { secrets, redirectCatchers: new AuthRedirectCatchers(), openAuthorizationUrl: async () => {} });
    const declaration = { packageName: "rebuild-kit", serverName: "remote", transport: "http" as const, url: "https://example.test/mcp",
      auth: "oauth" as const, oauth: {} };
    let installed: ReadonlySet<string> | undefined;
    manager.registerBundledCredentialSource("plugin", { installedPackages: async () => installed, list: () => [declaration], reconnect: async () => {} });
    // Do not reconcile grants until the source can vouch for the installed package set.
    await manager.connectAll();
    await manager.disconnectAll();
    expect(JSON.parse(stored.get("mcp.oauth.index")!)).toEqual({});
    installed = new Set(["rebuild-kit"]);
    manager.registerBundledCredentialSource("plugin", { installedPackages: async () => installed, list: () => [declaration], reconnect: async () => {} });
    await manager.disconnectAll();
    const derived = JSON.parse(stored.get("mcp.oauth.index")!)[stableId] as string;
    expect(derived).toMatch(/^mcp\.oauth\./u);
    stored.set(derived, "grant");
    const projection = prepareBundledMcpProjection({ pluginId: "rebuild-kit", pluginVersion: "1.0.0",
      generationId: "a".repeat(64), activationId: "run-rebuild", localId: "remote", fingerprint: "b".repeat(64) },
    { transport: "http", url: "https://example.test/mcp", auth: "oauth", oauth: {} }, "d".repeat(64));
    const trust = new PluginMcpTrustStore();
    trust.approve(projection);
    await manager.discardBundledGeneration(await manager.prepareBundledGeneration({ pluginId: "rebuild-kit", generationId: "run-rebuild" }, [projection], trust));
    expect(oauth.sessions.at(-1)!.credentialKey).toBe(derived);
    await manager.disconnectAll();
    expect(stored.get(derived)).toBe("grant");
    expect(deleted).toEqual([]);
    manager.registerBundledCredentialSource("plugin", { installedPackages: async () => new Set(), list: () => [], reconnect: async () => {} });
    await manager.disconnectAll();
    expect(stored.has(derived)).toBe(false);
  });

  it("prunes app-plugin sign-ins only on the word of a plugin registry that can vouch for the installed set", async () => {
    const registryPath = join(mkdtempSync(join(root, "registry-")), "registry.json");
    const removedId = bundledConfigId({ kind: "plugin", name: "removed-kit" }, "remote");
    const disabledId = bundledConfigId({ kind: "plugin", name: "disabled-kit" }, "remote");
    const stored = new Map<string, string>([
      ["mcp.oauth.index", JSON.stringify({ [removedId]: "mcp.oauth.removed", [disabledId]: "mcp.oauth.disabled" })],
      ["mcp.oauth.removed", "grant"], ["mcp.oauth.disabled", "grant"],
    ]);
    const secrets = { getSecret: async (key: string) => stored.get(key) ?? null, setSecret: async (key: string, value: string) => { stored.set(key, value); },
      deleteSecret: async (key: string) => { stored.delete(key); }, canStoreEncrypted: async () => true };
    const manager = new McpManager(new McpGovernance(join(root, "policy-registry.json")), new ToolRegistry(), unusedNetworkFetch,
      join(root, "servers-registry.json"), undefined, undefined, secrets,
      { secrets, redirectCatchers: new AuthRedirectCatchers(), openAuthorizationUrl: async () => {} });
    manager.registerBundledCredentialSource("plugin", { installedPackages: () => vouchedInstalledPluginIds(registryPath),
      list: () => [], reconnect: async () => {} });
    const entry = (id: string, extra: Record<string, unknown> = {}) => ({ id, manifestPath: `plugins/${id}/plugin.json`, ...extra });
    const grants = () => [removedId, disabledId].filter((id) => JSON.parse(stored.get("mcp.oauth.index")!)[id] !== undefined);

    // A missing registry is not proof that no packages are installed.
    await manager.reconcileBundledCredentials("plugin");
    expect(grants()).toEqual([removedId, disabledId]);
    writeFileSync(registryPath, JSON.stringify({ version: 1, plugins: [entry("disabled-kit", { enabled: false }),
      entry("other-kit", { pendingUpdate: { kind: "marketplace", previousManifestFileSha256: null, previousReceiptRaw: null } })] }));
    await manager.reconcileBundledCredentials("plugin");
    expect(grants()).toEqual([removedId, disabledId]);
    // Disabled installs retain sign-in; removed packages lose it.
    writeFileSync(registryPath, JSON.stringify({ version: 1, plugins: [entry("disabled-kit", { enabled: false }), entry("other-kit")] }));
    await manager.reconcileBundledCredentials("plugin");
    expect(grants()).toEqual([disabledId]);
    expect(stored.has("mcp.oauth.removed")).toBe(false);
    expect(stored.get("mcp.oauth.disabled")).toBe("grant");
  });

  it("asks a reinstalled app plugin to authenticate again once its uninstall retired the sign-in", async () => {
    const stored = new Map<string, string>();
    const secrets = { getSecret: async (key: string) => stored.get(key) ?? null, setSecret: async (key: string, value: string) => { stored.set(key, value); },
      deleteSecret: async (key: string) => { stored.delete(key); }, canStoreEncrypted: async () => true };
    const manager = new McpManager(new McpGovernance(join(root, "policy-reinstall.json")), new ToolRegistry(), unusedNetworkFetch,
      join(root, "servers-reinstall.json"), undefined, undefined, secrets,
      { secrets, redirectCatchers: new AuthRedirectCatchers(), openAuthorizationUrl: async () => {} });
    let idle = true;
    manager.setPackageTransactionProbe(() => idle);
    const projectionFor = (activationId: string) => prepareBundledMcpProjection({ pluginId: "remote-kit", pluginVersion: "1.0.0",
      generationId: "a".repeat(64), activationId, localId: "remote", fingerprint: "b".repeat(64) },
    { transport: "http", url: "https://example.test/mcp", auth: "oauth", oauth: {} }, "d".repeat(64));
    const trust = new PluginMcpTrustStore();
    let installed = new Set(["remote-kit"]);
    let active: { activationId: string; projection: ReturnType<typeof projectionFor> } | null = { activationId: "run-first", projection: projectionFor("run-first") };
    trust.approve(active.projection);
    manager.registerBundledCredentialSource("plugin", {
      installedPackages: async () => installed,
      list: () => (active ? [{ packageName: "remote-kit", serverName: "remote", transport: "http", url: "https://example.test/mcp", auth: "oauth", oauth: {} }] : []),
      reconnect: async () => {
        manager.publishBundledGeneration(await manager.prepareBundledGeneration({ pluginId: "remote-kit", generationId: active!.activationId }, [active!.projection], trust));
      },
    });
    const stableId = bundledConfigId({ kind: "plugin", name: "remote-kit" }, "remote");
    await manager.discardBundledGeneration(await manager.prepareBundledGeneration({ pluginId: "remote-kit", generationId: "run-first" }, [active.projection], trust));
    expect(await manager.authenticate(stableId)).toEqual({ connected: true });
    const key = oauth.sessions[0]!.credentialKey;
    stored.set(key, "grant");
    await vi.waitFor(() => expect(JSON.parse(stored.get("mcp.oauth.index")!)).toEqual({ [stableId]: key }));

    await manager.disconnectBundledGeneration("remote-kit", "run-first");
    active = null;
    installed = new Set();
    idle = false;
    await manager.reconcileBundledCredentials("plugin");
    expect(stored.get(key)).toBe("grant");
    idle = true;
    manager.packageTransactionsSettled();
    await vi.waitFor(() => expect(stored.has(key)).toBe(false));
    expect(JSON.parse(stored.get("mcp.oauth.index")!)).toEqual({});

    installed = new Set(["remote-kit"]);
    active = { activationId: "run-second", projection: projectionFor("run-second") };
    trust.approve(active.projection);
    const reinstalled = await manager.prepareBundledGeneration({ pluginId: "remote-kit", generationId: "run-second" }, [active.projection], trust);
    expect(reinstalled.degraded).toMatchObject([{ code: "credential_required", retryable: true }]);
    expect(reinstalled.records).toHaveLength(0);
    await manager.discardBundledGeneration(reinstalled);
    expect(manager.listServers()).toEqual([{ id: stableId, status: "disconnected", authStatus: "required", registeredTools: [] }]);
    expect(await manager.authenticate(stableId)).toEqual({ connected: true });
    expect(oauth.sessions).toHaveLength(2);
    await manager.disconnectAll();
  });

  it("revokes a removed app plugin's sign-in even when its reinstall commits before the package locks settle", async () => {
    const stored = new Map<string, string>();
    let deletions: Promise<void> | undefined;
    const secrets = { getSecret: async (key: string) => stored.get(key) ?? null, setSecret: async (key: string, value: string) => { stored.set(key, value); },
      deleteSecret: async (key: string) => { await deletions; stored.delete(key); }, canStoreEncrypted: async () => true };
    const manager = new McpManager(new McpGovernance(join(root, "policy-race.json")), new ToolRegistry(), unusedNetworkFetch,
      join(root, "servers-race.json"), undefined, undefined, secrets,
      { secrets, redirectCatchers: new AuthRedirectCatchers(), openAuthorizationUrl: async () => {} });
    let idle = true;
    manager.setPackageTransactionProbe(() => idle);
    const projectionFor = (activationId: string) => prepareBundledMcpProjection({ pluginId: "race-kit", pluginVersion: "1.0.0",
      generationId: "a".repeat(64), activationId, localId: "remote", fingerprint: "b".repeat(64) },
    { transport: "http", url: "https://example.test/mcp", auth: "oauth", oauth: {} }, "d".repeat(64));
    const trust = new PluginMcpTrustStore();
    let active = { activationId: "run-first", projection: projectionFor("run-first") };
    trust.approve(active.projection);
    manager.registerBundledCredentialSource("plugin", {
      installedPackages: async () => new Set(["race-kit"]),
      list: () => [{ packageName: "race-kit", serverName: "remote", transport: "http", url: "https://example.test/mcp", auth: "oauth", oauth: {} }],
      reconnect: async () => {
        manager.publishBundledGeneration(await manager.prepareBundledGeneration({ pluginId: "race-kit", generationId: active.activationId }, [active.projection], trust));
      },
    });
    const stableId = bundledConfigId({ kind: "plugin", name: "race-kit" }, "remote");
    await manager.discardBundledGeneration(await manager.prepareBundledGeneration({ pluginId: "race-kit", generationId: "run-first" }, [active.projection], trust));
    expect(await manager.authenticate(stableId)).toEqual({ connected: true });
    const key = oauth.sessions[0]!.credentialKey;
    stored.set(key, "grant");
    await vi.waitFor(() => expect(JSON.parse(stored.get("mcp.oauth.index")!)).toEqual({ [stableId]: key }));

    let releaseDeletions!: () => void;
    deletions = new Promise<void>((resolve) => { releaseDeletions = resolve; });
    idle = false;
    await manager.disconnectBundledGeneration("race-kit", "run-first");
    const removal = manager.reconcileBundledCredentials("plugin", { removed: "race-kit" });
    active = { activationId: "run-second", projection: projectionFor("run-second") };
    trust.approve(active.projection);
    const reinstalled = await manager.prepareBundledGeneration({ pluginId: "race-kit", generationId: "run-second" }, [active.projection], trust);
    expect(stored.get(key)).toBe("grant");
    releaseDeletions();
    await removal;
    idle = true;
    manager.packageTransactionsSettled();
    await manager.reconcileBundledCredentials("plugin");
    expect(reinstalled.degraded).toMatchObject([{ code: "credential_required", retryable: true }]);
    expect(reinstalled.records).toHaveLength(0);
    expect(stored.has(key)).toBe(false);
    expect(manager.listServers()).toEqual([{ id: stableId, status: "disconnected", authStatus: "required", registeredTools: [] }]);
    await manager.discardBundledGeneration(reinstalled);
    expect(await manager.authenticate(stableId)).toEqual({ connected: true });
    expect(oauth.sessions).toHaveLength(2);
    await manager.disconnectAll();
  });

  it("stores a bundled key under packaged encryption and injects it only into a connection", async () => {
    const secretPath = join(root, "bundled-secrets.json");
    const encryption = {
      isAsyncEncryptionAvailable: async () => true,
      getSelectedStorageBackend: () => "kwallet" as const,
      encryptStringAsync: async (value: string) => Buffer.from(`sealed:${value}`),
      decryptStringAsync: async (value: Buffer) => ({ shouldReEncrypt: false, result: value.toString().slice("sealed:".length) }),
    };
    const document = new SecretDocumentStore({ path: secretPath, policy: "packaged", encryption });
    const secrets = { getSecret: (key: string) => document.get(key), setSecret: (key: string, value: string) => document.set(key, value),
      deleteSecret: async (key: string) => { await document.delete(key); } };
    const manager = new McpManager(new McpGovernance(join(root, "policy-credential.json")), new ToolRegistry(),
      unusedNetworkFetch, join(root, "servers-credential.json"), undefined, undefined, secrets);
    const projection = prepareBundledMcpProjection({ pluginId: "agent-plugin/meeting-kit", pluginVersion: "1.0.0",
      generationId: "a".repeat(64), activationId: "run-1", localId: "notes", diagnosticSubject: "mcp.json#notes", fingerprint: "b".repeat(64) },
    { transport: "http", url: "https://example.test/mcp", auth: "api-key", apiKeyHeader: "X-Token" }, "d".repeat(64));
    const trust = new PluginMcpTrustStore();
    trust.approve(projection);
    const owner = { pluginId: "agent-plugin/meeting-kit", generationId: "run-1" };
    const missing = await manager.prepareBundledGeneration(owner, [projection], trust);
    expect(missing.degraded).toMatchObject([{ code: "credential_required" }]);
    expect(constructedConfigs).toHaveLength(0);
    await manager.discardBundledGeneration(missing);
    manager.registerBundledCredentialSource("agent-plugin", { installedPackages: async () => new Set(["meeting-kit"]),
      list: () => [{ packageName: "meeting-kit", serverName: "notes", transport: "http", url: "https://example.test/mcp",
        auth: "api-key", apiKeyHeader: "X-Token" }],
      reconnect: async () => {
        const prepared = await manager.prepareBundledGeneration(owner, [projection], trust);
        manager.publishBundledGeneration(prepared);
      },
    });
    expect(await manager.setBundledApiKey({ kind: "agent-plugin", name: "meeting-kit" }, "notes", " private-value ")).toEqual({ connected: true });
    expect(constructedConfigs.at(-1)?.apiKey).toBe("private-value");
    expect(JSON.stringify(projection)).not.toContain("private-value");
    expect(JSON.stringify(await manager.getConfigs())).not.toContain("private-value");
    expect(readFileSync(secretPath, "utf8")).not.toContain("private-value");
    const key = bundledCredentialKey({ kind: "agent-plugin", name: "meeting-kit" }, "notes");
    const reopened = new SecretDocumentStore({ path: secretPath, policy: "packaged", encryption });
    expect(readBoundBundledCredential(await reopened.get(key))).toEqual({
      declaration: bundledCredentialDeclaration({ transport: "http", auth: "api-key", apiKeyHeader: "X-Token" }),
      secret: "private-value",
    });
    const restarted = new McpManager(new McpGovernance(join(root, "policy-credential-restart.json")), new ToolRegistry(),
      unusedNetworkFetch, join(root, "servers-credential-restart.json"), undefined, undefined,
      { getSecret: (name) => reopened.get(name), setSecret: (name, value) => reopened.set(name, value), deleteSecret: async (name) => { await reopened.delete(name); } });
    const successor = prepareBundledMcpProjection({ ...projection.owner, activationId: "run-2" },
      { transport: "http", url: "https://example.test/mcp", auth: "api-key", apiKeyHeader: "X-Token" }, "d".repeat(64));
    expect(trust.isApproved(successor)).toBe(true);
    const resumed = await restarted.prepareBundledGeneration({ pluginId: owner.pluginId, generationId: "run-2" }, [successor], trust);
    expect(constructedConfigs.at(-1)?.apiKey).toBe("private-value");
    await restarted.discardBundledGeneration(resumed);
    const changed = prepareBundledMcpProjection({ ...projection.owner, activationId: "run-3", fingerprint: "c".repeat(64) },
      { transport: "http", url: "https://example.test/mcp", auth: "api-key", apiKeyHeader: "X-New-Token" }, "e".repeat(64));
    trust.approve(changed);
    const beforeChanged = constructedConfigs.length;
    const missingAfterChange = await restarted.prepareBundledGeneration({ pluginId: owner.pluginId, generationId: "run-3" }, [changed], trust);
    expect(missingAfterChange.degraded).toMatchObject([{ code: "credential_required" }]);
    expect(constructedConfigs).toHaveLength(beforeChanged);
    await restarted.discardBundledGeneration(missingAfterChange);
    await restarted.stageBundledCredentialDrop({ kind: "agent-plugin", name: "meeting-kit" }, "notes",
      bundledCredentialDeclaration({ transport: "http", auth: "api-key", apiKeyHeader: "X-New-Token" }));
    expect(await reopened.get(key)).toBeNull();
    restarted.registerBundledCredentialSource("agent-plugin", { installedPackages: async () => new Set(["meeting-kit"]),
      list: () => [{ packageName: "meeting-kit", serverName: "notes", transport: "http", url: "https://example.test/mcp",
        auth: "api-key", apiKeyHeader: "X-New-Token" }],
      reconnect: async () => undefined,
    });
    await restarted.setBundledApiKey({ kind: "agent-plugin", name: "meeting-kit" }, "notes", "replacement-value");
    const replacement = await restarted.prepareBundledGeneration({ pluginId: owner.pluginId, generationId: "run-3" }, [changed], trust);
    expect(constructedConfigs.at(-1)?.apiKey).toBe("replacement-value");
    await restarted.discardBundledGeneration(replacement);
    await expect(manager.setApiKey(projection.serverId, "another-value")).rejects.toThrow(/setBundledApiKey/u);
  });

  it("withdraws the input card of a bundled server when the person switches its extension off", async () => {
    const registry = new ToolRegistry();
    const manager = new McpManager(
      new McpGovernance(join(root, "policy-off.json")), registry, unusedNetworkFetch, join(root, "servers-off.json"),
    );
    const coordinator = new PluginGenerationCoordinator<unknown>();
    await (await coordinator.commit(generation("g1"), async () => undefined)).markDispatchReady();
    manager.setPluginGenerationAccess(coordinator as unknown as Parameters<McpManager["setPluginGenerationAccess"]>[0]);
    const projection = preparePluginMcpGeneration(generation("g1"), root)[0];
    const trust = new PluginMcpTrustStore();
    trust.approve(projection);
    manager.publishBundledGeneration(await manager.prepareBundledGeneration({ pluginId: "sampleportal", generationId: "g1" }, [projection], trust));
    const page = makeMockWebContents();
    const sent = (channel: string) => page.send.mock.calls.filter(([name]) => name === channel).map(([, body]) => body as { id: string });
    const ask = createElicitationResolverFactory({ approvalGate: new ApprovalGate(testSurface(page)) })(projection.serverId);
    toolWork = async () => (await ask("q1", { method: "elicitation/create", mode: "form", message: "Pick a date" }) as { action: string }).action;
    const running = registry.findByName("mcp_sampleportal_portal_read")?.execute({}, {} as never);
    await vi.waitFor(() => expect(sent(IPC_APPROVAL_REQUEST)).toHaveLength(1));

    await coordinator.commit(undefined, async () => undefined, undefined, "sampleportal", undefined, 20);

    await vi.waitFor(() => expect(sent(IPC_APPROVAL_SETTLED)).toEqual([
      expect.objectContaining({ requestId: sent(IPC_APPROVAL_REQUEST)[0].id }),
    ]));
    expect((await running)?.output).not.toBe("accept");
  });

  it("prepares hidden, atomically swaps stable tools, and exact-gates stale calls", async () => {
    const registry = new ToolRegistry();
    const manager = new McpManager(
      new McpGovernance(join(root, "policy.json")),
      registry,
      unusedNetworkFetch,
      join(root, "servers.json"),
    );
    const active = { current: "g1" };
    const acquireExact = vi.fn(async (_pluginId: string, generationId: string) => {
      if (generationId !== active.current) throw new Error("stale generation");
      return { generation: { generationId } as never, release: vi.fn() };
    });
    manager.setPluginGenerationAccess({
      getActive: vi.fn(() => undefined),
      isExactAdmitted: vi.fn(() => true),
      acquire: vi.fn(async () => { throw new Error("not used"); }),
      acquireExact,
      runWithLease: vi.fn(async (_lease, operation) => operation()),
    });

    const trust = new PluginMcpTrustStore();
    const g1Projection = preparePluginMcpGeneration(generation("g1"), root)[0];
    trust.approve(g1Projection);
    const g1 = await manager.prepareBundledGeneration(
      { pluginId: "sampleportal", generationId: "g1" },
      [g1Projection],
      trust,
    );
    expect(registry.findByName("mcp_sampleportal_portal_read")).toBeUndefined();
    manager.publishBundledGeneration(g1);
    const oldTool = registry.findByName("mcp_sampleportal_portal_read");
    expect(oldTool?.mcpServerId).toBe(g1Projection.serverId);

    const g2Projection = preparePluginMcpGeneration(generation("g2"), root)[0];
    expect(trust.isApproved(g2Projection)).toBe(true);
    const g2 = await manager.prepareBundledGeneration(
      { pluginId: "sampleportal", generationId: "g2" },
      [g2Projection],
      trust,
    );
    expect(registry.findByName("mcp_sampleportal_portal_read")?.mcpServerId).toBe(g1Projection.serverId);
    active.current = "g2";
    manager.publishBundledGeneration(g2);
    expect(registry.findByName("mcp_sampleportal_portal_read")?.mcpServerId).toBe(g2Projection.serverId);
    await expect(oldTool?.execute({}, {} as never)).rejects.toThrow(/stale generation/);
    await expect(registry.findByName("mcp_sampleportal_portal_read")?.execute({}, {} as never)).resolves.toMatchObject({ isError: false });
  });

  it("routes an agent plugin's bundled leases to its registered source, for tool execution and every other call", async () => {
    const registry = new ToolRegistry();
    const manager = new McpManager(
      new McpGovernance(join(root, "policy-lease-source.json")),
      registry,
      unusedNetworkFetch,
      join(root, "servers-lease-source.json"),
    );
    const lifecycleAcquire = vi.fn(async () => { throw new Error("plugin lifecycle asked for an agent plugin lease"); });
    manager.setPluginGenerationAccess({
      getActive: vi.fn(() => undefined),
      isExactAdmitted: vi.fn(() => true),
      acquire: vi.fn(async () => { throw new Error("not used"); }),
      acquireExact: lifecycleAcquire,
      runWithLease: vi.fn(async (_lease, operation) => operation()),
    });
    const retired = new Set<string>();
    const released = vi.fn();
    const acquired: string[] = [];
    manager.registerGenerationLeaseSource("agent-plugin/", async (pluginId, activationId) => {
      if (retired.has(activationId)) throw new Error(`bundled MCP generation ${activationId} of ${pluginId} is retired`);
      acquired.push(`${pluginId}#${activationId}`);
      return { release: released };
    });
    expect(() => manager.registerGenerationLeaseSource("agent-plugin/", async () => ({ release() {} }))).toThrow(/already registered/u);

    const trust = new PluginMcpTrustStore();
    const projection = prepareBundledMcpProjection({ pluginId: "agent-plugin/meeting-kit", pluginVersion: "1.0.0",
      generationId: "a".repeat(64), activationId: "run-1", localId: "notes", diagnosticSubject: "mcp.json#notes", fingerprint: "b".repeat(64) },
    { transport: "http", url: "https://example.test/mcp" }, "d".repeat(64));
    trust.approve(projection);
    const prepared = await manager.prepareBundledGeneration({ pluginId: "agent-plugin/meeting-kit", generationId: "run-1" }, [projection], trust);
    manager.publishBundledGeneration(prepared);

    await expect(registry.findByName("mcp_sampleportal_portal_read")?.execute({}, {} as never)).resolves.toMatchObject({ isError: false });
    await expect(manager.callTool(projection.serverId, "read", {})).resolves.toMatchObject({ text: "ok" });
    await expect(manager.readUiResource(projection.serverId, "ui://card")).resolves.toMatchObject({ uri: "ui://card" });
    expect(acquired).toEqual(["agent-plugin/meeting-kit#run-1", "agent-plugin/meeting-kit#run-1", "agent-plugin/meeting-kit#run-1"]);
    expect(released).toHaveBeenCalledTimes(3);
    expect(lifecycleAcquire).not.toHaveBeenCalled();

    retired.add("run-1");
    await expect(manager.callTool(projection.serverId, "read", {})).rejects.toThrow(/is retired/u);
    await expect(registry.findByName("mcp_sampleportal_portal_read")?.execute({}, {} as never)).rejects.toThrow(/is retired/u);
    await manager.disconnectBundledGeneration("agent-plugin/meeting-kit", "run-1");
  });

  it("hands an agent plugin's stdio server its version and data roots all the way to the client", async () => {
    // Retain the owned payload read grant when wrapping commands under the otherwise-denied package root.
    vi.stubEnv("AVE_HOME", join(root, "stdio-home"));
    try {
      const manager = new McpManager(new McpGovernance(join(root, "policy-stdio.json")), new ToolRegistry(),
        unusedNetworkFetch, join(root, "servers-stdio.json"));
      const roots = {
        pluginDataDir: join(root, "stdio-home", "agent-plugin-data", "meeting-kit"),
        bundledPayloadRoot: join(root, "stdio-home", "packages", "agent-plugin", "meeting-kit", "1.0.0"),
      };
      const assertLaunchCurrent = vi.fn();
      beforeConnect.mockImplementationOnce(async (_config, admitStart) => { admitStart?.(); });
      const projection = prepareBundledMcpProjection({ pluginId: "agent-plugin/meeting-kit", pluginVersion: "1.0.0",
        generationId: "a".repeat(64), activationId: "run-1", localId: "notes", diagnosticSubject: "mcp.json#notes", fingerprint: "b".repeat(64) },
      { transport: "stdio", command: "/usr/bin/true" }, "d".repeat(64), { ...roots, assertLaunchCurrent });
      const trust = new PluginMcpTrustStore();
      trust.approve(projection);
      const prepared = await manager.prepareBundledGeneration({ pluginId: "agent-plugin/meeting-kit", generationId: "run-1" }, [projection], trust);
      expect(constructedConfigs.at(-1)).toMatchObject({ ...roots, sandboxRoot: expect.any(String) });
      expect(assertLaunchCurrent).toHaveBeenCalledOnce();
      await manager.discardBundledGeneration(prepared);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("retains a discarded candidate handle until disconnect succeeds", async () => {
    const registry = new ToolRegistry();
    const manager = new McpManager(
      new McpGovernance(join(root, "policy-retry.json")),
      registry,
      unusedNetworkFetch,
      join(root, "servers-retry.json"),
    );
    const trust = new PluginMcpTrustStore();
    const projection = preparePluginMcpGeneration(generation("g-retry"), root)[0];
    trust.approve(projection);
    const prepared = await manager.prepareBundledGeneration(
      { pluginId: "sampleportal", generationId: "g-retry" },
      [projection],
      trust,
    );

    disconnect.mockRejectedValueOnce(
      Object.assign(new Error("transport still owns child"), { code: "EBUSY" }),
    );
    await expect(manager.discardBundledGeneration(prepared)).rejects.toThrow(
      /cleanup remains pending/,
    );

    await expect(manager.discardBundledGeneration(prepared)).resolves.toBeUndefined();
    expect(disconnect).toHaveBeenCalledTimes(2);
  });
});

it.each([false, true])("keeps a plugin-hosted MCP tool on the shared MCP permission row with readOnlyHint=%s", async readOnlyHint => {
  discoveryReadOnlyHint = readOnlyHint;
  const registry = new ToolRegistry();
  const manager = new McpManager(new McpGovernance(join(root, `policy-mcp-permission-${readOnlyHint}.json`)), registry, unusedNetworkFetch,
    join(root, `servers-mcp-permission-${readOnlyHint}.json`));
  const generationId = `permission-${readOnlyHint}`;
  const projection = preparePluginMcpGeneration(generation(generationId), root)[0];
  const trust = new PluginMcpTrustStore();
  trust.approve(projection);
  const prepared = await manager.prepareBundledGeneration({ pluginId: "sampleportal", generationId }, [projection], trust);
  try {
    manager.publishBundledGeneration(prepared);
    const tool = registry.findByName("mcp_sampleportal_portal_read")!;
    expect(tool).toMatchObject({ source: "mcp", mcpReadOnlyHint: readOnlyHint, mcpServerId: projection.serverId,
      pluginGeneration: { pluginId: "sampleportal", generationId } });
    const permissions = new PermissionManager(join(root, `tool-permission-${readOnlyHint}.json`));
    for (const mode of ["strict", "auto", "allow"] as const) {
      permissions.setMode(mode);
      const firstUse = permissions.checkDetailed(tool.name, tool.source, tool.category, undefined, { mcpReadOnlyHint: tool.mcpReadOnlyHint });
      expect(firstUse.decision).toBe(readOnlyHint || mode === "allow" ? "allow" : "ask");
      expect(firstUse.reviewer?.route).toBe(!readOnlyHint && mode === "auto" ? "foreground-auto" : undefined);
      expect(firstUse.forceModal).toBeUndefined();
    }
    if (!readOnlyHint) {
      permissions.setMode("strict");
      const firstUse = permissions.checkDetailed(tool.name, tool.source, tool.category, undefined, { mcpReadOnlyHint: false });
      expect(firstUse).toMatchObject({ decision: "ask", reasonCode: "external-tool" });
      expect(permissions.resolveRememberedPermission(firstUse, "The user approved this server and tool")).toMatchObject({ decision: "allow", reasonCode: "remembered-approval" });
      expect(permissions.checkDetailed(`${tool.name}_other`, "mcp", "network")).toMatchObject({ decision: "ask", reasonCode: "external-tool" });
    }
  } finally { await manager.disconnectAll(); }
});

it.each(["plugin", "agent-plugin"] as const)("clears a host-stored %s key through its owning lifecycle and reports presence only", async (kind) => {
  const stored = new Map<string, string>();
  const secrets = { getSecret: async (key: string) => stored.get(key) ?? null,
    setSecret: async (key: string, value: string) => { stored.set(key, value); },
    deleteSecret: async (key: string) => { stored.delete(key); } };
  const manager = new McpManager(new McpGovernance(join(root, "policy-clear-key.json")), new ToolRegistry(), unusedNetworkFetch,
    join(root, "servers-clear-key.json"), undefined, undefined, secrets);
  const pluginId = kind === "plugin" ? "meeting-kit" : "agent-plugin/meeting-kit";
  const projection = prepareBundledMcpProjection({ pluginId, pluginVersion: "1.0.0",
    generationId: "a".repeat(64), activationId: "clear-key-run", localId: "notes", diagnosticSubject: "mcp.json#notes", fingerprint: "b".repeat(64) },
  { transport: "http", url: "https://example.test/mcp", auth: "api-key", apiKeyHeader: "X-Token" }, "d".repeat(64));
  const trust = new PluginMcpTrustStore(join(root, "trust-clear-key.json"));
  trust.approve(projection);
  const owner = { pluginId, generationId: "clear-key-run" };
  manager.registerBundledCredentialSource(kind, { installedPackages: async () => new Set(["meeting-kit"]),
    list: () => [{ packageName: "meeting-kit", serverName: "notes", transport: "http", url: "https://example.test/mcp", auth: "api-key", apiKeyHeader: "X-Token" }],
    reconnect: async () => { manager.publishBundledGeneration(await manager.prepareBundledGeneration(owner, [projection], trust)); } });
  const ref = { kind, name: "meeting-kit" };
  await manager.setBundledApiKey(ref, "notes", "throwaway-bundled-key");
  await manager.setBundledApiKey(ref, "notes", "throwaway-bundled-replacement");
  expect(constructedConfigs.at(-1)?.apiKey).toBe("throwaway-bundled-replacement");
  expect(disconnect).toHaveBeenCalledOnce();
  const before = await manager.getManagementState();
  expect(Object.values(before.hasApiKey)).toEqual([true]);
  expect(JSON.stringify(before)).not.toContain("throwaway-bundled-key");
  await manager.clearBundledApiKey(ref, "notes");
  expect(stored.has(bundledCredentialKey(ref, "notes"))).toBe(false);
  expect(manager.listServers()).toEqual([]);
  expect(disconnect).toHaveBeenCalledTimes(2);
  expect(Object.values((await manager.getManagementState()).hasApiKey)).toEqual([false]);
  const missing = await manager.prepareBundledGeneration(owner, [projection], trust);
  expect(missing.degraded).toMatchObject([{ code: "credential_required" }]);
  await manager.discardBundledGeneration(missing);
});

async function browserAccessFixture(name: string) {
  const configPath = join(root, `${name}-servers.json`);
  const trustPath = join(root, `${name}-trust.json`);
  const manager = new McpManager(new McpGovernance(join(root, `${name}-policy.json`)), new ToolRegistry(), unusedNetworkFetch, configPath, undefined, undefined, {
    getSecret: async () => null, setSecret: async () => {}, deleteSecret: async () => {},
  });
  const owner = { pluginId: "browser-kit", generationId: "browser-scope-activation" };
  const declaration = { transport: "stdio", command: "fixture-browser", env: { PROFILE: "local" } } as const;
  const projection = prepareBundledMcpProjection({
    pluginId: owner.pluginId, pluginVersion: "1.0.0", generationId: "a".repeat(64),
    activationId: owner.generationId, localId: "browser", fingerprint: "b".repeat(64), publisher: "source-a",
  }, declaration, "d".repeat(64));
  const trust = new PluginMcpTrustStore(trustPath);
  await trust.approve(projection);
  const reconnect = async () => {
    manager.publishBundledGeneration(await manager.prepareBundledGeneration(owner, [projection], trust));
  };
  manager.registerBundledCredentialSource("plugin", {
    list: () => [{ ...declaration, packageName: owner.pluginId, serverName: "browser" }],
    installedPackages: async () => new Set([owner.pluginId]), reconnect,
  });
  return { manager, owner, declaration, projection, trustPath, trust, reconnect };
}

it("refuses a bundled access retry if Settings loses its local owner while the trust file is locked", async () => {
  const { manager, projection, trustPath, trust, reconnect } = await browserAccessFixture("browser-owner");
  const replace = authority.replaceAveHomeAuthorityFileIfAsync;
  const writer = vi.spyOn(authority, "replaceAveHomeAuthorityFileIfAsync");
  try {
    await reconnect();
    const review = (await manager.getManagementState()).servers[projection.serverId];
    const before = readFileSync(trustPath);
    let focused = true;
    writer.mockImplementationOnce(async (...args) => {
      expect(args[0]).toBe(trustPath);
      expect(args[2]()).toBe(true);
      await Promise.resolve();
      focused = false;
      return replace(...args);
    });
    await expect(manager.startServer(projection.serverId, review.fingerprint, {
      mode: "on", accessRevision: review.accessRevision,
      access: { sites: ["assets.example.test"], deniedSites: [], folders: [] },
    }, () => focused)).rejects.toThrow("mcp-owner-required");
    expect(focused).toBe(false);
    expect(readFileSync(trustPath)).toEqual(before);
    expect(trust.access(projection)).toBeUndefined();
    expect(disconnect).not.toHaveBeenCalled();
  } finally {
    writer.mockRestore();
    await manager.disconnectAll();
  }
});

it("does not show a bundled grant revoked while Settings is checking its folders", async () => {
  const { manager, projection, trust, reconnect } = await browserAccessFixture("browser-revoked");
  const folder = join(realpathSync.native(root), "browser-downloads");
  mkdirSync(folder);
  const inspect = vi.spyOn(folderAccess, "unavailableMcpFolders");
  try {
    await reconnect();
    const review = (await manager.getManagementState()).servers[projection.serverId];
    const result = await manager.startServer(projection.serverId, review.fingerprint, {
      mode: "on", accessRevision: review.accessRevision,
      access: { sites: [], deniedSites: [], folders: [folder] },
    }, () => true);
    if (result.pending) await reconnect();
    inspect.mockImplementationOnce(async () => {
      await trust.revoke(projection);
      return undefined;
    });
    const snapshot = await manager.getManagementState();
    expect(trust.isApproved(projection)).toBe(false);
    expect(snapshot.servers[projection.serverId]).toBeUndefined();
  } finally {
    inspect.mockRestore();
    await manager.disconnectAll();
  }
});

it("binds browser automation access in Settings to its exact bundled projection and retires before reconnect", async () => {
  const { manager, owner, declaration, projection, trustPath, trust, reconnect } = await browserAccessFixture("browser-scope");
  try {
    await reconnect();
    const review = (await manager.getManagementState()).servers[projection.serverId];
    expect(review).toMatchObject({ accessRevision: expect.any(String), trusted: true });
    const access = { sites: ["assets.example.test"], deniedSites: [], folders: [] };
    const result = await manager.startServer(projection.serverId, review.fingerprint, { mode: "on", access, accessRevision: review.accessRevision }, () => true);
    if (result.pending) await reconnect();
    expect(disconnect.mock.invocationCallOrder[0]).toBeLessThan(beforeConnect.mock.invocationCallOrder[1]);
    expect(constructedConfigs.at(-1)).toMatchObject({ sandboxEnabled: true });
    const reloaded = new PluginMcpTrustStore(trustPath);
    expect(reloaded.access(projection)).toContain("assets.example.test");
    const sandboxRoot = constructedConfigs.at(-1)?.sandboxRoot;
    expect(sandboxRoot).toEqual(expect.any(String));
    for (const host of ["cdn.example.test", "fonts.example.test", "cdn.example.test"]) stdioAccess?.access?.onBlocked(host);
    expect((await manager.getManagementState()).servers[projection.serverId].blockedSites).toEqual(["cdn.example.test", "fonts.example.test"]);
    for (let i = 0; i < 40; i++) stdioAccess?.access?.onBlocked(`${i}.example.test`);
    expect((await manager.getManagementState()).servers[projection.serverId].blockedSites).toHaveLength(16);

    // An update with new bytes and a new definition keeps the scope and HOME once it is approved.
    let running = owner.generationId;
    const release = async (change: Partial<typeof projection.owner>, digest: string) => {
      const next = prepareBundledMcpProjection({ ...projection.owner, ...change }, declaration, digest);
      expect(reloaded.access(next)).toBeUndefined();
      trust.approve(next);
      manager.publishBundledGeneration(await manager.prepareBundledGeneration(
        { ...owner, generationId: next.owner.activationId }, [next], trust));
      await manager.disconnectBundledGeneration(owner.pluginId, running);
      running = next.owner.activationId;
      return (await manager.getManagementState()).servers[next.serverId].access;
    };
    expect(await release({ pluginVersion: "2.0.0", generationId: "e".repeat(64), activationId: "second", fingerprint: "f".repeat(64) }, "1".repeat(64)))
      .toEqual(access);
    expect(constructedConfigs.at(-1)).toMatchObject({ sandboxEnabled: true, sandboxRoot });
    expect(await release({ generationId: "3".repeat(64), activationId: "third", publisher: "source-b" }, "d".repeat(64))).toBeUndefined();
    expect(constructedConfigs.at(-1)?.sandboxRoot).not.toBe(sandboxRoot);
  } finally { await manager.disconnectAll(); }
});

it("fails only the server whose approved folder is gone, on a restart and on an update, and lets Settings choose again", async () => {
  toolPerServer = true;
  const configPath = join(root, "missing-folder-servers.json");
  const trust = new PluginMcpTrustStore(join(root, "missing-folder-trust.json"));
  const folder = join(realpathSync.native(root), "approved-notes");
  const other = join(realpathSync.native(root), "other-notes");
  mkdirSync(folder);
  mkdirSync(other);
  const names = ["notes", "clock"];
  const declaration = { transport: "stdio", command: "fixture-server" } as const;
  const generation = (activationId: string, digit: string) => names.map(localId => prepareBundledMcpProjection({
    pluginId: "note-kit", pluginVersion: "1.0.0", generationId: digit.repeat(64), activationId, localId, fingerprint: digit.repeat(64), publisher: "source-a",
  }, declaration, "d".repeat(64)));
  const start = () => new McpManager(new McpGovernance(join(root, "missing-folder-policy.json")), new ToolRegistry(), unusedNetworkFetch, configPath, undefined, undefined, {
    getSecret: async () => null, setSecret: async () => {}, deleteSecret: async () => {},
  });
  const publish = async (manager: McpManager, projections: ReturnType<typeof generation>) => {
    for (const projection of projections) trust.approve(projection);
    const owner = { pluginId: "note-kit", generationId: projections[0]?.owner.activationId ?? "" };
    const reconnect = async () => {
      const prepared = await manager.prepareBundledGeneration(owner, projections, trust);
      manager.publishBundledGeneration(prepared);
      return prepared;
    };
    manager.registerBundledCredentialSource("plugin", {
      list: () => names.map(serverName => ({ ...declaration, packageName: "note-kit", serverName })),
      installedPackages: async () => new Set(["note-kit"]), reconnect: async () => { await reconnect(); },
    });
    return reconnect();
  };
  const review = async (manager: McpManager, id: string, folders: string[]) => {
    const current = (await manager.getManagementState()).servers[id];
    return manager.startServer(id, current?.fingerprint, { mode: "on", accessRevision: current?.accessRevision ?? "",
      access: { sites: [], deniedSites: [], folders } }, () => true);
  };
  const first = generation("one", "a");
  const [notes, clock] = first.map(projection => projection.serverId) as [string, string];
  const before = start();
  await publish(before, first);
  await review(before, notes, [folder]);
  await before.disconnectAll();
  rmSync(folder, { recursive: true });

  const manager = start();
  // Settings lists a server that is not running under its package and name.
  const stopped = bundledConfigId({ kind: "plugin", name: "note-kit" }, "notes");
  const expectOnlyNotesFailed = async (prepared: Awaited<ReturnType<typeof publish>>, healthy: string) => {
    expect(prepared.degraded).toMatchObject([{ localId: "notes", code: "connection_failed" }]);
    expect(prepared.records.map(record => record.projection.serverId)).toEqual([healthy]);
    expect((await manager.getManagementState()).servers[stopped]).toMatchObject({
      access: { folders: [folder] }, accessRevision: expect.any(String), unavailableFolders: [folder] });
  };
  try {
    await expectOnlyNotesFailed(await publish(manager, first), clock);
    const second = generation("two", "b");
    const [nextNotes, nextClock] = second.map(projection => projection.serverId) as [string, string];
    await expectOnlyNotesFailed(await publish(manager, second), nextClock);
    await manager.disconnectBundledGeneration("note-kit", "one");
    // This host has no confinement backend, so the saved review waits for a start.
    expect(await review(manager, stopped, [other])).toMatchObject({ pending: "restart" });
    await publish(manager, second);
    const repaired = (await manager.getManagementState()).servers[nextNotes];
    expect(repaired).toMatchObject({ access: { folders: [other] } });
    expect(repaired?.unavailableFolders).toBeUndefined();
    expect(manager.listServers().map(server => server.id)).toContain(nextNotes);
  } finally {
    toolPerServer = false;
    await manager.disconnectAll();
  }
});
