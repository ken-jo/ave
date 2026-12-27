import { MxcProcessCleanupError } from "../../permissions/mxc-extension-errors.js";
import { createHash } from "node:crypto";
import { mkdtempSync, realpathSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivePluginGeneration } from "../../plugins/plugin-generation-coordinator.js";
import { ToolRegistry } from "../../tools/registry.js";
import { createDynamicTool } from "../../tools/base.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";

const connect = vi.fn(async () => undefined);
const construct = vi.fn();
const disconnect = vi.fn(async () => undefined);
const getState = vi.fn(() => ({ id: "plugin", status: "connected" as const, registeredTools: ["mcp_portal_read"] }));

vi.mock("../mcp-client.js", () => ({
  McpClient: class {
    constructor(config: { id: string }, _governance: unknown, registry: ToolRegistry) { construct(config, registry); }
    connect = connect;
    disconnect = disconnect;
    getState = getState;
  },
  scrubSecrets: (value: string) => value.replaceAll("secret", "[REDACTED]"),
}));

import { McpManager } from "../mcp-manager.js";
import { McpGovernance } from "../mcp-governance.js";
import { PluginMcpTrustStore, prepareBundledMcpProjection, preparePluginMcpGeneration as prepareWithDigests } from "../plugin-mcp-projection.js";

function preparePluginMcpGeneration(generation: ActivePluginGeneration, root: string) {
  return prepareWithDigests(generation, root, new Map(generation.contributions.map((contribution) =>
    [contribution.localId, createHash("sha256").update(`digest:${contribution.fingerprint}`).digest("hex")])));
}
import { unusedNetworkFetch } from "../../__tests__/support/network-fetch-stubs.js";

function generation(version = "1.0.0", generationId = "g1", fingerprint = "a".repeat(64)): ActivePluginGeneration {
  return {
    pluginId: "sampleportal",
    pluginVersion: version,
    artifactGenerationId: version === "1.0.0" && fingerprint === "a".repeat(64)
      ? "a".repeat(64)
      : "b".repeat(64),
    generationId,
    manifestSha256: "1".repeat(64),
    receiptSha256: "2".repeat(64),
    state: {},
    contributions: [{
      ownerPluginId: "sampleportal",
      ownerVersion: version,
      kind: "mcpServer",
      localId: "portal",
      path: "mcp/portal.json",
      fingerprint,
      files: [{
        path: "mcp/portal.json",
        sha256: fingerprint,
        content: JSON.stringify({ transport: "http", url: "https://portal.example.test/mcp" }),
      }],
    }],
  };
}

function stdioGeneration(generationId: string): ActivePluginGeneration {
  const base = generation("1.0.0", generationId);
  const contribution = base.contributions[0];
  return {
    ...base,
    contributions: [{
      ...contribution,
      files: [{
        ...contribution.files[0],
        content: JSON.stringify({
          transport: "stdio",
          command: "node",
          args: ["./server.mjs"],
        }),
      }],
    }],
  };
}

const testDir = mkdtempSync(join(tmpdir(), "ave-plugin-mcp-"));
const previousAveHome = process.env.AVE_HOME;
const configPath = join(testDir, "servers.json");
const registerRuntimeApproval = vi.fn();
const unregisterRuntimeApproval = vi.fn();
const publishRuntimeApprovals = vi.fn();
const prepareRuntimeApprovals = vi.fn(() => ({
  assertAdmitted: () => {},
  publish: publishRuntimeApprovals,
}));
const scopedRuntimeApproval = vi.fn(() => ({
  applyToolNamespace: (_serverId: string, toolName: string) => toolName,
}));

function manager(registry = new ToolRegistry()): McpManager {
  return new McpManager(
    {
      registerRuntimeApproval,
      unregisterRuntimeApproval,
      prepareRuntimeApprovals,
      scopedRuntimeApproval,
      policyFingerprintApproval: () => null,
      isRuntimeApprovalAdmitted: () => true,
      applyToolNamespace: (_serverId: string, toolName: string) => toolName,
    } as never,
    registry,
    unusedNetworkFetch,
    configPath,
  );
}

beforeEach(async () => {
  vi.clearAllMocks();
  process.env.AVE_HOME = testDir;
  connect.mockResolvedValue(undefined);
  await writeFile(configPath, JSON.stringify({ servers: [] }), "utf8");
  await mkdir(join(testDir, "mcp"), { recursive: true });
  await writeFile(join(testDir, "mcp", "server.mjs"), "process.exit(0)", "utf8");
});

