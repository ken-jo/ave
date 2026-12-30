vi.mock("../../../shared/windows-path-facts.js", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedWindowsPathFacts(await original()));
vi.mock("../../../shared/windows-configuration-handles.js", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationHandles(await original()));
vi.mock("node:fs", async original => (await import("../../../__tests__/support/simulated-win32-drive.js")).simulatedConfigurationFs(await original()));
vi.mock("../../../lib/windows-write-through-rename.js", async () => {
  const { renameSync } = await vi.importActual<typeof import("node:fs")>("node:fs");
  return { renameWindowsFileThrough: renameSync };
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { AGENT_PLUGINS_SCHEMA_URL } from "../../../plugins/public-contract.js";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { homedir, tmpdir } from "node:os";
import AdmZip from "adm-zip";
import { dialog, shell } from "electron";
import { CHANNELS } from "../../../contract/app-contract.js";
import { hostFrameEvent, isolatedAppFrameEvent } from "../../../__tests__/test-helpers.js";
import { ContentStore, stageLocalAgentPlugin, type ContentActivation } from "../../../marketplace/content/store.js";
import { installPayloadDir } from "../../../marketplace/content/ledger.js";
import { PluginStudioStore } from "../../../studio/store.js";
import { studioExportFiles } from "../../../studio/package.js";
import { previewStudioConnector } from "../../../studio/connector.js";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import * as windowsCapture from "../../../main/windows-folder-capture.js";
import { setAveHomePrivacyAtBoot, _resetAveHomePrivacyForTest } from "../../../shared/ave-home.js";
import { setPluginWorkerConfinementRequestedAtBoot, __resetSandboxRequestedAtBootForTest } from "../../../permissions/sandbox-capability.js";
import { setAppRelaunchRequested } from "../../../main/app-relaunch-state.js";
import * as windowsPathFacts from "../../../shared/windows-path-facts.js";
import { registerAppHandlers } from "../app.js";
import { expectForeignFramesRefused } from "./test-helpers.js";

vi.mock("node:fs/promises", { spy: true });
vi.mock("node:os", { spy: true });

const { handlers } = vi.hoisted(() => ({ handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>() }));
vi.mock("electron", () => ({
  ipcMain: { handle: (channel: string, fn: (...args: unknown[]) => Promise<unknown>) => handlers.set(channel, fn) },
  shell: { openPath: vi.fn(async () => "") },
  dialog: { showOpenDialog: vi.fn(async () => ({ canceled: true, filePaths: [] })), showSaveDialog: vi.fn(async () => ({ canceled: true })) },
}));

import { registerPluginStudioHandlers } from "../plugin-studio.js";

const originalHome = process.env.AVE_HOME;
const originalPlatform = process.platform;
let root: string;
let content: ContentStore;
let reload: ReturnType<typeof vi.fn>;
let activate: ContentActivation["activate"];

withSourceHostResources();

beforeEach(async () => {
  handlers.clear();
  vi.clearAllMocks();
  root = await fs.realpath(await mkdtemp(join(tmpdir(), "ave-studio-ipc-")));
  process.env.AVE_HOME = join(root, "home");
  reload = vi.fn(async () => undefined);
  activate = vi.fn<ContentActivation["activate"]>(async (_content, _entry, _previous, _adopt, _dir, _consents, beforePublish) => {
    await beforePublish?.();
    return { retired: Promise.resolve() };
  });
  content = await ContentStore.open({ root: join(root, "packages"), activation: {
    activate, deactivate: vi.fn(async () => undefined), approveComponents: vi.fn(async () => undefined),
  } });
  registerPluginStudioHandlers({ mcpManager: {
    getStudioStoredCredentialValues: async () => [],
  } } as never, async () => ({ store: content, reload } as never), unavailableMarketplace);
});
afterEach(async () => {
  setAppRelaunchRequested(false);
  _resetAveHomePrivacyForTest();
  __resetSandboxRequestedAtBootForTest();
  setProcessPlatform(originalPlatform);
  if (originalHome === undefined) delete process.env.AVE_HOME;
  else process.env.AVE_HOME = originalHome;
  await rm(root, { recursive: true, force: true });
});

async function unavailableMarketplace(): Promise<never> {
  throw new Error("Marketplace is unavailable");
}

async function invoke(channel: string, event: unknown, ...args: unknown[]): Promise<unknown> {
  const handler = handlers.get(channel);
  expect(handler).toBeDefined();
  return handler!(event, ...args);
}

describe("plugin Studio IPC", () => {
  it("refuses a page that is not the app's on every channel of the domain, before anything reaches the core", async () => {
    await expectForeignFramesRefused(handlers, 20);
  });

  it("requires link scope before opening the folder picker", async () => {
    await expect(invoke(CHANNELS.pluginStudio.linkLocalFolder, hostFrameEvent())).resolves.toMatchObject({
      ok: false, code: "invalid-request", message: "Local folder scope is invalid",
    });
    expect(dialog.showOpenDialog).not.toHaveBeenCalled();
  });

  async function selectPackage(manifest: Record<string, unknown>, archive = false, withDescriptor = false) {
    const bytes = Buffer.from(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit", description: "Notes", ...manifest }));
    const path = join(root, archive ? "package.zip" : "selected");
    const descriptor = JSON.stringify({ schemaVersion: 2, kind: "agent-plugin", name: "team-kit", version: "1.0.0",
      minAppVersion: "0.1.0", payload: { manifest: "plugin.json", components: {
        skills: [], agents: [], prompts: [], routineTemplates: [], hooks: [], mcpServers: {},
      } } });
    if (archive) {
      const zip = new AdmZip();
      zip.addFile("plugin.json", bytes);
      if (withDescriptor) zip.addFile("ave-package.json", Buffer.from(descriptor));
      await writeFile(path, zip.toBuffer());
    } else {
      await mkdir(path, { recursive: true });
      await writeFile(join(path, "plugin.json"), bytes);
      if (withDescriptor) await writeFile(join(path, "ave-package.json"), descriptor);
    }
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
    return invoke(CHANNELS.pluginStudio.previewInstallFromFile, hostFrameEvent()) as Promise<{ ok: boolean; value: { previewId: string } }>;
  }

  it("replaces a stable local release with a reviewed content revision", async () => {
    const install = async (manifest: Record<string, unknown>) => {
      const preview = await selectPackage(manifest);
      expect(preview).toMatchObject({ ok: true });
      return invoke(CHANNELS.pluginStudio.installFromFile, hostFrameEvent(), preview.value.previewId, []);
    };
    expect(await install({ version: "1.0.0" })).toMatchObject({ ok: true });
    const first = await install({ version: "1.1.0-rc.1" });
    expect(first).toMatchObject({ ok: true, value: { version: expect.stringMatching(/^0\.0\.0\+t[0-9a-f]{64}$/u) } });
    expect(await install({})).toMatchObject({ ok: true });
    expect(await install({ version: "1.1.0-rc.1" })).toEqual(first);
    expect(await install({ version: "1.1.0-rc.1" })).toMatchObject({ ok: false });
    expect(activate).toHaveBeenCalledTimes(4);
  });

  it("refuses an install requiring a newer app and records a supported minimum in consent", async () => {
    const minimum = (minAppVersion: string) => ({ version: "1.0.0", extensions: { "ai.agent-connector.ave": { requires: { minAppVersion } } } });
    const incompatible = await selectPackage(minimum("999.0.0"));
    expect(incompatible).toMatchObject({ ok: true, value: { incompatible: { minAppVersion: "999.0.0" } } });
    await expect(invoke(CHANNELS.pluginStudio.installFromFile, hostFrameEvent(), incompatible.value.previewId, []))
      .resolves.toMatchObject({ ok: false, message: expect.stringContaining("999.0.0") });
    expect(activate).not.toHaveBeenCalled();
    const compatible = await selectPackage(minimum("0.1.0"));
    await expect(invoke(CHANNELS.pluginStudio.installFromFile, hostFrameEvent(), compatible.value.previewId, []))
      .resolves.toMatchObject({ ok: true });
    expect(content.list()[0]?.origin.consent).toMatchObject({ fields: { minAppVersion: "0.1.0" } });
  });

  it.each([
    { archive: true, withDescriptor: false }, { archive: false, withDescriptor: false },
    { archive: true, withDescriptor: true }, { archive: false, withDescriptor: true },
  ])("previews packages with unfamiliar fields ($archive, $withDescriptor)", async ({ archive, withDescriptor }) => {
    await expect(selectPackage({ version: "1.0.0", description: undefined, labels: ["local"] }, archive, withDescriptor))
      .resolves.toMatchObject({ ok: true, value: { name: "team-kit", diagnostics: [{ path: "plugin.json.labels" }] } });
  });

  it.skipIf(process.platform === "win32")("rejects a selected file replaced between inspection and open", async () => {
    const { lstat } = await vi.importActual<typeof fs>("node:fs/promises");
    const file = join(root, "selected", "plugin.json");
    const replacement = join(root, "replacement.json");
    await writeFile(replacement, JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "replacement" }));
    let replaced = false;
    const lookup = async (...args: Parameters<typeof lstat>) => {
      const observed = await lstat(...args);
      if (args[0] === file && !replaced) {
        replaced = true;
        await fs.rename(replacement, file);
      }
      return observed;
    };
    vi.mocked(fs.lstat).mockImplementation(lookup as typeof lstat);
    try {
      await expect(selectPackage({ version: "1.0.0" })).resolves.toMatchObject({
        ok: false, message: expect.stringContaining("is not the file the walk saw"),
      });
    } finally {
      vi.mocked(fs.lstat).mockReset();
    }
  });

  it.runIf(process.platform === "win32")("rejects a Windows selected file whose identity changes between inspection and open", async () => {
    const file = join(root, "selected", "plugin.json");
    const replacement = join(root, "replacement.json");
    await writeFile(replacement, JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "replacement" }));
    let replaced = false;
    const { lstat: ordinaryStat } = await vi.importActual<typeof fs>("node:fs/promises");
    const lookup = async (...args: Parameters<typeof ordinaryStat>) => {
      if (args[0] === file && !replaced) {
        replaced = true;
        return ordinaryStat(replacement, args[1]);
      }
      return ordinaryStat(...args);
    };
    vi.mocked(fs.lstat).mockImplementation(lookup as typeof fs.lstat);
    try {
      await expect(selectPackage({ version: "1.0.0" })).resolves.toMatchObject({
        ok: false, code: "capture-stale-object", message: "Package capture failed",
      });
      expect(replaced).toBe(true);
    } finally {
      vi.mocked(fs.lstat).mockReset();
    }
  });

  it("reports an opaque authored version separately from its local receipt", async () => {
    await expect(selectPackage({ version: "winter edition" }))
      .resolves.toMatchObject({ ok: true, value: { authoredVersion: "winter edition", generatedReceipt: expect.stringMatching(/^0\.0\.0\+t/u) } });
  });
  async function previewReviewedFolder(studio: PluginStudioStore) {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [studio.localPackagePath("team-kit")] });
    return invoke(CHANNELS.pluginStudio.previewInstallFromFile, hostFrameEvent());
  }

  async function reviewedPreview(): Promise<string> {
    const studio = new PluginStudioStore();
    const draft = await studio.writeDraft({ name: "team-kit", version: "1.0.0", description: "A team plugin",
      files: [{ path: "skills/review/SKILL.md", text: "---\nname: review\ndescription: Review work\n---\nReview work.\n" }] });
    await studio.reviewDraft("team-kit", draft.treeDigest);
    const preview = await previewReviewedFolder(studio) as { value: { previewId: string } };
    return preview.value.previewId;
  }

  function registerRelaunch() {
    const event = hostFrameEvent();
    Object.assign(event.sender, { mainFrame: event.senderFrame });
    const relaunchApp = vi.fn();
    registerAppHandlers({ settingsService: { get: () => ({ hardwareAcceleration: true, corpCaEnabled: true, corpCaCommonName: "Test Root", corpCaDebugLog: false }) }, relaunchApp,
      getMainWindow: () => ({ webContents: event.sender, isDestroyed: () => false }) } as never);
    return { relaunchApp, request: () => invoke(CHANNELS.app.relaunch, event, { intent: { inputOrigin: "user-keyboard", userActivation: true } }) };
  }

  it("refuses a reviewed local install after reserving relaunch without creating installed files", async () => {
    const previewId = await reviewedPreview();
    const relaunch = registerRelaunch();
    expect(await relaunch.request()).toEqual({ ok: true });
    expect(await invoke(CHANNELS.pluginStudio.installFromFile, hostFrameEvent(), previewId, []))
      .toMatchObject({ ok: false, message: expect.stringMatching(/restart/i) });
    expect(content.list()).toEqual([]);
    await expect(readdir(join(root, "packages"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(activate).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("refuses relaunch throughout a local install activation", async () => {
    const previewId = await reviewedPreview();
    const relaunch = registerRelaunch();
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(activate).mockImplementationOnce(async (_content, _entry, _previous, _adopt, _dir, _consents, beforePublish) => {
      entered();
      await held;
      await beforePublish?.();
      return { retired: Promise.resolve() };
    });
    const pending = invoke(CHANNELS.pluginStudio.installFromFile, hostFrameEvent(), previewId, []);
    await started;
    try {
      expect(await relaunch.request()).toEqual({ ok: false, error: "plugin-install-in-progress" });
      expect(relaunch.relaunchApp).not.toHaveBeenCalled();
    } finally {
      release();
      await pending;
    }
    expect(await relaunch.request()).toEqual({ ok: true });
  });

  it("previews a local folder while home privacy refuses extension starts", async () => {
    const studio = new PluginStudioStore();
    const draft = await studio.writeDraft({ name: "team-kit", version: "1.0.0", description: "A team plugin",
      files: [{ path: "skills/review/SKILL.md", text: "---\nname: review\ndescription: Review work\n---\nReview work.\n" }] });
    await studio.reviewDraft("team-kit", draft.treeDigest);
    setPluginWorkerConfinementRequestedAtBoot(true);
    setAveHomePrivacyAtBoot({ enforcement: "none", home: root, category: "read-back-failed", reason: "fixture" });
    expect(await previewReviewedFolder(studio))
      .toMatchObject({ ok: true, value: { name: "team-kit", startConfinement: expect.stringMatching(/^(?:ask|refused)$/u) } });
  });

  it("registers every declared channel and refuses a plugin shell", async () => {
    expect([...handlers.keys()].sort()).toEqual(Object.values(CHANNELS.pluginStudio).sort());
    const result = await invoke(CHANNELS.pluginStudio.listDrafts, isolatedAppFrameEvent());
    expect(result).toEqual({ ok: false, error: "unauthorized-frame" });
  });

  it("installs reviewed local bytes through the content store with no source binding", async () => {
    const studio = new PluginStudioStore();
    const created = await studio.writeDraft({ name: "team-kit", version: "1.0.0", description: "A team plugin",
      files: [{ path: "skills/review/SKILL.md", text: "---\nname: review\ndescription: Review work\n---\nReview work.\n" }] });
    await expect(studio.reviewedFiles("team-kit")).rejects.toThrow("must be reviewed");
    await studio.reviewDraft("team-kit", created.treeDigest);
    const previewResult = await previewReviewedFolder(studio) as { ok: boolean; value: { previewId: string } };
    expect(previewResult.ok).toBe(true);
    const installed = await invoke(CHANNELS.pluginStudio.installFromFile, hostFrameEvent(), previewResult.value.previewId, []) as { ok: boolean; value: unknown };
    expect(installed).toMatchObject({ ok: true, value: { name: "team-kit", version: "1.0.0", sourceId: null } });
    expect(content.list()).toMatchObject([{ origin: { sourceId: null, sourceOrigin: null, commit: null } }]);
    expect(reload).toHaveBeenCalledOnce();
    const replay = await invoke(CHANNELS.pluginStudio.installFromFile, hostFrameEvent(), previewResult.value.previewId, []);
    expect(replay).toMatchObject({ ok: false });
  });

  it("spends one preview on one of two installs that arrive together", async () => {
    const studio = new PluginStudioStore();
    const created = await studio.writeDraft({ name: "team-kit", version: "1.0.0", description: "A team plugin", files: [] });
    await studio.reviewDraft("team-kit", created.treeDigest);
    const { value: { previewId } } = await previewReviewedFolder(studio) as { value: { previewId: string } };
    const answers = await Promise.all([1, 2].map(() => invoke(CHANNELS.pluginStudio.installFromFile, hostFrameEvent(), previewId, [])));
    expect(answers).toMatchObject([{ ok: true }, { ok: false, code: "invalid-request" }]);
    expect(content.list()).toHaveLength(1);
  });

  it("keeps the connector value projection in the host renderer and rejects stale confirmations", async () => {
    const manager = { getStudioConnectorSource: vi.fn(async () => ({ spec: { id: "sample", transport: "stdio" as const,
      command: "node", auth: "api-key" as const, apiKeyEnv: "SAMPLE_KEY" }, args: ["--visible-arg"], env: { SAMPLE: "visible-env" } })),
      getConfigs: vi.fn(async () => [{ id: "sample", transport: "stdio" as const, command: "node", auth: "api-key" as const, apiKeyEnv: "SAMPLE_KEY" }]),
      getStudioConnectorSummary: vi.fn(async () => ({ digest: (await previewStudioConnector(manager as never, "sample")).specDigest, argsCount: 1, envCount: 1 })) };
    registerPluginStudioHandlers({ mcpManager: manager } as never,
      async () => ({ store: content, reload } as never), unavailableMarketplace);
    const draft = await invoke(CHANNELS.pluginStudio.writeDraft, hostFrameEvent(), { name: "team-kit", version: "1.0.0",
      description: "A team plugin", references: [{ kind: "connector", name: "sample" }] });
    expect(draft).toMatchObject({ ok: true });
    expect(await invoke(CHANNELS.pluginStudio.connectorCopyPreview, isolatedAppFrameEvent(), "sample"))
      .toEqual({ ok: false, error: "unauthorized-frame" });
    const response = await invoke(CHANNELS.pluginStudio.connectorCopyPreview, hostFrameEvent(), "sample") as { ok: boolean; value: Awaited<ReturnType<typeof previewStudioConnector>> };
    expect(response.ok).toBe(true);
    expect(response.value.args).toMatchObject([{ value: "--visible-arg" }]);
    expect(response.value.env).toMatchObject([{ value: "visible-env" }]);
    expect(JSON.stringify(response.value)).not.toContain("stored-key-sentinel");
    const stale = await invoke(CHANNELS.pluginStudio.confirmConnectorCopy, hostFrameEvent(), "team-kit", "sample",
      { specDigest: "0".repeat(64), args: [], env: [] });
    expect(stale).toMatchObject({ ok: false, code: "connector-changed" });
  });

  it("refuses a shared draft when decoded package JSON contains a stored credential", async () => {
    const key = "stored-\"-credential";
    registerPluginStudioHandlers({ mcpManager: {
      getStudioStoredCredentialValues: async () => [key],
    } } as never, async () => ({ store: content, reload } as never), unavailableMarketplace);
    const studio = new PluginStudioStore();
    const draft = await studio.writeDraft({ name: "team-kit", version: "1.0.0", description: "A team plugin",
      files: [{ path: "mcp.json", text: JSON.stringify({ $schema: "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
        mcpServers: { sample: { type: "stdio", command: "uvx", args: ["studio-sample==1.0.0"], env: { VALUE: key } } } }) }] });
    await studio.reviewDraft("team-kit", draft.treeDigest);
    const exported = await invoke(CHANNELS.pluginStudio.exportDraft, hostFrameEvent(), "team-kit", false);
    expect(exported).toMatchObject({ ok: false, code: "invalid-request" });
    expect(dialog.showSaveDialog).not.toHaveBeenCalled();
  });

  it.each([32, 33])("applies the same entry depth limit to draft import and ZIP preview (%i segments)", async (depth) => {
    const channels = CHANNELS.pluginStudio;
    const event = hostFrameEvent();
    const source = join(root, "source");
    const archive = join(root, "package.zip");
    const skillDir = "skills/notes";
    const path = `${skillDir}/references/${"x/".repeat(depth - 4)}notes.md`;
    const files = [
      { path: "plugin.json", text: JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit",
        version: "1.0.0", description: "A team plugin" }) },
      { path: `${skillDir}/SKILL.md`, text: "---\nname: notes\ndescription: Read the notes\n---\n# Notes\n" },
      { path, text: "Reference notes\n" },
    ];
    for (const file of files) {
      await mkdir(join(source, file.path, ".."), { recursive: true });
      await writeFile(join(source, file.path), file.text);
    }
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [source] });
    const imported = await invoke(channels.importPackage, event);
    if (depth === 33) {
      const zip = new AdmZip();
      for (const file of files) zip.addFile(file.path, Buffer.from(file.text));
      await writeFile(archive, zip.toBuffer());
      const refusal = { ok: false, code: "invalid-request", message: "Archive exceeds entry depth limit" };
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [archive] });
      await expect(invoke(channels.previewInstallFromFile, event)).resolves.toEqual(refusal);
      expect(imported).toEqual(refusal);
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [archive] });
      await expect(invoke(channels.importPackage, event)).resolves.toEqual(refusal);
      await expect(invoke(channels.listDrafts, event)).resolves.toEqual({ ok: true, value: [] });
      return;
    }
    expect(imported).toMatchObject({ ok: true, value: { errors: [], treeDigest: expect.any(String) } });
    const { value: { treeDigest } } = imported as { value: { treeDigest: string } };
    await expect(invoke(channels.reviewDraft, event, "team-kit", treeDigest))
      .resolves.toMatchObject({ ok: true, value: { reviewStatus: "reviewed" } });
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: archive });
    await expect(invoke(channels.exportDraft, event, "team-kit", false)).resolves.toEqual({ ok: true, value: archive });
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [archive] });
    await expect(invoke(channels.previewInstallFromFile, event)).resolves.toMatchObject({ ok: true, value: {
      treeDigest, files: expect.arrayContaining([{ path, text: "Reference notes\n" }]),
      components: { skills: [expect.objectContaining({ name: "notes" })] },
    } });
  });

  it("passes only exact reviewed hook consent into a source-free install", async () => {
    const source = join(root, "legacy-hooks");
    await mkdir(join(source, ".claude-plugin"), { recursive: true });
    await mkdir(join(source, "server"), { recursive: true });
    await writeFile(join(source, ".claude-plugin", "plugin.json"), JSON.stringify({ name: "team-kit", version: "1.0.0",
      description: "A team plugin", hooks: { PreToolUse: [{ hooks: [{ type: "command", command: "node",
        args: ["./server/hook.js"] }] }] } }));
    await writeFile(join(source, "server", "hook.js"), "process.stdout.write('ready');\n");
    const studio = new PluginStudioStore();
    await studio.importPackage(source);
    const adapted = await studio.writeDraft({ name: "team-kit", adaptedHooks: [{ index: 0, command: ["node", "./server/hook.js"] }] });
    expect(adapted.errors).toEqual([]);
    await studio.reviewDraft("team-kit", adapted.treeDigest);
    const first = await previewReviewedFolder(studio) as { ok: true; value: { previewId: string;
      components: { hooks: Array<{ digest: string }> }; startConfinement: string } };
    expect(first.ok).toBe(true);
    expect(first.value.components.hooks).toHaveLength(1);
    expect(first.value.startConfinement).toBe("off");
    expect(await invoke(CHANNELS.pluginStudio.installFromFile, hostFrameEvent(), first.value.previewId,
      [{ kind: "hook", index: 0, digest: "0".repeat(64) }])).toMatchObject({ ok: false, code: "invalid-request" });
    const second = await previewReviewedFolder(studio) as typeof first;
    const consent = { kind: "hook", index: 0, digest: second.value.components.hooks[0]!.digest };
    expect(await invoke(CHANNELS.pluginStudio.installFromFile, hostFrameEvent(), second.value.previewId, [consent]))
      .toMatchObject({ ok: true, value: { name: "team-kit", sourceId: null } });
    // Windows selects agent plugins through the ledger; only settings-owned content gets a settings validator.
    expect(activate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ kind: "agent-plugin" }), expect.anything(), null, false,
      expect.any(String), [consent], expect.any(Function), undefined);
    const zipPath = join(root, "installed-export.zip");
    vi.mocked(dialog.showSaveDialog).mockResolvedValueOnce({ canceled: false, filePath: zipPath } as never);
    expect(await invoke(CHANNELS.pluginStudio.exportInstalled, hostFrameEvent(), "team-kit", true))
      .toEqual({ ok: true, value: zipPath });
    const zip = new AdmZip(await readFile(zipPath));
    const legacy = JSON.parse(zip.getEntry("hooks/hooks.json")!.getData().toString("utf8")) as { hooks: Record<string, unknown> };
    expect(Object.keys(legacy.hooks)).toEqual(["PreToolUse"]);
    expect(zip.getEntry("hooks/PROTOCOL.md")!.getData().toString("utf8")).toContain("Stdin payload");
  });
});

