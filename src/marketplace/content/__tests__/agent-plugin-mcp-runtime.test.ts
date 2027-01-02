import { cpSync, lstatSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { wirePackageGenerations } from "../../../__tests__/support/package-generations.js";
import { tmpdir } from "node:os";
import { join, sep, win32 } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PluginMcpTrustStore, prepareBundledMcpProjection } from "../../../mcp/plugin-mcp-projection.js";
import { governanceWithPolicy, buildPolicy } from "../../../mcp/__tests__/test-helpers.js";
import { approvalDigest } from "../../../plugins/contribution-approval-digest.js";
import { anchorBundledCommand } from "../../../plugins/plugin-bundled-command.js";
import { boundBundledCredential, bundledCredentialDeclaration, readBoundBundledCredential } from "../../../mcp/bundled-credential.js";
import type { InstalledAgentPluginRuntime } from "../service.js";
import { AgentPluginMcpRuntime } from "../agent-plugin-mcp-runtime.js";
import { deriveAgentPluginComponents } from "../agent-plugin-components.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { simulateWindowsRoutes } from "../../../__tests__/support/simulated-mcp-routes.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { localFs } from "../../../shared/local-path-io.js";

vi.mock("../../../shared/windows-path-facts.js", async original =>
  (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));

const roots: string[] = [];
withSourceHostResources();
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function packageFixture(): { item: InstalledAgentPluginRuntime; dataDir: string } {
  const root = mkdtempSync(join(tmpdir(), "installed-agent-mcp-"));
  roots.push(root);
  const dir = join(root, "package");
  const dataDir = join(root, "data");
  mkdirSync(join(dir, "server"), { recursive: true });
  mkdirSync(dataDir);
  writeFileSync(join(dir, "server", "run"), "server payload", { mode: 0o755 });
  const item = {
    name: "meeting-kit", version: "1.0.0", generationId: "a".repeat(64), dir,
    content: { kind: "agent-plugin", mcpSubjects: { notes: "mcp.json#notes" }, files: [{ path: "server/run", data: Buffer.from("server payload") }], components: {
      skills: [], prompts: [], agents: [], routineTemplates: [], hooks: [],
      mcpServers: { notes: { transport: "stdio", command: "./server/run", cwd: "${PLUGIN_ROOT}", digest: "b".repeat(64) } },
    } },
  } as InstalledAgentPluginRuntime;
  return { item, dataDir };
}

function credentialFixture() {
  const { item, dataDir } = packageFixture();
  const withCredential = (version: string, envName: string, digest: string): InstalledAgentPluginRuntime => ({
    ...item, version, generationId: digest,
    content: { ...item.content, components: { ...item.content.components, mcpServers: {
      notes: { transport: "stdio", command: "./server/run", cwd: "${PLUGIN_ROOT}", auth: "api-key", apiKeyEnv: envName, digest },
    } } },
  });
  return { item, dataDir, withCredential };
}

