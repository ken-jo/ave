import type { BigIntStats } from "node:fs";
import type { FileHandle } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks = vi.hoisted(() => ({
  openReadOnlyFile: undefined as
    | ((path: string, actual: (path: string) => Promise<FileHandle>) => Promise<FileHandle>)
    | undefined,
  lstat: undefined as
    | ((path: string, options: { bigint?: boolean } | undefined, actual: () => Promise<unknown>) => Promise<unknown>)
    | undefined,
  readFile: undefined as
    | ((path: string, actual: () => Promise<Buffer>) => Promise<Buffer>)
    | undefined,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const lstatImpl = (...args: unknown[]) => {
    const path = args[0];
    const options = args[1] as { bigint?: boolean } | undefined;
    if (hooks.lstat && typeof path === "string") {
      return hooks.lstat(path, options, () => Reflect.apply(actual.lstat, actual, args) as Promise<unknown>);
    }
    return Reflect.apply(actual.lstat, actual, args);
  };
  const readFileImpl = (...args: unknown[]) => {
    const path = args[0];
    if (hooks.readFile && typeof path === "string" && args.length === 1) {
      return hooks.readFile(path, () => actual.readFile(path));
    }
    return Reflect.apply(actual.readFile, actual, args);
  };
  return {
    ...actual,
    lstat: lstatImpl as typeof actual.lstat,
    readFile: readFileImpl as typeof actual.readFile,
  };
});

vi.mock("../../../shared/ave-home-authority.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../shared/ave-home-authority.js")>();
  return {
    ...actual,
    openReadOnlyFile: (path: string) =>
      hooks.openReadOnlyFile ? hooks.openReadOnlyFile(path, actual.openReadOnlyFile) : actual.openReadOnlyFile(path),
  };
});

import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterQueuedCallbacks, deferred } from "../../../__tests__/support/deferred.js";
import { withSourceHostResources } from "../../../__tests__/support/source-host-resources.js";
import { cleanupTmpDir, removeLinksUnder } from "../../../__tests__/support/tmp-dir-teardown.js";
import { descriptorText } from "../../__tests__/fixtures/package-files.js";
import type { PackagePlan } from "../../resolve/descriptor.js";
import type { RepositoryAccess } from "../../sources/source-tree.js";
import { digestOf, readInstalledFiles, readVerifiedInstalledFiles } from "../installed-files.js";
import type { ContentFile } from "../kinds.js";
import { ContentStore, stageContentPackage, stageLocalAgentPlugin, type ContentActivation } from "../store.js";

const AT = "2026-09-23T00:00:00.000Z";
const LINK_TYPE = process.platform === "win32" ? "junction" : "dir";

const noopActivation: ContentActivation = {
  async activate(_content, _entry, _previous, _adopt, _dir, _consents, select) {
    await select?.();
    return { retired: Promise.resolve() };
  },
  async approveComponents() {},
  async deactivate() {},
};