it.runIf(process.platform === "win32").each([false, true])(
  "previews and installs an authored skill with an unreadable reference (independent change: %s)",
  async (changed) => {
    const path = join(root, "authored");
    const optional = "skills/partial/references/denied.md";
    const healthy = "skills/partial/references/healthy.md";
    const independent = "skills/independent/SKILL.md";
    const skill = (name: string) => `---\nname: ${name}\ndescription: Notes\n---\nBody\n`;
    const files = studioExportFiles([
      { path: "plugin.json", data: Buffer.from(JSON.stringify({
        $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit", version: "1.0.0", description: "Notes",
      })) },
      { path: "skills/partial/SKILL.md", data: Buffer.from(skill("partial")) },
      { path: independent, data: Buffer.from(skill("independent")) },
      { path: optional, data: Buffer.from("denied fixture bytes") },
      { path: healthy, data: Buffer.from("healthy fixture bytes") },
    ], false, []);
    for (const file of files) {
      const parts = file.path.split("/");
      await mkdir(join(path, ...parts.slice(0, -1)), { recursive: true });
      await writeFile(join(path, ...parts), file.data);
    }
    if (changed) await writeFile(join(path, ...independent.split("/")), `${skill("independent")}Changed body\n`);
    const openFile = fs.open;
    const actualFs = await vi.importActual<typeof fs>("node:fs/promises");
    const denied = join(path, ...optional.split("/"));
    vi.mocked(openFile).mockImplementation(async (file, ...args) => {
      if (file === denied) throw Object.assign(new Error("Fixture file is unreadable"), { code: "EACCES" });
      return actualFs.open(file, ...args);
    });
    try {
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
      const channels = CHANNELS.pluginStudio;
      const preview = await invoke(channels.previewInstallFromFile, hostFrameEvent()) as
        { ok: true; value: { previewId: string } } | { ok: false; message: string };
      expect(openFile).toHaveBeenCalledWith(denied, expect.anything());
      if (changed) {
        expect(preview).toMatchObject({ ok: false, message: expect.stringContaining("descriptor components differ") });
        return;
      }
      const skills = [{ name: "independent" }, { name: "partial" }].map(item => expect.objectContaining(item));
      expect(preview).toMatchObject({ ok: true, value: {
        components: { skills },
        diagnostics: [expect.objectContaining({ path: optional })],
      } });
      if (!preview.ok) throw new Error(preview.message);
      expect(await invoke(channels.installFromFile, hostFrameEvent(), preview.value.previewId, [])).toMatchObject({ ok: true });
      const { loaded, broken } = await content.load();
      expect(broken).toEqual([]);
      expect(loaded[0]?.content).toMatchObject({
        kind: "agent-plugin", components: { skills },
        references: { skills: [
          { name: "independent", entry: independent, resources: [] },
          { name: "partial", entry: "skills/partial/SKILL.md", resources: [healthy] },
        ] },
      });
      const installed = loaded[0]?.content;
      if (installed?.kind !== "agent-plugin") throw new Error("Installed package was not loaded");
      expect(installed.files.map(file => file.path)).not.toContain(optional);
      expect(installed.files.find(file => file.path === healthy)?.data.toString()).toBe("healthy fixture bytes");
    } finally {
      vi.mocked(openFile).mockRestore();
    }
  },
);

