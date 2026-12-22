import AdmZip from "adm-zip";
import { createHash } from "node:crypto";
import { chmod, link, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setProcessPlatform } from "../../../__tests__/support/process-platform.js";
import { DEFAULT_MARKETPLACE_ARTIFACT_LIMITS } from "../../marketplace-artifact-limits.js";
import type { PluginRuntimeDependencyDeclaration } from "../../public-contract.js";
import { selectDependencyArtifact, type SelectedDependencyArtifact } from "../declaration.js";
import { PluginDependencyStore } from "../store.js";

function zipOf(files: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
  return zip.toBuffer();
}

function selected(bytes: Buffer, overrides: { strip?: number; executables?: Record<string, string>; url?: string } = {}): SelectedDependencyArtifact {
  const declaration: PluginRuntimeDependencyDeclaration = {
    id: "tool",
    license: "MIT",
    sourceUrl: "https://example.com/tool",
    artifacts: {
      "linux-x64": {
        url: overrides.url ?? "https://downloads.example.com/tool.zip",
        sha256: createHash("sha256").update(bytes).digest("hex"),
        size: bytes.length,
        archive: "zip",
        ...(overrides.strip !== undefined ? { stripComponents: overrides.strip } : {}),
        executables: overrides.executables ?? { tool: "bin/tool" },
      },
    },
  };
  const selection = selectDependencyArtifact(declaration, "linux-x64");
  if (selection.kind !== "artifact") throw new Error("fixture has an artifact");
  return selection.selected;
}

