// Every activation path must verify its own process-entry provenance before spawning.
// An admitted fixture fails with process-entry-unconfined, distinguishing admission from the sandbox check.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const reached = vi.hoisted(() => ({ gate: 0, factory: 0 }));
vi.mock("../process-entry.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../process-entry.js")>();
  return {
    ...actual,
    assertProcessEntryAdmitted: (...args: Parameters<typeof actual.assertProcessEntryAdmitted>) => {
      reached.gate += 1;
      actual.assertProcessEntryAdmitted(...args);
    },
  };
});
vi.mock("../isolation/out-of-process-plugin.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../isolation/out-of-process-plugin.js")>();
  return {
    ...actual,
    createOutOfProcessPluginFactory: (...args: Parameters<typeof actual.createOutOfProcessPluginFactory>) => {
      reached.factory += 1;
      return actual.createOutOfProcessPluginFactory(...args);
    },
  };
});

import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  agentPluginsDocument,
  makeTestPluginRuntime,
  makeTestPluginRuntimeFixture,
  makeTestPluginPaths,
  makeTestTreeWritable,
  stopTestPluginRuntimes,
  makeTestManifest,
  writeTestPluginRegistry,
  type TestPluginRuntimeFixture,
} from "./test-helpers.js";
import {
  buildGitInstallReceipt,
  buildInstallReceipt,
  buildLocalCaptureReceipt,
  installReceiptPath,
  listFilesRecursive,
  restoreInstallReceiptRaw,
  writeInstallReceipt,
  type ArtifactRung,
  type GitInstallRecord,
} from "../plugin-install-receipt.js";
import { PLUGIN_RUNTIME_DIR_NAMES } from "../plugin-storage-layout.js";
import { ProcessEntryRequiresPinnedArtifactError, ProcessEntryUnconfinedError } from "../process-entry.js";
import { canonicalJSON } from "../secret-access/canonical-json.js";
import type { PluginRuntime } from "../runtime.js";
import type { PluginManifest } from "../types.js";
import { _resetForTest as resetDevFlags, setIsPackaged } from "../../boot/dev-flags.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { deferred } from "../../__tests__/support/deferred.js";
import { PluginArtifactStore } from "../plugin-artifact-store.js";
import { PluginContributionTrustStore } from "../plugin-contribution-trust.js";
import { MAC_HOLDER_ROUTE, provenMacHolderRoute } from "../../__tests__/support/mac-holder-route.js";
import { ScriptHookManager } from "../../hooks/script-hook-manager.js";
import { PersonaPromptStore } from "../../main/persona-prompt-store.js";
import { SkillStore } from "../../main/skill-store.js";
import { McpGovernance } from "../../mcp/mcp-governance.js";
import { McpManager } from "../../mcp/mcp-manager.js";
import { PluginLoopbackManager } from "../../mcp/plugin-loopback-manager.js";
import { ToolRegistry } from "../../tools/registry.js";
import { PluginBundleLifecycle } from "../plugin-bundle-lifecycle.js";
import { PluginMarketplaceService } from "../marketplace.js";
import { pluginInstaller } from "../../ipc/domains/git-marketplace.js";
import { whileRunning } from "../../marketplace/app/background.js";
import { nodeFolders } from "../../marketplace/__tests__/fixtures/folder-fs.js";
import { folderService } from "../../marketplace/__tests__/fixtures/folder-service.js";
import { INSTALLED_EXTENSION_VERSION, INSTALLED_SOURCE_ID, LINKED_EXTENSION_ENTRY, LINKED_EXTENSION_ID,
  LINKED_EXTENSION_TOOL, writeInstalledExtensionSource, writeLinkedExtension } from "../../../test/e2e/fixtures/linked-extension.js";

withSourceHostResources();

const PLUGIN_ID = "process-kit";

const PROCESS_MANIFEST: PluginManifest = {
  id: PLUGIN_ID,
  name: "Process Kit",
  version: "1.0.0",
  description: "A process entry used to observe the provenance gate.",
  process: { command: "./bin/plugin" },
  requires: { minAppVersion: "0.13.0", hostProtocol: "5" },
  tools: [],
};

type Provenance = ArtifactRung | "direct-release" | "v3" | "local-dev";

function gitRecord(rung: ArtifactRung, sourceOrigin: GitInstallRecord["sourceOrigin"] = "custom"): GitInstallRecord {
  const skipped = (name: ArtifactRung) => ({ rung: name, outcome: "skipped" as const, reason: "NOT_DECLARED" as const });
  const ladder = { release: [], archive: [skipped("release")], tree: [skipped("release"), skipped("archive")] }[rung];
  return {
    sourceId: "acme",
    sourceOrigin,
    snapshotCommit: "a".repeat(40),
    versionCommit: "b".repeat(40),
    packagePath: "plugins/process-kit",
    rung,
    rungs: [...ladder, { rung, outcome: "used" }],
  };
}