it("installs and reloads the healthy skill from a folder with refused entries", async () => {
  const path = join(root, "mixed");
  await mkdir(join(path, "skills", "a", "SKILL.md"), { recursive: true });
  await mkdir(join(path, "skills", "b"));
  await mkdir(join(path, "skills", "z-valid", "references"), { recursive: true });
  const windows = process.platform === "win32";
  const outside = join(root, "outside");
  if (windows) await mkdir(outside);
  const sentinel = join(windows ? outside : root, "sentinel.md");
  await writeFile(sentinel, "outside sentinel");
  const target = windows ? outside : sentinel;
  const linkType = windows ? "junction" : "file";
  await fs.symlink(target, join(path, "skills", "b", "SKILL.md"), linkType);
  await fs.symlink(target, join(path, "skills", "z-valid", "references", "refused.md"), linkType);
  await fs.symlink(join(root, "absent"), join(path, "skills", "dangling"), linkType);
  await writeFile(join(path, "skills", "README"), "inert notes");
  await mkdir(join(path, "mcp.json"));
  const bad = "---\nname: other\ndescription: Notes\n---\nBody";
  await mkdir(join(path, "skills", "c"));
  await writeFile(join(path, "skills", "c", "SKILL.md"), bad);
  await writeFile(join(path, "skills", "z-valid", "SKILL.md"), "---\nname: z-valid\ndescription: Notes\n---\nBody");
  await writeFile(join(path, "plugin.json"), JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "1.team" }));
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
  const channels = CHANNELS.pluginStudio;
  const preview = await invoke(channels.previewInstallFromFile, hostFrameEvent()) as {
    ok: boolean; value: { previewId: string; treeDigest: string; diagnostics: Array<{ path: string }> };
  };
  expect(preview).toMatchObject({ ok: true, value: { components: { skills: [{ name: "z-valid" }] } } });
  expect(preview.value.diagnostics.map((item) => item.path).sort()).toEqual([
    "mcp.json", "skills/README", "skills/a/SKILL.md", "skills/b/SKILL.md", "skills/c/SKILL.md", "skills/dangling", "skills/z-valid/references/refused.md",
  ]);
  expect(JSON.stringify(preview)).not.toContain("outside sentinel");
  expect(vi.mocked(fs.open).mock.calls.map(([file]) => file)).not.toContain(sentinel);
  await writeFile(join(path, "skills", "z-valid", "SKILL.md"), "Changed since review");
  expect(await invoke(channels.installFromFile, hostFrameEvent(), preview.value.previewId, [])).toMatchObject({ ok: true });
  expect(await invoke(channels.installFromFile, hostFrameEvent(), preview.value.previewId, [])).toMatchObject({ ok: false });
  const reopened = await ContentStore.open({ root: join(root, "packages"), activation: {
    activate, deactivate: vi.fn(async () => undefined), approveComponents: vi.fn(async () => undefined),
  } });
  const { loaded, broken } = await reopened.load();
  expect(broken).toEqual([]);
  expect(loaded[0]).toMatchObject({
    entry: { origin: { authoredVersion: null, contentSha256: preview.value.treeDigest, agentPluginReceipt: { provenance: "folder-record" } } },
    content: { components: { skills: [{ name: "z-valid" }] }, references: {
      skills: [{ name: "z-valid", entry: "skills/z-valid/SKILL.md", resources: [] }],
    } },
  });
  expect(loaded[0]?.content.kind === "agent-plugin" && loaded[0].content.files.map(({ path }) => path))
    .toEqual(["plugin.json", "skills/z-valid/SKILL.md"]);
  expect(loaded[0]?.content.kind === "agent-plugin" &&
    loaded[0].content.files.find(({ path }) => path === "skills/z-valid/SKILL.md")?.data.toString()).toContain("description: Notes");
});

