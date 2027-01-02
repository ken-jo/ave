import "../../../__tests__/support/mutation-admission-mocks.js";
import { PROVIDER_PRESET, stagedMessaging, stagedProvider, registerSupplementalMutationAdmissionFixture } from "../../../__tests__/support/mutation-admission-fixture.js";
import * as fsPromises from "node:fs/promises";
import { chmodSync, existsSync, promises as fs, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as storeModule from "../store.js";
import * as ledgerModule from "../ledger.js";
import { EMPTY_MARKETPLACE_POLICY } from "../../sources/policy.js";
import { SettingsService, type AppSettings } from "../../../data/settings-store.js";
import { unavailableSecretEncryption } from "../../../__tests__/support/host-runtime.js";
import { marketplaceProviderPresetSecretKey } from "../../../shared/marketplace-package-assets.js";
import { deferred } from "../../../__tests__/support/deferred.js";
import * as aveHome from "../../../shared/ave-home.js";
import { bindAveHomeAuthority, publishAveHomeAuthority } from "../../../shared/ave-home-authority.js";
import { createContentActivation, loadInstalledContent } from "../../../ipc/domains/marketplace-content.js";
import type { IpcDeps } from "../../../ipc/types.js";
import { writeAuthorityFileAtomicAtPath, writeFileAtomicAtPath } from "../../../main/storage/feature-namespace.js";
import { McpGovernance } from "../../../mcp/mcp-governance.js";
import { wirePackageGenerations } from "../../../__tests__/support/package-generations.js";
import { McpManager } from "../../../mcp/mcp-manager.js";
import { ToolRegistry } from "../../../tools/registry.js";
import { InstalledContentService } from "../service.js";
import { revocationRegistry } from "../../../plugins/revocation/revocation-registry.js";
import { seedableSettingsFile } from "../../../__tests__/support/settings-file.js";

const { ContentStore, stageLocalAgentPlugin } = storeModule;
const { ContentLedger } = ledgerModule;

describe("installed content mutation admission", () => {
  const fixture = registerSupplementalMutationAdmissionFixture();
  const { activation, staged, bootStore: bootFixture, restamp } = fixture;
  it("requires selector and projection methods on present content dependencies", () => {
    const git = readFileSync(new URL("../../../ipc/domains/git-marketplace.ts", import.meta.url), "utf8");
    const content = readFileSync(new URL("../../../ipc/domains/marketplace-content.ts", import.meta.url), "utf8");
    expect(git).toContain("getSavedMarketplaceContentSelection()");
    expect(content).toContain("getSavedMarketplaceContentSelection()");
    expect(git).not.toMatch(/getSaved\?\./);
    expect(content).not.toMatch(/(?:getSaved|prepareInstalledAgentPlugins)\?\./);
  });

  it("reopens a minimal local agent plugin under its portable name", async () => {
    const data = Buffer.from(JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json", name: "7.review", extra: true }));
    const staged = stageLocalAgentPlugin([{ path: "plugin.json", data }]);
    expect(staged.plan.version).toBe(`0.0.0+t${staged.contentSha256}`);
    await fixture.store.install(staged);
    const reopened = await ContentStore.open({ root: join(fixture.root, "packages"), activation });
    const result = await reopened.load();
    expect(result.broken).toEqual([]);
    expect(result.loaded).toMatchObject([{ entry: { kind: "agent-plugin", name: "7.review" } }]);
    const [installed] = result.loaded;
    if (!installed) throw new Error("Expected the installed agent plugin");
    expect(readFileSync(join(installed.dir, "plugin.json"))).toEqual(data);
  });

  it.runIf(process.platform === "win32").each(["after load", "after runtime preparation", "by revocation during preparation"] as const)("retains each installed content view when reload admission is refused %s", async (phase) => {
    if (phase !== "by revocation during preparation") await bootFixture();
    const settingsService = new SettingsService({ userDataPath: fixture.root, encryption: unavailableSecretEncryption });
    const fetch = vi.fn(async () => { throw new Error("Unexpected MCP request"); });
    const mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch, undefined, undefined, undefined, settingsService);
    const credentials = vi.spyOn(mcpManager, "registerBundledCredentialSource");
    const publishMcp = vi.spyOn(mcpManager, "publishBundledGeneration");
    const setInstalledAgentPlugins = vi.fn();
    const skillStore = {
      setInstalledPackages: vi.fn(), setInstalledAgentPlugins,
      prepareInstalledAgentPlugins: (items: unknown) => () => setInstalledAgentPlugins(items),
    };
    const deps = {
      settingsService, mcpManager, skillStore, getMainWindow: () => null,
      pluginBundleLifecycle: wirePackageGenerations(mcpManager),
    } as unknown as IpcDeps;
    const snapshots = (version: string, label: string): { loaded: storeModule.LoadedContent[]; broken: [] } => {
      const dir = join(fixture.root, "packages", version);
      const origin = { sourceId: "fixture", sourceOrigin: "custom" as const, commit: "a".repeat(40),
        packagePath: "content/fixture", version, contentSha256: "a".repeat(64), installedAt: "2026-09-24T00:00:00.000Z" };
      const routines = Buffer.from(JSON.stringify({ version: 1, templates: [{ id: "daily", title: label, description: "Draft",
        trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } }, execution: "llm-session", prePrompt: "Write" }] }));
      return { broken: [], loaded: [{
        entry: { kind: "font", name: "fixture-font", version, origin }, dir,
        content: { kind: "font", family: "Fixture Sans", faces: [{ file: "files/fixture.woff2", format: "woff2", weight: "400", style: "normal" }] },
      }, {
        entry: { kind: "agent-plugin", name: "team-kit", version, origin }, dir,
        content: { kind: "agent-plugin", mcpSubjects: { notes: "mcp.json#notes" },
          files: [{ path: "ai.agent-connector.ave/routines.json", data: routines }],
          components: { skills: [], agents: [], prompts: [], hooks: [],
            routineTemplates: [{ id: "daily", title: label, trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } }, execution: "llm-session", digest: "a".repeat(64) }],
            mcpServers: { notes: { transport: "http", url: "https://notes.example.test/mcp", auth: "api-key", apiKeyHeader: `X-${label}`, digest: "a".repeat(64) } },
          } },
      }] };
    };
    const old = snapshots("1.0.0", "Old");
    const next = snapshots("2.0.0", "New");
    const list = vi.spyOn(ContentStore.prototype, "list").mockReturnValue(old.loaded.map(({ entry }) => entry));
    const load = vi.spyOn(ContentStore.prototype, "load").mockResolvedValueOnce(old);
    const runtime = await loadInstalledContent(deps, "fixture-token", join(fixture.root, "packages"));
    const priorAsset = runtime.service.servedFile("font", "fixture-font", "files/fixture.woff2");
    const priorView = runtime.service.installed();
    const source = credentials.mock.calls[0]?.[1];
    expect(priorView.routineTemplates).toMatchObject([{ title: "Old" }]);
    expect(priorAsset?.path).toContain("1.0.0");
    expect(source?.list()).toMatchObject([{ apiKeyHeader: "X-Old" }]);
    setInstalledAgentPlugins.mockClear();
    publishMcp.mockClear();
    const prepare = mcpManager.prepareBundledGeneration.bind(mcpManager);
    const stagedMcp = vi.spyOn(mcpManager, "prepareBundledGeneration");
    try {
      list.mockReturnValue(next.loaded.map(({ entry }) => entry));
      load.mockImplementationOnce(async () => {
        if (phase === "after load") restamp();
        return next;
      });
      if (phase !== "after load") {
        stagedMcp.mockImplementationOnce(async (...args) => {
          const prepared = await prepare(...args);
          if (phase === "by revocation during preparation") {
            revocationRegistry.replace([{ kind: "agent-plugin", name: "team-kit", sourceId: "fixture",
              versions: "2.0.0", action: "disable", reason: "Withdrawn", at: "2026-01-01T00:00:00Z" }]);
          } else {
            restamp();
          }
          return prepared;
        });
      }
      await expect(runtime.reload()).rejects.toMatchObject(phase === "by revocation during preparation"
        ? { code: "PACKAGE_REVOKED" } : { reason: "permissions" });
      expect(runtime.service.servedFile("font", "fixture-font", "files/fixture.woff2")).toEqual(priorAsset);
      expect(runtime.service.installed()).toEqual(priorView);
      expect(source?.list()).toMatchObject([{ apiKeyHeader: "X-Old" }]);
      expect(setInstalledAgentPlugins).not.toHaveBeenCalled();
      expect(publishMcp).not.toHaveBeenCalled();
      if (phase !== "after load") expect(stagedMcp).toHaveBeenCalledOnce();
    } finally {
      if (phase === "by revocation during preparation") revocationRegistry.resetForTesting();
      stagedMcp.mockRestore();
      publishMcp.mockRestore();
      load.mockRestore();
      list.mockRestore();
      credentials.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("checks authority once per attempted content commit turn", async () => {
    await bootFixture();
    const target = join(fixture.root, "packages", "ledger.json");
    const admission = vi.spyOn(aveHome, "runAveHomeAuthorityEffect");
    const realRename = (await vi.importActual<typeof import("node:fs")>("node:fs")).renameSync;
    const turnCounts: number[] = [];
    const nestedChecks: number[] = [];
    const rename = vi.mocked(renameSync).mockImplementation((from, to) => {
      if (to === target) {
        turnCounts.push(admission.mock.calls.length);
        if (turnCounts.length === 1) throw Object.assign(new Error("fixture lock"), { code: "EBUSY" });
      }
      return realRename(from, to);
    });
    const publish = vi.fn();
    try {
      await writeAuthorityFileAtomicAtPath(target, JSON.stringify({ version: 1, packages: [] }), {
        validate: () => {
          const before = admission.mock.calls.length;
          publishAveHomeAuthority(bindAveHomeAuthority(target), () => undefined);
          nestedChecks.push(admission.mock.calls.length - before);
        },
        publish,
      });
      expect(turnCounts).toHaveLength(2);
      const [first, second] = turnCounts;
      if (first === undefined || second === undefined) throw new Error("Expected two rename attempts");
      expect(second - first).toBe(1);
      expect(nestedChecks).toEqual([0, 0]);
      expect(publish).toHaveBeenCalledOnce();
    } finally {
      rename.mockRestore();
      admission.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("refuses ledger staging after the writer finishes directory preparation", async () => {
    await bootFixture();
    const packages = join(fixture.root, "packages");
    const open = vi.spyOn(fs, "open");
    const prepare = vi.spyOn(fs, "chmod").mockImplementation(async (path, mode) => {
      chmodSync(path, mode);
      if (path === packages) restamp();
    });
    try {
      await expect(fixture.store.install(staged())).rejects.toMatchObject({ reason: "permissions" });
      expect(prepare.mock.calls.some(([path]) => path === packages)).toBe(true);
      expect(open.mock.calls.some(([path]) => String(path).includes("ledger.json."))).toBe(false);
      expect(existsSync(join(packages, "ledger.json"))).toBe(false);
      expect(fixture.store.list()).toEqual([]);
    } finally {
      prepare.mockRestore();
      open.mockRestore();
    }
  });

  it.runIf(process.platform === "win32")("retains every installed content view when reload admission is refused", async () => {
    await bootFixture();
    const settingsService = new SettingsService({ userDataPath: fixture.root, encryption: unavailableSecretEncryption });
    const fetch = vi.fn(async () => { throw new Error("Unexpected MCP request"); });
    const mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch, undefined, undefined, undefined, settingsService);
    const credentials = vi.spyOn(mcpManager, "registerBundledCredentialSource");
    const setInstalledAgentPlugins = vi.fn();
    const skillStore = {
      setInstalledPackages: vi.fn(), setInstalledAgentPlugins,
      prepareInstalledAgentPlugins: (items: unknown) => () => setInstalledAgentPlugins(items),
    };
    const deps = {
      settingsService, mcpManager, skillStore, getMainWindow: () => null,
      pluginBundleLifecycle: wirePackageGenerations(mcpManager),
    } as unknown as IpcDeps;
    const snapshots = (version: string, label: string): { loaded: storeModule.LoadedContent[]; broken: [] } => {
      const dir = join(fixture.root, "packages", version);
      const origin = { sourceId: "fixture", sourceOrigin: "custom" as const, commit: "a".repeat(40),
        packagePath: "content/fixture", version, contentSha256: "a".repeat(64), installedAt: "2026-09-24T00:00:00.000Z" };
      const routines = Buffer.from(JSON.stringify({ version: 1, templates: [{ id: "daily", title: label, description: "Draft",
        trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } }, execution: "llm-session", prePrompt: "Write" }] }));
      return { broken: [], loaded: [{
        entry: { kind: "font", name: "fixture-font", version, origin }, dir,
        content: { kind: "font", family: "Fixture Sans", faces: [{ file: "files/fixture.woff2", format: "woff2", weight: "400", style: "normal" }] },
      }, {
        entry: { kind: "agent-plugin", name: "team-kit", version, origin }, dir,
        content: { kind: "agent-plugin", mcpSubjects: { notes: "mcp.json#notes" },
          files: [{ path: "ai.agent-connector.ave/routines.json", data: routines }],
          components: { skills: [], agents: [], prompts: [], hooks: [],
            routineTemplates: [{ id: "daily", title: label, trigger: "schedule", schedule: { repeat: { kind: "cron", expression: "0 9 * * *" } }, execution: "llm-session", digest: "a".repeat(64) }],
            mcpServers: { notes: { transport: "http", url: "https://notes.example.test/mcp", auth: "api-key", apiKeyHeader: `X-${label}`, digest: "a".repeat(64) } },
          } },
      }] };
    };
    const old = snapshots("1.0.0", "Old");
    const next = snapshots("2.0.0", "New");
    const list = vi.spyOn(ContentStore.prototype, "list").mockReturnValue(old.loaded.map(({ entry }) => entry));
    const load = vi.spyOn(ContentStore.prototype, "load").mockResolvedValueOnce(old);
    const runtime = await loadInstalledContent(deps, "fixture-token", join(fixture.root, "packages"));
    const priorAsset = runtime.service.servedFile("font", "fixture-font", "files/fixture.woff2");
    const priorView = runtime.service.installed();
    const source = credentials.mock.calls[0]?.[1];
    expect(priorView.routineTemplates).toMatchObject([{ title: "Old" }]);
    expect(priorAsset?.path).toContain("1.0.0");
    expect(source?.list()).toMatchObject([{ apiKeyHeader: "X-Old" }]);
    setInstalledAgentPlugins.mockClear();
    const prepare = InstalledContentService.prototype.prepare;
    const afterPreparation = vi.spyOn(InstalledContentService.prototype, "prepare").mockImplementationOnce(function (this: InstalledContentService, ...args) {
      const prepared = prepare.apply(this, args);
      restamp();
      return prepared;
    });
    try {
      list.mockReturnValue(next.loaded.map(({ entry }) => entry));
      load.mockResolvedValueOnce(next);
      await expect(runtime.reload()).rejects.toMatchObject({ reason: "permissions" });
      expect(runtime.service.servedFile("font", "fixture-font", "files/fixture.woff2")).toEqual(priorAsset);
      expect(runtime.service.installed()).toEqual(priorView);
      expect(source?.list()).toMatchObject([{ apiKeyHeader: "X-Old" }]);
      expect(setInstalledAgentPlugins).not.toHaveBeenCalled();
    } finally {
      afterPreparation.mockRestore();
      load.mockRestore();
      list.mockRestore();
      credentials.mockRestore();
    }
  });

  it.runIf(process.platform === "win32").each([false, true])("keeps a named payload recoverable through persistent drift (predecessor: %s)", async (replacement) => {
    await bootFixture();
    const candidate = staged();
    const prior = replacement ? (await fixture.store.install(candidate)).entry : undefined;
    let failedEntry: ledgerModule.LedgerEntry | undefined;
    activation.activate.mockImplementationOnce(async (_content, entry) => {
      failedEntry = entry;
      restamp();
      aveHome.assertAveHomeAcceptsInstalls();
      return { retired: Promise.resolve() };
    });
    await expect(fixture.store.install(candidate, { adopt: true })).rejects.toMatchObject({ reason: "permissions" });
    expect(failedEntry).toBeDefined();
    if (!failedEntry) throw new Error("Expected a staged install");
    const stagedPath = join(fixture.store.packageDir(failedEntry), "plugin.json");
    const stagedBytes = readFileSync(stagedPath);
    if (prior) expect(existsSync(fixture.store.packageDir(prior))).toBe(true);
    const path = join(fixture.root, "packages", "ledger.json");
    expect((await ContentLedger.open(path)).get(candidate.plan.kind, candidate.plan.name)).toEqual(prior);
    expect(fixture.store.list()).toEqual(prior ? [prior] : []);
    expect((await fixture.store.load()).loaded.map(({ entry }) => entry)).toEqual(prior ? [prior] : []);
    expect((await ContentStore.open({ root: join(fixture.root, "packages"), activation })).list()).toEqual(prior ? [prior] : []);
    aveHome.setAveHomePrivacyAtBoot(aveHome.ensureAveHomePrivate(fixture.root));
    const reopened = await ContentStore.open({ root: join(fixture.root, "packages"), activation });
    expect(reopened.list()).toEqual(prior ? [prior] : []);
    expect((await ContentLedger.open(path)).get(candidate.plan.kind, candidate.plan.name)).toEqual(prior);
    expect(await reopened.sweep()).toEqual([]);
    expect(readFileSync(stagedPath)).toEqual(stagedBytes);
    if (prior) expect(existsSync(fixture.store.packageDir(prior))).toBe(true);
  });

  it.runIf(process.platform === "win32")("reads the predecessor while an older pending ledger awaits recovery", async () => {
    await bootFixture();
    const installed = (await fixture.store.install(staged())).entry;
    if (!installed.origin.installId) throw new Error("Expected a new install identity");
    const prior: ledgerModule.LedgerEntry = {
      ...installed, kind: "skill",
      origin: { ...installed.origin, sourceId: "fixture", sourceOrigin: "custom", commit: "a".repeat(40), consent: undefined, agentPluginReceipt: undefined,
        payloadDir: ledgerModule.installPayloadDir("skill", installed.name, installed.origin.installId) },
    };
    const installId = "10000000-1000-4000-8000-100000000000";
    const candidate = { ...prior, origin: { ...prior.origin, installId, payloadDir: ledgerModule.installPayloadDir(prior.kind, prior.name, installId) } };
    const candidateDir = fixture.store.packageDir(candidate);
    await fs.cp(fixture.store.packageDir(installed), candidateDir, { recursive: true });
    const path = join(fixture.root, "packages", "ledger.json");
    await writeFileAtomicAtPath(path, JSON.stringify({ version: 1, packages: [candidate], pendingInstall: { installId, previous: prior } }));
    restamp();
    const open = () => ContentStore.open({ root: join(fixture.root, "packages"), activation });
    expect((await open()).list()).toEqual([prior]);
    expect(existsSync(candidateDir)).toBe(true);
    aveHome.setAveHomePrivacyAtBoot(aveHome.ensureAveHomePrivate(fixture.root));
    expect((await open()).list()).toEqual([prior]);
    expect(readFileSync(path, "utf8")).not.toContain("pendingInstall");
    expect(existsSync(candidateDir)).toBe(true);
    expect((await ledgerModule.ContentLedger.open(path)).list(undefined, undefined, "retained"))
      .toEqual([prior, candidate]);
  });

  it.runIf(process.platform === "win32").each(["permissions", "recovery"] as const)("preserves the selected messaging revision through %s refusal", async (reason) => {
    await bootFixture();
    const makeSettings = () => new SettingsService({ userDataPath: fixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" });
    const makeStore = (settingsService: SettingsService) => ContentStore.open({
      root: join(fixture.root, "packages"),
      activation: createContentActivation({ settingsService } as IpcDeps),
      settingsSelections: () => settingsService.getSavedMarketplaceContentSelection(),
    });
    const stage = stagedMessaging;
    const settings = makeSettings();
    const selected = await makeStore(settings);
    const first = (await selected.install(stage("1.0.0", "a"))).entry;
    if (reason === "permissions") {
      const original = settings.patch.bind(settings);
      const patch = vi.spyOn(settings, "patch").mockImplementationOnce((...args) => { restamp(); return original(...args); });
      try {
        await expect(selected.install(stage("2.0.0", "b"))).rejects.toMatchObject({ reason });
      } finally { patch.mockRestore(); }
    } else {
      const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" as const };
      const ledgerPath = join(fixture.root, "packages", "ledger.json");
      const savedLedger = readFileSync(ledgerPath, "utf8");
      await writeFileAtomicAtPath(ledgerPath, "unreadable ledger");
      const recovering = new SettingsService(options);
      expect(recovering.get("marketplace").installedMessagingConnections).toEqual([]);
      await writeFileAtomicAtPath(ledgerPath, savedLedger);
      const reopenedInSession = await makeStore(recovering);
      const write = vi.spyOn(fsPromises, "writeFile").mockClear();
      const mkdir = vi.spyOn(fsPromises, "mkdir").mockClear();
      await expect(reopenedInSession.install(stage("2.0.0", "b"))).rejects.toThrow("recovery");
      await expect(reopenedInSession.install(stage("1.0.0", "c", "first-install"))).rejects.toThrow("recovery");
      await expect(reopenedInSession.uninstall("messaging-connection", "fixture-chat", EMPTY_MARKETPLACE_POLICY)).rejects.toThrow("recovery");
      expect(write).not.toHaveBeenCalled();
      expect(mkdir).not.toHaveBeenCalled();
      expect(readFileSync(ledgerPath, "utf8")).toBe(savedLedger);
    }
    const reopenedSettings = makeSettings();
    const reopened = await makeStore(reopenedSettings);
    expect(reopened.list()).toEqual([first]);
    expect(reopenedSettings.get("marketplace").installedMessagingConnections.map(({ label }) => label)).toEqual(["Fixture 1.0.0"]);
    aveHome.setAveHomePrivacyAtBoot(aveHome.ensureAveHomePrivate(fixture.root));
    await reopened.sweep();
    expect(existsSync(reopened.packageDir(first))).toBe(true);
    await reopened.uninstall("messaging-connection", "fixture-chat", EMPTY_MARKETPLACE_POLICY);
    expect((await makeStore(makeSettings())).list()).toEqual([]);
    expect(makeSettings().get("marketplace").installedMessagingConnections).toEqual([]);
  });

  it.runIf(process.platform === "win32").each(([
    "ledger-backed provider", "ledger-backed messaging", "sealed settings-only provider", "refused adoption",
  ] as const).flatMap((scenario) => ([["was refused", false], ["was cut off", true]] as const).map(([end, cutOff]) => [scenario, end, cutOff] as const)))(
    "keeps a legacy selection after a candidate for a %s %s", async (scenario, _end, cutOff) => {
    await bootFixture();
    const packageRoot = join(fixture.root, "packages");
    const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" } as const;
    const sealedPreset = { ...PROVIDER_PRESET, providerId: "sealed-router", label: "Sealed router" };
    const messaging = stagedMessaging();
    if (messaging.content.kind !== "messaging-connection") throw new Error("Expected a messaging fixture");
    const initial = new SettingsService(options);
    await initial.installMarketplaceProviderPreset(PROVIDER_PRESET);
    await initial.installMarketplaceProviderPreset(sealedPreset);
    await initial.patch({ marketplace: { installedMessagingConnections: [messaging.content.connection] } });
    for (const { providerId } of [PROVIDER_PRESET, sealedPreset]) {
      await initial.setSecret(marketplaceProviderPresetSecretKey(providerId), providerId);
    }
    const legacy = [
      (await fixture.store.install(stagedProvider())).entry,
      (await fixture.store.install(messaging)).entry,
    ];
    const bootSettings = () => new SettingsService({ ...options, sealLegacyMarketplace: true });
    const settings = bootSettings();
    const open = (settingsService: SettingsService) => ContentStore.open({
      root: packageRoot,
      activation: createContentActivation({ settingsService } as IpcDeps),
      settingsSelections: () => settingsService.getSavedMarketplaceContentSelection(),
    });
    const active = await open(settings);
    const settingsPath = seedableSettingsFile();
    const original = readFileSync(settingsPath);
    const refused = new Error("Fixture refused before settings write");
    // A cut-off install never reaches the step that takes its row back.
    if (cutOff) vi.spyOn(ledgerModule.ContentLedger.prototype, "discardRefusedRevision").mockRejectedValueOnce(new Error("Fixture cut off"));
    if (scenario === "ledger-backed provider") {
      vi.spyOn(settings, "installMarketplaceProviderPreset").mockRejectedValueOnce(refused);
      await expect(active.install(stagedProvider({ ...PROVIDER_PRESET, label: "Replacement" }, "2.0.0", "b"))).rejects.toBe(refused);
    } else if (scenario === "ledger-backed messaging") {
      vi.spyOn(settings, "patch").mockRejectedValueOnce(refused);
      await expect(active.install(stagedMessaging("2.0.0", "b"))).rejects.toBe(refused);
    } else if (scenario === "refused adoption") {
      vi.spyOn(settings, "patch").mockRejectedValueOnce(refused);
      await expect(active.install(stagedProvider(sealedPreset), { adopt: true })).rejects.toBe(refused);
    } else {
      await expect(active.install(stagedProvider({ ...sealedPreset, label: "Replacement" }))).rejects.toThrow("settings already hold this id");
    }
    expect(readFileSync(settingsPath)).toEqual(original);
    const ledgerPath = join(packageRoot, "ledger.json");
    const stagedLedger = readFileSync(ledgerPath);
    const stagedDocument = JSON.parse(stagedLedger.toString("utf8"));
    const revisions = (stagedDocument.settingsRevisions ?? []) as storeModule.LoadedContent["entry"][];
    expect(revisions.map((entry) => existsSync(active.packageDir(entry)))).toEqual(cutOff ? [true] : []);
    if (cutOff && process.platform === "win32") expect(stagedDocument).toMatchObject({ version: 3, selectionPublication: "rename" });
    const sweptLedger = process.platform === "win32"
      ? Buffer.from(`${JSON.stringify({ ...stagedDocument, selectionPublication: "write-through" }, null, 2)}\n`)
      : stagedLedger;

    for (let restart = 0; restart < 2; restart++) {
      const restarted = bootSettings();
      expect(restarted.getSavedMarketplaceContentSelection()).toMatchObject({ status: "verified", selections: {} });
      expect(restarted.get("marketplace").installedProviderPresets).toMatchObject([PROVIDER_PRESET, sealedPreset]);
      expect(restarted.get("marketplace").installedMessagingConnections).toEqual([messaging.content.connection]);
      for (const { providerId } of [PROVIDER_PRESET, sealedPreset]) {
        expect(await restarted.getSecret(marketplaceProviderPresetSecretKey(providerId))).toBe(providerId);
      }
      const reopened = await open(restarted);
      expect(await reopened.sweep()).toEqual([]);
      expect((await reopened.load()).loaded.map(({ entry }) => entry)).toEqual(legacy);
      expect(readFileSync(ledgerPath)).toEqual(sweptLedger);
    }

    const altered = JSON.parse(original.toString("utf8")) as AppSettings;
    altered.marketplace.installedProviderPresets[scenario.startsWith("ledger-backed") ? 0 : 1].baseUrl = "https://other.example.test/v1";
    await fs.writeFile(settingsPath, JSON.stringify(altered));
    const withheld = bootSettings();
    const unaffected = scenario.startsWith("ledger-backed") ? sealedPreset : PROVIDER_PRESET;
    expect(withheld.get("marketplace").installedProviderPresets).toEqual([unaffected]);
    expect(await withheld.getSecret(marketplaceProviderPresetSecretKey(unaffected.providerId))).toBe(unaffected.providerId);
  });

  it.runIf(process.platform === "win32").each(["replacement", "adoption", "removal"] as const)(
    "withholds restored legacy settings after a committed %s",
    async (operation) => {
      await bootFixture();
      const packageRoot = join(fixture.root, "packages");
      const ledgerPath = join(packageRoot, "ledger.json");
      const settingsPath = seedableSettingsFile();
      const options = { userDataPath: fixture.root, encryption: unavailableSecretEncryption, secretPolicy: "development" } as const;
      const bootSettings = () => new SettingsService({ ...options, sealLegacyMarketplace: true });
      const initial = new SettingsService(options);
      const messaging = stagedMessaging();
      if (messaging.content.kind !== "messaging-connection") throw new Error("Expected a messaging fixture");
      const { connection } = messaging.content;
      const legacy = operation === "adoption" ? undefined : (await fixture.store.install(messaging)).entry;
      if (legacy) await initial.patch({ marketplace: { installedMessagingConnections: [connection] } });
      else await initial.installMarketplaceProviderPreset(PROVIDER_PRESET);
      const settings = bootSettings();
      expect(settings.getSavedMarketplaceContentSelection()).toMatchObject({ status: "verified", selections: {} });
      const original = readFileSync(settingsPath);
      const activation = createContentActivation({ settingsService: settings, getMainWindow: () => null } as IpcDeps);
      const retirement = deferred<void>();
      const active = await ContentStore.open({
        root: packageRoot,
        settingsSelections: () => settings.getSavedMarketplaceContentSelection(),
        activation: {
          ...activation,
          async activate(...args) {
            const result = await activation.activate(...args);
            return args[2] ? { retired: retirement.promise } : result;
          },
          async deactivate(...args) {
            await activation.deactivate(...args);
            return { retired: retirement.promise };
          },
        },
      });
      if (operation === "replacement") {
        const refused = new Error("Fixture refused the settings rename");
        const realRename = (await vi.importActual<typeof import("node:fs")>("node:fs")).renameSync;
        const rename = vi.mocked(renameSync).mockImplementation((from, to) => {
          if (to !== settingsPath) return realRename(from, to);
          // The candidate and its receipt are durable, but the settings rename has yet to run.
          expect(bootSettings().get("marketplace").installedMessagingConnections).toEqual([connection]);
          throw refused;
        });
        try {
          await expect(active.install(stagedMessaging("2.0.0", "b"))).rejects.toBe(refused);
        } finally {
          rename.mockRestore();
        }
        expect(readFileSync(settingsPath)).toEqual(original);
        expect(bootSettings().get("marketplace").installedMessagingConnections).toEqual([connection]);
      }
      let selected: string;
      if (operation === "removal") {
        await active.uninstall(messaging.plan.kind, messaging.plan.name, EMPTY_MARKETPLACE_POLICY);
        const selection = settings.getSavedMarketplaceContentSelection();
        if (selection.status !== "verified") throw new Error("Expected a committed removal");
        selected = selection.selections[`messaging-connection:${messaging.plan.name}`] ?? "";
        expect(active.list()).toEqual([]);
      } else {
        const staged = operation === "adoption" ? stagedProvider() : stagedMessaging("2.0.0", "b");
        const { entry } = await active.install(staged, { adopt: operation === "adoption" });
        selected = entry.origin.installId ?? "";
        expect(active.list()).toEqual([entry]);
      }
      expect(selected).toBeTruthy();
      expect(readFileSync(settingsPath)).not.toEqual(original);
      const committedLedger = readFileSync(ledgerPath);
      const evidencePath = legacy ? join(active.packageDir(legacy), "connection.json") : ledgerPath;
      const evidence = readFileSync(evidencePath);
      if (!legacy) {
        expect(JSON.parse(evidence.toString("utf8")).legacySettings).toHaveProperty([`provider:${PROVIDER_PRESET.providerId}`]);
      }
      await fs.writeFile(settingsPath, original);

      for (let restart = 0; restart < 2; restart++) {
        const restarted = bootSettings();
        const mcpManager = new McpManager(new McpGovernance(), new ToolRegistry(), fetch);
        const { store: reopened } = await loadInstalledContent({
          settingsService: restarted,
          mcpManager,
          pluginBundleLifecycle: wirePackageGenerations(mcpManager),
          getMainWindow: () => null,
        } as unknown as IpcDeps, "token", packageRoot);
        const selection = restarted.getSavedMarketplaceContentSelection();
        expect(selection.status === "verified" && [...selection.repair?.keys() ?? []]).toEqual([
          legacy ? `messaging-connection:${legacy.name}` : `provider:${PROVIDER_PRESET.providerId}`,
        ]);
        expect(restarted.get("marketplace").installedMessagingConnections).toEqual([]);
        expect(restarted.get("marketplace").installedProviderPresets).toEqual([]);
        expect((await reopened.load()).loaded).toEqual([]);
        expect(readFileSync(evidencePath)).toEqual(evidence);
        expect(readFileSync(ledgerPath)).toEqual(committedLedger);
      }
    },
  );

});