afterAll(async () => {
  if (previousAveHome === undefined) delete process.env.AVE_HOME;
  else process.env.AVE_HOME = previousAveHome;
  await rm(testDir, { recursive: true, force: true });
});

describe("plugin-owned MCP projections", () => {
  it("blocks a user-approved bundled server before client construction when policy disables it", async () => {
    const path = join(testDir, "deny-user-policy.json");
    await writeFile(path, JSON.stringify({ version: "1.0", defaultPolicy: "deny", servers: [],
      globalRules: { maxServersTotal: 10, blockedUrlPatterns: [], allowedUrlPatterns: [], policyRefreshIntervalMs: 60_000, allowUserApprovedServers: false } }));
    const governance = new McpGovernance(path);
    const [projection] = preparePluginMcpGeneration(generation(), testDir);
    const trust = new PluginMcpTrustStore();
    trust.approve(projection);
    const mgr = new McpManager(governance, new ToolRegistry(), unusedNetworkFetch, configPath);
    const prepared = await mgr.prepareBundledGeneration({ pluginId: "sampleportal", generationId: "g1" }, [projection], trust);
    expect(prepared.records).toEqual([]);
    expect(prepared.degraded).toMatchObject([{ code: "blocked-by-policy", retryable: false }]);
    expect(construct).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
  });

  it("connects a policy-listed fingerprint and disconnects it when the listing is withdrawn", async () => {
    const path = join(testDir, "fingerprint-policy.json");
    const [projection] = preparePluginMcpGeneration(generation(), testDir);
    const base = { version: "1.0", defaultPolicy: "deny", servers: [],
      globalRules: { maxServersTotal: 10, blockedUrlPatterns: [], allowedUrlPatterns: [], policyRefreshIntervalMs: 60_000, allowUserApprovedServers: false } };
    await writeFile(path, JSON.stringify({ ...base, bundledServers: [projection.approval.bundled] }));
    const governance = new McpGovernance(path);
    const mgr = new McpManager(governance, new ToolRegistry(), unusedNetworkFetch, configPath);
    const prepared = await mgr.prepareBundledGeneration({ pluginId: "sampleportal", generationId: "g1" }, [projection], new PluginMcpTrustStore());
    expect(prepared.records).toHaveLength(1);
    expect(construct).toHaveBeenCalledOnce();
    mgr.publishBundledGeneration(prepared);
    expect(governance.getApproval(projection.serverId)?.provenance).toBe("policy-fingerprint");
    await writeFile(path, JSON.stringify({ ...base, bundledServers: [] }));
    const withdrawn = governance.reloadPolicy();
    expect(withdrawn).toEqual([projection.serverId]);
    await mgr.handlePolicyWithdrawal(withdrawn);
    expect(disconnect).toHaveBeenCalled();
    expect(mgr.getServerState(projection.serverId)).toBeUndefined();
    expect(mgr.getBundledGenerationDegraded("sampleportal", "g1")).toMatchObject([{ code: "blocked-by-policy" }]);
  });

  it("a rule flip disconnects user consent while leaving a listed fingerprint running", async () => {
    const path = join(testDir, "mixed-policy.json");
    const baseGeneration = generation();
    const secondContribution = { ...baseGeneration.contributions[0]!, localId: "other", path: "mcp/other.json" };
    const [listed, user] = preparePluginMcpGeneration({ ...baseGeneration,
      contributions: [baseGeneration.contributions[0]!, secondContribution] }, testDir);
    const trust = new PluginMcpTrustStore();
    trust.approve(user);
    const base = { version: "1.0", defaultPolicy: "deny", servers: [], bundledServers: [listed.approval.bundled],
      globalRules: { maxServersTotal: 10, blockedUrlPatterns: [], allowedUrlPatterns: [], policyRefreshIntervalMs: 60_000, allowUserApprovedServers: true } };
    await writeFile(path, JSON.stringify(base));
    const governance = new McpGovernance(path);
    const mgr = new McpManager(governance, new ToolRegistry(), unusedNetworkFetch, configPath);
    const prepared = await mgr.prepareBundledGeneration({ pluginId: "sampleportal", generationId: "g1" }, [listed, user], trust);
    mgr.publishBundledGeneration(prepared);
    expect(prepared.records).toHaveLength(2);
    await writeFile(path, JSON.stringify({ ...base, globalRules: { ...base.globalRules, allowUserApprovedServers: false } }));
    const withdrawn = governance.reloadPolicy();
    expect(withdrawn).toEqual([user.serverId]);
    await mgr.handlePolicyWithdrawal(withdrawn);
    expect(mgr.getServerState(listed.serverId)).toBeDefined();
    expect(mgr.getServerState(user.serverId)).toBeUndefined();
  });

  it("refuses a prepared candidate when admission is withdrawn before publication", async () => {
    const path = join(testDir, "stale-policy.json");
    const base = { version: "1.0", defaultPolicy: "deny", servers: [],
      globalRules: { maxServersTotal: 10, blockedUrlPatterns: [], allowedUrlPatterns: [], policyRefreshIntervalMs: 60_000, allowUserApprovedServers: true } };
    await writeFile(path, JSON.stringify(base));
    const governance = new McpGovernance(path);
    const [projection] = preparePluginMcpGeneration(generation(), testDir);
    const trust = new PluginMcpTrustStore();
    trust.approve(projection);
    const mgr = new McpManager(governance, new ToolRegistry(), unusedNetworkFetch, configPath);
    const prepared = await mgr.prepareBundledGeneration({ pluginId: "sampleportal", generationId: "g1" }, [projection], trust);
    await writeFile(path, JSON.stringify({ ...base, globalRules: { ...base.globalRules, allowUserApprovedServers: false } }));
    governance.reloadPolicy();
    expect(() => mgr.publishBundledGeneration(prepared)).toThrow("runtime approval not admitted by policy");
    expect(prepared.published).toBe(false);
    expect(mgr.getServerState(projection.serverId)).toBeUndefined();
    await mgr.discardBundledGeneration(prepared);
    expect(disconnect).toHaveBeenCalled();
  });

  it("prepares statically and requires exact approval before any connection side effect", async () => {
    const [projection] = preparePluginMcpGeneration(generation(), testDir);
    const trust = new PluginMcpTrustStore();
    const prepared = await manager().prepareBundledGeneration(
      { pluginId: "sampleportal", generationId: "g1" },
      [projection],
      trust,
    );
    expect(prepared.records).toEqual([]);
    expect(connect).not.toHaveBeenCalled();
    expect(registerRuntimeApproval).not.toHaveBeenCalled();
  });

  it("rejects a bundled MCP projection without an exact activation identity", async () => {
    const [projection] = preparePluginMcpGeneration(generation(), testDir);
    const missingActivation = {
      ...projection,
      owner: { ...projection.owner, activationId: undefined },
    };
    await expect(manager().prepareBundledGeneration(
      { pluginId: "sampleportal", generationId: "g1" },
      [missingActivation] as never,
      new PluginMcpTrustStore(),
    )).rejects.toThrow(/activation identity is missing/);
  });

  it("connects an approved descriptor without persisting it to global config", async () => {
    const [projection] = preparePluginMcpGeneration(generation(), testDir);
    const trust = new PluginMcpTrustStore();
    trust.approve(projection);
    const mgr = manager();
    const prepared = await mgr.prepareBundledGeneration(
      { pluginId: "sampleportal", generationId: "g1" },
      [projection],
      trust,
    );
    expect(prepareRuntimeApprovals).toHaveBeenCalledWith([], [projection.approval]);
    expect(publishRuntimeApprovals).not.toHaveBeenCalled();
    mgr.publishBundledGeneration(prepared);
    expect(publishRuntimeApprovals).toHaveBeenCalledTimes(1);
    expect(mgr.getServerState(projection.serverId)).toEqual(expect.objectContaining({
      status: "connected",
      registeredTools: ["mcp_portal_read"],
    }));
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ servers: [] });
  });

  it("degrades failed connection to zero tools without rolling back the bundle", async () => {
    connect.mockRejectedValueOnce(new Error("secret endpoint unavailable"));
    const [projection] = preparePluginMcpGeneration(generation(), testDir);
    const trust = new PluginMcpTrustStore();
    trust.approve(projection);
    const mgr = manager();
    const prepared = await mgr.prepareBundledGeneration(
      { pluginId: "sampleportal", generationId: "g1" },
      [projection],
      trust,
    );
    expect(prepared.records).toEqual([]);
    expect(mgr.getServerState(projection.serverId)).toBeUndefined();
    expect(unregisterRuntimeApproval).not.toHaveBeenCalled();
  });

  it("does not transfer approval across version or fingerprint, but restores identical bytes", () => {
    const trust = new PluginMcpTrustStore();
    const [approved] = preparePluginMcpGeneration(generation(), testDir);
    trust.approve(approved);
    expect(trust.isApproved(preparePluginMcpGeneration(generation("2.0.0", "g2"), testDir)[0])).toBe(false);
    expect(trust.isApproved(preparePluginMcpGeneration(generation("1.0.0", "g2", "b".repeat(64)), testDir)[0])).toBe(false);
    expect(trust.isApproved(preparePluginMcpGeneration(generation("1.0.0", "restored"), testDir)[0])).toBe(true);
  });

  it("tears down only servers owned by the retired generation", async () => {
    const trust = new PluginMcpTrustStore();
    const first = preparePluginMcpGeneration(generation("1.0.0", "g1"), testDir)[0];
    const second = preparePluginMcpGeneration(
      generation("1.0.0", "g2", "b".repeat(64)),
      testDir,
    )[0];
    trust.approve(first);
    trust.approve(second);
    const mgr = manager();
    const firstPrepared = await mgr.prepareBundledGeneration(
      { pluginId: "sampleportal", generationId: "g1" },
      [first],
      trust,
    );
    mgr.publishBundledGeneration(firstPrepared);
    const secondPrepared = await mgr.prepareBundledGeneration(
      { pluginId: "sampleportal", generationId: "g2" },
      [second],
      trust,
    );
    mgr.publishBundledGeneration(secondPrepared);
    await mgr.disconnectBundledGeneration("sampleportal", "g1");
    expect(mgr.getServerState(first.serverId)).toBeUndefined();
    expect(mgr.getServerState(second.serverId)).toBeDefined();
  });

  it("rejects descriptor-owned identity and unsupported static fields", () => {
    const broken = generation();
    const contribution = broken.contributions[0];
    const candidate: ActivePluginGeneration = {
      ...broken,
      contributions: [{
        ...contribution,
        files: [{ ...contribution.files[0], content: JSON.stringify({ id: "shadow", transport: "http", url: "https://example.test" }) }],
      }],
    };
    expect(() => preparePluginMcpGeneration(candidate, testDir)).toThrow(/unsupported fields: id/);
  });

  it("anchors bundled stdio scripts and includes their bytes in the trust fingerprint", () => {
    const stdio = stdioGeneration("g1");
    const contribution = stdio.contributions[0];
    const [projection] = preparePluginMcpGeneration(stdio, testDir);
    expect(projection.config).toMatchObject({
      command: "node",
      args: [expect.stringMatching(/[\\/]mcp[\\/]server\.mjs$/)],
    });
    // The owned payload is the only readable directory beneath the otherwise-denied plugin root.
    expect(projection.config).toMatchObject({ bundledPayloadRoot: realpathSync(testDir) });
    expect(projection.owner.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(projection.owner.fingerprint).not.toBe(contribution.fingerprint);
  });

  it("reuses identical HTTP identity but restarts identical stdio for each activation", async () => {
    const httpG1 = preparePluginMcpGeneration(generation("1.0.0", "g1"), testDir)[0];
    const httpG2 = preparePluginMcpGeneration(generation("1.0.0", "g2"), testDir)[0];
    expect(httpG2.serverId).toBe(httpG1.serverId);

    const stdioG1 = preparePluginMcpGeneration(stdioGeneration("g1"), testDir)[0];
    const stdioG2 = preparePluginMcpGeneration(stdioGeneration("g2"), testDir)[0];
    expect(stdioG2.serverId).not.toBe(stdioG1.serverId);

    const trust = new PluginMcpTrustStore();
    trust.approve(stdioG1);
    expect(trust.isApproved(stdioG2)).toBe(true);
    const mgr = manager();
    const first = await mgr.prepareBundledGeneration(
      { pluginId: "sampleportal", generationId: "g1" },
      [stdioG1],
      trust,
    );
    mgr.publishBundledGeneration(first);
    const second = await mgr.prepareBundledGeneration(
      { pluginId: "sampleportal", generationId: "g2" },
      [stdioG2],
      trust,
    );
    mgr.publishBundledGeneration(second);

    expect(connect).toHaveBeenCalledTimes(2);
    await mgr.disconnectBundledGeneration("sampleportal", "g1");
    expect(mgr.getServerState(stdioG1.serverId)).toBeUndefined();
    expect(mgr.getServerState(stdioG2.serverId)).toBeDefined();
  });

  it("installs and removes the ephemeral governance rule without changing managed policy", async () => {
    const policyPath = join(testDir, "policy.json");
    await writeFile(policyPath, JSON.stringify({
      version: "1.0",
      defaultPolicy: "deny",
      servers: [],
      globalRules: {
        maxServersTotal: 10,
        blockedUrlPatterns: [],
        allowedUrlPatterns: [],
        policyRefreshIntervalMs: 60_000,
      },
    }), "utf8");
    const governance = new McpGovernance(policyPath);
    const [projection] = preparePluginMcpGeneration(generation(), testDir);
    expect(governance.validateServer(projection.config).valid).toBe(false);
    governance.registerRuntimeApproval(projection.approval);
    expect(governance.validateServer(projection.config)).toEqual({ valid: true });
    governance.unregisterRuntimeApproval(projection.serverId);
    expect(governance.validateServer(projection.config).valid).toBe(false);
  });
});