it("repairs a withheld folder journal from the reviewed Studio capture", async () => {
  const path = join(root, "source");
  const name = "team-kit";
  await mkdir(path);
  await writeFile(join(path, "plugin.json"), JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name, version: "1.0.0" }));
  const channels = CHANNELS.pluginStudio;
  const review = async () => {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
    const result = await invoke(channels.previewInstallFromFile, hostFrameEvent()) as { ok: boolean; value: { previewId: string } };
    expect(result.ok).toBe(true);
    return result.value.previewId;
  };
  expect(await invoke(channels.installFromFile, hostFrameEvent(), await review(), [])).toMatchObject({ ok: true });
  const [previous] = content.list();
  if (!previous) throw new Error("Expected an installed folder projection");
  const previewId = await review();
  const installId = randomUUID();
  const candidate = { ...previous, origin: { ...previous.origin, installId, payloadDir: installPayloadDir(previous.kind, name, installId) } };
  await writeFile(join(content.packageDir(previous), "plugin.json"), "Changed after install");
  const packages = join(root, "packages");
  const ledgerPath = join(packages, "ledger.json");
  const journal = JSON.stringify({ version: 2, packages: [candidate], pendingInstall: { installId, previous } });
  await writeFile(ledgerPath, journal);

  setProcessPlatform("win32");
  content = await ContentStore.open({ root: packages, activation: {
    activate, deactivate: vi.fn(async () => undefined), approveComponents: vi.fn(async () => undefined),
  } });
  expect(content.lifecycle()).toMatchObject([{ state: "withheld-ambiguous" }]);
  expect((await content.load()).loaded).toEqual([]);
  expect(await invoke(channels.installFromFile, hostFrameEvent(), previewId, []))
    .toMatchObject({ ok: true, value: { name, sourceId: null } });
  const committed = JSON.parse(await readFile(ledgerPath, "utf8"));
  expect(committed).toMatchObject({ version: 3, retainedEntries: [candidate, previous] });
  expect(committed.pendingInstall).toBeUndefined();
  expect(content.lifecycle()).toMatchObject([{ state: "settled", generation: { name } }]);
  expect((await content.load()).loaded).toHaveLength(1);
  expect(activate).toHaveBeenCalledTimes(2);
  expect(reload).toHaveBeenCalledTimes(2);
});