describe("installed agent plugin MCP publication", () => {
  it("keeps data across an update, skips unchanged reloads, and retires removal", async () => {
    const { item, dataDir } = packageFixture();
    const prepare = vi.fn(async (_owner, projections) => ({ projections }));
    const publish = vi.fn();
    const disconnect = vi.fn(async () => undefined);
    const manager = { prepareBundledGeneration: prepare, publishBundledGeneration: publish,
      discardBundledGeneration: vi.fn(), disconnectBundledGeneration: disconnect,
      stageBundledCredentialDrop: vi.fn(async () => async () => undefined) };
    const runtime = new AgentPluginMcpRuntime(manager as never, wirePackageGenerations(), {
      trust: new PluginMcpTrustStore(), dataDirForPackage: async () => dataDir,
    });
    await runtime.sync([item]);
    expect(prepare).toHaveBeenCalledTimes(1);
    const first = prepare.mock.calls[0]![1][0];
    expect(first.config.pluginDataDir).toBe(realpathSync(dataDir));
    expect(first.config.env.PLUGIN_DATA).toBe(realpathSync(dataDir));
    const marker = join(dataDir, "marker");
    writeFileSync(marker, "retained");
    await runtime.sync([item]);
    expect(prepare).toHaveBeenCalledTimes(1);

    const updated = { ...item, version: "1.1.0", generationId: "c".repeat(64) };
    await runtime.sync([updated]);
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(prepare.mock.calls[1]![1][0].serverId).not.toBe(first.serverId);
    expect(readFileSync(marker, "utf8")).toBe("retained");
    expect(disconnect).toHaveBeenCalledWith("agent-plugin/meeting-kit", prepare.mock.calls[0]![0].generationId);
    await runtime.sync([]);
    expect(disconnect).toHaveBeenCalledWith("agent-plugin/meeting-kit", prepare.mock.calls[1]![0].generationId);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("discards candidates when publication refuses the current policy", async () => {
    const { item, dataDir } = packageFixture();
    const prepared = { published: false };
    const discard = vi.fn(async () => undefined);
    const trust = new PluginMcpTrustStore();
    let projection: Parameters<PluginMcpTrustStore["isApproved"]>[0] | undefined;
    const runtime = new AgentPluginMcpRuntime({
      prepareBundledGeneration: vi.fn(async (_owner, projections) => { projection = projections[0]; return prepared; }),
      publishBundledGeneration: () => { throw new Error("runtime approval not admitted by policy"); },
      discardBundledGeneration: discard,
      disconnectBundledGeneration: vi.fn(async () => undefined),
      stageBundledCredentialDrop: vi.fn(async () => async () => undefined),
    } as never, wirePackageGenerations(), { trust, dataDirForPackage: async () => dataDir });
    await expect(runtime.activate(item, [{ name: "notes", digest: "b".repeat(64) }])).rejects.toThrow(/not admitted/u);
    expect(discard).toHaveBeenCalledWith(prepared);
    expect(projection && trust.isApproved(projection)).toBe(false);
  });

  it("requires the reviewed digest and does not transfer consent to a new version with changed bytes", async () => {
    const { item, dataDir } = packageFixture();
    const trustPath = join(dataDir, "approvals.json");
    const trust = new PluginMcpTrustStore(trustPath);
    const admissions: boolean[] = [];
    let firstProjection: Parameters<PluginMcpTrustStore["isApproved"]>[0] | undefined;
    const prepare = vi.fn(async (_owner, projections, store: PluginMcpTrustStore) => {
      firstProjection ??= projections[0];
      admissions.push(store.isApproved(projections[0]));
      return { published: false };
    });
    const runtime = new AgentPluginMcpRuntime({
      prepareBundledGeneration: prepare,
      publishBundledGeneration: vi.fn(),
      discardBundledGeneration: vi.fn(),
      disconnectBundledGeneration: vi.fn(async () => undefined),
      stageBundledCredentialDrop: vi.fn(async () => async () => undefined),
    } as never, wirePackageGenerations(), { trust, dataDirForPackage: async () => dataDir });
    await expect(runtime.activate(item, [{ name: "notes", digest: "f".repeat(64) }])).rejects.toThrow(/does not match/u);
    expect(prepare).not.toHaveBeenCalled();
    await runtime.activate(item, [{ name: "notes", digest: "b".repeat(64) }]);
    expect(firstProjection && new PluginMcpTrustStore(trustPath).isApproved(firstProjection)).toBe(true);
    writeFileSync(join(item.dir, "server", "run"), "other server payload");
    await runtime.activate({ ...item, version: "1.1.0", generationId: "c".repeat(64),
      content: { ...item.content, files: [{ path: "server/run", data: Buffer.from("other server payload") }] } } as InstalledAgentPluginRuntime);
    expect(admissions).toEqual([true, false]);
  });

  it("drops a key when its declaration changes and restores it if publication fails", async () => {
    const { dataDir, withCredential } = credentialFixture();
    let saved: string | null = null;
    let refusePublication = false;
    const stageDrop = vi.fn(async (_packageRef, _serverName, declaration?: string) => {
      if (saved === null || (declaration && readBoundBundledCredential(saved)?.declaration === declaration)) {
        return async () => undefined;
      }
      const prior = saved;
      saved = null;
      return async () => { saved = prior; };
    });
    const manager = {
      prepareBundledGeneration: vi.fn(async () => ({ published: false })),
      publishBundledGeneration: vi.fn(() => { if (refusePublication) throw new Error("publication refused"); }),
      discardBundledGeneration: vi.fn(async () => undefined),
      disconnectBundledGeneration: vi.fn(async () => undefined),
      stageBundledCredentialDrop: stageDrop,
    };
    const runtime = new AgentPluginMcpRuntime(manager as never, wirePackageGenerations(), { trust: new PluginMcpTrustStore(), dataDirForPackage: async () => dataDir });
    await runtime.activate(withCredential("1.0.0", "FIRST_TOKEN", "a".repeat(64)));
    saved = boundBundledCredential(bundledCredentialDeclaration({ transport: "stdio", auth: "api-key", apiKeyEnv: "FIRST_TOKEN" }), "private-value");
    refusePublication = true;
    await expect(runtime.activate(withCredential("1.1.0", "SECOND_TOKEN", "b".repeat(64)))).rejects.toThrow(/publication refused/u);
    expect(readBoundBundledCredential(saved)?.secret).toBe("private-value");
    refusePublication = false;
    await runtime.activate(withCredential("1.1.0", "SECOND_TOKEN", "b".repeat(64)));
    expect(saved).toBeNull();
    expect(stageDrop).toHaveBeenCalledWith({ kind: "agent-plugin", name: "meeting-kit" }, "notes",
      bundledCredentialDeclaration({ transport: "stdio", auth: "api-key", apiKeyEnv: "SECOND_TOKEN" }));
  });

  it("invalidates a changed credential after disable and retains a matching replacement after re-enable", async () => {
    const { item, dataDir, withCredential } = credentialFixture();
    const first = bundledCredentialDeclaration({ transport: "stdio", auth: "api-key", apiKeyEnv: "FIRST_TOKEN" });
    const second = bundledCredentialDeclaration({ transport: "stdio", auth: "api-key", apiKeyEnv: "SECOND_TOKEN" });
    let saved: string | null = null;
    const stageDrop = vi.fn(async (_packageRef: unknown, _server: string, expected?: string) => {
      if (saved === null || (expected && readBoundBundledCredential(saved)?.declaration === expected)) return async () => undefined;
      const prior = saved;
      saved = null;
      return async () => { saved = prior; };
    });
    const manager = {
      prepareBundledGeneration: vi.fn(async () => ({ published: false })),
      publishBundledGeneration: vi.fn(),
      discardBundledGeneration: vi.fn(),
      disconnectBundledGeneration: vi.fn(async () => undefined),
      stageBundledCredentialDrop: stageDrop,
    };
    const runtime = new AgentPluginMcpRuntime(manager as never, wirePackageGenerations(), { trust: new PluginMcpTrustStore(), dataDirForPackage: async () => dataDir });
    await runtime.activate(withCredential("1.0.0", "FIRST_TOKEN", "a".repeat(64)));
    saved = boundBundledCredential(first, "private-value");
    await runtime.deactivate(item.name);
    await runtime.activate(withCredential("1.1.0", "SECOND_TOKEN", "b".repeat(64)));
    expect(saved).toBeNull();
    expect(stageDrop).toHaveBeenCalledWith({ kind: "agent-plugin", name: item.name }, "notes", second);
    saved = boundBundledCredential(second, "replacement-value");
    await runtime.deactivate(item.name);
    await runtime.activate(withCredential("1.1.0", "SECOND_TOKEN", "b".repeat(64)));
    expect(readBoundBundledCredential(saved)?.secret).toBe("replacement-value");
  });

  function leased(options: { trust?: PluginMcpTrustStore; dataDir: string; prepare?: (projections: unknown[], trust: PluginMcpTrustStore) => Promise<void>; publish?: () => void }) {
    const generations = wirePackageGenerations();
    const prepared: Array<{ activationId: string; projections: Array<Parameters<PluginMcpTrustStore["isApproved"]>[0]>; admitted: boolean[] }> = [];
    const disconnected: string[] = [];
    const manager = {
      prepareBundledGeneration: vi.fn(async (owner: { generationId: string }, projections: Array<Parameters<PluginMcpTrustStore["isApproved"]>[0]>, trust: PluginMcpTrustStore) => {
        prepared.push({ activationId: owner.generationId, projections, admitted: projections.map((item) => trust.isApproved(item)) });
        await options.prepare?.(projections, trust);
        return { published: false };
      }),
      publishBundledGeneration: vi.fn(() => options.publish?.()),
      discardBundledGeneration: vi.fn(async () => undefined),
      disconnectBundledGeneration: vi.fn(async (_pluginId: string, activationId: string) => { disconnected.push(activationId); }),
      getBundledGenerationDegraded: vi.fn((): unknown[] => []),
      stageBundledCredentialDrop: vi.fn(async () => async () => undefined),
    };
    const runtime = new AgentPluginMcpRuntime(manager as never, generations, { trust: options.trust ?? new PluginMcpTrustStore(), dataDirForPackage: async () => options.dataDir });
    return { runtime, manager, prepared, disconnected, acquire: (pluginId: string, activationId: string) => generations.acquireExact(pluginId, activationId) };
  }

  it("prepares stdio and HTTP siblings when native locality refuses one working directory", async () => {
    const { item, dataDir } = packageFixture();
    const stdio = { transport: "stdio" as const, command: "npx", args: ["example-server@1.2.3"], cwd: `\${PLUGIN_ROOT}`, digest: "b".repeat(64) };
    const http = { transport: "http", url: "https://mcp.example.test/rpc", digest: "c".repeat(64) } as const;
    const cwd = join(realpathSync(item.dir), "private");
    mkdirSync(cwd);
    const candidate: InstalledAgentPluginRuntime = { ...item, content: {
      ...item.content,
      mcpSubjects: { blocked: "mcp.json#blocked", notes: "mcp.json#notes", remote: "mcp.json#remote" },
      components: { ...item.content.components, mcpServers: {
        blocked: { ...stdio, cwd: "./private" }, notes: stdio, remote: http,
      } },
    } };
    const { runtime, manager, prepared } = leased({ dataDir });
    const platform = process.platform;
    const denied = Object.assign(new Error("Access denied"), { code: "EACCES" });
    // Let the Windows locality walker inspect fixture paths using the host's separators.
    const lstat = vi.spyOn(localFs, "lstat").mockImplementation(({ path }) => {
      // The walker reports a denied lookup as an unproven local path.
      if (win32.normalize(path) === win32.normalize(cwd)) throw denied;
      return lstatSync(path.replaceAll("\\", sep), { throwIfNoEntry: false });
    });
    const realpath = vi.spyOn(localFs, "realpathNative").mockImplementation(({ path }) => realpathSync.native(path.replaceAll("\\", sep)));
    const restore = simulateWindowsRoutes();
    try {
      setProcessPlatform("win32");
      await runtime.activate(candidate);
      expect(prepared[0]?.projections.map(({ owner, config }) => [owner.localId, config.transport]))
        .toEqual([["notes", "stdio"], ["remote", "http"]]);
      expect(runtime.diagnostics(item.name, item.generationId)).toEqual([{
        packageName: item.name, subject: "mcp.json#blocked", stage: "preparation", reason: "working-directory", severity: "warning",
      }]);
      const blocked = { name: ".vscode", folder: "D:\\data" };
      manager.getBundledGenerationDegraded.mockReturnValue([{ localId: "notes", code: "name-in-the-way", blocked }]);
      expect(runtime.diagnostics(item.name, item.generationId)[1]).toEqual({
        packageName: item.name, subject: "mcp.json#notes", stage: "connection", reason: "name-in-the-way", severity: "warning", blocked });
    } finally {
      setProcessPlatform(platform);
      restore?.();
      realpath.mockRestore();
      lstat.mockRestore();
    }
  });

  it("an update closes admission to the replaced activation at publication and disconnects it only after its calls drain", async () => {
    const { item, dataDir } = packageFixture();
    // A call that arrives while the new activation is being published must not take the old one.
    let atPublication: Promise<unknown> | undefined;
    let first = "";
    const { runtime, prepared, disconnected, acquire } = leased({ dataDir, publish: () => {
      if (first) atPublication = acquire("agent-plugin/meeting-kit", first).then(() => "admitted", () => "refused");
    } });
    await runtime.activate(item, [{ name: "notes", digest: "b".repeat(64) }]);
    first = prepared[0]!.activationId;
    const inFlight = await acquire("agent-plugin/meeting-kit", first);
    expect(runtime.hasCallsInFlight("meeting-kit")).toBe(true);
    await expect(acquire("agent-plugin/other-kit", first)).rejects.toThrow(/is not active/u);

    const { retired } = await runtime.activate({ ...item, version: "1.1.0", generationId: "c".repeat(64) });
    const second = prepared[1]!.activationId;
    expect(second).not.toBe(first);
    expect(await atPublication).toBe("refused");
    await expect(acquire("agent-plugin/meeting-kit", first)).rejects.toThrow(/is not active/u);
    const next = await acquire("agent-plugin/meeting-kit", second);
    next.release();
    let settled = false;
    void retired.then(() => { settled = true; });
    await new Promise((resolve) => setImmediate(resolve));
    expect(disconnected).toEqual([]);
    expect(settled).toBe(false);

    inFlight.release();
    inFlight.release();
    await retired;
    expect(disconnected).toEqual([first]);
    expect(runtime.hasCallsInFlight("meeting-kit")).toBe(false);
  });

  it("carries a server's approval to an update whose server and package bytes are unchanged, and not to a changed one", async () => {
    const { item, dataDir } = packageFixture();
    const trust = new PluginMcpTrustStore(join(dataDir, "approvals.json"));
    const { runtime, prepared } = leased({ dataDir, trust });
    await runtime.activate(item, [{ name: "notes", digest: "b".repeat(64) }]);
    expect(prepared[0]!.admitted).toEqual([true]);
    const approvedDigest = (prepared[0]!.projections[0] as { approvalDigest: string | null }).approvalDigest;
    expect(approvedDigest).toMatch(/^[a-f0-9]{64}$/u);

    await runtime.activate({ ...item, version: "1.1.0", generationId: "c".repeat(64) });
    expect(prepared[1]!.admitted).toEqual([true]);
    const carried = trust.record(prepared[1]!.projections[0]!);
    expect(carried).toMatchObject({ pluginVersion: "1.1.0", approvalDigest: approvedDigest, carriedFrom: "a".repeat(64) });

    writeFileSync(join(item.dir, "server", "run"), "changed server payload");
    await runtime.activate({ ...item, version: "1.2.0", generationId: "d".repeat(64),
      content: { ...item.content, files: [{ path: "server/run", data: Buffer.from("changed server payload") }] } } as InstalledAgentPluginRuntime);
    expect(prepared[2]!.admitted).toEqual([false]);
  });

  it("requires fresh consent when an old approval anchored a now-opaque argument", async () => {
    const { item, dataDir } = packageFixture();
    const digest = "b".repeat(64);
    const literal = { path: "literal", data: Buffer.from("example") };
    writeFileSync(join(item.dir, literal.path), literal.data);
    const files = [...item.content.files, literal];
    const args = ["./literal"];
    const declaration = { transport: "stdio" as const, command: "./server/run", cwd: `\${PLUGIN_ROOT}`, args, digest };
    const candidate: InstalledAgentPluginRuntime = { ...item, content: {
      ...item.content, files, components: { ...item.content.components, mcpServers: { notes: declaration } },
    } };
    const legacyArgv = [declaration.command, ...args];
    const legacyLaunch = anchorBundledCommand(item.dir, "plugin.json", legacyArgv, digest, "Fixture");
    const legacyDigest = approvalDigest({ declaration: digest, baseDir: "", transport: "stdio", argvs: [legacyArgv] }, files);
    const legacy = prepareBundledMcpProjection({
      pluginId: "agent-plugin/meeting-kit", pluginVersion: item.version, generationId: item.generationId,
      activationId: "legacy", localId: "notes", fingerprint: legacyLaunch.fingerprint,
    }, { transport: "stdio", command: legacyLaunch.command[0], args: legacyLaunch.command.slice(1), cwd: item.dir }, legacyDigest);
    const trust = new PluginMcpTrustStore(join(dataDir, "approvals.json"));
    trust.approve(legacy);
    let refuse = false;
    const { runtime, prepared } = leased({ dataDir, trust, publish: () => { if (refuse) throw new Error("Publication refused"); } });

    await runtime.sync([candidate]);
    const current = prepared[0]?.projections[0];
    const policyPin = legacy.approval.bundled;
    if (!current || !policyPin) throw new Error("Missing stdio launch evidence");
    expect(current.config.args).toEqual(args);
    expect(current.approvalDigest).not.toBe(legacyDigest);
    expect(prepared[0]?.admitted).toEqual([false]);
    const governance = governanceWithPolicy({ ...buildPolicy([]), bundledServers: [policyPin] });
    expect(governance.policyFingerprintApproval(legacy.approval)).not.toBeNull();
    expect(governance.policyFingerprintApproval(current.approval)).toBeNull();

    await runtime.activate(candidate, [{ name: "notes", digest }]);
    expect(prepared[1]?.admitted).toEqual([true]);
    const update = { ...candidate, version: "1.1.0", generationId: "c".repeat(64) };
    refuse = true;
    await expect(runtime.activate(update)).rejects.toThrow("Publication refused");
    const rejected = prepared[2]?.projections[0];
    if (!rejected) throw new Error("Missing candidate launch evidence");
    expect(prepared[2]?.admitted).toEqual([true]);
    expect(trust.isApproved(rejected)).toBe(false);
    expect(trust.isApproved(current)).toBe(true);

    refuse = false;
    await runtime.activate(update);
    expect(prepared[3]?.admitted).toEqual([true]);
  });

  it("carries equivalent root expansions and requires review for changed launch inputs", async () => {
    const { item, dataDir } = packageFixture();
    const declaration = item.content.components.mcpServers.notes;
    if (declaration?.transport !== "stdio") throw new Error("Missing stdio fixture");
    const notes = {
      ...declaration,
      args: [`--config=\${PLUGIN_ROOT}/config`, `\${PLUGIN_DATA}/state`],
      env: { WORK: `\${PLUGIN_ROOT}:\${PLUGIN_DATA}` },
    };
    const candidate: InstalledAgentPluginRuntime = { ...item, content: {
      ...item.content, components: { ...item.content.components, mcpServers: { notes } },
    } };
    const trust = new PluginMcpTrustStore();
    const options = { dataDir, trust };
    const { runtime, prepared } = leased(options);
    const projectionAt = (index: number) => {
      const projection = prepared[index]?.projections[0];
      if (!projection?.approval.bundled) throw new Error("Missing prepared launch");
      return projection;
    };

    await runtime.activate(candidate, [{ name: "notes", digest: notes.digest }]);
    const original = projectionAt(0);
    if (!original?.approval.bundled) throw new Error("Missing original launch");
    const governance = governanceWithPolicy({ ...buildPolicy([]), bundledServers: [original.approval.bundled] });

    const dir = `${item.dir}-next`;
    cpSync(item.dir, dir, { recursive: true });
    const reinstall = { ...candidate, dir, generationId: "c".repeat(64) };
    await runtime.activate(reinstall);
    const equivalent = projectionAt(1);
    expect(equivalent?.config.args).not.toEqual(original.config.args);
    expect(equivalent?.config.env).not.toEqual(original.config.env);
    expect(prepared[1]?.admitted).toEqual([true]);
    expect(governance.policyFingerprintApproval(equivalent.approval)).not.toBeNull();

    renameSync(dataDir, `${dataDir}-prior`);
    mkdirSync(dataDir);
    await runtime.reconnect(reinstall);
    const changedRoot = projectionAt(2);
    expect(changedRoot?.config.args).toEqual(equivalent?.config.args);
    expect(prepared[2]?.admitted).toEqual([false]);
    expect(governance.policyFingerprintApproval(changedRoot.approval)).toBeNull();

    options.dataDir = `${dataDir}-other`;
    mkdirSync(options.dataDir);
    await runtime.reconnect(reinstall);
    const otherRoot = projectionAt(3);
    expect(otherRoot?.config.args).not.toEqual(equivalent?.config.args);
    expect(prepared[3]?.admitted).toEqual([false]);
    expect(governance.policyFingerprintApproval(otherRoot.approval)).toBeNull();

    options.dataDir = dataDir;
    renameSync(dataDir, `${dataDir}-foreign`);
    renameSync(`${dataDir}-prior`, dataDir);
    await runtime.reconnect(reinstall);
    expect(prepared[4]?.admitted).toEqual([true]);
    const changedArgs = { ...notes, args: [...notes.args, "--changed"] };
    await runtime.activate({ ...reinstall, generationId: "d".repeat(64), content: {
      ...reinstall.content, components: { ...reinstall.content.components, mcpServers: { notes: changedArgs } },
    } });
    const changedValue = projectionAt(5);
    expect(prepared[5]?.admitted).toEqual([false]);
    expect(governance.policyFingerprintApproval(changedValue.approval)).toBeNull();
  });

  it("requires current launch evidence for an existing HTTP component and carries current consent", async () => {
    const { item, dataDir } = packageFixture();
    const config = { transport: "http", url: "https://mcp.example.test/rpc", headers: { "X-Client": "sample" } } as const;
    const digest = "b".repeat(64);
    const withHttp = { ...item, content: { ...item.content, components: {
      ...item.content.components, mcpServers: { notes: { ...config, digest } },
    } } };
    const trust = new PluginMcpTrustStore(join(dataDir, "approvals.json"));
    const legacy = prepareBundledMcpProjection({
      pluginId: "agent-plugin/meeting-kit", pluginVersion: item.version, generationId: item.generationId,
      activationId: "previous", localId: "notes", fingerprint: digest,
    }, config, approvalDigest({ declaration: digest, baseDir: "", transport: "http", argvs: [] }, item.content.files));
    trust.approve(legacy);
    const { runtime, prepared } = leased({ dataDir, trust });

    await runtime.activate(withHttp);
    const current = prepared[0]?.projections[0];
    if (!current || !legacy.approval.bundled) throw new Error("Missing HTTP approval fixture");
    expect(current.config).toMatchObject(config);
    expect(current.approvalDigest).not.toBe(legacy.approvalDigest);
    expect(current.serverId).not.toBe(legacy.serverId);
    expect(prepared[0]?.admitted).toEqual([false]);
    const policy = buildPolicy([]);
    const governance = governanceWithPolicy({ ...policy, bundledServers: [legacy.approval.bundled] });
    expect(governance.policyFingerprintApproval(legacy.approval)).not.toBeNull();
    expect(governance.policyFingerprintApproval(current.approval)).toBeNull();

    await runtime.activate(withHttp, [{ name: "notes", digest }]);
    await runtime.activate({ ...withHttp, version: "1.1.0", generationId: "c".repeat(64) });
    expect(prepared.slice(1).map(({ admitted }) => admitted)).toEqual([[true], [true]]);
    const carried = prepared[2]?.projections[0];
    if (!carried) throw new Error("Missing carried HTTP projection");
    expect(trust.record(carried)).toMatchObject({
      approvalDigest: current.approvalDigest, carriedFrom: item.generationId,
    });
  });

  it("requires fresh HTTP consent when the endpoint changes", async () => {
    const { item, dataDir } = packageFixture();
    const { runtime, prepared } = leased({ dataDir });
    const withEndpoint = (url: string, generationId: string): InstalledAgentPluginRuntime => {
      const files = [
        { path: "plugin.json", data: Buffer.from(JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: item.name, version: item.version,
        })) },
        { path: "mcp.json", data: Buffer.from(JSON.stringify({
          $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
          mcpServers: { notes: { type: "streamable-http", url, headers: { "X-Client": "sample" } } },
        })) },
      ];
      return { ...item, generationId, content: { ...item.content, files, components: deriveAgentPluginComponents(files) } };
    };
    const before = withEndpoint("https://mcp.example.test/first", item.generationId);
    const after = withEndpoint("https://mcp.example.test/second", "c".repeat(64));
    const consentFor = (plugin: InstalledAgentPluginRuntime) => {
      const server = plugin.content.components.mcpServers.notes;
      if (!server) throw new Error("Missing HTTP declaration");
      return [{ name: "notes", digest: server.digest }];
    };

    await runtime.activate(before, consentFor(before));
    expect(prepared[0]?.admitted).toEqual([true]);
    await expect(runtime.activate(after, consentFor(before))).rejects.toThrow(/does not match/u);
    expect(prepared).toHaveLength(1);
    await runtime.activate(after);
    expect(prepared[1]?.admitted).toEqual([false]);
    await runtime.activate(after, consentFor(after));
    expect(prepared[2]?.admitted).toEqual([true]);
  });

  it("does not undo a revocation made while an update is prepared", async () => {
    const { item, dataDir } = packageFixture();
    const trust = new PluginMcpTrustStore();
    let revokeDuringPrepare: (() => void) | undefined;
    const { runtime, prepared, manager } = leased({ dataDir, trust, prepare: async () => { revokeDuringPrepare?.(); } });
    await runtime.activate(item, [{ name: "notes", digest: "b".repeat(64) }]);
    const source = prepared[0]!.projections[0]!;
    revokeDuringPrepare = () => trust.revoke(source);
    await expect(runtime.activate({ ...item, version: "1.1.0", generationId: "c".repeat(64) })).rejects.toThrow(/was withdrawn while its update was prepared/u);
    expect(manager.publishBundledGeneration).toHaveBeenCalledTimes(1);
    expect(manager.discardBundledGeneration).toHaveBeenCalledTimes(1);
    expect(trust.isApproved(source)).toBe(false);
    expect(trust.isApproved(prepared[1]!.projections[0]!)).toBe(false);
  });
});