async function receiptFor(pluginDir: string, receiptId: string, provenance: Provenance): Promise<string> {
  const files = await listFilesRecursive(pluginDir, PLUGIN_RUNTIME_DIR_NAMES);
  if (provenance === "v3" || provenance === "local-dev") {
    return (await buildInstallReceipt(pluginDir, {
      pluginId: receiptId,
      version: "1.0.0",
      installSource: provenance === "v3" ? "marketplace" : "local-dev",
      artifactSha256: provenance === "v3" ? "a".repeat(64) : null,
      signerKeyId: provenance === "v3" ? "test-v1" : null,
      files,
    })).raw;
  }
  return (await buildGitInstallReceipt(pluginDir, {
    pluginId: receiptId,
    version: "1.0.0",
    artifactSha256: "c".repeat(64),
    git: provenance === "direct-release" ? gitRecord("release", "direct") : gitRecord(provenance),
    files,
  })).raw;
}

async function writeReceipt(cacheRoot: string, pluginDir: string, provenance: Provenance): Promise<void> {
  const raw = await receiptFor(pluginDir, PLUGIN_ID, provenance);
  await writeInstallReceipt(cacheRoot, JSON.parse(raw));
}

async function writeProcessPayload(pluginDir: string): Promise<void> {
  await mkdir(join(pluginDir, "bin"), { recursive: true });
  await writeFile(join(pluginDir, "bin", "plugin"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  await writeFile(join(pluginDir, "plugin.json"), JSON.stringify(agentPluginsDocument(PROCESS_MANIFEST)), "utf8");
}

async function writeEntryPayload(pluginDir: string): Promise<void> {
  await mkdir(pluginDir, { recursive: true });
  await writeFile(join(pluginDir, "entry.mjs"), "export default async () => ({ handlers: {} });\n", "utf8");
  await writeFile(
    join(pluginDir, "plugin.json"),
    JSON.stringify(agentPluginsDocument(makeTestManifest({ id: PLUGIN_ID, entry: "entry.mjs", tools: [] }))),
    "utf8",
  );
}

async function becomeProcessPlugin(pluginDir: string): Promise<void> {
  await rm(join(pluginDir, "entry.mjs"));
  await writeProcessPayload(pluginDir);
}

function cardOf(runtime: PluginRuntime) {
  return runtime.listPluginCards().find((candidate) => candidate.id === PLUGIN_ID);
}

let fixture: TestPluginRuntimeFixture;
let cacheRoot: string;
let pluginDir: string;
let manifestPath: string;

beforeEach(async () => {
  reached.gate = 0;
  reached.factory = 0;
  fixture = await makeTestPluginRuntimeFixture({ prefix: "ave-process-gate-" });
  cacheRoot = join(fixture.rootDir, "cache");
  pluginDir = join(fixture.pluginsRoot, PLUGIN_ID);
  manifestPath = join(pluginDir, "plugin.json");
  await mkdir(pluginDir, { recursive: true });
});

afterEach(async () => {
  const stopped = await stopTestPluginRuntimes();
  vi.unstubAllEnvs();
  resetDevFlags();
  await makeTestTreeWritable(fixture.rootDir);
  await rm(fixture.rootDir, { recursive: true, force: true });
  expect(stopped).toEqual({ unfinished: [], leftHomes: [] });
});

async function registryRuntime(audit: unknown[] = []): Promise<PluginRuntime> {
  await writeTestPluginRegistry(fixture, [{ id: PLUGIN_ID, manifestPath, enabled: true }]);
  return makeTestPluginRuntime(fixture, {
    installReceiptCacheRoot: cacheRoot,
    auditLog: (_level, message, data) => void audit.push({ message, data }),
  });
}

/** Plans without registry IDs provide no verified receipt evidence. */
async function unidentifiedRuntime(): Promise<PluginRuntime> {
  await writeTestPluginRegistry(fixture, []);
  return makeTestPluginRuntime(fixture, { installReceiptCacheRoot: cacheRoot, manifestPaths: [manifestPath] });
}

function attachBundleLifecycle(runtime: PluginRuntime): void {
  const tools = new ToolRegistry();
  const lifecycle = new PluginBundleLifecycle({
    pluginRuntime: runtime,
    receiptCacheRoot: cacheRoot,
    skillStore: new SkillStore({ userDir: join(fixture.rootDir, "skills") }),
    personaPromptStore: new PersonaPromptStore({ userDir: join(fixture.rootDir, "prompts") }),
    hookManager: new ScriptHookManager(),
    mcpManager: new McpManager(new McpGovernance(join(fixture.rootDir, "mcp-policy.json")), tools,
      async () => { throw new Error("Unexpected fixture network request"); }, join(fixture.rootDir, "mcp.json")),
    loopbackManager: new PluginLoopbackManager(runtime, tools, () => {}),
    revokeOperationGeneration: () => {},
    skillOverlay: { clearPluginGeneration: () => {} },
    onContributionsUpdated: () => {},
  });
  runtime.setGenerationAccess(lifecycle);
}

async function startLinkedExtension() {
  setIsPackaged(true);
  await writeTestPluginRegistry(fixture, []);
  const runtime = makeTestPluginRuntime(fixture, { installReceiptCacheRoot: cacheRoot });
  attachBundleLifecycle(runtime);
  const checkout = join(fixture.rootDir, "checkout");
  await writeLinkedExtension(checkout);
  const store = new PluginArtifactStore({ installRoot: fixture.pluginsRoot, cacheRoot });
  const sourceBinding = "a".repeat(64);
  const files = await Promise.all(["plugin.json", LINKED_EXTENSION_ENTRY].map(async (path) => ({
    path,
    data: await readFile(join(checkout, path)),
  })));
  const capture = await store.retainLocalCapture(LINKED_EXTENSION_ID, { sourceBinding, files });
  const trust = new PluginContributionTrustStore("extensionEntry");
  const owner = {
    pluginId: sourceBinding, pluginVersion: capture.receipt.version, generationId: capture.generationId,
    localId: "entry", fingerprint: capture.receipt.artifactSha256,
    localExecution: { sourceId: "fixture-source", receiptScope: { child: "", physicalPath: checkout } },
  };
  trust.approveLocal(owner, capture.receipt.artifactSha256);
  const localCapture = trust.bindLocalExtensionStart(owner, capture, new AbortController().signal, () => {});
  const activated = await runtime.activateLocalArtifact({ localCapture, confirmSwitch: false, assertPublicationAllowed: () => {} });
  await activated.completion;
  return { runtime, sourceBinding };
}

it("installs a folder marketplace extension after stopping a linked build with the same ID", async () => {
  const { runtime, sourceBinding } = await startLinkedExtension();
  expect(await runtime.call(LINKED_EXTENSION_TOOL)).toEqual({ greeting: "v1" });
  await runtime.retireLocalArtifact(LINKED_EXTENSION_ID, sourceBinding, "switch");
  expect(runtime.listPluginIds()).not.toContain(LINKED_EXTENSION_ID);

  const folder = join(fixture.rootDir, "market");
  await writeInstalledExtensionSource(folder);
  const harness = await folderService({ root: fixture.rootDir, folders: nodeFolders() });
  const paths = makeTestPluginPaths({ rootDir: fixture.rootDir, pluginsRoot: fixture.pluginsRoot, cacheRoot });
  const pluginPaths = { ...paths, registryPath: fixture.registryPath };
  const port = pluginInstaller({
    pluginRuntime: runtime,
    pluginPaths,
    pluginMarketplace: new PluginMarketplaceService(pluginPaths),
    settingsService: { deletePluginConfig: vi.fn(), deletePluginSecrets: vi.fn() },
    pluginWindows: { clear: vi.fn() },
    listPluginAuthPartitionsService: vi.fn(),
    forgetPluginAuthPartitionsService: vi.fn(),
  } as never, whileRunning(new AbortController().signal));
  harness.installers.plugin.install = port.install;
  try {
    const preview = await harness.service.previewSource({ input: folder, auth: "none" });
    if (preview.type !== "marketplace") throw new Error("Expected a folder marketplace preview");
    await harness.service.addSource({ previewId: preview.previewId, id: INSTALLED_SOURCE_ID });
    const plan = await harness.service.planInstall({ sourceId: INSTALLED_SOURCE_ID, name: LINKED_EXTENSION_ID, kind: "plugin" });
    await expect(harness.service.executeInstall(plan.planId, [], true)).resolves.toMatchObject({
      version: INSTALLED_EXTENSION_VERSION, action: { action: "install" }, rungs: [{ rung: "folder", outcome: "used" }],
    });
    expect(runtime.resolvePluginInstallId(LINKED_EXTENSION_ID)).toBe(LINKED_EXTENSION_ID);
    expect(await runtime.call(LINKED_EXTENSION_TOOL)).toEqual({ greeting: "installed" });
  } finally {
    await harness.service.close();
  }
});

it("keeps the active linked generation serving after a wildcard config refresh", async () => {
  const { runtime } = await startLinkedExtension();
  const active = runtime.getRuntimeGenerationProjection(LINKED_EXTENSION_ID);
  expect(active?.localCapture).toBeDefined();
  runtime.setWildcardConfigOverride({ hostApiVendor: "fixture-vendor" });
  await expect(runtime.restartPlugin(LINKED_EXTENSION_ID, { wildcardConfigOnly: true })).resolves.toBeUndefined();
  expect(runtime.getRuntimeGenerationProjection(LINKED_EXTENSION_ID)?.activationId).toBe(active?.activationId);
  expect(await runtime.call(LINKED_EXTENSION_TOOL)).toEqual({ greeting: "v1" });
  await expect(runtime.restartPlugin(LINKED_EXTENSION_ID)).rejects.toThrow("Reload local content");
});

it.each(["switch", "withdraw"] as const)("retires a consented local entry with %s", async (mode) => {
  setIsPackaged(true);
  const tool = { name: "read_build", inputSchema: { type: "object" as const, properties: {} } };
  const raw = JSON.stringify(agentPluginsDocument(makeTestManifest({ id: PLUGIN_ID, entry: "entry.mjs", tools: [tool] })));
  const entry = (text: string) => `export default () => ({handlers:{read_build:()=>${JSON.stringify(text)}}});`;
  await writeFile(manifestPath, raw);
  await writeFile(join(pluginDir, "entry.mjs"), entry("installed"));
  await writeReceipt(cacheRoot, pluginDir, "v3");
  const savedReceipt = await readFile(installReceiptPath(cacheRoot, PLUGIN_ID), "utf8");
  const runtime = await registryRuntime();
  attachBundleLifecycle(runtime);
  await runtime.load();
  await runtime.startAll();
  expect(await runtime.call("read_build")).toBe("installed");

  const store = new PluginArtifactStore({ installRoot: fixture.pluginsRoot, cacheRoot });
  const sourceBinding = "a".repeat(64);
  const retain = () => store.retainLocalCapture(PLUGIN_ID, { sourceBinding, files: [
    { path: "plugin.json", data: Buffer.from(raw) },
    { path: "entry.mjs", data: Buffer.from(entry("local")) },
  ] });
  const trust = new PluginContributionTrustStore("extensionEntry");
  const controller = new AbortController();
  const bind = (capture: Awaited<ReturnType<typeof retain>>) => {
    const owner = {
      pluginId: sourceBinding, pluginVersion: capture.receipt.version, generationId: capture.generationId,
      localId: "entry", fingerprint: capture.receipt.artifactSha256,
      localExecution: { sourceId: "fixture-source", receiptScope: { child: "", physicalPath: fixture.rootDir } },
    };
    trust.approveLocal(owner, capture.receipt.artifactSha256);
    return trust.bindLocalExtensionStart(owner, capture, controller.signal, () => {});
  };
  const failedCapture = await retain();
  const refused = bind(failedCapture);
  const installed = { id: PLUGIN_ID, manifestPath, enabled: true };
  const recovering = { ...installed, pendingCleanup: [{ kind: "obsolete-artifact" as const, path: join(pluginDir, "obsolete") }] };
  await writeTestPluginRegistry(fixture, [recovering]);
  await expect(runtime.activateLocalArtifact({ localCapture: refused, confirmSwitch: true, assertPublicationAllowed: () => {} }))
    .rejects.toThrow("Extension install recovery");
  expect(await runtime.call("read_build")).toBe("installed");
  await refused.capture.verify();
  await writeTestPluginRegistry(fixture, [installed]);
  await expect(runtime.activateLocalArtifact({ localCapture: refused, confirmSwitch: false, assertPublicationAllowed: () => {} }))
    .rejects.toThrow("explicit switch");
  await expect(runtime.activateLocalArtifact({ localCapture: refused, confirmSwitch: true,
    assertPublicationAllowed: () => { throw new Error("Publication lost authority"); } }))
    .rejects.toThrow("Publication lost authority");
  expect(await runtime.call("read_build")).toBe("installed");
  const localCapture = bind(await retain());
  const activated = await runtime.activateLocalArtifact({ localCapture, confirmSwitch: true, assertPublicationAllowed: () => {} });
  await activated.completion;
  expect(await runtime.call("read_build")).toBe("local");
  expect(runtime.getRuntimeGenerationProjection(PLUGIN_ID)?.localCapture).toBe(localCapture);
  expect(await readFile(installReceiptPath(cacheRoot, PLUGIN_ID), "utf8")).toBe(savedReceipt);
  expect(await readFile(join(pluginDir, "entry.mjs"), "utf8")).toBe(entry("installed"));
  if (mode === "withdraw") {
    const heldDisabled = { ...recovering, enabled: false };
    await writeTestPluginRegistry(fixture, [heldDisabled]);
    await runtime.retireLocalArtifact(PLUGIN_ID, sourceBinding, "withdraw");
    expect(runtime.listPluginIds()).not.toContain(PLUGIN_ID);
    expect(runtime.isPluginEnabled(PLUGIN_ID)).toBe(false);
    expect(JSON.parse(await readFile(fixture.registryPath, "utf8")).plugins).toEqual([heldDisabled]);
    await writeTestPluginRegistry(fixture, [{ ...installed, enabled: false }]);
    await runtime.setPluginEnabled(PLUGIN_ID, true);
    expect(JSON.parse(await readFile(fixture.registryPath, "utf8")).plugins).toEqual([
      expect.objectContaining({ id: PLUGIN_ID, enabled: true }),
    ]);
    expect(await runtime.call("read_build")).toBe("installed");
    return;
  }
  await writeTestPluginRegistry(fixture, [recovering]);
  await expect(runtime.retireLocalArtifact(PLUGIN_ID, sourceBinding, "switch")).rejects.toThrow("unavailable for restoration");
  expect(await runtime.call("read_build")).toBe("local");
  await writeTestPluginRegistry(fixture, [installed]);
  // The installed receipt must verify before the serving local generation is displaced.
  await writeFile(join(pluginDir, "entry.mjs"), entry("damaged"));
  await expect(runtime.retireLocalArtifact(PLUGIN_ID, sourceBinding, "switch")).rejects.toThrow(/receipt|digest|hash/i);
  expect(runtime.getRuntimeGenerationProjection(PLUGIN_ID)?.localCapture).toBe(localCapture);
  expect(await runtime.call("read_build")).toBe("local");
  await writeFile(join(pluginDir, "entry.mjs"), entry("installed"));
  await writeTestPluginRegistry(fixture, []);
  await expect(runtime.retireLocalArtifact(PLUGIN_ID, sourceBinding, "switch")).rejects.toThrow("unavailable for restoration");
  expect(await runtime.call("read_build")).toBe("local");
  await writeTestPluginRegistry(fixture, [{ id: PLUGIN_ID, manifestPath, enabled: true }]);

  const admitted = deferred<void>();
  const drain = deferred<void>();
  const work = runtime.withPluginInstanceLease(PLUGIN_ID, () => {
    admitted.resolve();
    return drain.promise;
  });
  await admitted.promise;
  const published = deferred<void>();
  const preparing = runtime.prepareRuntimeGeneration.bind(runtime);
  vi.spyOn(runtime, "prepareRuntimeGeneration").mockImplementationOnce((...args) => {
    const prepared = preparing(...args);
    return { ...prepared, publish: () => { prepared.publish(); published.resolve(); } };
  });
  const restored = runtime.retireLocalArtifact(PLUGIN_ID, sourceBinding, "switch");
  try {
    await Promise.race([published.promise, restored.then(() => { throw new Error("Switch settled before its admitted work drained"); })]);
    expect(runtime.getRuntimeGenerationProjection(PLUGIN_ID)?.localCapture).toBeUndefined();
    expect(controller.signal.aborted).toBe(false);
    await localCapture.capture.verify();
  } finally {
    drain.resolve();
    await work;
    await restored;
  }
  await expect(localCapture.capture.verify()).rejects.toThrow();
  expect(await runtime.call("read_build")).toBe("installed");
  expect(await readFile(installReceiptPath(cacheRoot, PLUGIN_ID), "utf8")).toBe(savedReceipt);
});

it.skipIf(!MAC_HOLDER_ROUTE)("starts a consented native capture through the contained holder", async () => {
  const holder = provenMacHolderRoute();
  setIsPackaged(true);
  const store = new PluginArtifactStore({ installRoot: fixture.pluginsRoot, cacheRoot });
  const processSource = join(fixture.rootDir, "process-probe.c");
  const processProgram = join(fixture.rootDir, "process-probe");
  const sourceBinding = "b".repeat(64);
  let capture: Awaited<ReturnType<typeof store.retainLocalCapture>> | undefined;
  try {
    await writeFile(processSource, String.raw`
      #include <stdio.h>
      #include <stdlib.h>
      #include <string.h>
      int main(void) {
        char *line = NULL;
        size_t capacity = 0;
        while (getline(&line, &capacity, stdin) > 0) {
          char *id = strstr(line, "\"id\":\"");
          if (!id) continue;
          id += 6;
          char *end = strchr(id, '"');
          if (!end) return 1;
          printf("{\"jsonrpc\":\"2.0\",\"id\":\"%.*s\",\"result\":", (int)(end - id), id);
          if (strstr(line, "/instance/construct")) {
            printf("{\"implementedToolNames\":[\"read_build\"],\"lifecycleHooks\":[],");
            printf("\"pluginProtocol\":{\"requires\":[]},\"servesUiResources\":false}");
          } else {
            printf("{\"_meta\":{\"ai.agent-connector.ave/rawResult\":{\"launched\":true,\"data\":\"%s\"}}}", getenv("PLUGIN_DATA"));
          }
          puts("}");
          fflush(stdout);
        }
        free(line);
        return 0;
      }`);
    execFileSync("cc", [processSource, "-o", processProgram], { stdio: "pipe" });
    const manifest: PluginManifest = {
      ...PROCESS_MANIFEST, process: { command: "./process-probe" },
      tools: [{ name: "read_build", inputSchema: { type: "object", properties: {} } }],
    };
    capture = await store.retainLocalCapture(PLUGIN_ID, { sourceBinding, files: [
      { path: "plugin.json", data: Buffer.from(JSON.stringify(agentPluginsDocument(manifest))) },
      { path: "process-probe", data: await readFile(processProgram) },
    ] });
    const runtime = await makeTestPluginRuntime(fixture, { installReceiptCacheRoot: cacheRoot });
    const trust = new PluginContributionTrustStore("extensionEntry");
    const owner = {
      pluginId: sourceBinding, pluginVersion: capture.receipt.version, generationId: capture.generationId,
      localId: "entry", fingerprint: capture.receipt.artifactSha256,
      localExecution: { sourceId: "native-fixture", receiptScope: { child: "", physicalPath: fixture.rootDir } },
    };
    const revoked = new AbortController();
    trust.approveLocal(owner, capture.receipt.artifactSha256);
    const localCapture = trust.bindLocalExtensionStart(owner, capture, revoked.signal, () => {});
    const activated = await runtime.activateLocalArtifact({ localCapture, confirmSwitch: true, assertPublicationAllowed: () => {} });
    await activated.completion;
    expect(await runtime.call("read_build")).toMatchObject({ launched: true, data: expect.stringContaining(sourceBinding) });
    expect(runtime.getRuntimeGenerationProjection(PLUGIN_ID)?.confinement).toBe("macos-seatbelt");
    revoked.abort();
    await runtime.retireLocalArtifact(PLUGIN_ID, sourceBinding);
  } finally {
    await holder.release();
    await capture?.release();
  }
});

const REFUSED: ReadonlyArray<[string, Provenance, boolean]> = [
  ["a tree-rung git receipt", "tree", false],
  ["a pinned release from a direct source", "direct-release", false],
  ["a v3 marketplace receipt", "v3", false],
  ["a local-dev receipt under dev unlock", "local-dev", true],
];

/** Local-dev receipt verification requires an unpackaged build with AVE_DEV=1. */
function arrange(devUnlocked: boolean): void {
  if (!devUnlocked) return;
  setIsPackaged(false);
  vi.stubEnv("AVE_DEV", "1");
}

describe("boot", () => {
  it("rejects a local capture copied into an otherwise valid registry install", async () => {
    await writeProcessPayload(pluginDir);
    const files = await listFilesRecursive(pluginDir, PLUGIN_RUNTIME_DIR_NAMES);
    const { raw } = await buildLocalCaptureReceipt(pluginDir, {
      pluginId: PLUGIN_ID,
      version: PROCESS_MANIFEST.version,
      sourceBinding: "a".repeat(64),
      verifiedPayload: new Map(await Promise.all(files.map(async (path) => [path, await readFile(join(pluginDir, path))] as const))),
    });
    await restoreInstallReceiptRaw(cacheRoot, PLUGIN_ID, raw);
    const runtime = await registryRuntime();
    await runtime.startAll();
    expect(reached.factory).toBe(0);
    expect(reached.gate).toBe(0);
    expect(cardOf(runtime)).toMatchObject({ loadStatus: "failed" });
  });

  it.each(["release", "archive"] as const)("admits a %s-rung git install, which then reaches the factory", async (rung) => {
    await writeProcessPayload(pluginDir);
    await writeReceipt(cacheRoot, pluginDir, rung);
    const audit: unknown[] = [];
    const runtime = await registryRuntime(audit);
    await runtime.startAll();
    expect(reached.factory).toBe(1);
    expect(audit).toContainEqual({
      message: "plugin_integrity_verified",
      data: expect.objectContaining({ pluginId: PLUGIN_ID, installSource: "git", rung }),
    });
    expect(cardOf(runtime)).toMatchObject({ loadStatus: "failed", installFailureKind: "process-entry-unconfined" });
  });

  it.each(REFUSED)("refuses %s at the gate", async (_name, provenance, devUnlocked) => {
    arrange(devUnlocked);
    await writeProcessPayload(pluginDir);
    await writeReceipt(cacheRoot, pluginDir, provenance);
    const runtime = await registryRuntime();
    await runtime.startAll();
    expect(reached.gate).toBe(1);
    expect(reached.factory).toBe(0);
    expect(cardOf(runtime)).toMatchObject({
      loadStatus: "failed",
      installFailureKind: "process-entry-requires-pinned-artifact",
    });
  });

  it("refuses a valid receipt this path did not verify", async () => {
    await writeProcessPayload(pluginDir);
    await writeReceipt(cacheRoot, pluginDir, "release");
    const runtime = await unidentifiedRuntime();
    await runtime.startAll();
    expect(reached.factory).toBe(0);
    expect(cardOf(runtime)).toMatchObject({ installFailureKind: "process-entry-requires-pinned-artifact" });
  });
});

describe("post-boot add", () => {
  it("admits a release-rung git install, which then reaches the factory", async () => {
    await writeProcessPayload(pluginDir);
    await writeReceipt(cacheRoot, pluginDir, "release");
    const runtime = await registryRuntime();
    await expect(runtime.addPlugin(PLUGIN_ID)).rejects.toThrow(/OS sandbox that confines processes/);
    expect(reached.factory).toBe(1);
    expect(cardOf(runtime)).toMatchObject({ installFailureKind: "process-entry-unconfined" });
  });

  it.each(REFUSED)("refuses %s at the gate", async (_name, provenance, devUnlocked) => {
    arrange(devUnlocked);
    await writeProcessPayload(pluginDir);
    await writeReceipt(cacheRoot, pluginDir, provenance);
    const runtime = await registryRuntime();
    await expect(runtime.addPlugin(PLUGIN_ID)).rejects.toThrow(/pinned by a release or archive artifact/);
    expect(reached.gate).toBe(1);
    expect(reached.factory).toBe(0);
    expect(cardOf(runtime)).toMatchObject({ installFailureKind: "process-entry-requires-pinned-artifact" });
  });

  it("refuses a valid receipt this path did not verify", async () => {
    await writeProcessPayload(pluginDir);
    await writeReceipt(cacheRoot, pluginDir, "release");
    const runtime = await unidentifiedRuntime();
    await expect(runtime.addPlugin(PLUGIN_ID)).rejects.toThrow(/pinned by a release or archive artifact/);
    expect(reached.factory).toBe(0);
  });
});

describe("prepared activation", () => {
  const INSTALL_ID = "catalog-process-kit";

  async function prepared(provenance: Provenance) {
    const staging = join(fixture.rootDir, "staging");
    await writeProcessPayload(staging);
    return {
      installId: INSTALL_ID,
      pluginRoot: staging,
      manifest: PROCESS_MANIFEST,
      receiptRaw: await receiptFor(staging, INSTALL_ID, provenance),
      registryEntry: {
        installSource: "user" as const,
        manifestSha256: createHash("sha256").update(canonicalJSON(agentPluginsDocument(PROCESS_MANIFEST))).digest("hex"),
      },
      durableCommit: async () => "committed",
    };
  }

  it("verifies the staged receipt itself and admits a release-rung artifact, which then reaches the factory", async () => {
    const runtime = makeTestPluginRuntime(fixture, { installReceiptCacheRoot: cacheRoot });
    await expect(runtime.activatePreparedArtifact(await prepared("release"))).rejects.toBeInstanceOf(
      ProcessEntryUnconfinedError,
    );
    expect(reached.factory).toBe(1);
  });

  it.each(REFUSED)("refuses %s at the gate", async (_name, provenance, devUnlocked) => {
    arrange(devUnlocked);
    const runtime = makeTestPluginRuntime(fixture, { installReceiptCacheRoot: cacheRoot });
    await expect(runtime.activatePreparedArtifact(await prepared(provenance))).rejects.toBeInstanceOf(
      ProcessEntryRequiresPinnedArtifactError,
    );
    expect(reached.gate).toBe(1);
    expect(reached.factory).toBe(0);
  });
});

describe("restart", () => {
  async function runningThenProcess(
    makeRuntime: () => Promise<PluginRuntime>,
    provenance: Provenance,
  ): Promise<PluginRuntime> {
    await writeEntryPayload(pluginDir);
    await writeReceipt(cacheRoot, pluginDir, "release");
    const runtime = await makeRuntime();
    await runtime.startAll();
    expect(runtime.listPluginIds()).toContain(PLUGIN_ID);
    await becomeProcessPlugin(pluginDir);
    await writeReceipt(cacheRoot, pluginDir, provenance);
    reached.gate = 0;
    reached.factory = 0;
    return runtime;
  }

  it("admits a release-rung git install, which then reaches the factory", async () => {
    const runtime = await runningThenProcess(registryRuntime, "release");
    await expect(runtime.restartPlugin(PLUGIN_ID, { throwOnFailure: true })).rejects.toBeInstanceOf(
      ProcessEntryUnconfinedError,
    );
    expect(reached.factory).toBe(1);
  });

  it.each(REFUSED)("refuses %s at the gate", async (_name, provenance, devUnlocked) => {
    arrange(devUnlocked);
    const runtime = await runningThenProcess(registryRuntime, provenance);
    await expect(runtime.restartPlugin(PLUGIN_ID, { throwOnFailure: true })).rejects.toBeInstanceOf(
      ProcessEntryRequiresPinnedArtifactError,
    );
    expect(reached.gate).toBe(1);
    expect(reached.factory).toBe(0);
  });

  it("refuses a valid receipt this path did not verify", async () => {
    const runtime = await runningThenProcess(unidentifiedRuntime, "release");
    await expect(runtime.restartPlugin(PLUGIN_ID, { throwOnFailure: true })).rejects.toBeInstanceOf(
      ProcessEntryRequiresPinnedArtifactError,
    );
    expect(reached.factory).toBe(0);
  });
});

/** Receipt integrity precedes provenance, routing and confinement; missing receipts must fail before the gate. */
describe("precedence: no receipt is a receipt refusal, never the gate's", () => {
  /** Restore the production materializer so this case actually reads the receipt. */
  function withRealMaterialisation(runtime: PluginRuntime): PluginRuntime {
    delete (runtime as unknown as Record<string, unknown>).materializeImmutableRuntimeRoot;
    delete (runtime as unknown as Record<string, unknown>).removeUnpublishedRuntimeRoot;
    return runtime;
  }

  it("boot with a registry id refuses on the receipt before reading the manifest", async () => {
    await writeProcessPayload(pluginDir);
    const runtime = await registryRuntime();
    const readManifest = vi.spyOn(runtime as unknown as { readManifest: (path: string) => Promise<unknown> }, "readManifest");
    await runtime.startAll();
    expect(readManifest).not.toHaveBeenCalled();
    const card = runtime.listPluginCards().find((candidate) => candidate.id === PLUGIN_ID);
    expect(card?.installFailureMessage).toMatch(/install receipt missing or unreadable/);
    expect(reached.gate).toBe(0);
    expect(reached.factory).toBe(0);
  });

  it("add with a registry id refuses on the receipt", async () => {
    await writeProcessPayload(pluginDir);
    const runtime = await registryRuntime();
    await expect(runtime.addPlugin(PLUGIN_ID)).rejects.toThrow();
    expect(cardOf(runtime)?.installFailureMessage).toMatch(/install receipt missing or unreadable/);
    expect(reached.gate).toBe(0);
    expect(reached.factory).toBe(0);
  });

  it("restart with a receipt id refuses on the receipt", async () => {
    await writeEntryPayload(pluginDir);
    await writeReceipt(cacheRoot, pluginDir, "release");
    const runtime = await registryRuntime();
    await runtime.startAll();
    await becomeProcessPlugin(pluginDir);
    await rm(installReceiptPath(cacheRoot, PLUGIN_ID));
    // Boot already called the child factory; restart must not call it again.
    reached.gate = 0;
    reached.factory = 0;
    await expect(runtime.restartPlugin(PLUGIN_ID, { throwOnFailure: true })).resolves.toBe("failed");
    expect(reached.gate).toBe(0);
    expect(reached.factory).toBe(0);
  });

  it("boot without an id fails materialising the generation from the missing receipt", async () => {
    await writeProcessPayload(pluginDir);
    const runtime = withRealMaterialisation(await unidentifiedRuntime());
    await runtime.startAll();
    expect(cardOf(runtime)?.installFailureMessage).toMatch(/ENOENT/);
    expect(reached.gate).toBe(0);
    expect(reached.factory).toBe(0);
  });

  it("add without an id fails materialising the generation from the missing receipt", async () => {
    await writeProcessPayload(pluginDir);
    const runtime = withRealMaterialisation(await unidentifiedRuntime());
    await expect(runtime.addPlugin(PLUGIN_ID)).rejects.toThrow(/ENOENT/);
    expect(reached.gate).toBe(0);
    expect(reached.factory).toBe(0);
  });

  it("restart without an id fails materialising the generation from the missing receipt", async () => {
    await writeEntryPayload(pluginDir);
    await writeReceipt(cacheRoot, pluginDir, "release");
    const runtime = withRealMaterialisation(await unidentifiedRuntime());
    await runtime.startAll();
    expect(runtime.listPluginIds()).toContain(PLUGIN_ID);
    await becomeProcessPlugin(pluginDir);
    await rm(installReceiptPath(cacheRoot, PLUGIN_ID));
    // Boot already called the child factory; restart must not call it again.
    reached.gate = 0;
    reached.factory = 0;
    await expect(runtime.restartPlugin(PLUGIN_ID, { throwOnFailure: true })).rejects.toThrow(/ENOENT/);
    expect(reached.gate).toBe(0);
    expect(reached.factory).toBe(0);
  });
});