it.each([false, true])("refuses extra installed directories on reload (legacy layout: %s)", async (legacy) => {
  const path = join(root, "source");
  await mkdir(join(path, "skills", "review"), { recursive: true });
  await writeFile(join(path, "plugin.json"), JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit", version: "1.0.0" }));
  await writeFile(join(path, "skills", "review", "SKILL.md"), "---\nname: review\ndescription: Review\n---\nBody");
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
  const channels = CHANNELS.pluginStudio;
  const preview = await invoke(channels.previewInstallFromFile, hostFrameEvent()) as { ok: boolean; value: { previewId: string } };
  expect(preview.ok).toBe(true);
  expect(await invoke(channels.installFromFile, hostFrameEvent(), preview.value.previewId, [])).toMatchObject({ ok: true });

  const storeRoot = join(root, "packages");
  const open = () => ContentStore.open({ root: storeRoot, activation: {
    activate, deactivate: vi.fn(async () => undefined), approveComponents: vi.fn(async () => undefined),
  } });
  const [installed] = (await content.load()).loaded;
  if (!installed) throw new Error("Studio fixture did not install");
  if (legacy) {
    const { installId: _installId, payloadDir: _payloadDir, consent: _consent, agentPluginReceipt: _receipt, ...origin } = installed.entry.origin;
    const entry = { ...installed.entry, origin };
    await fs.rename(installed.dir, content.packageDir(entry));
    await writeFile(join(storeRoot, "ledger.json"), JSON.stringify({ version: 1, packages: [entry] }));
  }
  await rm(path, { recursive: true });
  const baseline = await (await open()).load();
  expect(baseline.broken).toEqual([]);
  expect(baseline.loaded).toHaveLength(1);

  const [reloaded] = baseline.loaded;
  if (!reloaded) throw new Error("Studio fixture did not reload");
  await mkdir(join(reloaded.dir, "skills", "late", "SKILL.md"), { recursive: true });
  const after = await (await open()).load();
  expect(after.loaded).toEqual([]);
  expect(after.broken).toEqual([expect.objectContaining({ problem: expect.stringContaining("skills/late") })]);
});

it.each(["darwin", "win32"] as const)("rejects staged files with a mismatched package digest on %s", async (platform) => {
  const staged = stageLocalAgentPlugin([{
    path: "plugin.json",
    data: Buffer.from(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit", version: "1.0.0" })),
  }]);
  setProcessPlatform(platform);
  await expect(content.install({ ...staged, contentSha256: "0".repeat(64) }))
    .rejects.toThrow(/staged files do not match the package digest|installed files changed after install/);
  expect(content.list()).toEqual([]);
  expect(activate).not.toHaveBeenCalled();
});

it.each([false, true])("checks Windows install readback for an executable ZIP member (layout drift: %s)", async (drift) => {
  const path = join(root, "package.zip");
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(JSON.stringify({
    $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit", version: "1.0.0", description: "Notes",
  })));
  zip.addFile("skills/review/SKILL.md", Buffer.from("---\nname: review\ndescription: Review\n---\nBody"), "", 0o755);
  await writeFile(path, zip.toBuffer());
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
  const channels = CHANNELS.pluginStudio;
  const preview = await invoke(channels.previewInstallFromFile, hostFrameEvent()) as { ok: boolean; value: { previewId: string } };
  expect(preview).toMatchObject({ ok: true });

  setProcessPlatform("win32");
  const actual = await vi.importActual<typeof fs>("node:fs/promises");
  const write = vi.mocked(fs.writeFile);
  let wroteExecutable = false;
  write.mockImplementation(async (target, data, options) => {
    if (typeof target === "string" && typeof options === "object" && options?.mode === 0o700) {
      await actual.writeFile(target, data, { ...options, mode: 0o600 });
      wroteExecutable = true;
      if (drift) await actual.mkdir(join(target, "..", "unexpected"));
    } else {
      await actual.writeFile(target, data, options);
    }
  });
  try {
    const result = await invoke(channels.installFromFile, hostFrameEvent(), preview.value.previewId, []);
    expect(wroteExecutable).toBe(true);
    if (drift) {
      expect(result).toMatchObject({ ok: false, message: expect.stringContaining("Unexpected installed directory: skills/review/unexpected") });
      expect(content.list()).toEqual([]);
      expect(activate).not.toHaveBeenCalled();
    } else {
      expect(result).toMatchObject({ ok: true });
      expect(content.list()).toHaveLength(1);
      expect(activate).toHaveBeenCalledOnce();
    }
  } finally {
    write.mockReset();
  }
});

it.each([
  { at: "root", reparseTag: 0x80000017, problem: "Installed package root failed Windows path evidence" },
  { at: "ancestor", reparseTag: 0x80000017, problem: "Installed package root failed Windows path evidence" },
  { at: "root junction", reparseTag: 0xa0000003, problem: "Installed package root is not a directory" },
])("refuses Windows reparse evidence on an installed generation's $at before traversal", async ({ at, reparseTag, problem }) => {
  const path = join(root, "package.zip");
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(JSON.stringify({
    $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit", version: "1.0.0", description: "Notes",
  })));
  await writeFile(path, zip.toBuffer());
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
  const channels = CHANNELS.pluginStudio;
  const preview = await invoke(channels.previewInstallFromFile, hostFrameEvent()) as { ok: boolean; value: { previewId: string } };
  expect(preview).toMatchObject({ ok: true });
  expect(await invoke(channels.installFromFile, hostFrameEvent(), preview.value.previewId, [])).toMatchObject({ ok: true });
  const [installed] = (await content.load()).loaded;
  if (!installed) throw new Error("Studio fixture did not install");
  expect((await fs.lstat(installed.dir)).isDirectory()).toBe(true);

  setProcessPlatform("win32");
  const pin = windowsPathFacts.pinWindowsPathForRead;
  const tag = { attributes: 0x410, reparseTag };
  const probe = vi.spyOn(windowsPathFacts, "pinWindowsPathForRead").mockImplementation(async target => {
    const row = await pin(target);
    if (target !== installed.dir) return row;
    return at === "ancestor"
      ? { ...row, ancestors: [...row.ancestors.slice(0, -1), { ...row, ...tag }] } : { ...row, ...tag };
  });
  vi.mocked(fs.readdir).mockClear();
  try {
    const result = await content.load();
    expect(result.loaded).toEqual([]);
    expect(probe).toHaveBeenCalledWith(installed.dir);
    expect(result.broken).toEqual([expect.objectContaining({ problem })]);
    expect(fs.readdir).not.toHaveBeenCalled();
  } finally {
    probe.mockRestore();
  }
});