describe("PluginDependencyStore", () => {
  let home: string;
  let runtime: string;
  let store: PluginDependencyStore;
  const bytes = zipOf({ "bin/tool": "#!/bin/sh\necho tool\n", "lib/libtool.so": "lib" });

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), "ave-plugin-deps-"));
    runtime = join(home, "runtime");
    await mkdir(runtime, { mode: 0o700 });
    store = new PluginDependencyStore({ runtimeRoot: runtime, limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS, allowSymlinks: true });
  });

  afterEach(async () => {
    // Sealed files are read-only; restore write access so the temp home can be removed.
    const unlock = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) {
          await chmod(path, 0o755);
          await unlock(path);
        } else if (!entry.isSymbolicLink()) await chmod(path, 0o644);
      }
    };
    await unlock(home);
    await rm(home, { recursive: true, force: true });
  });

  it("refuses a size mismatch and a digest mismatch, publishing nothing", async () => {
    const pin = selected(bytes);
    await expect(store.seal("demo", pin, async () => Buffer.concat([bytes, Buffer.from("x")]))).rejects.toMatchObject({ code: "dependency-size-mismatch" });
    const tampered = Buffer.from(bytes);
    tampered[tampered.length - 1] = tampered[tampered.length - 1] ^ 1;
    await expect(store.seal("demo", pin, async () => tampered)).rejects.toMatchObject({ code: "dependency-digest-mismatch" });
    expect(await store.hasRoot("demo", "tool", pin.sealKey)).toBe(false);
    expect(await readdir(store.stagingRoot).catch(() => [])).toEqual([]);
  });

  it("streams a pinned artifact independently of the marketplace package ceiling", async () => {
    const small = new PluginDependencyStore({ runtimeRoot: runtime, limits: { ...DEFAULT_MARKETPLACE_ARTIFACT_LIMITS, maxCompressedBytes: 16 } });
    const pin = selected(bytes);
    const record = await small.seal("demo", pin, async function* () {
      const chunk = Buffer.alloc(16);
      bytes.copy(chunk, 0, 0, 16);
      yield chunk;
      expect(await readdir(small.stagingRoot)).toHaveLength(1);
      // A streaming source can reuse its buffer as soon as the consumer asks for more.
      for (let offset = chunk.length; offset < bytes.length; offset += chunk.length) {
        const length = bytes.copy(chunk, 0, offset, offset + chunk.length);
        yield chunk.subarray(0, length);
      }
    });
    expect(record.archiveSha256).toBe(pin.artifact.sha256);
    expect(await readdir(small.stagingRoot)).toEqual([]);
  });

  it("closes an oversized stream on the crossing chunk and removes partial staging", async () => {
    const closed = vi.fn();
    await expect(store.seal("demo", selected(bytes), async function* () {
      try {
        yield bytes;
        yield Buffer.from("x");
        throw new Error("read beyond the pin");
      } finally {
        closed();
      }
    })).rejects.toMatchObject({ code: "dependency-size-mismatch" });
    expect(closed).toHaveBeenCalledOnce();
    expect(await readdir(store.stagingRoot)).toEqual([]);
  });

  it("checks the staging volume before fetching and again before extraction", async () => {
    const available = vi.fn().mockResolvedValue(0);
    const limited = new PluginDependencyStore({ runtimeRoot: runtime, limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS, availableBytes: available });
    const fetch = vi.fn(async () => bytes);
    await expect(limited.seal("demo", selected(bytes), fetch)).rejects.toMatchObject({ code: "dependency-archive-limit" });
    expect(fetch).not.toHaveBeenCalled();
    available.mockResolvedValueOnce(bytes.length).mockResolvedValueOnce(bytes.length);
    await expect(limited.seal("demo", selected(bytes), fetch)).rejects.toMatchObject({ code: "dependency-archive-limit" });
    expect(fetch).toHaveBeenCalledOnce();
    expect(available).toHaveBeenCalledWith(limited.stagingRoot);
    expect(await readdir(limited.stagingRoot)).toEqual([]);
  });

  it("seals into plugin-deps/<id>/<dep>/<sealKey> with read-only files and reuses a matching root without fetching", async () => {
    const pin = selected(bytes);
    const fetch = vi.fn(async () => bytes);
    const record = await store.seal("demo", pin, fetch);
    const root = store.rootOf("demo", "tool", pin.sealKey);
    expect(root).toBe(join(runtime, "plugin-deps", "demo", "tool", pin.sealKey));
    expect(await readFile(join(root, "bin", "tool"), "utf8")).toContain("echo tool");
    expect(JSON.parse(await readFile(join(root, ".ave-seal.json"), "utf8"))).toEqual(record);
    for (const file of ["bin/tool", "lib/libtool.so", ".ave-seal.json"]) {
      expect((await stat(join(root, file))).mode & 0o222).toBe(0);
    }
    if (process.platform !== "win32") {
      expect((await stat(join(root, "bin", "tool"))).mode & 0o777).toBe(0o555);
      expect((await stat(join(root, "lib", "libtool.so"))).mode & 0o777).toBe(0o444);
    }
    await store.seal("demo", pin, fetch);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("gives different roots to equal archives with different stripComponents or executables", async () => {
    const a = selected(bytes);
    const b = selected(bytes, { executables: { tool: "bin/tool", lib: "lib/libtool.so" } });
    expect(a.sealKey).not.toBe(b.sealKey);
    await store.seal("demo", a, async () => bytes);
    await store.seal("demo", b, async () => bytes);
    expect((await readdir(join(runtime, "plugin-deps", "demo", "tool"))).sort()).toEqual([a.sealKey, b.sealKey].sort());
  });

  it("takes one lock per seal key: concurrent seals of one root fetch once", async () => {
    const pin = selected(bytes);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const fetch = vi.fn(async () => {
      await gate;
      return bytes;
    });
    const first = store.seal("demo", pin, fetch);
    const second = store.seal("demo", pin, fetch);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fetch).toHaveBeenCalledTimes(1);
    release();
    const [one, two] = await Promise.all([first, second]);
    expect(one).toEqual(two);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("retirement waits for a seal in progress on the same key and keeps an announced root", async () => {
    const pin = selected(bytes);
    await store.announce("demo", [{ dependencyId: "tool", sealKey: pin.sealKey }]);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const sealing = store.seal("demo", pin, async () => {
      await gate;
      return bytes;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    const retiring = store.retire("demo");
    release();
    await sealing;
    expect(await retiring).toBe(0);
    expect(await store.hasRoot("demo", "tool", pin.sealKey)).toBe(true);
  });

  it("refcount: an update keeps the old root until commit, and an old generation's cleanup never deletes a live root", async () => {
    const v1 = selected(bytes);
    const v2Bytes = zipOf({ "bin/tool": "#!/bin/sh\necho v2\n" });
    const v2 = selected(v2Bytes);
    const r1 = await store.seal("demo", v1, async () => bytes);
    await store.commit("demo", [r1]);

    // Update announced and sealed, not yet activated.
    await store.announce("demo", [{ dependencyId: "tool", sealKey: v2.sealKey }]);
    const r2 = await store.seal("demo", v2, async () => v2Bytes);
    expect(await store.retire("demo")).toBe(0);
    expect(await store.hasRoot("demo", "tool", v1.sealKey)).toBe(true);
    expect(await store.hasRoot("demo", "tool", v2.sealKey)).toBe(true);

    // A rolled-back update abandons its announcement: the committed root stays, the new one retires.
    await store.abandon("demo");
    expect(await store.hasRoot("demo", "tool", v1.sealKey)).toBe(true);
    expect(await store.hasRoot("demo", "tool", v2.sealKey)).toBe(false);

    // Activation commits the new set and retires the old root.
    await store.announce("demo", [{ dependencyId: "tool", sealKey: v2.sealKey }]);
    await store.seal("demo", v2, async () => v2Bytes);
    await store.commit("demo", [r2]);
    expect(await store.hasRoot("demo", "tool", v1.sealKey)).toBe(false);
    expect(await store.hasRoot("demo", "tool", v2.sealKey)).toBe(true);
  });

  it("counts obsolete roots across directory batches and keeps the committed root", async () => {
    const current = await store.seal("demo", selected(bytes), async () => bytes);
    await store.commit("demo", [current]);
    const dir = join(store.dependencyRoot, "demo", "tool");
    for (let i = 0; i < 65; i += 1) await mkdir(join(dir, i.toString(16).padStart(64, "0")));

    expect(await store.retire("demo")).toBe(65);
    expect(await readdir(dir)).toEqual([current.sealKey]);
  });

  it("retries retirement after a committed update on the next installed boot", async () => {
    const old = await store.seal("demo", selected(bytes), async () => bytes);
    await store.commit("demo", [old]);
    const next = zipOf({ "bin/tool": "updated" });
    const current = await store.seal("demo", selected(next), async () => next);
    const digest = "b".repeat(64);
    await store.prepareGeneration("demo", digest, [current]);
    vi.spyOn(store as unknown as { makeWritable(path: string): Promise<void> }, "makeWritable")
      .mockRejectedValueOnce(new Error("busy"));
    await store.commitGeneration("demo", digest, [current]);
    expect((await store.readReceipt("demo")).pending).toEqual([]);
    expect(await store.hasRoot("demo", "tool", old.sealKey)).toBe(true);

    const restarted = new PluginDependencyStore({ runtimeRoot: runtime, limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS });
    await restarted.reconcileGeneration("demo", digest);
    expect(await restarted.hasRoot("demo", "tool", old.sealKey)).toBe(false);
    expect(await restarted.hasRoot("demo", "tool", current.sealKey)).toBe(true);
    expect((await restarted.readReceipt("demo")).committed).toEqual([current]);
  });

  it("keeps a retry marker through a failed root deletion and finishes on the next boot", async () => {
    const pin = selected(bytes);
    const row = { dependencyId: "tool", sealKey: pin.sealKey };
    await store.announce("demo", [row]);
    const record = await store.seal("demo", pin, async () => bytes);
    await store.prepareGeneration("demo", "a".repeat(64), [record]);
    const writable = vi.spyOn(store as unknown as { makeWritable(path: string): Promise<void> }, "makeWritable");
    writable.mockRejectedValueOnce(new Error("busy"));
    expect(await store.abandonOrphanedPending(new Set())).toEqual(["demo"]);
    expect(await store.readReceipt("demo")).toEqual({ schemaVersion: 1, pluginId: "demo", committed: [], pending: [row] });
    expect(await store.hasRoot("demo", "tool", pin.sealKey)).toBe(true);
    const restarted = new PluginDependencyStore({ runtimeRoot: runtime, limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS });
    expect(await restarted.abandonOrphanedPending(new Set())).toEqual([]);
    expect(await restarted.hasRoot("demo", "tool", pin.sealKey)).toBe(false);
    expect((await restarted.readReceipt("demo")).pending).toEqual([]);
  });

  it.each([false, true])("retires orphaned roots after cleared announcements (committed root present: %s)", async (committed) => {
    const pin = selected(bytes);
    if (committed) await store.commit("demo", [await store.seal("demo", pin, async () => bytes)]);
    const extra = zipOf({ "bin/tool": "unused" });
    const orphan = await store.seal("demo", selected(extra), async () => extra);
    expect(await store.abandonOrphanedPending(new Set())).toEqual([]);
    expect(await store.hasRoot("demo", "tool", orphan.sealKey)).toBe(false);
    expect(await store.hasRoot("demo", "tool", pin.sealKey)).toBe(committed);
  });

  it("removes interrupted staging at boot", async () => {
    await mkdir(join(store.stagingRoot, "interrupted", "bin"), { recursive: true });
    await writeFile(join(store.stagingRoot, "interrupted", "bin", "tool"), "partial");
    await store.sweepStaging();
    await expect(stat(store.stagingRoot)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it.skipIf(process.platform === "win32")("rehashes sibling libraries even after a successful resolution", async () => {
    const pin = selected(bytes);
    await store.commit("demo", [await store.seal("demo", pin, async () => bytes)]);
    const { root } = await store.resolveExecutable("demo", "tool", pin.sealKey, "tool");
    const lib = join(root, "lib", "libtool.so");
    await chmod(lib, 0o644);
    await writeFile(lib, "swapped");
    await chmod(lib, 0o444);
    await expect(store.resolveExecutable("demo", "tool", pin.sealKey, "tool")).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
  });

  it.each([
    ["win32", "writable"], ["win32", "hard-linked"],
    ["linux", "writable"], ["linux", "hard-linked"],
  ] as const)("checks %s file protection for a %s sibling even when its bytes are unchanged", async (platform, change) => {
    const pin = selected(bytes);
    await store.commit("demo", [await store.seal("demo", pin, async () => bytes)]);
    const resolve = () => store.resolveExecutable("demo", "tool", pin.sealKey, "tool");
    const { root } = await resolve();
    const sibling = join(root, "lib", "libtool.so");
    if (change === "writable") await chmod(sibling, 0o644);
    else await link(sibling, join(home, "alias"));
    const host = process.platform;
    try {
      setProcessPlatform(platform);
      const review = store.reviewExecutable("demo", "tool", pin.sealKey, "tool");
      if (platform === "win32") {
        await expect(review).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
      } else {
        await expect(review).resolves.toMatchObject({ root });
        await expect(resolve()).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
      }
      expect(store.isMismatched("demo", "tool", pin.sealKey)).toBe(true);
    } finally {
      setProcessPlatform(host);
    }
  });

  it("resolves a committed executable and refuses a root changed since sealing", async () => {
    const pin = selected(bytes);
    await store.announce("demo", [{ dependencyId: "tool", sealKey: pin.sealKey }]);
    const record = await store.seal("demo", pin, async () => bytes);
    await store.recordSealed("demo", record);
    await expect(store.reviewExecutable("demo", "tool", pin.sealKey, "tool")).rejects.toMatchObject({ code: "dependency-not-ready" });
    await expect(store.resolveExecutable("demo", "tool", pin.sealKey, "tool")).rejects.toMatchObject({ code: "dependency-not-ready" });
    await store.commit("demo", [record]);
    const fresh = new PluginDependencyStore({ runtimeRoot: runtime, limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS, allowSymlinks: true });
    await expect(fresh.reviewExecutable("demo", "tool", pin.sealKey, "tool")).resolves.toMatchObject({ record });
    const resolved = await fresh.resolveExecutable("demo", "tool", pin.sealKey, "tool");
    expect(resolved.path).toBe(join(store.rootOf("demo", "tool", pin.sealKey), "bin", "tool"));
    await expect(fresh.resolveExecutable("demo", "tool", pin.sealKey, "missing")).rejects.toMatchObject({ code: "dependency-executable-unknown" });
    await expect(fresh.resolveExecutable("demo", "other", pin.sealKey, "tool")).rejects.toMatchObject({ code: "dependency-not-ready" });

    const lib = join(store.rootOf("demo", "tool", pin.sealKey), "lib", "libtool.so");
    await chmod(lib, 0o644);
    await writeFile(lib, "swapped");
    if (process.platform === "win32") {
      await expect(fresh.resolveExecutable("demo", "tool", pin.sealKey, "tool")).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
    }
    const later = new PluginDependencyStore({ runtimeRoot: runtime, limits: DEFAULT_MARKETPLACE_ARTIFACT_LIMITS, allowSymlinks: true });
    await expect(later.resolveExecutable("demo", "tool", pin.sealKey, "tool")).rejects.toMatchObject({ code: "dependency-seal-mismatch" });
    expect(later.isMismatched("demo", "tool", pin.sealKey)).toBe(true);
  });

  it("uninstall removes the dependency roots and receipt and leaves the plugin's data/ alone", async () => {
    const pluginData = join(home, "plugins", "demo", "data");
    await mkdir(pluginData, { recursive: true });
    await writeFile(join(pluginData, "recording.wav"), "user data");
    const pin = selected(bytes);
    await store.commit("demo", [await store.seal("demo", pin, async () => bytes)]);
    await store.removePlugin("demo");
    await expect(stat(join(runtime, "plugin-deps", "demo"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(pluginData, "recording.wav"), "utf8")).toBe("user data");
  });
});
