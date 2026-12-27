/** An extension the person switched off stays off through an update and a restart. */
import AdmZip from "adm-zip";
import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetForTest, setIsPackaged } from "../../../boot/dev-flags.js";
import type { PluginAuthority } from "../../../marketplace/catalog/types.js";
import type { PluginInstallPlan, StagedPluginArtifact } from "../../../marketplace/resolve/plugin-ladder.js";
import { agentPluginsDocument, makeTestPluginPaths, makeTestPluginRuntime, makeTestTreeWritable, stopTestPluginRuntimes } from "../../__tests__/test-helpers.js";
import { setPluginDependencyStoreForTest } from "../../dependencies/host.js";
import { PluginDependencyStore } from "../../dependencies/store.js";
import { HOST_PROTOCOL_VERSION } from "../../isolation/host-api-wire.js";
import { DEFAULT_MARKETPLACE_ARTIFACT_LIMITS } from "../../marketplace-artifact-limits.js";
import { PluginMarketplaceService } from "../../marketplace.js";
import { readPluginRegistry } from "../../registry.js";
import { createNoopHostApiForTests } from "../sandbox.js";

function planFor(version: string, hostProtocol: string = HOST_PROTOCOL_VERSION): PluginInstallPlan {
  const authority: PluginAuthority = { capabilities: [], requires: { minAppVersion: "0.12.0", hostProtocol } };
  return {
    sourceId: "acme", sourceOrigin: "custom", snapshotCommit: "a".repeat(40), versionCommit: "b".repeat(40),
    packagePath: "plugins/alpha", kind: "plugin", name: "alpha", version, minAppVersion: "0.12.0", hostProtocol,
    authority, artifact: { tree: "plugins/alpha" },
  };
}

function stagedFor(plan: PluginInstallPlan): StagedPluginArtifact {
  const document = agentPluginsDocument({
    id: "alpha", name: "Alpha", version: plan.version, description: "alpha", entry: "entry.mjs",
    tools: [{ name: "alpha_version", description: "Returns the running version", inputSchema: { type: "object", properties: {} }, _meta: { ui: { visibility: ["model", "app"] } } }],
    ...plan.authority,
  });
  const zip = new AdmZip();
  zip.addFile("plugin.json", Buffer.from(JSON.stringify(document)));
  zip.addFile("entry.mjs", Buffer.from(`export default async function createPlugin() {
  return { handlers: { alpha_version: async () => ${JSON.stringify(plan.version)} }, start: async () => {}, stop: async () => {} };
}`));
  const zipBuffer = zip.toBuffer();
  return {
    plan, zipBuffer, artifactSha256: createHash("sha256").update(zipBuffer).digest("hex"),
    rung: "archive", unencrypted: false, notInstalled: [],
    rungs: [{ rung: "release", outcome: "skipped", reason: "NOT_DECLARED" }, { rung: "archive", outcome: "used" }],
    manifestDocument: document,
  };
}