it.each([false, true])("finds wrong-kind SKILL.md in archives with explicit directory record %s", async (explicit) => {
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit" })));
  if (explicit) zip.addFile("skills/a/SKILL.md/", Buffer.alloc(0));
  else zip.addFile("skills/a/SKILL.md/notes.txt", Buffer.from("inert"));
  zip.addFile("skills/b/SKILL.md", Buffer.from("---\nname: b\ndescription: Review\n---\nBody"));
  const path = join(root, "mixed.zip");
  await writeFile(path, zip.toBuffer());
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
  expect(await invoke(CHANNELS.pluginStudio.previewInstallFromFile, hostFrameEvent())).toMatchObject({
    ok: true, value: {
      diagnostics: [{ group: "lost", path: "skills/a/SKILL.md" }],
      components: { skills: [{ name: "b" }] },
    },
  });
});

it.each([
  ["case collision", [["skills/a/SKILL.md", 0o644], ["Skills/b/SKILL.md", 0o644]]],
  ["path-prefix collision", [["skills", 0o644], ["skills/a/SKILL.md", 0o644]]],
  ["link directory", [["skills/a/", 0o120777]]],
  ["link file", [["skills/a/SKILL.md", 0o120777]]],
] as const)("refuses archive packages with a %s", async (_reason, entries) => {
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit" })));
  for (const [name, mode] of entries) zip.addFile(name, Buffer.from("inert"), "", mode);
  // Archive writers may add a directory type bit automatically. Set the hostile member kind explicitly.
  for (const [name, mode] of entries) {
    if (mode !== 0o120777) continue;
    const entry = zip.getEntry(name);
    if (!entry) throw new Error("Archive fixture is missing its link member");
    entry.attr = (mode << 16) >>> 0;
  }
  const path = join(root, "invalid.zip");
  await writeFile(path, zip.toBuffer());
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
  expect(await invoke(CHANNELS.pluginStudio.previewInstallFromFile, hostFrameEvent())).toMatchObject({ ok: false });
});