describe("portable bundled inventory isolation", () => {
  withSourceHostResources();

  const owner = { pluginId: "agent-plugin/fixture-kit", generationId: "activation" };

  const projection = (localId: string) => prepareBundledMcpProjection({
    pluginId: owner.pluginId, activationId: owner.generationId, generationId: "b".repeat(64),
    pluginVersion: "1.0.0", localId, diagnosticSubject: `mcp.json#${localId}`, fingerprint: "a".repeat(64),
  }, { transport: "http", url: "https://example.test/mcp" }, "c".repeat(64));

  it("discards each conflicting candidate before reserving or publishing surviving tools", async () => {
    const registry = new ToolRegistry();
    const mgr = manager(registry);
    const candidates = ["a", "b", "healthy", "unchecked"].map(projection);
    const trust = new PluginMcpTrustStore();
    for (const candidate of candidates.slice(0, 3)) trust.approve(candidate);
    for (const name of ["mcp_shared_read", "mcp_shared_read", "mcp_healthy_read"]) {
      construct.mockImplementationOnce((config: { id: string }, staging: ToolRegistry) => {
        staging.register(createDynamicTool({ name, description: "Read", jsonSchema: { type: "object" },
          source: "mcp", category: "network", mcpServerId: config.id,
          execute: async () => ({ output: "read", isError: false }) }));
      });
    }
    const prepared = await mgr.prepareBundledGeneration(owner, candidates, trust);
    try {
      expect(connect).toHaveBeenCalledTimes(3);
      expect(disconnect).toHaveBeenCalledTimes(2);
      expect(registry.listAll()).toEqual([]);
      expect(prepared.degraded.map(({ localId, code }) => [localId, code])).toEqual([
        ["unchecked", "approval-required"], ["a", "tool-name-conflict"], ["b", "tool-name-conflict"],
      ]);
      mgr.publishBundledGeneration(prepared);
      expect(registry.listAll().map(({ name }) => name)).toEqual(["mcp_healthy_read"]);
      expect(mgr.bundledServerIdsForPlugin(owner.pluginId)).toEqual([projection("healthy").serverId]);
    } finally {
      await mgr.disconnectAll();
    }
  });

  it.each([false, true])("refuses the generation on unverified cleanup (native verdict: %s)", async (native) => {
    const registry = new ToolRegistry();
    const mgr = manager(registry);
    const candidates = ["a", "healthy"].map(projection);
    const trust = new PluginMcpTrustStore();
    for (const candidate of candidates) trust.approve(candidate);
    const cleanupError = new MxcProcessCleanupError("Native cleanup unverified");
    connect.mockRejectedValueOnce(native ? cleanupError : new Error("Handshake refused"));
    if (!native) disconnect.mockRejectedValueOnce(new Error("Cleanup failed"));
    try {
      await expect(mgr.prepareBundledGeneration(owner, candidates, trust)).rejects.toThrow(native ? "Native cleanup unverified" : /connection and cleanup failed/u);
      expect(connect).toHaveBeenCalledOnce();
      expect(registry.listAll()).toEqual([]);
    } finally {
      await mgr.disconnectAll();
    }
  });
});
