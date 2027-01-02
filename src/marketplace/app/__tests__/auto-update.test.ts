/** Exercises queued updates against current policy, consent and staged bytes. */
import { mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import * as appVersion from "../../../shared/app-version.js";
import { currentDependencyPlatform, dependencyReviewDigest } from "../../../plugins/dependencies/declaration.js";
import { getAveAppVersion } from "../../../shared/app-version.js";
import { FakeVolume, nodeFolders, writeFolderFiles } from "../../__tests__/fixtures/folder-fs.js";
import { folderService, type FolderServiceHarness } from "../../__tests__/fixtures/folder-service.js";
import { sha256Hex as sha } from "../../__tests__/fixtures/package-files.js";
import { policyLoad, policySource } from "../../__tests__/fixtures/policy.js";
import { scrubMarketplaceStrings } from "../../errors.js";
import { classifyUpdate, type AutoUpdateSettings } from "../../updates/eligibility.js";
import { emptyUpdateHistory, type PackageUpdateRecord, type UpdateHistory } from "../../updates/history.js";
import { AppliedDefaults } from "../../boot-installs/applied.js";
import { startMarketplaceBackground } from "../background.js";
import type { ApplyDecision } from "../service.js";

const RELEASE = { release: { repo: "acme/alpha", sha256: sha("never fetched") } };

const ENTRY_JS = "export default { version: 1 };\n";
const KEY = { sourceId: "team", kind: "plugin" as const, name: "alpha" };
const HOOK = {
  "plugins/alpha/dist/hooks/audit.json": JSON.stringify({ hooks: { PreToolUse: [{ hooks: [{ type: "command", command: ["node", "${PLUGIN_ROOT}/dist/hooks/audit.js"] }] }] } }),
  "plugins/alpha/dist/hooks/audit.js": "process.exit(0)\n",
};

function authority(capabilities: string[]) {
  return { capabilities, requires: { minAppVersion: "0.14.0", hostProtocol: "5" } };
}

const ALERTS = {
  reasoning: "Tells you when a digest is ready.",
  kinds: [{ id: "digest", label: { en: "Morning digest" }, defaultEnabled: true, visibility: "summary-only", summary: { en: "Ready." }, prompt: { en: "Ready." } }],
};

function pluginFiles(options: { version?: string; capabilities?: string[]; hook?: boolean; alerts?: boolean } = {}): Record<string, string> {
  const version = options.version ?? "1.0.0";
  const auth = authority(options.capabilities ?? ["notes:read"]);
  const extension = { displayName: "alpha", entry: "dist/index.js", ...auth, ...(options.hook ? { hooks: [{ id: "audit", path: "dist/hooks/audit.json" }] } : {}), ...(options.alerts ? { alerts: ALERTS } : {}) };
  return {
    "plugins/alpha/plugin.json": `${JSON.stringify({ name: "alpha", version, description: "alpha", extensions: { "ai.agent-connector.ave": extension } }, null, 2)}\n`,
    "plugins/alpha/ave-package.json": `${JSON.stringify({ schemaVersion: 2, kind: "plugin", name: "alpha", version, minAppVersion: "0.14.0", hostProtocol: "5", payload: { authority: auth, artifact: RELEASE } })}\n`,
    ...(options.hook ? HOOK : {}),
  };
}

const index = `${JSON.stringify({ schemaVersion: 2, name: "team", displayName: "Team tools", packages: [{ kind: "plugin", name: "alpha", path: "plugins/alpha" }] })}\n`;

let root: string;
let folder: string;
let harness: FolderServiceHarness;
let ownership: "user" | "required" = "user";
let sourceStorage: "disk" | "volume" = "volume";
let sourceFolders: ReturnType<typeof nodeFolders>;
let sourceVolume: FakeVolume | null;

function writeSourceFiles(files: Record<string, string>): void {
  if (!sourceVolume) {
    writeFolderFiles(folder, files);
    return;
  }
  for (const [path, contents] of Object.entries(files)) sourceVolume.file(join(folder, path), contents);
}

async function setUp(managed: "user" | "required"): Promise<void> {
  root = mkdtempSync(join(tmpdir(), "ave-auto-update-"));
  folder = join(mkdtempSync(join(tmpdir(), "ave-auto-update-src-")), "market");
  sourceVolume = sourceStorage === "volume" ? new FakeVolume(process.platform, { drives: { [tmpdir().slice(0, 2).toUpperCase()]: "\\Device\\HarddiskVolume1" } }) : null;
  sourceFolders = sourceVolume ? { ...nodeFolders(), fs: sourceVolume } : nodeFolders();
  writeSourceFiles({ "marketplace.json": index, ...pluginFiles(), "plugins/alpha/dist/index.js": ENTRY_JS });
  if (managed === "required") {
    if (!sourceVolume) folder = realpathSync(folder);
    harness = await folderService({ root, folders: sourceFolders, policy: policySource(requiredPolicy(true)) });
    await harness.service.refresh("team");
  } else {
    harness = await folderService({ root, folders: sourceFolders });
    const preview = await harness.service.previewSource({ input: folder, auth: "none" });
    if (preview.type !== "marketplace") throw new Error(`expected a marketplace preview, got ${preview.type}`);
    await harness.service.addSource({ previewId: preview.previewId, id: "team" });
  }
  await harness.service.executeInstall((await harness.service.planInstall(KEY)).planId, [], true);
}

function requiredPolicy(required: boolean) {
  return {
    additional: [{ transport: "folder" as const, id: "team", path: folder }],
    requiredInstalls: required ? [{ source: "team", kind: "plugin" as const, name: "alpha" }] : [],
  };
}

function decideWith(settings: AutoUpdateSettings): ApplyDecision {
  return (facts, policy) => classifyUpdate(facts, { policy, settings, memory: null, skipped: false })?.state === "automatic";
}
const automatic = decideWith({});

beforeEach(async () => {
  await setUp(ownership);
});

afterEach(async () => {
  try {
    await harness.service.close();
  } finally {
    try {
      rmSync(root, { recursive: true, force: true });
    } finally {
      rmSync(dirname(folder), { recursive: true, force: true });
    }
  }
});

async function edit(files: Record<string, string>): Promise<void> {
  writeSourceFiles(files);
  await harness.service.refresh("team");
}

const target = { key: KEY, from: "1.0.0", to: "1.0.0", switchSource: false };

describe("a folder's refresh (§18.7.6)", () => {
  beforeAll(() => { sourceStorage = "disk"; });
  afterAll(() => { sourceStorage = "volume"; });
  it("is offered when the tree changes at the same version, applies by itself, and is gone once applied", async () => {
    expect(await harness.service.updates()).toEqual([]);
    await edit({ "plugins/alpha/dist/index.js": "export default { version: 2 };\n" });
    expect(await harness.service.updates()).toEqual([{ key: KEY, displayName: "alpha", from: "1.0.0", to: "1.0.0" }]);
    const [candidate] = await harness.service.updateCandidates(new Set(["team"]));
    expect(candidate).toMatchObject({ facts: { change: "refresh", consent: [], unconfirmedApprovals: [], required: false, enabled: true, policyBlocked: false } });

    await expect(harness.service.applyUpdate(target, automatic)).resolves.toEqual({ state: "applied" });
    expect(harness.installed.get("alpha")).toMatchObject({ reviewedAppVersion: getAveAppVersion() });
    expect(await harness.service.updates()).toEqual([]);
    await expect(harness.service.appliedState(KEY, "1.0.0")).resolves.toEqual({ state: "applied" });
  });
});

describe("an update installed at an earlier start (§18.7.5)", () => {
  type Start = "running" | "starting" | "off" | "stopped";
  const ID = "team:plugin:alpha";

  const recordedAs = (state: PackageUpdateRecord["state"], at = Date.now()): UpdateHistory => ({
    ...emptyUpdateHistory(),
    packages: { [ID]: { to: "1.0.0", from: "0.9.0", displayName: "alpha", state, attempts: 0, appliedAt: new Date(at).toISOString() } },
  });

  /** Starts the scheduler on the real service; `end` finishes a start still in progress. */
  async function startWith(recorded: PackageUpdateRecord["state"] | UpdateHistory, initial: Start, online = true, whileReading?: (id: string, end: (next: Start) => void, state: () => string | undefined) => Promise<void>) {
    let start = initial;
    let finish = () => {};
    const ended = new Promise<void>((resolve) => { finish = resolve; });
    Object.assign(harness.installers.plugin, {
      running: () => start === "running",
      switchedOff: () => start === "off",
      pendingStart: () => (start === "starting" ? ended : null),
    });
    const history = structuredClone(typeof recorded === "string" ? recordedAs(recorded) : recorded);
    let saved = history;
    const lists: string[][] = [];
    const announced: string[] = [];
    const state = () => saved.packages[ID]?.state;
    const end = (next: Start) => { start = next; finish(); };
    if (whileReading) {
      const read = harness.service.appliedState.bind(harness.service);
      vi.spyOn(harness.service, "appliedState").mockImplementation(async (key, to) => {
        await whileReading(key.name, end, state);
        return key.name === "alpha" ? read(key, to) : { state: "applied" };
      });
    }
    // This rig has no git source to sync.
    vi.spyOn(harness.service, "discover").mockResolvedValue(online ? { result: "ok", reached: ["team"] } : { result: "offline", reached: [] });
    const background = startMarketplaceBackground({
      service: async () => harness.service,
      appliedDefaults: () => AppliedDefaults.open(join(root, "applied-defaults.json")),
      defaults: [],
      settings: () => ({ updateNotices: true, autoUpdate: true }),
      activity: { isBusy: () => false, onIdle: () => () => {} },
      history: { load: async () => ({ history, reset: false }), save: async (next) => { saved = structuredClone(next); } },
      publishStatus: () => {},
      publishNotice: (notice) => announced.push(...(notice.autoUpdated ?? []).map((update) => update.state)),
      publishUpdates: (updates) => lists.push(updates.map((update) => `${update.key.name}: ${update.state}`)),
      publishUpdateStatus: () => {},
      onResume: () => () => {},
      log: { info: () => {}, warn: () => {} },
    });
    onTestFinished(() => background.stop());
    await background.started;
    return { lists, announced, saved: () => saved, state, stop: () => background.stop(), end };
  }

  it("is not listed while the extension still starts, nor once it runs", async () => {
    const start = await startWith("applied", "starting");
    start.end("running");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(start.lists).toEqual([]);
    expect(start.state()).toBe("applied");
  });

  it("is listed once the extension failed to start", async () => {
    const start = await startWith("applied", "starting");
    expect(start.lists).toEqual([]);
    start.end("stopped");
    await vi.waitFor(() => expect(start.lists).toEqual([["alpha: applied-not-running"]]));
    expect(start.state()).toBe("applied-not-running");
  });

  it("leaves the list when an extension that needed a restart runs after it", async () => {
    const start = await startWith("applied-not-running", "starting");
    start.end("running");
    await vi.waitFor(() => expect(start.state()).toBe("applied"));
    expect(start.lists).toEqual([]);
  });

  it("is never listed from the update in the running app through two later starts", async () => {
    await edit({ "plugins/alpha/dist/index.js": "export default { version: 2 };\n" });
    const updated = await startWith(emptyUpdateHistory(), "starting");
    await vi.waitFor(() => expect(updated.announced).toEqual(["applied"]));
    let start = updated;
    for (const name of ["update", "first restart", "later start"]) {
      if (name !== "update") start = await startWith(start.saved(), "starting");
      start.end("running");
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(start.lists.flat(), name).toEqual([]);
      expect(start.state(), name).toBe("applied");
      start.stop();
    }
  });

  it("is listed when the extension does not come up after an update in the running app", async () => {
    await edit({ "plugins/alpha/dist/index.js": "export default { version: 2 };\n" });
    const start = await startWith(emptyUpdateHistory(), "starting");
    await vi.waitFor(() => expect(start.announced).toEqual(["applied"]));
    expect(start.lists.flat()).toEqual([]);
    start.end("stopped");
    await vi.waitFor(() => expect(start.lists.at(-1)).toEqual(["alpha: applied-not-running"]));
  });

  it.each([
    ["is still listed when the extension fails to start", "stopped", ["alpha: applied-not-running"], "applied-not-running"],
    ["clears when the extension runs", "running", [], undefined],
  ] as const)("stored more than a day ago %s", async (_name, end, listed, state) => {
    const start = await startWith(recordedAs("applied-not-running", Date.now() - 30 * 60 * 60_000), "starting");
    expect(start.lists).toEqual([]);
    start.end(end);
    await vi.waitFor(() => expect(start.state()).toBe(end === "running" ? "applied" : "applied-not-running"));
    await vi.waitFor(() => expect(start.lists.flat()).toEqual(listed));
    start.stop();
    const later = await startWith(start.saved(), end);
    expect(later.lists.flat()).toEqual(listed);
    expect(later.state()).toBe(state);
  });

  it.each(["at a start without a connection", "after an update in the running app"])("is listed at the next start when Ave quits while the extension starts %s", async (when) => {
    const update = when.startsWith("after");
    if (update) await edit({ "plugins/alpha/dist/index.js": "export default { version: 2 };\n" });
    const start = await startWith(update ? emptyUpdateHistory() : "applied-not-running", "starting", update);
    if (update) await vi.waitFor(() => expect(start.announced).toEqual(["applied"]));
    expect(start.lists.flat()).toEqual([]);
    start.stop();
    expect((await startWith(start.saved(), "stopped", false)).lists).toEqual([["alpha: applied-not-running"]]);
  });

  it("clears when its extension comes up while the next stored entry is still read", async () => {
    const recorded = recordedAs("applied-not-running");
    recorded.packages["team:plugin:beta"] = { ...recordedAs("applied-not-running").packages[ID], to: "1.0.0", state: "applied-not-running", attempts: 0, displayName: "beta" };
    const start = await startWith(recorded, "starting", false, async (name, end, state) => {
      if (name !== "beta") return;
      end("running");
      await vi.waitFor(() => expect(state()).toBe("applied"));
    });
    expect(start.lists.flat()).toEqual([]);
    expect(Object.values(start.saved().packages).map((record) => record.state)).toEqual(["applied", "applied"]);
  });

  it("leaves a stored list at a start without a connection", async () => {
    const start = await startWith("applied-not-running", "running", false);
    expect(start.lists).toEqual([]);
    expect(start.state()).toBe("applied");
  });

  // The person's own retry installs without touching the record of the refused automatic try.
  it.each([
    ["is not listed without a connection", false, false, [], "failed"],
    ["is not listed, and the next check drops the entry", true, false, [], undefined],
    ["does not hold back a later version", true, true, ["applied"], "applied"],
  ] as const)("whose automatic try had failed for good %s", async (_name, online, later, announced, state) => {
    const failed = recordedAs("failed");
    failed.packages[ID] = { to: "1.0.0", from: "0.9.0", displayName: "alpha", state: "failed", attempts: 3, lastError: { code: "unavailable", at: new Date().toISOString() } };
    if (later) await edit({ ...pluginFiles({ version: "1.1.0" }), "plugins/alpha/dist/index.js": "export default { version: 2 };\n" });
    const start = await startWith(failed, "running", online);
    await vi.waitFor(() => expect(start.announced).toEqual(announced));
    expect(start.state()).toBe(state);
    expect(start.lists.flat()).toEqual([]);
  });

  it.each([
    ["is listed while it waits for a restart", "stopped", [["alpha: applied-not-running"]]],
    ["is not listed for an extension the person switched off, which no restart starts", "off", []],
    ["is not listed for a running extension", "running", []],
  ] as const)("%s", async (_name, initial, lists) => {
    expect((await startWith("applied", initial)).lists).toEqual(lists);
  });
});

describe("checkpoint two (§18.7.3)", () => {
  it("defers an automatic update whose staged bytes add a bundled hook: needs-review, nothing installed", async () => {
    const before = harness.installed.get("alpha");
    await edit({ ...pluginFiles({ hook: true }) });
    const [candidate] = await harness.service.updateCandidates(new Set(["team"]));
    // Bundled hooks are invisible to the catalog, so checkpoint one cannot detect them.
    expect(candidate?.facts.consent).toEqual([]);
    const outcome = await harness.service.applyUpdate(target, automatic);
    expect(outcome).toMatchObject({ state: "needs-review", delta: expect.arrayContaining([expect.objectContaining({ field: "hook:audit", before: null })]) });
    expect(harness.installed.get("alpha")).toBe(before);
  });

  it("an update that changes nothing it was accepted with applies", async () => {
    await edit({ "plugins/alpha/dist/index.js": "export default { version: 3 };\n" });
    await expect(harness.service.applyUpdate(target, automatic)).resolves.toEqual({ state: "applied" });
  });
});

describe("a moved minimum app version", () => {
  const withMinimum = (minAppVersion: string, capabilities?: string[]): Record<string, string> => Object.fromEntries(
    Object.entries(pluginFiles({ capabilities })).map(([path, text]) => [path, text.replaceAll('"0.14.0"', JSON.stringify(minAppVersion))]));

  it.each(["0.15.0", "0.13.0"])("applies by itself when %s is the only change", async (minAppVersion) => {
    await edit(withMinimum(minAppVersion));
    const [candidate] = await harness.service.updateCandidates(new Set(["team"]));
    expect(candidate?.facts.consent).toEqual([]);
    await expect(harness.service.applyUpdate(target, automatic)).resolves.toEqual({ state: "applied" });
  });

  it("next to a new right asks and lists only the right", async () => {
    await edit(withMinimum("0.15.0", ["notes:read", "notes:write"]));
    await expect(harness.service.applyUpdate(target, automatic)).resolves.toEqual({ state: "superseded" });
    expect((await harness.service.planUpdate(KEY)).consentDelta.map((entry) => entry.field)).toEqual(["authority.capabilities"]);
  });

  it("is not offered when this Ave does not meet it", async () => {
    const before = harness.installed.get("alpha");
    await edit(withMinimum("99.0.0"));
    expect(await harness.service.updates()).toEqual([]);
    expect(await harness.service.updateCandidates(new Set(["team"]))).toEqual([]);
    await expect(harness.service.applyUpdate(target, automatic)).resolves.toEqual({ state: "superseded" });
    await expect(harness.service.planUpdate(KEY)).rejects.toMatchObject({ code: "PACKAGE_INCOMPATIBLE" });
    expect(harness.installed.get("alpha")).toBe(before);
  });
});

describe("the update review (§18.7.3)", () => {
  it.each(["update", "switch"])("shows both download hosts and binds the staged dependency plan on %s", async (action) => {
    const version = vi.spyOn(appVersion, "getAveAppVersion").mockReturnValue("0.17.0");
    onTestFinished(() => { version.mockRestore(); });
    const platform = currentDependencyPlatform();
    if (!platform) throw new Error("unsupported test platform");
    const withTool = (host: string) => ({
      capabilities: ["notes:read"], requires: { minAppVersion: "0.17.0", hostProtocol: "5" },
      runtimeDependencies: [{
        id: "tool", license: "MIT", sourceUrl: "https://example.com/tool",
        artifacts: { [platform]: { url: `https://${host}/tool`, sha256: sha("tool"), size: 4, archive: "file" as const, executables: { tool: "tool" } } },
      }],
    });
    harness.installers.plugin.installedAuthority = async () => withTool("old.example.com");
    const files = pluginFiles();
    const descriptor = JSON.parse(files["plugins/alpha/ave-package.json"]);
    descriptor.minAppVersion = "0.17.0";
    descriptor.payload.authority = withTool("new.example.com");
    const manifest = JSON.parse(files["plugins/alpha/plugin.json"]);
    Object.assign(manifest.extensions["ai.agent-connector.ave"], descriptor.payload.authority);
    await edit({ "plugins/alpha/ave-package.json": JSON.stringify(descriptor), "plugins/alpha/plugin.json": JSON.stringify(manifest) });
    if (action === "switch") {
      const current = harness.installed.get("alpha");
      if (!current) throw new Error("missing installed fixture");
      harness.installed.set("alpha", { ...current, sourceId: "other-tools" });
    }
    const review = action === "switch"
      ? await harness.service.planInstall({ ...KEY, switchSource: true })
      : await harness.service.planUpdate(KEY);
    expect(review).toMatchObject({
      needsConfirmation: true,
      consentDelta: expect.arrayContaining([{ field: "dependencyOrigin:tool", checkpoint: "staged", before: "old.example.com", after: "new.example.com" }]),
    });
    const install = vi.spyOn(harness.installers.plugin, "install");
    await harness.service.executeInstall(review.planId, [], true);
    expect(install.mock.calls[0][1]).toMatchObject({
      switchSource: action === "switch",
      reviewedDependencies: dependencyReviewDigest({ tool: "old.example.com" }, withTool("new.example.com").runtimeDependencies),
    });
  });

  it("shows what a widened extension does by itself, marks it against the installed version, and passes on only the consent that names it", async () => {
    const llm = { networkHosts: [], networkReason: null, alerts: [], suggestions: [], llm: true, workers: false };
    await edit(pluginFiles({ capabilities: ["notes:read", "background:call-llm"] }));
    const install = vi.spyOn(harness.installers.plugin, "install");
    const first = await harness.service.planUpdate(KEY);
    expect(first.backgroundWork).toEqual({ reviewSha256: expect.stringMatching(/^[a-f0-9]{64}$/u), work: llm, installed: null, allowed: false });
    await harness.service.executeInstall(first.planId, [], true, first.backgroundWork?.reviewSha256);
    expect(install.mock.lastCall?.[1].backgroundConsent).toBe(first.backgroundWork?.reviewSha256);

    // The catalog carries no alerts, so a release that adds one shows it only through the staged package.
    harness.installers.plugin.backgroundWork = async () => ({ work: llm, allowed: false });
    await edit(pluginFiles({ capabilities: ["notes:read", "background:call-llm"], alerts: true }));
    const wider = await harness.service.planUpdate(KEY);
    expect(wider.consentDelta).toEqual([]);
    expect(wider.backgroundWork).toMatchObject({ work: { ...llm, alerts: [{ id: "digest", label: { en: "Morning digest" } }] }, installed: llm, allowed: false });
    await harness.service.executeInstall(wider.planId, [], true, first.backgroundWork?.reviewSha256);
    expect(install.mock.lastCall?.[1]).not.toHaveProperty("backgroundConsent");
  });

  it("says a scope that is already allowed stays allowed, and an automatic update never carries a consent", async () => {
    await edit(pluginFiles({ alerts: true }));
    const install = vi.spyOn(harness.installers.plugin, "install");
    await expect(harness.service.applyUpdate(target, automatic)).resolves.toEqual({ state: "applied" });
    expect(install.mock.lastCall?.[1]).not.toHaveProperty("backgroundConsent");
    const shown = (await harness.service.planUpdate(KEY)).backgroundWork;
    if (!shown) throw new Error("the update review lists no background work");
    harness.installers.plugin.backgroundWork = async () => ({ work: shown.work, allowed: true });
    expect((await harness.service.planUpdate(KEY)).backgroundWork).toMatchObject({ allowed: true });
  });

  it("stages before approval and shows a catalog-visible capability and a bundled hook together; executing installs the staged bytes once", async () => {
    await edit({ ...pluginFiles({ capabilities: ["notes:read", "notes:write"], hook: true }) });
    const stage = vi.spyOn(harness.service as unknown as { stagePlugin: (...args: unknown[]) => Promise<unknown> }, "stagePlugin");
    const review = await harness.service.planUpdate(KEY);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(review.consentDelta).toEqual(expect.arrayContaining([
      expect.objectContaining({ field: "authority.capabilities", checkpoint: "catalog", before: ["notes:read"], after: ["notes:read", "notes:write"] }),
      // A new hook's row carries what it runs, read from the staged bytes; nothing of the installed version stands beside it.
      expect.objectContaining({ field: "hook:audit", checkpoint: "staged", before: null, runs: { after: [expect.stringMatching(/^node \S+\/dist\/hooks\/audit\.js$/u)] } }),
    ]));
    expect(review.codeFreeChange).toBe(false);
    const hook = review.reviewComponents.find((component) => component.field === "hook:audit");
    expect(hook).toMatchObject({ kind: "extension", consent: { kind: "extension", component: "hook", localId: "audit", approvalDigest: expect.stringMatching(/^[a-f0-9]{64}$/u) } });

    await harness.service.executeInstall(review.planId, [hook!.consent], true);
    expect(stage).toHaveBeenCalledTimes(1);
    expect(harness.installed.get("alpha")?.componentConsents).toEqual([hook!.consent]);
  });

  function switchOff() {
    const { baseline } = harness.installers.plugin;
    harness.installers.plugin.baseline = async (name) => {
      const found = await baseline(name);
      return found && { ...found, enabled: false };
    };
  }

  it.each([
    ["asks nothing about what a switched-off extension would run, and still shows what changed", false],
    ["asks for a switched-off extension that policy requires, because the update switches it on", true],
  ])("%s", async (_name, required) => {
    switchOff();
    if (required) harness.policy.change(policyLoad({ requiredInstalls: [{ source: "team", kind: "plugin", name: "alpha" }] }));
    await edit(pluginFiles({ hook: true, alerts: true }));
    const install = vi.spyOn(harness.installers.plugin, "install");

    const review = await harness.service.planUpdate(KEY);

    expect(review.consentDelta).toEqual(expect.arrayContaining([expect.objectContaining({ field: "hook:audit", before: null })]));
    expect(review.reviewComponents.map(({ field }) => field)).toEqual(required ? ["hook:audit"] : []);
    expect(review.backgroundWork === null).toBe(!required);
    expect(review.newBackgroundWorkAtSwitchOn).toBe(required ? undefined : true);
    await harness.service.executeInstall(review.planId, [], true);
    expect(install.mock.lastCall?.[1].requiredByPolicy).toBe(required ? true : undefined);
  });

  it("does not announce background work of a switched-off extension when the update adds none", async () => {
    await edit(pluginFiles({ alerts: true }));
    await harness.service.executeInstall((await harness.service.planUpdate(KEY)).planId, [], true);
    switchOff();
    await edit(pluginFiles({ alerts: true, hook: true }));

    const review = await harness.service.planUpdate(KEY);

    expect(review.consentDelta).toEqual(expect.arrayContaining([expect.objectContaining({ field: "hook:audit" })]));
    expect(review.newBackgroundWorkAtSwitchOn).toBeUndefined();
  });

  it.each([
    ["asks nothing when a switched-off extension is installed again", false],
    ["asks when an extension that is on is installed again", true],
  ])("%s", async (_name, enabled) => {
    if (!enabled) switchOff();
    await edit(pluginFiles({ alerts: true }));

    const review = await harness.service.planInstall(KEY);

    expect(review.backgroundWork !== null).toBe(enabled);
  });

  it("a code-free release of a package with a hook is the one-row review", async () => {
    await edit({ ...pluginFiles({ hook: true }) });
    await harness.service.executeInstall((await harness.service.planUpdate(KEY)).planId, [], true);
    await edit({ "plugins/alpha/dist/README.md": "# alpha\n\nBetter words.\n" });
    const review = await harness.service.planUpdate(KEY);
    expect(review.consentDelta).toEqual([expect.objectContaining({ field: "hook:audit", changedFiles: { code: [], nonCode: ["dist/README.md"] } })]);
    // Both versions' command lines travel with the row; they are the same here, and the one-row review is unchanged by them.
    const runs = review.consentDelta[0]?.runs;
    expect(runs?.before).toEqual([expect.stringMatching(/^node \S+\/dist\/hooks\/audit\.js$/u)]);
    expect(runs?.after).toEqual(runs?.before);
    expect(review.codeFreeChange).toBe(true);
  });
});

describe("required and superseded updates (§18.7.2, §18.7.4)", () => {
  it("does nothing for an update whose package changed since it was classified", async () => {
    await edit({ "plugins/alpha/dist/index.js": "export default { version: 2 };\n" });
    const installs = harness.plugins.length;
    await expect(harness.service.applyUpdate({ ...target, from: "0.9.0" }, automatic)).resolves.toEqual({ state: "superseded" });
    await expect(harness.service.applyUpdate({ ...target, key: { ...KEY, sourceId: "other" } }, automatic)).resolves.toEqual({ state: "superseded" });
    expect(harness.plugins.length).toBe(installs);
  });

  it("never races a user uninstall: the update started after it waits, finds the package gone, and installs nothing", async () => {
    await edit({ "plugins/alpha/dist/index.js": "export default { version: 2 };\n" });
    const installs = harness.plugins.length;
    let resume!: () => void;
    harness.onUninstall.current = () => new Promise<void>((resolve) => { resume = resolve; });
    const uninstall = harness.service.uninstall({ sourceId: "team", kind: "plugin", name: "alpha" });
    await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
    const update = harness.service.applyUpdate(target, automatic);
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    expect(harness.plugins.length).toBe(installs);
    resume();
    await uninstall;
    await expect(update).resolves.toEqual({ state: "superseded" });
    expect(harness.installed.has("alpha")).toBe(false);
    expect(harness.plugins.length).toBe(installs);
  });

  it("reports package transactions idle only once the last package lock is released", async () => {
    const idle: boolean[] = [];
    const observedRoot = mkdtempSync(join(tmpdir(), "ave-auto-update-idle-"));
    const observed = await folderService({ root: observedRoot, folders: sourceFolders,
      onPackageTransactionsIdle: () => idle.push(observed.service.packageTransactionsIdle) });
    onTestFinished(async () => {
      try {
        await observed.service.close();
      } finally {
        rmSync(observedRoot, { recursive: true, force: true });
      }
    });
    const preview = await observed.service.previewSource({ input: folder, auth: "none" });
    if (preview.type !== "marketplace") throw new Error(`expected a marketplace preview, got ${preview.type}`);
    await observed.service.addSource({ previewId: preview.previewId, id: "team" });
    await observed.service.executeInstall((await observed.service.planInstall(KEY)).planId, [], true);
    idle.length = 0;
    let resume!: () => void;
    observed.onUninstall.current = () => new Promise<void>((resolve) => { resume = resolve; });
    const uninstall = observed.service.uninstall({ sourceId: "team", kind: "plugin", name: "alpha" });
    await vi.waitFor(() => expect(resume).toBeTypeOf("function"));
    expect(observed.service.packageTransactionsIdle).toBe(false);
    expect(idle).toEqual([]);
    resume();
    await uninstall;
    expect(idle).toEqual([true]);
  });

  it("refuses to approve components through another package's key", async () => {
    await expect(harness.service.approveComponents(KEY, "11111111-2222-4333-8444-555555555555", [])).rejects.toMatchObject({ code: "PACKAGE_ID_CONFLICT" });
  });

  it("an approved component with no approval digest to carry holds the update for review", async () => {
    await edit({ "plugins/alpha/dist/index.js": "export default { version: 2 };\n" });
    harness.approvals.set("alpha", [{ field: "hook:audit", approvalDigest: "a".repeat(64), approved: true, recordDigest: null }]);
    const [candidate] = await harness.service.updateCandidates(new Set(["team"]));
    expect(candidate?.facts.unconfirmedApprovals).toEqual(["hook:audit"]);
  });
});

describe("nothing queued authorizes an update: the policy, the switches and shutdown are read when its turn comes (§18.7.4)", () => {
  it("does not apply an update queued while automatic once the switch is turned off", async () => {
    await edit({ "plugins/alpha/dist/index.js": "export default { version: 2 };\n" });
    const [candidate] = await harness.service.updateCandidates(new Set(["team"]));
    expect(automatic(candidate!.facts, "user")).toBe(true);
    const installs = harness.plugins.length;
    await expect(harness.service.applyUpdate(target, decideWith({ autoUpdatePackages: { alpha: "off" } }))).resolves.toEqual({ state: "superseded" });
    expect(harness.plugins.length).toBe(installs);
  });

  it("does not start an update cancelled while it waits for the package lock", async () => {
    await edit({ "plugins/alpha/dist/index.js": "export default { version: 22 };\n" });
    const installs = harness.plugins.length;
    let release!: () => void;
    harness.onUninstall.current = () => new Promise<void>((resolve) => { release = resolve; });
    const uninstall = harness.service.uninstall({ sourceId: "team", kind: "plugin", name: "alpha" });
    await vi.waitFor(() => expect(release).toBeTypeOf("function"));
    const shutdown = new AbortController();
    const update = harness.service.applyUpdate(target, automatic, shutdown.signal);
    for (let i = 0; i < 20; i += 1) await new Promise((resolve) => setImmediate(resolve));
    shutdown.abort(new Error("shutdown"));
    await expect(update).rejects.toThrow("shutdown");
    release();
    await uninstall;
    expect(harness.plugins.length).toBe(installs);
  });
});

describe("a required update (§18.7.2)", () => {
  beforeAll(() => {
    ownership = "required";
  });
  afterAll(() => {
    ownership = "user";
  });

  describe("a required folder read and update on disk", () => {
    beforeAll(() => { sourceStorage = "disk"; });
    afterAll(() => { sourceStorage = "volume"; });
    it("is reviewed by the policy, skips checkpoint two, and leaves a new hook waiting as approval-pending", async () => {
      await edit({ ...pluginFiles({ hook: true }) });
      harness.onInstalled.current = (name) => {
        harness.approvals.set(name, [{ field: "hook:audit", approvalDigest: "a".repeat(64), approved: false, recordDigest: null }]);
      };
      // Required policy entries authorize updates even with user switches off.
      await expect(harness.service.applyUpdate(target, decideWith({ autoUpdate: false }))).resolves.toEqual({ state: "approval-pending" });
      expect(harness.installed.get("alpha")).toMatchObject({ reviewedAppVersion: getAveAppVersion() });
      await expect(harness.service.appliedState(KEY, "1.0.0")).resolves.toEqual({ state: "approval-pending", pendingApproval: null });
      harness.approvals.set("alpha", [{ field: "hook:audit", approvalDigest: "a".repeat(64), approved: true, recordDigest: "a".repeat(64) }]);
      await expect(harness.service.appliedState(KEY, "1.0.0")).resolves.toEqual({ state: "applied" });
    });
  });

  it("once the policy no longer requires it, a queued update that asks for more is held for review, not applied", async () => {
    await edit(pluginFiles({ capabilities: ["notes:read", "notes:write"] }));
    const [candidate] = await harness.service.updateCandidates(new Set(["team"]));
    expect(candidate?.facts).toMatchObject({ required: true, consent: [expect.objectContaining({ field: "authority.capabilities" })] });
    const before = harness.installed.get("alpha");
    harness.policy.change(policyLoad(requiredPolicy(false)));
    await expect(harness.service.applyUpdate(target, automatic)).resolves.toEqual({ state: "superseded" });
    expect(harness.policy.load).toMatchObject({ ok: true, policy: { requiredInstalls: [] } });
    expect(harness.installed.get("alpha")).toBe(before);
  });
});

describe("an install in a requirement's way whose package sheet cannot load (§10.2)", () => {
  const requireOfficial = () => harness.policy.change(policyLoad({ requiredInstalls: [{ source: "ave", kind: "plugin", name: "alpha" }] }));
  const unmet = async () => (await harness.service.autoUpdateContext()).unmetRequired;

  it("names an install whose source still lists it for its sheet, and one whose source stopped listing it for a direct uninstall", async () => {
    requireOfficial();
    expect(await unmet()).toEqual([
      expect.objectContaining({ key: { sourceId: "ave", kind: "plugin", name: "alpha" }, reason: "source-unreachable", installedFrom: { sourceId: "team", label: "Team tools", removal: "sheet" } }),
    ]);
    await expect(harness.service.detail(KEY)).resolves.toMatchObject({ entry: { key: KEY } });
    await edit({ "marketplace.json": `${JSON.stringify({ schemaVersion: 2, name: "team", displayName: "Team tools", packages: [] })}\n` });
    expect((await unmet())[0]!.installedFrom).toEqual({ sourceId: "team", label: "Team tools", removal: "confirm" });
    await expect(harness.service.detail(KEY)).rejects.toMatchObject({ code: "PACKAGE_INCOMPATIBLE" });
    await expect(harness.service.uninstall(KEY)).resolves.toEqual({ key: KEY, keptDataDir: null });
    expect(harness.installed.has("alpha")).toBe(false);
    expect((await unmet())[0]!.installedFrom).toBeNull();
  });

  it("refuses a removal whose install changed since the row named it, and removes nothing else", async () => {
    requireOfficial();
    const shown = (await unmet())[0]!.installedFrom!;
    expect(shown).toMatchObject({ sourceId: "team" });
    const item = harness.installed.get("alpha")!;
    harness.installed.set("alpha", { ...item, sourceId: "other-tools" });
    await expect(harness.service.uninstall({ sourceId: shown.sourceId, kind: "plugin", name: "alpha" })).rejects.toMatchObject({
      code: "PACKAGE_ID_CONFLICT",
      message: "plugin alpha is not installed from team",
    });
    expect(harness.installed.get("alpha")).toEqual({ ...item, sourceId: "other-tools" });
    harness.installed.delete("alpha");
    await expect(harness.service.uninstall({ sourceId: shown.sourceId, kind: "plugin", name: "alpha" })).rejects.toMatchObject({ code: "PACKAGE_ID_CONFLICT" });
  });

  it("names an install whose source was removed by the id its receipt holds, and uninstalls it by that id", async () => {
    expect(await harness.service.removeSource("team")).toEqual({ orphanedPackages: [KEY] });
    requireOfficial();
    expect((await unmet())[0]!.installedFrom).toEqual({ sourceId: "team", label: "team", removal: "confirm" });
    await expect(harness.service.uninstall(KEY)).resolves.toEqual({ key: KEY, keptDataDir: null });
    expect(harness.installed.has("alpha")).toBe(false);
  });
});

describe("a quarantined source (§18.8)", () => {
  it("offers no update, applies none, and leaves its id and its packages out of the switches", async () => {
    await edit({ "plugins/alpha/dist/index.js": "export default { version: 2 };\n" });
    expect(await harness.service.updates()).toHaveLength(1);
    const item = harness.installed.get("alpha")!;
    await harness.service.close();
    const quarantinedId = `glp${"at-"}${"abcd1234".repeat(3)}`;
    const list = join(root, "marketplaces", "sources.json");
    writeFileSync(list, readFileSync(list, "utf8").replace('"team"', JSON.stringify(quarantinedId)));
    const data = join(root, "marketplaces", quarantinedId);
    renameSync(join(root, "marketplaces", "team"), data);
    for (const file of readdirSync(join(data, "snapshots"))) {
      const snapshot = join(data, "snapshots", file);
      writeFileSync(snapshot, readFileSync(snapshot, "utf8").replace('"sourceId":"team"', `"sourceId":${JSON.stringify(quarantinedId)}`));
    }
    harness = await folderService({ root, folders: sourceFolders });
    harness.installed.set("alpha", { ...item, sourceId: quarantinedId });

    const context = await harness.service.autoUpdateContext();
    expect(JSON.stringify(context)).not.toContain(quarantinedId);
    expect(context.installed).toEqual([]);
    expect(await harness.service.updates()).toEqual([]);
    expect(await harness.service.updateCandidates(new Set([quarantinedId]))).toEqual([]);
    const quarantined = { key: { sourceId: quarantinedId, kind: "plugin" as const, name: "alpha" }, from: "1.0.0", to: "1.0.0", switchSource: false };
    await expect(harness.service.applyUpdate(quarantined, automatic)).resolves.toEqual({ state: "superseded" });
    expect(harness.installed.get("alpha")).toEqual({ ...item, sourceId: quarantinedId });
  });
  async function quarantineTeam(): Promise<string> {
    const item = harness.installed.get("alpha")!;
    await harness.service.close();
    const quarantinedId = `glp${"at-"}${"abcd1234".repeat(3)}`;
    const list = join(root, "marketplaces", "sources.json");
    writeFileSync(list, readFileSync(list, "utf8").replace('"team"', JSON.stringify(quarantinedId)));
    renameSync(join(root, "marketplaces", "team"), join(root, "marketplaces", quarantinedId));
    harness = await folderService({ root, folders: sourceFolders, policy: policySource({ requiredInstalls: [{ source: "ave", kind: "plugin", name: "alpha" }] }) });
    harness.installed.set("alpha", { ...item, sourceId: quarantinedId });
    return quarantinedId;
  }

  const published = async () => scrubMarketplaceStrings((await harness.service.autoUpdateContext()).unmetRequired);

  it("names an install bound to it in a requirement's way by the handle its Sources row carries, and uninstalls it by that handle", async () => {
    const quarantinedId = await quarantineTeam();
    const [unmet] = await published();
    const handle = (await harness.service.listSources()).find((source) => source.status.state === "id-holds-credential")!.id;
    expect(handle).toMatch(/^ave-legacy-[0-9a-f]{32}$/u);
    expect(unmet!.installedFrom).toEqual({ sourceId: handle, label: handle, removal: "confirm" });
    expect(JSON.stringify(unmet)).not.toContain(quarantinedId);
    const key = { sourceId: handle, kind: "plugin" as const, name: "alpha" };
    await expect(harness.service.uninstall(key)).resolves.toEqual({ key, keptDataDir: null });
    expect(harness.installed.has("alpha")).toBe(false);
  });

  it("keeps that handle usable once the quarantined source is removed, so the published row still uninstalls the package", async () => {
    const quarantinedId = await quarantineTeam();
    const [before] = await published();
    const handle = before!.installedFrom!.sourceId;
    expect(await harness.service.removeSource(handle)).toEqual({ orphanedPackages: [{ sourceId: handle, kind: "plugin", name: "alpha" }] });
    expect(harness.installed.get("alpha")?.sourceId).toBe(quarantinedId);
    // Derive the removed source view id from the receipt; no registry entry remains.
    const [after] = await published();
    expect(after!.installedFrom).toEqual({ sourceId: handle, label: handle, removal: "confirm" });
    const key = { sourceId: after!.installedFrom!.sourceId, kind: "plugin" as const, name: "alpha" };
    await expect(harness.service.uninstall(key)).resolves.toEqual({ key, keptDataDir: null });
    expect(harness.installed.has("alpha")).toBe(false);
    expect((await published())[0]!.installedFrom).toBeNull();
  });
});

describe("candidate evaluation", () => {
  it("reads installed records and source snapshots once per updateCandidates call without caching across calls", async () => {
    await edit({ "plugins/alpha/dist/index.js": "export default { version: 2 };\n" });
    const pluginList = vi.spyOn(harness.installers.plugin, "list");
    const contentSelected = vi.spyOn(harness.installers.content, "selected");
    const mcpList = vi.spyOn(harness.installers.mcp, "list");
    const readSnapshot = vi.spyOn(harness.syncer, "readSnapshot");

    const first = await harness.service.updateCandidates(new Set(["team"]));
    expect(first).toHaveLength(1);
    expect(pluginList).toHaveBeenCalledTimes(1);
    expect(contentSelected).toHaveBeenCalledTimes(1);
    expect(mcpList).toHaveBeenCalledTimes(1);
    // One snapshot read per source in rows() (official + team), not repeated for offersNow().
    expect(readSnapshot).toHaveBeenCalledTimes(2);

    const second = await harness.service.updateCandidates(new Set(["team"]));
    expect(second).toHaveLength(1);
    expect(pluginList).toHaveBeenCalledTimes(2);
    expect(readSnapshot).toHaveBeenCalledTimes(4);
  });
});
