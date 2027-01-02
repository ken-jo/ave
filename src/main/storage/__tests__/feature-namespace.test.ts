import { canCreateSymlinks } from "../../../__tests__/support/symlink-capability.js";
/** Check namespace permissions, atomic writes, read defaults, child directories, and traversal rejection.
 * POSIX mode assertions do not apply on Windows. */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, statSync, writeFileSync, readdirSync, existsSync, symlinkSync, readFileSync, lstatSync, mkdirSync, promises as fs, renameSync, chmodSync, utimesSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { movedStamps, otherFiles } from "../../../__tests__/support/moved-file.js";
import {
  openFeatureNamespace,
  removeDamageCopy,
  prepareJsonWrite,
  storageNoticeFile,
  observeStorageNotices,
  readStoredJson,
  replaceNamespaceFile,
  writeJsonAtomic,
  writeAuthorityFileAtomicAtPath,
  writeFileAtomicAtPath,
} from "../feature-namespace.js";
import { assertBoundAtomicWrite } from "../../../lib/atomic-file.js";
import * as windowsRename from "../../../lib/windows-write-through-rename.js";
import { cleanupTmpDir } from "../../../__tests__/support/tmp-dir-teardown.js";
import { ensureAveHomePrivate } from "../../../shared/ave-home.js";
import { setFixtureOwner } from "../../../__tests__/support/fixture-owner.js";
import { configureHostResources } from "../../host-resources.js";
import { bootWindowsHomeDriftFixture } from "../../../__tests__/support/windows-home-drift.js";
import { useConfigurationOwner as registerConfigurationOwner } from "../../../__tests__/support/configuration-owner.js";

registerConfigurationOwner();

const POSIX = process.platform !== "win32";

