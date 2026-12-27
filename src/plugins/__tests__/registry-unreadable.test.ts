import { mkdtempSync } from "node:fs";
import { mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as homeTrust from "../../shared/ave-home-trust.js";
import { preparePluginRegistryForBoot } from "../plugin-boot-recovery.js";
import { resolvePluginPaths } from "../plugin-paths.js";
import { isDamagedAveHomeInput, migratePluginRegistry, readPluginRegistrySnapshot, readPluginRegistryState, updatePluginRegistry, vouchedInstalledPluginIds } from "../registry.js";
import { makeTestPluginRuntime, servedAgentPluginsDocument, stopTestPluginRuntimes } from "./test-helpers.js";

describe("a record of installed extensions that cannot be read", () => {
  let root: string;
  let pluginsRoot: string;
  let registryPath: string;
  const row = () => ({ id: "kept", manifestPath: join(pluginsRoot, "kept", "plugin.json"), enabled: true });

  beforeEach(async () => {
    root = mkdtempSync(join(tmpdir(), "ave-registry-unreadable-"));
    pluginsRoot = join(root, "plugins");
    registryPath = join(pluginsRoot, "registry.json");
    await mkdir(join(pluginsRoot, "kept"), { recursive: true });
    await writeFile(join(pluginsRoot, "kept", "plugin.mjs"), "export default async () => ({ handlers: {} });\n");
    await writeFile(join(pluginsRoot, "kept", "plugin.json"), JSON.stringify(servedAgentPluginsDocument({
      id: "kept", name: "Kept", version: "1.0.0", entry: "plugin.mjs", description: "fixture", tools: [],
    })));
  });

  afterEach(async () => {
    await stopTestPluginRuntimes();
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    ["cut off", () => JSON.stringify({ version: 1, plugins: [row()] }).slice(0, -5)],
    ["empty", () => ""],
    ["not a record", () => "[]"],
    ["a record with a damaged row", () => JSON.stringify({ version: 1, plugins: [row(), { id: 7 }] })],
  ])("is reported and keeps its bytes through a start and every change (%s)", async (_what, text) => {
    await writeFile(registryPath, text());
    const before = await readFile(registryPath);
    const written = await stat(registryPath).then(({ ino, mtimeMs }) => ({ ino, mtimeMs }));
    expect(await readPluginRegistryState(registryPath)).toBe("unreadable");
    expect(isDamagedAveHomeInput("plugins/registry.json", before)).toBe(true);

    await expect(preparePluginRegistryForBoot(resolvePluginPaths({ pluginsRoot }))).rejects.toThrow();
    await expect(migratePluginRegistry(registryPath)).rejects.toThrow();
    await expect(updatePluginRegistry(registryPath, (registry) => { registry.plugins.push(row()); })).rejects.toThrow();
    await expect(vouchedInstalledPluginIds(registryPath)).rejects.toThrow();
    const runtime = makeTestPluginRuntime({ rootDir: root, registryPath, pluginsRoot });
    // The app opens without extensions; only a restart reads the record again.
    await runtime.startAll();
    expect(runtime.listPluginIds()).toEqual([]);

    expect(await readFile(registryPath)).toEqual(before);
    expect(await readdir(join(pluginsRoot, "kept"))).toEqual(["plugin.json", "plugin.mjs"]);
    const { ino, mtimeMs } = await stat(registryPath);
    expect({ ino, mtimeMs }).toEqual(written);
  });

  it("uses a single verified read for initial discovery and checks again on a later status request", async () => {
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [] }));
    const runtime = makeTestPluginRuntime({ rootDir: root, registryPath, pluginsRoot });
    const read = vi.spyOn(homeTrust, "readAveHomeInput");
    try {
      await runtime.load();
      expect(read.mock.calls.filter(([path]) => path === registryPath)).toHaveLength(1);
      await writeFile(registryPath, "{");
      expect(await readPluginRegistryState(registryPath)).toBe("unreadable");
    } finally {
      read.mockRestore();
    }
  });

  it("checks pending registry bytes for damage without admitting any of their entries", async () => {
    const bytes = Buffer.from(JSON.stringify({ version: 1, plugins: [row()] }));
    await writeFile(registryPath, bytes);
    const read = vi.spyOn(homeTrust, "readAveHomeInput").mockResolvedValue({ status: "untrusted", bytes, reason: "home-refused" });
    try {
      expect(await readPluginRegistrySnapshot(registryPath)).toMatchObject({ pendingReview: true, plugins: [] });
      expect(await readPluginRegistryState(registryPath)).toBe("pending-review");
      await writeFile(registryPath, "{");
      expect(await readPluginRegistrySnapshot(registryPath)).toBeUndefined();
    } finally {
      read.mockRestore();
    }
  });

  it("is told apart from an empty record and from a first start without one", async () => {
    expect(await readPluginRegistryState(registryPath)).toBe("readable");
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [] }));
    expect(await readPluginRegistryState(registryPath)).toBe("readable");
  });

  it("keeps running extensions when the record is damaged after they started", async () => {
    await writeFile(registryPath, JSON.stringify({ version: 1, plugins: [row()] }));
    const runtime = makeTestPluginRuntime({ rootDir: root, registryPath, pluginsRoot });
    await runtime.startAll();
    expect(runtime.listPluginIds()).toEqual(["kept"]);
    await writeFile(registryPath, "{");
    await expect(runtime.restartAll()).rejects.toThrow();
    expect(runtime.listPluginIds()).toEqual(["kept"]);
  });
});
