import { useConfigurationOwner as registerConfigurationOwner } from "../../__tests__/support/configuration-owner.js";
import { withSourceHostResources } from "../../__tests__/support/source-host-resources.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PluginMarketplaceService } from "../marketplace.js";
import { hashReceiptFiles, installReceiptPath, listFilesRecursive, verifyInstallReceiptRaw, writeInstallReceipt } from "../plugin-install-receipt.js";
import { drainPluginInstallLockOperations } from "../install-lifecycle.js";
import { uninstallPluginWithLifecycle } from "../uninstall-lifecycle.js";
import { readPluginRegistry } from "../registry.js";
import { _resetForTest, setIsPackaged } from "../../boot/dev-flags.js";
import { agentPluginsDocument, makeTestPluginPaths, makeTestPluginRuntime, stopTestPluginRuntimes } from "./test-helpers.js";

registerConfigurationOwner();

describe("Legacy local installation", () => {
  withSourceHostResources();
  let testDir: string;
  let pluginsDir: string;
  let registryPath: string;
  let cacheRoot: string;
  let sourceDir: string;

  beforeEach(async () => {
    testDir = mkdtempSync(join(tmpdir(), "ave-install-local-"));
    pluginsDir = join(testDir, "plugins");
    cacheRoot = join(pluginsDir, ".cache");
    registryPath = join(pluginsDir, "registry.json");
    sourceDir = join(testDir, "src-plugin");
    await mkdir(pluginsDir, { recursive: true });
    await writeFile(
      registryPath,
      JSON.stringify({ version: 1, plugins: [] }),
      "utf-8",
    );

    await mkdir(join(sourceDir, "dist"), { recursive: true });
    await writeFile(
      join(sourceDir, "plugin.json"),
      JSON.stringify(
        agentPluginsDocument({
          id: "test-plugin",
          name: "Test Plugin",
          version: "1.2.3",
          description: "fixture",
          entry: "dist/hostPlugin.js",
          tools: [],
        }),
        null,
        2,
      ),
      "utf-8");
    await writeFile(
      join(sourceDir, "dist", "hostPlugin.js"),
      "export default {};\n",
      "utf-8",
    );
  });

  afterEach(async () => {
    await rm(testDir, { recursive: true, force: true });
    _resetForTest();
  });

  function makeService(): PluginMarketplaceService {
    const paths = makeTestPluginPaths({
      rootDir: testDir,
      pluginsRoot: pluginsDir,
      cacheRoot,
    });
    return new PluginMarketplaceService(paths);
  }

  it("reopens and retires a legacy development install in a packaged profile", async () => {
    const pluginId = "test-plugin";
    const pluginRoot = join(pluginsDir, pluginId);
    const manifestPath = `${pluginId}/plugin.json`;
    const installedAt = new Date(0).toISOString();
    await mkdir(join(pluginRoot, "dist"), { recursive: true });
    for (const file of ["plugin.json", "dist/hostPlugin.js"]) {
      await writeFile(join(pluginRoot, file), await readFile(join(sourceDir, file)));
    }
    await writeFile(registryPath, JSON.stringify({
      version: 1, plugins: [{ id: pluginId, manifestPath, installSource: "local-dev", enabled: false, installedAt }],
    }));
    await writeInstallReceipt(cacheRoot, {
      schemaVersion: 3, pluginId, version: "1.2.3", installSource: "local-dev",
      artifactSha256: null, signerKeyId: null, admission: null, installedAt,
      files: await hashReceiptFiles(pluginRoot, ["plugin.json", "dist/hostPlugin.js"]),
    });
    setIsPackaged(true);
    const receiptPath = installReceiptPath(cacheRoot, pluginId);
    expect((await readPluginRegistry(registryPath)).plugins).toEqual([
      expect.objectContaining({ id: pluginId, installSource: "local-dev" }),
    ]);
    await expect(verifyInstallReceiptRaw(await readFile(receiptPath, "utf8"), pluginId, pluginRoot))
      .resolves.toMatchObject({ ok: true, receipt: { installSource: "local-dev" } });
    const runtime = makeTestPluginRuntime({ rootDir: testDir, registryPath, pluginsRoot: pluginsDir }, {
      installReceiptCacheRoot: cacheRoot,
    });
    try {
      await runtime.load();
      expect(runtime.listPluginIds()).not.toContain(pluginId);
      await expect(uninstallPluginWithLifecycle(pluginId, {
        pluginRuntime: runtime,
        pluginMarketplace: makeService(),
        pluginPaths: { cacheRoot },
        settingsService: {
          deletePluginConfig: vi.fn(async () => undefined),
          deletePluginSecrets: vi.fn(async () => 0),
        },
        clearAuthPartitionService: vi.fn(async () => undefined),
        listPluginAuthPartitionsService: () => [],
        forgetPluginAuthPartitionsService: vi.fn(async () => undefined),
        drainPluginInstallLockOperationsService: drainPluginInstallLockOperations,
      })).resolves.toEqual({ pluginId, uninstalled: true });
      expect((await readPluginRegistry(registryPath)).plugins).toEqual([]);
      expect(existsSync(pluginRoot)).toBe(false);
      expect(existsSync(receiptPath)).toBe(false);
    } finally {
      expect(await stopTestPluginRuntimes()).toEqual({ unfinished: [], leftHomes: [] });
    }
  });

  it.each([
    null,
    {},
    { schemaVersion: 2, pluginId: "test-plugin", version: "1", installedAt: "now", files: [null] },
    { schemaVersion: 2, pluginId: "test-plugin", version: "1", installedAt: "now", files: [{ path: 7, sha256: "a".repeat(64) }] },
    { schemaVersion: 2, pluginId: "test-plugin", version: "1", installedAt: "now", files: [{ path: "plugin.json", sha256: 7 }] },
  ])("fails closed for structurally malformed valid receipt JSON %#", async (receipt) => {
    await expect(verifyInstallReceiptRaw(
      JSON.stringify(receipt),
      "test-plugin",
      sourceDir,
    )).resolves.toEqual(expect.objectContaining({ ok: false }));
  });

  it("keeps an existing schema-v2 receipt valid, reading its absent admission as none", async () => {
    const files = await hashReceiptFiles(sourceDir, await listFilesRecursive(sourceDir));
    const result = await verifyInstallReceiptRaw(
      JSON.stringify({
        schemaVersion: 2,
        pluginId: "test-plugin",
        version: "1.2.3",
        installSource: "local-dev",
        artifactSha256: null,
        signerKeyId: null,
        installedAt: new Date(0).toISOString(),
        files,
      }),
      "test-plugin",
      sourceDir,
    );
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");
    expect(result.receipt.schemaVersion).toBe(3);
    expect(result.receipt.admission).toBeNull();
  });
});