it("omits a wrong-kind skills location from the reviewed folder projection", async () => {
  const path = join(root, "wrong-kind");
  await mkdir(path);
  await writeFile(join(path, "skills"), "inert");
  await writeFile(join(path, "plugin.json"), JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit" }));
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
  expect(await invoke(CHANNELS.pluginStudio.previewInstallFromFile, hostFrameEvent())).toMatchObject({
    ok: true, value: {
      files: [{ path: "plugin.json", text: expect.any(String) }],
      diagnostics: [{ group: "lost", path: "skills" }],
      components: { skills: [] },
    },
  });
});

it("rejects traversal in archive directory records before considering components", async () => {
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit" })));
  zip.addFile("zz/notes/", Buffer.alloc(0));
  const bytes = zip.toBuffer();
  for (let pos = bytes.indexOf("zz/notes/"); pos !== -1; pos = bytes.indexOf("zz/notes/", pos + 9)) {
    bytes.write("../notes/", pos);
  }
  const path = join(root, "unsafe.zip");
  await writeFile(path, bytes);
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
  expect(await invoke(CHANNELS.pluginStudio.previewInstallFromFile, hostFrameEvent())).toMatchObject({ ok: false });
});

it.runIf(process.platform === "win32").each(["previewInstallFromFile", "importPackage"] as const)(
  "%s reads a Windows ZIP whose parent cannot be listed", async (action) => {
    const parent = join(root, "unlistable");
    const path = join(parent, "package.zip");
    const payload = { path: "skills/notes/SKILL.md", text: "---\nname: notes\ndescription: Notes\n---\nRead from ZIP.\n" };
    const zip = new AdmZip();
    zip.addFile("plugin.json", Buffer.from(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit", version: "1.0.0" })));
    zip.addFile(payload.path, Buffer.from(payload.text));
    const archive = zip.toBuffer();
    await mkdir(parent);
    await writeFile(path, archive);

    const actual = await vi.importActual<typeof fs>("node:fs/promises");
    const denied = Object.assign(new Error("Directory listing denied by fixture"), { code: "EACCES" });
    const readdir = vi.mocked(fs.readdir).mockImplementation((target, options) => {
      if (target === parent) return Promise.reject(denied);
      return actual.readdir(target, options);
    });
    const hold = vi.spyOn(windowsCapture, "holdWindowsFolderSelection");
    const read = vi.spyOn(windowsCapture, "readWindowsFolderFile");
    try {
      vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
      const result = await invoke(CHANNELS.pluginStudio[action], hostFrameEvent());
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, value: { files: expect.arrayContaining([payload]) } });
      expect(hold).toHaveBeenCalledExactlyOnceWith(path, expect.any(Array));
      expect(read).toHaveBeenCalledExactlyOnceWith(path, expect.objectContaining({ kind: "file" }), expect.any(Number), expect.any(Array));
      await expect(read.mock.results[0]?.value).resolves.toEqual(archive);
      expect(readdir.mock.calls.some(([target]) => target === parent)).toBe(false);
    } finally {
      readdir.mockReset();
      hold.mockRestore();
      read.mockRestore();
    }
  },
);

it.runIf(process.platform === "win32")("previews a ZIP using its held file when its cross-open ID is missing", async () => {
  const path = join(root, "package.zip");
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit" })));
  await writeFile(path, zip.toBuffer());
  const hold = windowsCapture.holdWindowsFolderSelection;
  const selection = vi.spyOn(windowsCapture, "holdWindowsFolderSelection").mockImplementation(async (...args) => {
    const held = await hold(...args);
    return { ...held, stat: { ...held.stat, ino: 0n } };
  });
  const reopen = vi.spyOn(windowsCapture, "readWindowsFolderFile");
  try {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
    await expect(invoke(CHANNELS.pluginStudio.previewInstallFromFile, hostFrameEvent())).resolves.toMatchObject({
      ok: true, value: { name: "team-kit" },
    });
    expect(reopen).not.toHaveBeenCalled();
  } finally {
    reopen.mockRestore();
    selection.mockRestore();
  }
});

it.runIf(process.platform === "win32")("refuses a ZIP preview when the held handle's on-disk name is filesystem metadata", async () => {
  const path = join(root, "kit.zip");
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit" })));
  await writeFile(path, zip.toBuffer());
  const hold = windowsCapture.holdWindowsFolderSelection;
  const names: string[] = [];
  const selection = vi.spyOn(windowsCapture, "holdWindowsFolderSelection").mockImplementation(async (...args) => {
    const held = await hold(...args);
    names.push(held.name);
    return { ...held, name: "._kit.zip" };
  });
  try {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path.toUpperCase()] });
    await expect(invoke(CHANNELS.pluginStudio.previewInstallFromFile, hostFrameEvent())).resolves.toEqual({
      ok: false, code: "capture-metadata-file", message: "Package capture failed",
    });
    expect(names).toEqual(["kit.zip"]);
  } finally {
    selection.mockRestore();
  }
});