describe("update of a switched-off plugin", () => {
  let testDir: string;
  let registryPath: string;
  let service: PluginMarketplaceService;
  /** Version of every plugin instance the host built, across runtimes. */
  let built: string[];

  beforeEach(async () => {
    setIsPackaged(false);
    vi.stubEnv("AVE_DEV", "1");
    testDir = mkdtempSync(join(tmpdir(), "ave-off-update-"));
    registryPath = join(testDir, "plugins", "registry.json");
    await mkdir(join(testDir, "plugins"), { recursive: true });
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [] }), "utf-8");
    service = new PluginMarketplaceService(makeTestPluginPaths({ rootDir: testDir, cacheRoot: join(testDir, "plugins", ".cache") }));
    setPluginDependencyStoreForTest(new PluginDependencyStore({ runtimeRoot: join(testDir, "runtime"), limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS }));
    built = [];
  });

  afterEach(async () => {
    const stopped = await stopTestPluginRuntimes();
    setPluginDependencyStoreForTest(undefined);
    vi.unstubAllEnvs();
    _resetForTest();
    await makeTestTreeWritable(testDir);
    await rm(testDir, { recursive: true, force: true });
    expect(stopped).toEqual({ unfinished: [], leftHomes: [] });
  });

  async function startedRuntime(onRuntimeUpdated?: (pluginId: string) => void) {
    const runtime = makeTestPluginRuntime(
      { rootDir: testDir, registryPath, pluginsRoot: join(testDir, "plugins") },
      {
        installReceiptCacheRoot: join(testDir, "plugins", ".cache"),
        ...(onRuntimeUpdated ? { onRuntimeUpdated } : {}),
        createHostApi: (...args) => {
          built.push(args[1].version);
          return createNoopHostApiForTests(args[0], args[1], args[2]);
        },
      },
    );
    await runtime.startAll();
    return runtime;
  }

  const install = (runtime: Awaited<ReturnType<typeof startedRuntime>>, plan: PluginInstallPlan, options: { requiredByPolicy?: boolean; afterSwitchedOffCommit?: () => void } = {}) =>
    service.installGitPlugin(plan, {
      ...(options.requiredByPolicy ? { requiredByPolicy: true } : {}),
      stage: async () => stagedFor(plan),
      activatePreparedArtifact: (prepared) => runtime.activatePreparedArtifact<string>({ ...prepared, ...options }),
    });

  const savedEntry = async () => (await readPluginRegistry(registryPath)).plugins.find(({ id }) => id === "alpha");

  async function installedAndSwitchedOff(onRuntimeUpdated?: (pluginId: string) => void) {
    const runtime = await startedRuntime(onRuntimeUpdated);
    await install(runtime, planFor("1.0.0"));
    await expect(runtime.call("alpha_version")).resolves.toBe("1.0.0");
    await runtime.setPluginEnabled("alpha", false);
    built = [];
    return runtime;
  }

  it("installs the new version without starting it, and switching on starts it", async () => {
    const runtime = await installedAndSwitchedOff();

    await install(runtime, planFor("2.0.0"));

    expect(built).toEqual([]);
    expect(runtime.listPluginIds()).toEqual([]);
    expect(await savedEntry()).toMatchObject({ enabled: false, origin: { version: "2.0.0" } });
    expect(runtime.listPluginCards().find(({ id }) => id === "alpha")).toMatchObject({ version: "2.0.0", loadStatus: "disabled" });

    await runtime.setPluginEnabled("alpha", true);
    expect(built).toEqual(["2.0.0"]);
    await expect(runtime.call("alpha_version")).resolves.toBe("2.0.0");
    expect((await savedEntry())?.enabled).toBe(true);
  });

  it("is still off after a restart, and switching on there starts the new version", async () => {
    const before = await installedAndSwitchedOff();
    await install(before, planFor("2.0.0"));
    await before.stopAll();

    const after = await startedRuntime();
    expect(built).toEqual([]);
    expect(after.isPluginEnabled("alpha")).toBe(false);

    await after.setPluginEnabled("alpha", true);
    await expect(after.call("alpha_version")).resolves.toBe("2.0.0");
  });

  it("switches on and starts an extension that policy requires", async () => {
    const runtime = await installedAndSwitchedOff();

    await install(runtime, planFor("2.0.0"), { requiredByPolicy: true });

    expect(built).toEqual(["2.0.0"]);
    expect((await savedEntry())?.enabled).toBe(true);
    expect(runtime.isPluginEnabled("alpha")).toBe(true);
    await expect(runtime.call("alpha_version")).resolves.toBe("2.0.0");
  });

  it.each(["the runtime notice", "the follow-up of the commit"])("keeps the committed version when %s fails", async (step) => {
    let failing = false;
    const fail = () => { if (failing) throw new Error("follow-up failed"); };
    const runtime = await installedAndSwitchedOff(step === "the runtime notice" ? fail : undefined);
    failing = true;

    await expect(install(runtime, planFor("2.0.0"), step === "the runtime notice" ? {} : { afterSwitchedOffCommit: fail }))
      .rejects.toMatchObject({ code: "PLUGIN_GENERATION_PUBLICATION_FAILED_AFTER_COMMIT", publicationCause: { message: "follow-up failed" } });

    failing = false;
    expect(built).toEqual([]);
    expect(await savedEntry()).toMatchObject({ enabled: false, origin: { version: "2.0.0" } });
    await runtime.setPluginEnabled("alpha", true);
    await expect(runtime.call("alpha_version")).resolves.toBe("2.0.0");
  });

  it("keeps the installed version when the new one needs a protocol this Ave does not serve", async () => {
    const runtime = await installedAndSwitchedOff();

    await expect(install(runtime, planFor("2.0.0", "4"))).rejects.toMatchObject({ code: "PACKAGE_INCOMPATIBLE" });

    expect(await savedEntry()).toMatchObject({ enabled: false, origin: { version: "1.0.0" } });
    await runtime.setPluginEnabled("alpha", true);
    await expect(runtime.call("alpha_version")).resolves.toBe("1.0.0");
  });
});