function createTrackedHandle(
  handle: FileHandle,
  options: {
    onReadFile?: (actual: () => Promise<Buffer>) => Promise<Buffer>;
    onStat?: (actual: () => Promise<BigIntStats>) => Promise<BigIntStats>;
    onClose?: () => void;
  },
): FileHandle {
  let closed = false;
  return new Proxy(handle, {
    get(target, prop, receiver) {
      if (prop === "readFile" && options.onReadFile) {
        const onReadFile = options.onReadFile;
        return () => onReadFile(() => target.readFile());
      }
      if (prop === "stat" && options.onStat) {
        const onStat = options.onStat;
        return (statOptions?: { bigint?: boolean }) => {
          if (statOptions?.bigint) {
            return onStat(() => target.stat({ bigint: true }));
          }
          return target.stat(statOptions);
        };
      }
      if (prop === "close") {
        return async () => {
          try {
            await target.close();
          } finally {
            if (!closed) {
              closed = true;
              options.onClose?.();
            }
          }
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

describe("installed content bounded parallel reads", () => {
  withSourceHostResources();

  let root: string;

  beforeEach(() => {
    hooks.openReadOnlyFile = undefined;
    hooks.lstat = undefined;
    hooks.readFile = undefined;
    root = mkdtempSync(join(tmpdir(), "ave-installed-files-concurrency-"));
  });

  afterEach(async () => {
    hooks.openReadOnlyFile = undefined;
    hooks.lstat = undefined;
    hooks.readFile = undefined;
    removeLinksUnder(root);
    await cleanupTmpDir(root);
  });

  it("reads installed files concurrently within the concurrency limit in stable sorted order", async () => {
    const pkgDir = join(root, "pkg");
    mkdirSync(join(pkgDir, "nested"), { recursive: true });
    const expected: ContentFile[] = [];
    for (let i = 0; i < 12; i += 1) {
      const name = `file-${String(i).padStart(2, "0")}.txt`;
      const data = Buffer.from(`root-${i}`, "utf8");
      writeFileSync(join(pkgDir, name), data);
      expected.push({ path: name, data, executable: false });
    }
    for (let i = 0; i < 4; i += 1) {
      const name = `item-${String(i).padStart(2, "0")}.txt`;
      const data = Buffer.from(`nested-${i}`, "utf8");
      writeFileSync(join(pkgDir, "nested", name), data);
      expected.push({ path: `nested/${name}`, data, executable: false });
    }

    const measureRun = async (expectedPeak: number, run: () => Promise<ContentFile[]>) => {
      let inFlight = 0;
      let peakInFlight = 0;
      let openHandles = 0;
      const gates = Array.from({ length: expectedPeak }, () => deferred<void>());
      let gatedCount = 0;
      const allGated = deferred<void>();

      hooks.openReadOnlyFile = async (path, actual) => {
        const handle = await actual(path);
        inFlight += 1;
        openHandles += 1;
        peakInFlight = Math.max(peakInFlight, inFlight);
        let slot = -1;
        if (gatedCount < expectedPeak) {
          slot = gatedCount;
          gatedCount += 1;
        }
        if (slot === expectedPeak - 1) allGated.resolve();
        return createTrackedHandle(handle, {
          onReadFile: async (readActual) => {
            if (slot >= 0) await gates[slot]?.promise;
            return readActual();
          },
          onClose: () => {
            inFlight -= 1;
            openHandles -= 1;
          },
        });
      };

      const pending = run();
      await allGated.promise;
      for (let i = gates.length - 1; i >= 0; i -= 1) {
        gates[i]?.resolve();
        await afterQueuedCallbacks();
      }
      const files = await pending;
      return { files, peakInFlight, openHandles };
    };

    const defaultRun = await measureRun(8, () => readInstalledFiles(pkgDir));
    expect(defaultRun.peakInFlight).toBe(8);
    expect(defaultRun.openHandles).toBe(0);
    expect(defaultRun.files.map((file) => [file.path, file.data.toString("utf8")])).toEqual(
      expected.map((file) => [file.path, file.data.toString("utf8")]),
    );

    const boundedRun = await measureRun(3, () => readVerifiedInstalledFiles(pkgDir, digestOf(expected), undefined, 3));
    expect(boundedRun.peakInFlight).toBe(3);
    expect(boundedRun.openHandles).toBe(0);
    expect(boundedRun.files.map((file) => [file.path, file.data.toString("utf8")])).toEqual(
      expected.map((file) => [file.path, file.data.toString("utf8")]),
    );
  });

  it.each(["a.txt", "b.txt"])("closes in-flight handles, skips queued reads and reports the first sorted error when %s opens first", async first => {
    const pkgDir = join(root, "pkg-errors");
    mkdirSync(pkgDir, { recursive: true });
    for (const name of ["a.txt", "b.txt", "c.txt", "d.txt"]) {
      writeFileSync(join(pkgDir, name), name);
    }

    const aGate = deferred<Error>();
    const bGate = deferred<Error>();
    const bothOpened = deferred<void>();
    const firstOpened = deferred<void>();
    const expectedOrder = first === "a.txt" ? ["a.txt", "b.txt"] : ["b.txt", "a.txt"];
    const openedNames: string[] = [];
    const closedNames: string[] = [];
    let openHandles = 0;

    hooks.openReadOnlyFile = async (path, actual) => {
      const name = basename(path);
      const handle = await actual(path);
      openHandles += 1;
      // Parallel opens can finish in either order. The reported error must still follow the sorted input.
      if (name === first) firstOpened.resolve();
      else await firstOpened.promise;
      openedNames.push(name);
      if (openedNames.length === 2) bothOpened.resolve();
      return createTrackedHandle(handle, {
        onReadFile: async (readActual) => {
          if (name === "a.txt") throw await aGate.promise;
          if (name === "b.txt") throw await bGate.promise;
          return readActual();
        },
        onClose: () => {
          openHandles -= 1;
          closedNames.push(name);
        },
      });
    };

    let settled = false;
    const outcomePromise = readInstalledFiles(pkgDir, 2).then(
      (files) => {
        settled = true;
        return { ok: true as const, files };
      },
      (error: unknown) => {
        settled = true;
        return { ok: false as const, error };
      },
    );

    await bothOpened.promise;
    bGate.resolve(new Error("b-failed"));
    await vi.waitFor(() => expect(closedNames).toContain("b.txt"));
    await afterQueuedCallbacks();

    expect(settled).toBe(false);
    expect(openedNames).toEqual(expectedOrder);

    aGate.resolve(new Error("a-failed"));
    const outcome = await outcomePromise;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toBe("a-failed");
    }
    expect(openHandles).toBe(0);
    expect([...closedNames].sort()).toEqual(["a.txt", "b.txt"]);
    expect(openedNames).toEqual(expectedOrder);
  });

  it("refuses an unsafe subdirectory before opening later siblings", async () => {
    const pkgDir = join(root, "pkg-dfs");
    const outsideDir = join(root, "outside");
    mkdirSync(join(pkgDir, "dir-a"), { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    symlinkSync(outsideDir, join(pkgDir, "dir-a", "escape"), LINK_TYPE);
    writeFileSync(join(pkgDir, "z.txt"), "sibling");

    let openHandles = 0;
    const closedNames: string[] = [];
    hooks.openReadOnlyFile = async (path, actual) => {
      const name = basename(path);
      const handle = await actual(path);
      openHandles += 1;
      return createTrackedHandle(handle, {
        onReadFile: async () => {
          throw new Error("z-read-failed");
        },
        onClose: () => {
          openHandles -= 1;
          closedNames.push(name);
        },
      });
    };

    await expect(readInstalledFiles(pkgDir, 4)).rejects.toThrow("dir-a/escape is not a regular file or directory");
    expect(openHandles).toBe(0);
    expect(closedNames).toEqual([]);
  });

  it("preserves fail-closed symlink refusal, fresh file identity checks, and digest verification", async () => {
    const pkgDir = join(root, "pkg-integrity");
    mkdirSync(pkgDir, { recursive: true });
    const files: ContentFile[] = [
      { path: "file-00.txt", data: Buffer.from("zero", "utf8"), executable: false },
      { path: "file-01.txt", data: Buffer.from("one", "utf8"), executable: false },
      { path: "file-02.txt", data: Buffer.from("two", "utf8"), executable: false },
    ];
    for (const file of files) writeFileSync(join(pkgDir, file.path), file.data);
    const expectedDigest = digestOf(files);

    // Identity mismatch between lstat and opened handle.stat.
    let openHandles = 0;
    hooks.openReadOnlyFile = async (path, actual) => {
      const handle = await actual(path);
      openHandles += 1;
      const isTarget = basename(path) === "file-01.txt";
      return createTrackedHandle(handle, {
        onStat: isTarget
          ? async (statActual) => {
              const stat = await statActual();
              return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + 1n }) as BigIntStats;
            }
          : undefined,
        onClose: () => {
          openHandles -= 1;
        },
      });
    };
    await expect(readInstalledFiles(pkgDir, 4)).rejects.toThrow("file-01.txt changed before installed content verification");
    expect(openHandles).toBe(0);
    hooks.openReadOnlyFile = undefined;

    // Identity mismatch between pre-read lstat and post-read lstat.
    let targetLstatCalls = 0;
    hooks.lstat = async (path, options, actual) => {
      const stat = (await actual()) as BigIntStats;
      if (options?.bigint && basename(path) === "file-02.txt") {
        targetLstatCalls += 1;
        if (targetLstatCalls === 2) {
          return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, { ino: stat.ino + 1n }) as BigIntStats;
        }
      }
      return stat;
    };
    await expect(readInstalledFiles(pkgDir, 4)).rejects.toThrow("file-02.txt changed during installed content verification");
    hooks.lstat = undefined;

    // Digest check detects content drift.
    writeFileSync(join(pkgDir, "file-02.txt"), "tampered");
    await expect(readVerifiedInstalledFiles(pkgDir, expectedDigest)).rejects.toThrow("the installed files changed after install");
    writeFileSync(join(pkgDir, "file-02.txt"), "two");

    // Non-regular entry is refused without opening it or files after it.
    const linkDir = join(root, "pkg-link");
    const targetDir = join(root, "link-target");
    mkdirSync(linkDir, { recursive: true });
    mkdirSync(targetDir, { recursive: true });
    symlinkSync(targetDir, join(linkDir, "a-link"), LINK_TYPE);
    writeFileSync(join(linkDir, "b.txt"), "later");
    const openedPaths: string[] = [];
    hooks.openReadOnlyFile = async (path, actual) => {
      openedPaths.push(basename(path));
      return actual(path);
    };
    await expect(readInstalledFiles(linkDir, 4)).rejects.toThrow("a-link is not a regular file or directory");
    expect(openedPaths).toEqual([]);
  });

  it("loads installed ContentStore packages concurrently within bounds while preserving ledger order and integrity checks", async () => {
    const packagesRoot = join(root, "packages");
    const store = await ContentStore.open({ root: packagesRoot, activation: noopActivation, now: () => new Date(AT) });
    const names = Array.from({ length: 10 }, (_, index) => `pkg-${String(index).padStart(2, "0")}`);
    const entries = new Map<string, ReturnType<typeof store.list>[number]>();

    for (const name of names) {
      const staged = stageLocalAgentPlugin([
        {
          path: "plugin.json",
          data: Buffer.from(
            JSON.stringify({
              $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
              name,
            }),
          ),
        },
        {
          path: "skills/demo/SKILL.md",
          data: Buffer.from(`---\nname: demo\ndescription: ${name}\n---\nBody for ${name}.\n`),
        },
      ]);
      const installed = await store.install(staged);
      entries.set(name, installed.entry);
    }

    const tamperedEntry = entries.get("pkg-02");
    const linkedEntry = entries.get("pkg-07");
    if (!tamperedEntry || !linkedEntry) throw new Error("Expected installed test packages");

    writeFileSync(join(store.packageDir(tamperedEntry), "plugin.json"), "{}");
    const moved = join(root, "moved-pkg-07");
    renameSync(store.packageDir(linkedEntry), moved);
    symlinkSync(moved, store.packageDir(linkedEntry), LINK_TYPE);

    const reopened = await ContentStore.open({ root: packagesRoot, activation: noopActivation, now: () => new Date(AT) });
    let inFlight = 0;
    let peakInFlight = 0;
    let openHandles = 0;
    const expectedOverlap = 8;
    const gates = Array.from({ length: expectedOverlap }, () => deferred<void>());
    let gatedCount = 0;
    const allGated = deferred<void>();

    hooks.openReadOnlyFile = async (path, actual) => {
      const handle = await actual(path);
      inFlight += 1;
      openHandles += 1;
      peakInFlight = Math.max(peakInFlight, inFlight);
      let slot = -1;
      if (basename(path) === "plugin.json" && gatedCount < expectedOverlap) {
        slot = gatedCount;
        gatedCount += 1;
      }
      if (slot === expectedOverlap - 1) allGated.resolve();
      return createTrackedHandle(handle, {
        onReadFile: async (readActual) => {
          if (slot >= 0) await gates[slot]?.promise;
          return readActual();
        },
        onClose: () => {
          inFlight -= 1;
          openHandles -= 1;
        },
      });
    };

    const loadPromise = reopened.load();
    await allGated.promise;
    for (let i = gates.length - 1; i >= 0; i -= 1) {
      gates[i]?.resolve();
      await afterQueuedCallbacks();
    }
    const { loaded, broken } = await loadPromise;

    expect(peakInFlight).toBe(8);
    expect(openHandles).toBe(0);
    expect(loaded.map((item) => item.entry.name)).toEqual([
      "pkg-00",
      "pkg-01",
      "pkg-03",
      "pkg-04",
      "pkg-05",
      "pkg-06",
      "pkg-08",
      "pkg-09",
    ]);
    expect(broken.map((item) => ({ name: item.entry.name, problem: item.problem }))).toEqual([
      { name: "pkg-02", problem: "the installed files changed after install" },
      { name: "pkg-07", problem: "Installed package root is not a directory" },
    ]);
  });

  it("waits for in-flight staged reads before cleaning up scratch space and keeps first exported error order", async () => {
    const workRoot = join(root, "work");
    const plan: PackagePlan = {
      sourceId: "acme",
      sourceOrigin: "custom",
      snapshotCommit: "a".repeat(40),
      versionCommit: "a".repeat(40),
      packagePath: "skills/demo",
      kind: "skill",
      name: "demo",
      version: "1.0.0",
      minAppVersion: "0.12.0",
    };
    let scratchDir = "";
    const access: RepositoryAccess = {
      direct: false,
      rootName: "acme",
      treeAt: () => ({
        ensure: async () => {},
        readFile: async () => Buffer.from(descriptorText("skill", "demo", "1.0.0", { entry: "SKILL.md" })),
        exportPath: async (_path, dest) => {
          scratchDir = dest;
          const entries = [
            { path: "SKILL.md", body: "---\nname: demo\ndescription: Demo\n---\nBody\n" },
            { path: "a.txt", body: "a" },
            { path: "b.txt", body: "b" },
          ];
          for (const entry of entries) writeFileSync(join(dest, entry.path), entry.body);
          return entries.map((entry) => ({ path: entry.path, size: Buffer.byteLength(entry.body), executable: false }));
        },
        revisionTime: async () => AT,
        synthesizedVersion: async () => "1.0.0",
      }),
    };

    const aGate = deferred<Error>();
    const bGate = deferred<Error>();
    const bothStarted = deferred<void>();
    let started = 0;

    hooks.readFile = async (path, actual) => {
      const name = basename(path);
      if (name === "a.txt" || name === "b.txt") {
        started += 1;
        if (started === 2) bothStarted.resolve();
        if (name === "a.txt") throw await aGate.promise;
        throw await bGate.promise;
      }
      return actual();
    };

    const outcomePromise = stageContentPackage(plan, access, { workRoot }).then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );

    await bothStarted.promise;
    bGate.resolve(new Error("stage-b-failed"));
    await afterQueuedCallbacks();
    // Scratch directory must remain until all in-flight reads have settled.
    expect(existsSync(scratchDir)).toBe(true);

    aGate.resolve(new Error("stage-a-failed"));
    const outcome = await outcomePromise;
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) {
      expect(outcome.error).toBeInstanceOf(Error);
      expect((outcome.error as Error).message).toBe("stage-a-failed");
    }
    expect(existsSync(scratchDir)).toBe(false);
  });

  it("reconstructs missing installed consent from a single verified read pass without caching across calls", async () => {
    const packagesRoot = join(root, "packages");
    const workRoot = join(root, "work");
    const store = await ContentStore.open({ root: packagesRoot, activation: noopActivation, now: () => new Date(AT) });

    const skillPlan: PackagePlan = {
      sourceId: "acme",
      sourceOrigin: "custom",
      snapshotCommit: "a".repeat(40),
      versionCommit: "a".repeat(40),
      packagePath: "skills/demo-skill",
      kind: "skill",
      name: "demo-skill",
      version: "1.0.0",
      minAppVersion: "0.12.0",
    };
    const skillFiles = [
      { path: "SKILL.md", body: "---\nname: demo-skill\ndescription: Demo\n---\nBody\n" },
      ...Array.from({ length: 10 }, (_, index) => ({
        path: `references/ref-${String(index).padStart(2, "0")}.md`,
        body: `Reference ${index}\n`,
      })),
    ];
    const skillAccess: RepositoryAccess = {
      direct: false,
      rootName: "acme",
      treeAt: () => ({
        ensure: async () => {},
        readFile: async () => Buffer.from(descriptorText("skill", "demo-skill", "1.0.0", { entry: "SKILL.md" })),
        exportPath: async (_path, dest) => {
          mkdirSync(join(dest, "references"), { recursive: true });
          for (const entry of skillFiles) writeFileSync(join(dest, ...entry.path.split("/")), entry.body);
          return skillFiles.map((entry) => ({ path: entry.path, size: Buffer.byteLength(entry.body), executable: false }));
        },
        revisionTime: async () => AT,
        synthesizedVersion: async () => "1.0.0",
      }),
    };
    const installedSkill = await store.install(await stageContentPackage(skillPlan, skillAccess, { workRoot }));

    const pluginFiles: ContentFile[] = [
      {
        path: "plugin.json",
        data: Buffer.from(
          JSON.stringify({
            $schema: "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
            name: "demo-plugin",
            version: "1.0.0",
          }),
        ),
      },
      {
        path: "skills/demo/SKILL.md",
        data: Buffer.from("---\nname: demo\ndescription: Demo plugin\n---\nBody.\n"),
      },
      ...Array.from({ length: 4 }, (_, index) => ({
        path: `skills/demo/references/doc-${String(index).padStart(2, "0")}.md`,
        data: Buffer.from(`Doc ${index}\n`),
      })),
    ];
    await store.install(stageLocalAgentPlugin(pluginFiles));

    // Drop stored consent baselines to exercise legacy consent reconstruction.
    const ledgerPath = join(packagesRoot, "ledger.json");
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
      packages: Array<{ origin: Record<string, unknown> }>;
    };
    writeFileSync(
      ledgerPath,
      `${JSON.stringify(
        {
          ...ledger,
          packages: ledger.packages.map((entry) => ({
            ...entry,
            origin: Object.fromEntries(Object.entries(entry.origin).filter(([key]) => key !== "consent")),
          })),
        },
        null,
        2,
      )}\n`,
    );

    const reopened = await ContentStore.open({ root: packagesRoot, activation: noopActivation, now: () => new Date(AT) });
    const openedPaths: string[] = [];
    let openHandles = 0;
    hooks.openReadOnlyFile = async (path, actual) => {
      const handle = await actual(path);
      openHandles += 1;
      openedPaths.push(path);
      return createTrackedHandle(handle, {
        onClose: () => {
          openHandles -= 1;
        },
      });
    };

    const skillConsent = await reopened.installedConsent("skill", "demo-skill", async () => ({
      minAppVersion: "0.12.0",
      hostProtocol: null,
    }));
    expect(skillConsent).toEqual({
      kind: "skill",
      fields: { minAppVersion: "0.12.0" },
      unknown: [],
    });
    expect(openedPaths).toHaveLength(skillFiles.length);
    expect(new Set(openedPaths).size).toBe(skillFiles.length);
    expect(openHandles).toBe(0);

    openedPaths.length = 0;
    const pluginConsent = await reopened.installedConsent("agent-plugin", "demo-plugin", async () => null);
    expect(pluginConsent).toEqual({
      kind: "agent-plugin",
      fields: {
        minAppVersion: null,
        hostProtocol: null,
        componentKinds: ["skills"],
        mcpAuth: null,
      },
      unknown: ["hostProtocol", "minAppVersion"],
    });
    expect(openedPaths).toHaveLength(pluginFiles.length);
    expect(new Set(openedPaths).size).toBe(pluginFiles.length);
    expect(openHandles).toBe(0);

    // Tampering after a prior consent read must still be detected by a fresh disk verification.
    const refPath = join(store.packageDir(installedSkill.entry), "references", "ref-00.md");
    writeFileSync(refPath, "tampered\n");
    openedPaths.length = 0;
    const descriptorLookup = vi.fn(async () => ({ minAppVersion: "0.12.0", hostProtocol: null }));
    const tamperedConsent = await reopened.installedConsent("skill", "demo-skill", descriptorLookup);
    expect(tamperedConsent).toEqual({ kind: "skill", fields: {}, unknown: ["*"] });
    expect(descriptorLookup).not.toHaveBeenCalled();
    expect(openedPaths).toHaveLength(skillFiles.length);
    expect(openHandles).toBe(0);
  });
});
