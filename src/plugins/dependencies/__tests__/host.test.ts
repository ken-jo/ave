import AdmZip from "adm-zip";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_MARKETPLACE_ARTIFACT_LIMITS } from "../../marketplace-artifact-limits.js";
import type { PluginManifestFields } from "../../public-contract.js";
import { currentDependencyPlatform } from "../declaration.js";
import { ensurePluginDependenciesForStart, pluginDependencyStore, sealPluginDependencies, setPluginDependencyStoreForTest } from "../host.js";
import { PluginDependencyStore } from "../store.js";

const platform: string = currentDependencyPlatform() ?? (() => {
  throw new Error(`no dependency platform for ${process.platform}-${process.arch}`);
})();
const archive = (() => {
  const zip = new AdmZip();
  zip.addFile("bin/tool", Buffer.from("#!/bin/sh\necho tool\n"));
  return zip.toBuffer();
})();

function manifest(dependencies: Array<{ id: string; url: string }>): PluginManifestFields & { id: string } {
  return {
    id: "demo",
    requires: { minAppVersion: "0.17.0" },
    runtimeDependencies: dependencies.map(({ id, url }) => ({
      id,
      license: "MIT",
      sourceUrl: "https://example.com/source",
      artifacts: { [platform]: { url, sha256: createHash("sha256").update(archive).digest("hex"), size: archive.length, archive: "zip", executables: { tool: "bin/tool" } } },
    })),
  } as unknown as PluginManifestFields & { id: string };
}

describe("plugin dependency host install", () => {
  let home: string;
  const fetchArchive = vi.fn(async () => archive);

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "ave-plugin-deps-host-"));
    await mkdir(join(home, "runtime"), { mode: 0o700 });
    setPluginDependencyStoreForTest(new PluginDependencyStore({ runtimeRoot: join(home, "runtime"), limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS, allowSymlinks: true }));
    fetchArchive.mockClear();
  });

  afterEach(async () => {
    setPluginDependencyStoreForTest(undefined);
    const unlock = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        await chmod(join(dir, entry.name), entry.isDirectory() ? 0o755 : 0o644).catch(() => undefined);
        if (entry.isDirectory()) await unlock(join(dir, entry.name));
      }
    };
    await unlock(home);
    await rm(home, { recursive: true, force: true });
  });

  const github = [{ id: "tool", url: "https://github.com/o/r/releases/download/v1/tool.zip" }];
  const moved = [{ id: "tool", url: "https://cdn.example.com/tool-v2.zip" }];

  it("first start seals from the installed manifest and commits; a later start fetches nothing", async () => {
    const seal = (m: PluginManifestFields & { id: string }) => sealPluginDependencies(m, { originAuthority: "committed-or-installed", fetchArchive });
    expect((await seal(manifest(github))).sealedNow).toBe(1);
    expect((await seal(manifest(github))).sealedNow).toBe(0);
    expect(fetchArchive).toHaveBeenCalledTimes(1);
  });

  it("holds a changed download host for review unless the user reviewed the plan", async () => {
    const first = await sealPluginDependencies(manifest(github), { originAuthority: "user", fetchArchive });
    await pluginDependencyStore().commit("demo", first.records);
    await expect(ensurePluginDependenciesForStart(manifest(moved))).rejects.toMatchObject({ code: "dependency-origin-review" });
    await expect(sealPluginDependencies(manifest(moved), { originAuthority: "committed", fetchArchive })).rejects.toMatchObject({ code: "dependency-origin-review" });
    expect(fetchArchive).toHaveBeenCalledTimes(1);
    expect((await pluginDependencyStore().readReceipt("demo")).pending).toEqual([]);
    expect((await sealPluginDependencies(manifest(moved), { originAuthority: "user", fetchArchive })).sealedNow).toBe(1);
  });

  it("refuses stale dependency approval before opening the stream", async () => {
    await pluginDependencyStore().commit("demo", (await sealPluginDependencies(manifest(github), { originAuthority: "user", fetchArchive })).records);
    await expect(sealPluginDependencies(manifest(moved), { originAuthority: "user", reviewedDependencies: "0".repeat(64), fetchArchive }))
      .rejects.toMatchObject({ code: "dependency-origin-review" });
    expect(fetchArchive).toHaveBeenCalledOnce();
  });

  it("an unattended update adding a dependency to a plugin that had none waits for review", async () => {
    await expect(sealPluginDependencies(manifest(github), { originAuthority: "committed", fetchArchive })).rejects.toMatchObject({ code: "dependency-origin-review" });
    expect(fetchArchive).not.toHaveBeenCalled();
  });

  it("an unattended same-host update seals without review", async () => {
    await pluginDependencyStore().commit("demo", (await sealPluginDependencies(manifest(github), { originAuthority: "user", fetchArchive })).records);
    const v2 = [{ id: "tool", url: "https://github.com/o/r/releases/download/v2/tool.zip" }];
    expect((await sealPluginDependencies(manifest(v2), { originAuthority: "committed", fetchArchive })).sealedNow).toBe(1);
  });

  it("the new generation's first start inside a reviewed install neither re-checks the host nor commits early", async () => {
    await pluginDependencyStore().commit("demo", (await sealPluginDependencies(manifest(github), { originAuthority: "user", fetchArchive })).records);
    const reviewed = await sealPluginDependencies(manifest(moved), { originAuthority: "user", fetchArchive });
    await ensurePluginDependenciesForStart(manifest(moved));
    const receipt = await pluginDependencyStore().readReceipt("demo");
    expect(receipt.committed.map((row) => row.origin)).toEqual(["github.com"]);
    expect(receipt.pending.map((row) => row.record?.origin)).toEqual(["cdn.example.com"]);
    // A rolled-back install abandons the announcement and the committed root stays live.
    await pluginDependencyStore().abandon("demo");
    expect(await pluginDependencyStore().hasRoot("demo", "tool", reviewed.records[0].sealKey)).toBe(false);
    expect(await pluginDependencyStore().hasRoot("demo", "tool", receipt.committed[0].sealKey)).toBe(true);
  });
});