describe("feature-namespace", () => {
  it("requires a storage role when opening a namespace", () => {
    const missingRole = openFeatureNamespace as unknown as (name: string) => unknown;
    expect(() => missingRole("widgets")).toThrow("storage role");
  });

  let prevAveHome: string | undefined;
  let tempDir: string;

  beforeEach(() => {
    configureHostResources({ resourcePath: resolve("resources"), isPackaged: false });
    prevAveHome = process.env.AVE_HOME;
    tempDir = mkdtempSync(join(tmpdir(), "ave-feature-ns-"));
    setFixtureOwner(tempDir);
    process.env.AVE_HOME = tempDir;
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (prevAveHome === undefined) {
      delete process.env.AVE_HOME;
    } else {
      process.env.AVE_HOME = prevAveHome;
    }
    await cleanupTmpDir(tempDir);
  });

  it("reopens and rebuilds a memory graph larger than the protected home input limit", async () => {
    const { buildGraph, LOCAL_NAMESPACE } = await import("../../memory-map/graph.js");
    const { readStoredGraph, readStoredVectorCache } = await import("../../memory-map/stored-graph.js");
    const namespace = () => openFeatureNamespace("memory-map", undefined, { role: "ordinary" });
    const input = {
      records: [{ memoryId: "id", contentRevision: "revision", title: "title", text: "text", sourceKind: "user" as const }],
      authorizationScopeId: "scope", excluded: 0, cache: {}, namespace: LOCAL_NAMESPACE, jobId: "job",
    };
    const vector = Array<number>(384).fill(1 / Math.sqrt(384));
    const embedder = { embed: vi.fn(async () => vector), dispose: async () => {} };
    const initial = await buildGraph(input, embedder, () => {});
    // Stale vectors from a larger catalog should be pruned on rebuild, without re-embedding the current record.
    const cache = Object.fromEntries(Array.from({ length: 2_300 }, (_, i) => [i.toString(16).padStart(64, "0"), vector]));
    const ns = namespace();
    await fs.mkdir(ns.dir, { recursive: true });
    const path = join(ns.dir, "snapshot.json");
    await fs.writeFile(path, JSON.stringify({ snapshot: initial.snapshot, cache: { ...cache, ...initial.cache } }));
    expect(statSync(path).size).toBeGreaterThan(16 * 1024 * 1024);
    await expect(ns.readJson("snapshot.json", null, { uncoveredMaxBytes: 512 })).rejects.toThrow("exceeds the size limit");
    const saved = await readStoredGraph(namespace());
    const rebuilt = await buildGraph({ ...input, cache: readStoredVectorCache(saved) }, embedder, () => {});
    expect(embedder.embed).toHaveBeenCalledTimes(1);
    await ns.writeJson("snapshot.json", { snapshot: rebuilt.snapshot, cache: rebuilt.cache }, { policy: "cache" });
    expect((await readStoredGraph(namespace())).cache).toEqual(initial.cache);
  });

  it("resolves dir to ~/.ave/<feature>/", () => {
    const ns = openFeatureNamespace("widgets", undefined, { role: "ordinary" });
    expect(ns.dir).toBe(join(tempDir, "widgets"));
  });

  it.runIf(process.platform === "win32")("admits new namespaces by authority role instead of filename", async () => {
    const boundary = bootWindowsHomeDriftFixture(tempDir);
    try {
      const authority = openFeatureNamespace("widget-config", undefined, { role: "authority" });
      const ordinary = openFeatureNamespace("widget-cache", undefined, { role: "ordinary" });
      await authority.writeJson("authority.json", { setting: "previous" });
      const before = readdirSync(authority.dir);
      boundary.restamp();

      await expect(authority.writeJson("authority.json", { setting: "candidate" })).rejects.toMatchObject({ reason: "permissions" });
      await expect(authority.childDir("candidate")).rejects.toMatchObject({ reason: "permissions" });
      await expect(authority.readJson("authority.json", {})).resolves.toEqual({ setting: "previous" });
      expect(readdirSync(authority.dir)).toEqual(before);
      await ordinary.writeJson("cache.json", { disposable: true });
      await expect(ordinary.readJson("cache.json", {})).resolves.toEqual({ disposable: true });
    } finally {
      boundary.close();
    }
  });

  it.runIf(process.platform === "win32")("refuses a write-through retry when home authority changes during contention", async () => {
    const boundary = bootWindowsHomeDriftFixture(tempDir);
    try {
      const ns = openFeatureNamespace("widget-config", undefined, { role: "authority" });
      const target = join(ns.dir, "document.json");
      await ns.writeJson("document.json", { value: "old" });
      const original = readFileSync(target);
      const replace = vi.spyOn(windowsRename, "renameWindowsFileThrough").mockImplementationOnce(() => {
        queueMicrotask(() => boundary.restamp());
        throw Object.assign(new Error("Locked"), { code: "EBUSY" });
      });
      const selection = { validate: vi.fn(), publish: vi.fn(), writeThrough: true };
      await expect(writeAuthorityFileAtomicAtPath(target, '{"value":"new"}', selection))
        .rejects.toMatchObject({ reason: "permissions" });
      expect(replace).toHaveBeenCalledOnce();
      expect(selection.validate).toHaveBeenCalledOnce();
      expect(selection.publish).not.toHaveBeenCalled();
      expect(readFileSync(target)).toEqual(original);
      expect(readdirSync(ns.dir)).toEqual(["document.json"]);
    } finally {
      boundary.close();
    }
  });

  it.runIf(process.platform === "win32")("asserts all boot-owned boundaries instead of creating them on write", async () => {
    for (const name of ["secrets", "subscription-runtimes", "keys", "certs", "config"]) {
      await expect(openFeatureNamespace(name, undefined, { role: "ordinary" }).writeJson("state.json", {})).rejects.toThrow(`Protected boundary directory "${join(tempDir, name)}"`);
      expect(existsSync(join(tempDir, name))).toBe(false);
    }
  });
  it.runIf(process.platform === "win32")("asserts the boundary before either child creation path", async () => {
    const ns = openFeatureNamespace("subscription-runtimes", undefined, { role: "ordinary" });
    await expect(ns.childDir("nested/deep")).rejects.toThrow("boot must create it");
    await expect(ns.childDir("exclusive", { exclusive: true })).rejects.toThrow("boot must create it");
    expect(existsSync(ns.dir)).toBe(false);
  });

  it.runIf(process.platform === "win32")("does not recreate a boundary removed before nested creation", async () => {
    const home = join(tempDir, "home"); process.env.AVE_HOME = home;
    expect(ensureAveHomePrivate(home)).toMatchObject({ enforcement: "win32-dacl" });
    const boundary = join(home, "secrets");
    const mkdir = fs.mkdir.bind(fs);
    vi.spyOn(fs, "mkdir").mockImplementation((async (path, options) => {
      await fs.rmdir(boundary);
      return mkdir(path, options);
    }) as typeof fs.mkdir);
    await expect(openFeatureNamespace("secrets", undefined, { role: "ordinary" }).childDir("nested/deep")).rejects.toMatchObject({ code: "ENOENT" });
    expect(existsSync(boundary)).toBe(false);
  });
  it.runIf(process.platform === "win32")("never asks mkdir to create the boundary as an exclusive child", async () => {
    const home = join(tempDir, "home"); process.env.AVE_HOME = home;
    expect(ensureAveHomePrivate(home)).toMatchObject({ enforcement: "win32-dacl" });
    const mkdir = vi.spyOn(fs, "mkdir");
    await expect(openFeatureNamespace("keys", undefined, { role: "ordinary" }).childDir(".", { exclusive: true })).rejects.toMatchObject({ code: "EEXIST" });
    expect(mkdir).not.toHaveBeenCalled();
  });
  it.runIf(process.platform === "win32")("allows writes and children after boot creates a boundary", async () => {
    const home = join(tempDir, "home"); process.env.AVE_HOME = home;
    expect(ensureAveHomePrivate(home)).toMatchObject({ enforcement: "win32-dacl" });
    const ns = openFeatureNamespace("secrets", undefined, { role: "ordinary" });
    await ns.writeJson("state.json", { ok: true });
    expect(await ns.readJson("state.json", {})).toEqual({ ok: true });
    expect(await ns.childDir("nested/deep")).toBe(join(ns.dir, "nested/deep"));
    expect(await ns.childDir("exclusive", { exclusive: true })).toBe(join(ns.dir, "exclusive"));
  });

  it("does not create the directory until first write", () => {
    openFeatureNamespace("lazy", undefined, { role: "ordinary" });
    expect(existsSync(join(tempDir, "lazy"))).toBe(false);
  });

  it("readJson returns the fallback when no file exists", async () => {
    const ns = openFeatureNamespace("widgets", undefined, { role: "ordinary" });
    const value = await ns.readJson("config.json", { count: 0 });
    expect(value).toEqual({ count: 0 });
  });

  it("streams an exclusive private file through existing namespace directories", async () => {
    const ns = openFeatureNamespace("streams", undefined, { role: "ordinary" });
    await ns.childDir("payload");
    const handle = await ns.createFile("payload/artifact.bin");
    try { await handle.writeFile(Buffer.from("first")); await handle.writeFile(Buffer.from("second")); await handle.sync(); }
    finally { await handle.close(); }
    expect(readFileSync(join(ns.dir, "payload", "artifact.bin"), "utf8")).toBe("firstsecond");
    if (POSIX) expect(statSync(join(ns.dir, "payload", "artifact.bin")).mode & 0o777).toBe(0o600);
    await expect(ns.createFile("payload/artifact.bin")).rejects.toMatchObject({ code: "EEXIST" });
  });

  it.each(["../outside", "/outside", "payload/../outside", "payload//file", "payload/./file", "C:/outside", "payload\\file", "payload/\0file"])(
    "refuses an unsafe streamed filename %j", async (name) => {
      const ns = openFeatureNamespace("streams", undefined, { role: "ordinary" });
      await ns.childDir("payload");
      await expect(ns.createFile(name)).rejects.toThrow("Invalid namespace file name");
    });

  it("refuses linked streamed-file parents and existing linked leaves", async () => {
    if (!canCreateSymlinks()) return;
    const ns = openFeatureNamespace("streams", undefined, { role: "ordinary" });
    await ns.childDir("payload");
    const outside = join(tempDir, "outside");
    mkdirSync(outside);
    symlinkSync(outside, join(ns.dir, "linked"), "dir");
    await expect(ns.createFile("linked/file")).rejects.toThrow("plain directory");
    writeFileSync(join(outside, "keep"), "unchanged");
    symlinkSync(join(outside, "keep"), join(ns.dir, "payload", "leaf"));
    await expect(ns.createFile("payload/leaf")).rejects.toMatchObject({ code: "EEXIST" });
    expect(readFileSync(join(outside, "keep"), "utf8")).toBe("unchanged");
  });

  it("replaces a namespace file through a private staging file it creates itself, and leaves no staging file behind", async () => {
    const ns = openFeatureNamespace("replaced", undefined, { role: "ordinary" });
    await ns.childDir(".");
    const created: string[] = [];
    const counting = { ...ns, get dir() { return ns.dir; }, createFile: (name: string) => { created.push(name); return ns.createFile(name); } };
    await replaceNamespaceFile(counting, "kept.bin", "first");
    await replaceNamespaceFile(counting, "kept.bin", Buffer.from("second"));
    expect(readFileSync(join(ns.dir, "kept.bin"), "utf8")).toBe("second");
    if (POSIX) expect(statSync(join(ns.dir, "kept.bin")).mode & 0o777).toBe(0o600);
    expect(readdirSync(ns.dir)).toEqual(["kept.bin"]);
    // Staged beside the name, under a name nobody could have prepared, through the namespace's own exclusive creation.
    expect(created).toHaveLength(2);
    for (const name of created) expect(name).toMatch(/^kept\.bin\.[0-9a-f]{32}\.tmp$/u);
    expect(new Set(created).size).toBe(2);
    await expect(replaceNamespaceFile(ns, "../outside", "x")).rejects.toThrow("Invalid namespace file name");
    expect(existsSync(join(tempDir, "outside"))).toBe(false);
  });

  it("removes its staging file when the move fails, and leaves what is at the name", async () => {
    const ns = openFeatureNamespace("replaced", undefined, { role: "ordinary" });
    await ns.childDir("occupied");
    writeFileSync(join(ns.dir, "occupied", "inside"), "theirs");
    // A file cannot be moved over a directory that holds something.
    await expect(replaceNamespaceFile(ns, "occupied", "mine")).rejects.toBeDefined();
    expect(readdirSync(ns.dir)).toEqual(["occupied"]);
    expect(readFileSync(join(ns.dir, "occupied", "inside"), "utf8")).toBe("theirs");
  });

  it("writeJson → readJson round-trips", async () => {
    const ns = openFeatureNamespace("widgets", undefined, { role: "ordinary" });
    await ns.writeJson("config.json", { count: 7, label: "x" });
    const value = await ns.readJson("config.json", { count: 0, label: "" });
    expect(value).toEqual({ count: 7, label: "x" });
  });

  it("readJson falls back on corrupt JSON (parse-with-fallback)", async () => {
    const ns = openFeatureNamespace("widgets", undefined, { role: "ordinary" });
    await ns.writeJson("config.json", { ok: true });
    writeFileSync(join(tempDir, "widgets", "config.json"), "{ not json", "utf-8");
    const value = await ns.readJson("config.json", { ok: false });
    expect(value).toEqual({ ok: false });
  });

  it("enforces 0o700 dir + 0o600 file modes (POSIX only)", async () => {
    if (!POSIX) return;
    const ns = openFeatureNamespace("widgets", undefined, { role: "ordinary" });
    await ns.writeJson("config.json", { a: 1 });
    const dirMode = statSync(join(tempDir, "widgets")).mode & 0o777;
    const fileMode = statSync(join(tempDir, "widgets", "config.json")).mode & 0o777;
    expect(dirMode).toBe(0o700);
    expect(fileMode).toBe(0o600);
  });

  it("tightens a pre-existing wider directory back to 0o700 (POSIX only)", async () => {
    if (!POSIX) return;
    const { mkdirSync, chmodSync } = await import("node:fs");
    const dir = join(tempDir, "widgets");
    mkdirSync(dir, { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);
    const ns = openFeatureNamespace("widgets", undefined, { role: "ordinary" });
    await ns.writeJson("config.json", { a: 1 });
    expect(statSync(dir).mode & 0o777).toBe(0o700);
  });

  it("leaves no .tmp sibling after a completed write (atomic)", async () => {
    const ns = openFeatureNamespace("widgets", undefined, { role: "ordinary" });
    await ns.writeJson("config.json", { a: 1 });
    const entries = readdirSync(join(tempDir, "widgets"));
    expect(entries).toEqual(["config.json"]);
  });

  it.skipIf(!canCreateSymlinks())("does not write through a symlink planted at the staging path", async () => {
    // The staging name was a FIXED `${target}.tmp`. Anything that could predict the target could therefore plant that path first, and `fs.writeFile` follows a symlink: the payload landed at the planter's destination
    // and the subsequent `rename` moved the LINK over the live path, leaving `~/.ave/<feature>/<file>` pointing wherever they chose. A random name plus O_CREAT|O_EXCL means the writer never opens a path that exists.
    const featureDir = join(tempDir, "widgets");
    mkdirSync(featureDir, { recursive: true, mode: 0o700 });
    const target = join(featureDir, "config.json");
    const outside = join(tempDir, "attacker-owned.json");
    writeFileSync(outside, "untouched");
    const predictableStaging = `${target}.tmp`;
    symlinkSync(outside, predictableStaging);

    await writeFileAtomicAtPath(target, "fresh");

    expect(readFileSync(target, "utf-8")).toBe("fresh");
    // Nothing was written through the link, and the link was not renamed onto the live path.
    expect(readFileSync(outside, "utf-8")).toBe("untouched");
    expect(lstatSync(predictableStaging).isSymbolicLink()).toBe(true);
    expect(lstatSync(target).isSymbolicLink()).toBe(false);
  });

  it("gives two concurrent writers to one target their own staging file", async () => {
    // With a fixed `${target}.tmp` both writers staged into the same file and both renamed it, so the survivor could hold either
    // payload or a splice of the two. work-board-store and routines-store both route here, so that was two live stores under ~/.ave.
    const featureDir = join(tempDir, "widgets");
    mkdirSync(featureDir, { recursive: true, mode: 0o700 });
    const target = join(featureDir, "shared.json");
    const a = "A".repeat(200_000);
    const b = "B".repeat(200_000);
    await Promise.all([
      writeFileAtomicAtPath(target, a),
      writeFileAtomicAtPath(target, b),
    ]);
    expect([a, b]).toContain(readFileSync(target, "utf-8"));
    expect(readdirSync(featureDir)).toEqual(["shared.json"]);
  });

  it("leaves no staging file behind when the write fails", async () => {
    const featureDir = join(tempDir, "widgets");
    mkdirSync(featureDir, { recursive: true, mode: 0o700 });
    const target = join(featureDir, "config.json");
    // A directory at the target makes `rename` fail after the bytes are staged.
    mkdirSync(target, { recursive: true });
    await expect(writeFileAtomicAtPath(target, "fresh")).rejects.toThrow();
    expect(readdirSync(featureDir)).toEqual(["config.json"]);
  });

  it("childDir materializes a 0o700 subdirectory", async () => {
    const ns = openFeatureNamespace("widgets", undefined, { role: "ordinary" });
    const child = await ns.childDir("sessions");
    expect(child).toBe(join(tempDir, "widgets", "sessions"));
    expect(statSync(child).isDirectory()).toBe(true);
    if (POSIX) {
      expect(statSync(child).mode & 0o777).toBe(0o700);
    }
  });

  it("exclusive childDir refuses an existing slot while ordinary childDir reuses it", async () => {
    const ns = openFeatureNamespace("widgets", undefined, { role: "ordinary" });
    const child = await ns.childDir("invocation", { exclusive: true });
    expect(statSync(child).isDirectory()).toBe(true);
    if (POSIX) expect(statSync(child).mode & 0o777).toBe(0o700);
    writeFileSync(join(child, "original"), "retained");
    await expect(ns.childDir("invocation", { exclusive: true })).rejects.toMatchObject({ code: "EEXIST" });
    expect(await ns.childDir("invocation")).toBe(child);
    expect(readFileSync(join(child, "original"), "utf8")).toBe("retained");
  });

  it.skipIf(!POSIX)("exclusive childDir never chmods a symbolic replacement after mkdir", async () => {
    const ns = openFeatureNamespace("widgets", undefined, { role: "ordinary" });
    const outside = join(tempDir, "outside");
    mkdirSync(outside, { mode: 0o755 });
    const originalMode = statSync(outside).mode & 0o777;
    const child = join(ns.dir, "invocation");
    const mkdir = fs.mkdir.bind(fs);
    vi.spyOn(fs, "mkdir").mockImplementation((async (
      path: Parameters<typeof fs.mkdir>[0], options?: Parameters<typeof fs.mkdir>[1],
    ) => {
      const result = await mkdir(path, options);
      if (String(path).endsWith("/invocation")) {
        renameSync(child, `${child}-previous`);
        symlinkSync(outside, child, "dir");
      }
      return result;
    }) as typeof fs.mkdir);
    await expect(ns.childDir("invocation", { exclusive: true })).rejects.toThrow();
    expect(statSync(outside).mode & 0o777).toBe(originalMode);
    expect(lstatSync(child).isSymbolicLink()).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
  });

  it("rejects path-traversal feature ids", () => {
    expect(() => openFeatureNamespace("../escape", undefined, { role: "ordinary" })).toThrow(/invalid featureId/);
    expect(() => openFeatureNamespace("a/b", undefined, { role: "ordinary" })).toThrow(/invalid featureId/);
    expect(() => openFeatureNamespace("", undefined, { role: "ordinary" })).toThrow(/invalid featureId/);
  });

  it("writeFileAtomicAtPath writes raw (non-JSON) bytes with 0o600 + 0o700 parent", async () => {
    const filePath = join(tempDir, "raw-feature", "note.md");
    await writeFileAtomicAtPath(filePath, "# hello\n");
    const { readFileSync } = await import("node:fs");
    expect(readFileSync(filePath, "utf-8")).toBe("# hello\n");
    expect(readdirSync(join(tempDir, "raw-feature"))).toEqual(["note.md"]);
    if (POSIX) {
      expect(statSync(filePath).mode & 0o777).toBe(0o600);
      expect(statSync(join(tempDir, "raw-feature")).mode & 0o777).toBe(0o700);
    }
  });

  it("readStoredJson returns the fallback for a missing path", async () => {
    const value = await readStoredJson(join(tempDir, "missing.json"), () => ({ raw: "fallback" }), value => value);
    expect(value).toEqual({ raw: "fallback" });
  });

  it.runIf(process.platform === "win32")("binds every recovery slot and refuses cleanup after home drift", async () => {
    const boundary = bootWindowsHomeDriftFixture(tempDir);
    try {
      const path = join(tempDir, "record.json");
      const first = `${path}.damaged.bak`;
      const pending = `${first}.pending`;
      const destinations: string[] = [];
      const rename = fs.rename;
      vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
        if (String(to).startsWith(first)) {
          assertBoundAtomicWrite(String(to));
          destinations.push(String(to));
        }
        return rename(from, to);
      });
      const unlink = fs.unlink;
      vi.spyOn(fs, "unlink").mockImplementation(async file => {
        if (file === pending) assertBoundAtomicWrite(pending);
        return unlink(file);
      });
      writeFileSync(pending, "incomplete");
      for (const content of ["{1", "{2", "{3", "{4"]) {
        writeFileSync(path, content);
        await prepareJsonWrite(path);
      }
      expect(destinations).toEqual([first, `${first}.2`, `${first}.3`, `${first}.3`]);
      expect(readFileSync(first, "utf8")).toBe("{1");
      expect(readFileSync(`${first}.3`, "utf8")).toBe("{4");
      boundary.restamp();
      await expect(removeDamageCopy(path)).rejects.toMatchObject({ reason: "permissions" });
      await expect(prepareJsonWrite(path)).rejects.toMatchObject({ reason: "permissions" });
      expect(readFileSync(first, "utf8")).toBe("{1");
    } finally {
      boundary.close();
    }
  });

  it("separates blocked data from disposable caches and emits only one category per boot", async () => {
    const delivered = vi.fn();
    const stop = observeStorageNotices(delivered);
    const path = join(tempDir, "record.json");
    const policy = { policy: "block", blockedNotice: "device" } as const;
    writeFileSync(path, Buffer.from([0xff]));
    try {
      await expect(readStoredJson(path, () => null, raw => raw, policy)).rejects.toThrow();
      await expect(writeJsonAtomic(tempDir, "record.json", {}, policy)).rejects.toThrow();
      expect(delivered.mock.calls).toEqual([["deviceDamaged", `${path}.damaged.bak`]]);
      expect(readFileSync(path)).toEqual(Buffer.from([0xff]));
      expect(readFileSync(`${path}.damaged.bak`)).toEqual(Buffer.from([0xff]));
      writeFileSync(join(tempDir, "cache.json"), "{");
      await writeJsonAtomic(tempDir, "cache.json", {}, { policy: "cache" });
      expect(existsSync(join(tempDir, "cache.json.damaged.bak"))).toBe(false);
      expect(delivered.mock.calls).toEqual([["deviceDamaged", `${path}.damaged.bak`]]);
    } finally {
      stop();
    }
  });

  it("keeps a competing change made while a JSON stage is being synced", async () => {
    const path = join(tempDir, "record.json");
    writeFileSync(path, '{"v":1}');
    const original = fs.open;
    let changed = false;
    vi.spyOn(fs, "open").mockImplementation(async (target, ...args) => {
      const file = await original(target, ...args);
      if (String(target).startsWith(`${path}.`) && args[0] === "wx") {
        const sync = file.sync.bind(file);
        file.sync = async () => {
          await sync();
          writeFileSync(path, '{"v":"newer"}');
          changed = true;
        };
      }
      return file;
    });
    await expect(writeJsonAtomic(tempDir, "record.json", { v: 2 })).rejects.toThrow("changed before commit");
    expect(changed).toBe(true);
    expect(readFileSync(path, "utf8")).toBe('{"v":"newer"}');
    expect(readdirSync(tempDir).filter(name => name.endsWith(".tmp"))).toHaveLength(0);
  });

  it.each(movedStamps)("still writes over a file it has read after %s, and again after the next one", async (_name, move) => {
    const path = join(tempDir, "record.json");
    writeFileSync(path, '{"kept":"가"}\n');
    const current = await prepareJsonWrite(path);
    move(path);
    expect(current()).toBe(true);
    utimesSync(path, new Date(5_000), new Date(5_000));
    expect(current()).toBe(true);
  });

  it.each(otherFiles)("does not write over %s", async (_name, replace) => {
    const path = join(tempDir, "record.json");
    writeFileSync(path, '{"kept":"가"}\n');
    const current = await prepareJsonWrite(path);
    replace(path);
    expect(current()).toBe(false);
  });

  it.runIf(POSIX)("tells a file it cannot read now from a damaged one", async () => {
    const delivered = vi.fn();
    const stop = observeStorageNotices(delivered);
    const path = join(tempDir, "record.json");
    writeFileSync(path, "{}\n");
    try {
      for (const blockedNotice of ["device", "replay", "remote", "skills", "routines"] as const) {
        const read = () => readStoredJson(path, () => null, raw => raw, { policy: "block", blockedNotice, validate: () => false });
        delivered.mockClear();
        chmodSync(path, 0);
        await expect(read()).rejects.toThrow();
        expect(delivered.mock.calls).toEqual([[blockedNotice, undefined]]);
        chmodSync(path, 0o600);
        await expect(read()).rejects.toThrow("damaged");
        expect(delivered.mock.calls).toEqual([[blockedNotice, undefined], [`${blockedNotice}Damaged`, `${path}.damaged.bak`]]);
      }
    } finally {
      stop();
    }
  });

  it("does not claim a copy that could not be made", async () => {
    const delivered = vi.fn();
    const stop = observeStorageNotices(delivered);
    const path = join(tempDir, "record.json");
    writeFileSync(path, "{");
    for (const slot of ["", ".2", ".3"]) mkdirSync(`${path}.damaged.bak${slot}`);
    try {
      await expect(readStoredJson(path, () => null, raw => raw, { policy: "block", blockedNotice: "remote" })).rejects.toThrow();
      expect(delivered.mock.calls).toEqual([["blocked", undefined]]);
      expect(readFileSync(path, "utf8")).toBe("{");
    } finally {
      stop();
    }
  });

  it("names the damaged file by its fixed place only", () => {
    const at = (...parts: string[]) => [basename(process.env.AVE_HOME ?? ""), ...parts].join(POSIX ? "/" : "\\");
    expect(storageNoticeFile("routinesDamaged")).toBe(at("routine", "routines.json"));
    expect(storageNoticeFile("skillsDamaged")).toBe(at("skills", "approvals.json"));
    expect(storageNoticeFile("replayDamaged")).toBe(at("a2a-remote", "exact-send-replay.json"));
    expect(storageNoticeFile("remoteDamaged")).toBe(at("a2a-remote", "client-state.json"));
    expect(storageNoticeFile("deviceDamaged")).toBe(at("tailnet", "own-device-admission.json"));
    expect(storageNoticeFile("device")).toBe("");
  });

  it("writeJsonAtomic overwrites an existing file in place", async () => {
    const dir = join(tempDir, "widgets");
    await writeJsonAtomic(dir, "config.json", { v: 1 });
    await writeJsonAtomic(dir, "config.json", { v: 2 });
    const value = await readStoredJson(join(dir, "config.json"), () => ({ v: 0 }), value => value);
    expect(value).toEqual({ v: 2 });
  });

});