it.skipIf(process.platform === "win32")("refuses ZIP bytes when the selection and opened identities differ", async () => {
  const path = join(root, "package.zip");
  const other = join(root, "other.zip");
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit" })));
  await writeFile(path, zip.toBuffer());
  await writeFile(other, zip.toBuffer());
  const { lstat } = await vi.importActual<typeof fs>("node:fs/promises");
  const selected = await lstat(other, { bigint: true });
  let archiveLookups = 0;
  const lookup = async (...args: Parameters<typeof lstat>) => {
    if (args[0] === path && ++archiveLookups !== 2) return selected;
    return lstat(...args);
  };
  vi.mocked(fs.lstat).mockImplementation(lookup as typeof lstat);
  try {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
    await expect(invoke(CHANNELS.pluginStudio.previewInstallFromFile, hostFrameEvent())).resolves.toMatchObject({
      ok: false, message: expect.stringContaining("is not the file the walk saw"),
    });
  } finally {
    vi.mocked(fs.lstat).mockReset();
  }
});

it.runIf(process.platform === "win32")("refuses Windows ZIP bytes when the held selection and opened identities differ", async () => {
  const path = join(root, "package.zip");
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit" })));
  await writeFile(path, zip.toBuffer());
  const hold = windowsCapture.holdWindowsFolderSelection;
  const probe = vi.spyOn(windowsCapture, "holdWindowsFolderSelection").mockImplementation(async (...args) => {
    const selection = await hold(...args);
    return args[0] === path ? { ...selection, stat: { ...selection.stat, ino: selection.stat.ino ^ (1n << 100n) } } : selection;
  });
  try {
    vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
    await expect(invoke(CHANNELS.pluginStudio.previewInstallFromFile, hostFrameEvent())).resolves.toEqual({
      ok: false, code: "capture-stale-object", message: "Package capture failed",
    });
  } finally {
    probe.mockRestore();
  }
});

it.each([
  ["depth", ["x/".repeat(33)]],
  ["path length", [`${"x".repeat(1024)}/`]],
  ["entry count", Array.from({ length: 1028 }, (_, index) => `notes-${index}/`)],
] as const)("refuses archives over the directory %s limit", async (_limit, directories) => {
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(JSON.stringify({ $schema: AGENT_PLUGINS_SCHEMA_URL, name: "team-kit" })));
  for (const path of directories) zip.addFile(path, Buffer.alloc(0));
  const path = join(root, "package.zip");
  await writeFile(path, zip.toBuffer());
  vi.mocked(dialog.showOpenDialog).mockResolvedValueOnce({ canceled: false, filePaths: [path] });
  await expect(invoke(CHANNELS.pluginStudio.previewInstallFromFile, hostFrameEvent())).resolves.toMatchObject({
    ok: false, message: expect.stringMatching(/Archive exceeds.*limit/u),
  });
});

it("opens the fixed user authoring directory only from the host renderer", async () => {
  const userHome = join(root, "author");
  await mkdir(userHome);
  const homeDirectory = vi.mocked(homedir).mockReturnValue(userHome);
  try {
    const handler = handlers.get(CHANNELS.pluginStudio.openLocalAuthoringDirectory);
    if (!handler) throw new Error("Authoring directory handler was not registered");
    expect(await handler(isolatedAppFrameEvent(), "/other/path")).toMatchObject({ ok: false });
    expect(shell.openPath).not.toHaveBeenCalled();
    expect(await handler(hostFrameEvent(), "/other/path")).toEqual({ ok: true, value: null });
    expect(shell.openPath).toHaveBeenCalledWith(join(userHome, ".agents"));
    expect((await fs.stat(join(userHome, ".agents"))).isDirectory()).toBe(true);
    vi.mocked(shell.openPath).mockResolvedValueOnce("no application");
    expect(await handler(hostFrameEvent())).toEqual({ ok: false, code: "unavailable", message: "Could not open the authoring directory" });
  } finally {
    homeDirectory.mockRestore();
  }
});
