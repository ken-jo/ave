// The skip path through an injected fs error, so it runs on every platform (Windows reports EPERM; chmod cannot lock there).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";
import { unprovenLookup } from "../../shared/local-path-io.js";
import * as fileAccess from "../file-access-policy.js";

const { refuse } = vi.hoisted(() => ({ refuse: new Map<string, { op: "readdir" | "stat"; code: string }>() }));
const calls = vi.hoisted(() => ({ readdir: 0, stat: 0 }));
const flatTree = vi.hoisted(() => new Map<string, ReturnType<typeof sparseEntries>>());

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const fail = (path: unknown, op: "readdir" | "stat") => {
    calls[op]++;
    const rule = refuse.get(String(path));
    if (rule?.op !== op) return;
    throw Object.assign(new Error(`${rule.code}: injected, ${op} '${String(path)}'`), { code: rule.code });
  };
  return {
    ...actual,
    readdir: (async (path: Parameters<typeof actual.readdir>[0], ...rest: unknown[]) => {
      fail(path, "readdir");
      const entries = flatTree.get(String(path));
      if (entries) return entries;
      return (actual.readdir as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.readdir,
    stat: (async (path: Parameters<typeof actual.stat>[0], ...rest: unknown[]) => {
      fail(path, "stat");
      if (flatTree.has(dirname(String(path)))) return { size: 1, mtimeMs: 0 };
      return (actual.stat as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.stat,
  };
});

import { collectFiles, GlobFilesTool, ListFilesTool } from "../file-tools.js";

let base: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "ave-collect-seam-")));
  mkdirSync(join(base, "src"), { recursive: true });
  mkdirSync(join(base, "locked"), { recursive: true });
  mkdirSync(join(base, "gone"), { recursive: true });
  writeFileSync(join(base, "src", "main.ts"), "x");
  writeFileSync(join(base, "src", "vanished.ts"), "x");
  writeFileSync(join(base, "locked", "secret.txt"), "x");
  writeFileSync(join(base, "gone", "old.txt"), "x");
});

beforeEach(() => refuse.clear());

afterAll(async () => {
  await cleanupTmpDir(base);
});

describe("collectFiles skip path", () => {
  it("skips a subfolder the OS refuses with EPERM and reports it", async () => {
    refuse.set(join(base, "locked"), { op: "readdir", code: "EPERM" });
    const listed = await collectFiles(base, 1_000);
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.files.map((file) => file.relativePath).sort()).toEqual(["gone/old.txt", "src/main.ts", "src/vanished.ts"]);
    expect(listed.value.skippedUnreadable).toEqual({ count: 1, paths: ["locked"] });
  });

  it("skips a subfolder and a file deleted mid-walk (ENOENT)", async () => {
    refuse.set(join(base, "gone"), { op: "readdir", code: "ENOENT" });
    refuse.set(join(base, "src", "vanished.ts"), { op: "stat", code: "ENOENT" });
    const listed = await collectFiles(base, 1_000);
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.value.files.map((file) => file.relativePath).sort()).toEqual(["locked/secret.txt", "src/main.ts"]);
    expect(listed.value.skippedUnreadable).toEqual({ count: 2, paths: ["gone", "src/vanished.ts"] });
  });

  it("still fails when the root itself is refused or gone", async () => {
    refuse.set(base, { op: "readdir", code: "EPERM" });
    expect((await collectFiles(base, 1_000)).ok).toBe(false);
    refuse.set(base, { op: "readdir", code: "ENOENT" });
    expect((await collectFiles(base, 1_000)).ok).toBe(false);
  });

  it("still fails on an error that is not a refusal or a race", async () => {
    refuse.set(join(base, "locked"), { op: "readdir", code: "EIO" });
    expect((await collectFiles(base, 1_000)).ok).toBe(false);
  });

  it("fails the whole glob on EIO between the first match and the extra match", async () => {
    refuse.set(join(base, "locked"), { op: "readdir", code: "EIO" });
    const result = await new GlobFilesTool().execute({ pattern: "**/*", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("file search failed: EIO");
  });

  it("fails the whole glob if the extra match cannot be judged after stat", async () => {
    const policy = fileAccess.createFilePathPolicy();
    const extra = join(base, "locked", "secret.txt");
    let judgments = 0;
    const spy = vi.spyOn(fileAccess, "createFilePathPolicy").mockReturnValue({
      ...policy,
      admissionDenied(path) {
        if (path === extra && ++judgments === 2) throw new Error("Locality query failed");
        return policy.admissionDenied(path);
      },
    });
    try {
      const result = await new GlobFilesTool().execute({ pattern: "**/*", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
      expect(result.isError).toBe(true);
      expect(result.output).toContain("file search failed: Locality query failed");
    } finally {
      spy.mockRestore();
    }
  });

  it.each(["EIO", "EACCES"])("names a later directory with %s and keeps the confirmed page", async code => {
    refuse.set(join(base, "src"), { op: "readdir", code });
    calls.readdir = 0;
    const result = await new GlobFilesTool().execute({ pattern: "**/*", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(false);
    expect(calls.readdir).toBe(4);
    const [header, ...paths] = result.output.split("\n");
    expect(paths).toEqual(["gone/old.txt"]);
    expect(header.split("\t")).toContain("truncated");
    expect(header).toContain("Page stopped early.");
    expect(header).toContain('laterUnreadableDirectories={"count":1,"paths":["src"]}');
    expect(header).not.toContain("Later directories were not checked");
    expect(result.metadata?.matchCount).toBe(1);
  });

  it.each(["admission", "sensitive", "stage", "locality"])("never reads or names a later directory refused by %s", async reason => {
    const hidden = join(base, "src");
    const policy = fileAccess.createFilePathPolicy();
    const skip = fileAccess.createStageWorkspacesSkip(base);
    const policySpy = vi.spyOn(fileAccess, "createFilePathPolicy").mockReturnValue({
      admissionDenied(path) {
        if (path === hidden && reason === "locality") throw unprovenLookup(path, [], new Error("No route"));
        return path === hidden && reason === "admission" ? "denied" : policy.admissionDenied(path);
      },
      sensitive: path => path === hidden && reason === "sensitive" ? "secret" : policy.sensitive(path),
    });
    const stageSpy = vi.spyOn(fileAccess, "createStageWorkspacesSkip").mockReturnValue(path =>
      (path === hidden && reason === "stage") || skip(path));
    try {
      calls.readdir = 0;
      const result = await new GlobFilesTool().execute({ pattern: "**/*", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
      expect(result.isError).toBe(false);
      expect(calls.readdir).toBe(3);
      expect(result.output.slice(base.length)).not.toContain("src");
      expect(result.output).toContain(`laterUnreadableDirectories={"count":${reason === "locality" ? 1 : 0},"paths":[]}`);
    } finally {
      policySpy.mockRestore();
      stageSpy.mockRestore();
    }
  });

  it("names the skipped paths in list_files output, and leaves the field out when nothing was skipped", async () => {
    const tool = new ListFilesTool();
    const header = async () => (await tool.execute({ path: base, depth: 3, limit: 100 }, { workspaceRoot: base, allowedDirectories: [base] } as never)).output.split("\n")[0];
    expect(await header()).toBe(base);
    refuse.set(join(base, "locked"), { op: "readdir", code: "EPERM" });
    expect(await header()).toBe(`${base}\tskippedUnreadable=${JSON.stringify({ count: 1, paths: ["locked"] })}`);
  });

  it("names the skipped paths in glob_files output too", async () => {
    refuse.set(join(base, "locked"), { op: "readdir", code: "EPERM" });
    const result = await new GlobFilesTool().execute({ path: base, pattern: "**/*.ts", limit: 100 }, { workspaceRoot: base, allowedDirectories: [base] } as never);
    const [header, ...matches] = result.output.split("\n");
    expect(matches.length).toBe(2);
    expect(header).toBe(`${base}\t**/*.ts\tskippedUnreadable=${JSON.stringify({ count: 1, paths: ["locked"] })}`);
  });

  it("reports only unreadable entries scanned through the extra match", async () => {
    refuse.set(join(base, "gone"), { op: "readdir", code: "EPERM" });
    refuse.set(join(base, "src", "vanished.ts"), { op: "stat", code: "ENOENT" });
    const result = await new GlobFilesTool().execute({ path: base, pattern: "**/*", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    const skipped = { count: 1, paths: ["gone"], scope: "scanned portion only" };
    expect(result.output.split("\n")).toEqual([
      `${base}\t**/*\ttruncated\tPage stopped early.\tlaterUnreadableDirectories={"count":0,"paths":[]}\tskippedUnreadable=${JSON.stringify(skipped)}`,
      "locked/secret.txt",
    ]);
  });

  it("does not count an unreadable extra match as a next page", async () => {
    refuse.set(join(base, "src", "vanished.ts"), { op: "stat", code: "ENOENT" });
    const result = await new GlobFilesTool().execute({ path: base, pattern: "**/*.ts", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.output.split("\n")).toEqual([
      `${base}\t**/*.ts\tskippedUnreadable=${JSON.stringify({ count: 1, paths: ["src/vanished.ts"] })}`,
      "src/main.ts",
    ]);
  });

  it("retains the parent as the header for a file root excluded by the pattern", async () => {
    const path = join(base, "src", "main.ts");
    const result = await new GlobFilesTool().execute({ path, pattern: "*.txt" }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.output).toBe(`${join(base, "src")}\t*.txt`);
    expect(result.metadata?.matchCount).toBe(0);
  });

  it("refuses the page if the seal changes during the final file stats", async () => {
    calls.stat = 0;
    const fileTargetSeal = {
      verify() {
        if (calls.stat > 1) throw new Error("Target identity changed");
      },
    };
    const result = await new GlobFilesTool().execute(
      { path: join(base, "src"), pattern: "*.ts", limit: 1 },
      { cwd: base, extraAllowedDirectories: [], metadata: {}, fileTargetSeal },
    );
    expect(result.isError).toBe(true);
    expect(result.output).toContain("Target identity changed");
  });
});

function directory(name: string) {
  return { name, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false };
}

function sparseEntries(cap: number, files: boolean) {
  // Only the last three names match, at cap - 1, cap and cap + 1.
  return Array.from({ length: cap + 1 }, (_, index) => {
    const match = index >= cap - 2;
    return {
      name: match ? `hit-${index + 1}.ts` : `filler-${index}.txt`,
      isDirectory: (): boolean => false,
      isFile: () => files || match,
      isSymbolicLink: () => !files && !match,
    };
  });
}

describe("glob_files synthetic walks", () => {
  beforeEach(() => {
    // Synthetic descendants have no on-disk identities. Exercise the walk with fixed path verdicts.
    vi.spyOn(fileAccess, "createFilePathPolicy").mockReturnValue({ admissionDenied: () => null, sensitive: () => null });
    vi.spyOn(fileAccess, "createStageWorkspacesSkip").mockReturnValue(() => false);
  });

  afterEach(() => {
    flatTree.clear();
    vi.restoreAllMocks();
  });

  it("reads all 200 directories but stats only the root and 21 matches among 10,000 files", async () => {
    const dirs = Array.from({ length: 200 }, (_, i) => directory(`dir-${i}`));
    flatTree.set(base, dirs);
    const files = sparseEntries(49, true);
    for (const dir of dirs) flatTree.set(join(base, dir.name), files);
    calls.readdir = calls.stat = 0;
    const result = await new GlobFilesTool().execute({ pattern: "**/*", limit: 20 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(false);
    expect(result.metadata?.matchCount).toBe(20);
    expect(calls).toEqual({ readdir: 201, stat: 22 });
  });

  it("counts every later failure and names the first five in depth-first order", async () => {
    const dirs = ["z", "y", "x", "w", "v", "u"].map(directory);
    flatTree.set(base, [...sparseEntries(1, true), ...dirs, directory("node_modules")]);
    flatTree.set(join(base, "u"), [directory("nested")]);
    for (const name of ["u/nested", "v", "w", "x", "y", "z"]) refuse.set(join(base, name), { op: "readdir", code: "EIO" });
    calls.readdir = 0;
    const result = await new GlobFilesTool().execute({ pattern: "*.ts", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(false);
    expect(calls.readdir).toBe(8);
    expect(result.output).toContain('laterUnreadableDirectories={"count":6,"paths":["u/nested","v","w","x","y"]}');
  });

  it("shares the entry cap across the page and later directory walk, including skipped files", async () => {
    flatTree.set(base, [...sparseEntries(1, true), directory("tail"), directory("z")]);
    flatTree.set(join(base, "tail"), [...sparseEntries(74_995, true), directory("last")]);
    refuse.set(join(base, "tail", "last"), { op: "readdir", code: "EIO" });
    refuse.set(join(base, "z"), { op: "readdir", code: "EACCES" });
    calls.readdir = calls.stat = 0;
    const result = await new GlobFilesTool().execute({ pattern: "*.ts", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(false);
    expect(calls).toEqual({ readdir: 3, stat: 3 });
    expect(result.output).toContain("Directory scan stopped at the 75000-entry cap.");
    expect(result.output).toContain('laterUnreadableDirectories={"count":1,"paths":["tail/last"]}');
  });

  it("continues directory checks when the last allowed file confirms the page", async () => {
    flatTree.set(base, [...sparseEntries(50_000, true), directory("tail")]);
    refuse.set(join(base, "tail"), { op: "readdir", code: "EIO" });
    const result = await new GlobFilesTool().execute({ pattern: "*.ts", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(false);
    expect(result.output.split("\n").slice(1)).toEqual(["hit-49999.ts"]);
    expect(result.output).toContain('laterUnreadableDirectories={"count":1,"paths":["tail"]}');
  });

  it("fails the whole page if the root seal changes before a later directory read", async () => {
    flatTree.set(base, [...sparseEntries(1, true), directory("tail")]);
    let judgments = 0;
    vi.mocked(fileAccess.createFilePathPolicy).mockReturnValue({
      admissionDenied(path) {
        if (path === join(base, "tail")) judgments++;
        return null;
      },
      sensitive: () => null,
    });
    const fileTargetSeal = {
      verify() {
        if (judgments === 2) {
          judgments++;
          throw new Error("Target identity changed");
        }
      },
    };
    const result = await new GlobFilesTool().execute({ pattern: "*.ts", limit: 1 }, { cwd: base, extraAllowedDirectories: [], metadata: {}, fileTargetSeal });
    expect(result.isError).toBe(true);
    expect(result.output).toContain("Target identity changed");
  });

  it.each([
    ["readable files", 50_000, true],
    ["visited entries including symlinks", 75_000, false],
  ] as const)("counts %s through position %i and excludes the next match", async (_kind, cap, files) => {
    flatTree.set(base, sparseEntries(cap, files));
    const result = await new GlobFilesTool().execute({ pattern: "*.ts", limit: 10 }, { cwd: base, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(false);
    const [header, ...paths] = result.output.split("\n");
    expect(paths).toEqual([`hit-${cap - 1}.ts`, `hit-${cap}.ts`]);
    expect(header.split("\t")).toContain("truncated");
    expect(header).toContain("File scan stopped early at the scan cap.");
    expect(header).not.toContain("laterUnreadableDirectories");
  });
});

describe("glob_files across directories", () => {
  let root: string;
  let full: string[];

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ave-glob-page-")));
    for (let i = 5; i >= 0; i--) {
      const dir = join(root, `dir-${i}`);
      mkdirSync(dir);
      for (let j = 49; j >= 0; j--) writeFileSync(join(dir, `file-${j}.ts`), "x");
    }
    const listed = await collectFiles(root, 50_000);
    if (!listed.ok) throw new Error(listed.error.output);
    full = listed.value.files.map(file => file.relativePath);
    expect(full).toHaveLength(300);
  });

  afterAll(async () => {
    await cleanupTmpDir(root);
  });

  it.each([20, 200])("returns the full walk's first %i matches and stops file stats after one more", async limit => {
    calls.readdir = calls.stat = 0;
    const result = await new GlobFilesTool().execute({ pattern: "**/*.ts", limit }, { cwd: root, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(false);
    const [header, ...paths] = result.output.split("\n");
    expect(paths).toEqual(full.slice(0, limit));
    expect(result.metadata?.matchCount).toBe(limit);
    expect(header.split("\t")).toContain("truncated");
    expect(calls.readdir).toBe(7);
    expect(calls.stat).toBe(1 + limit + 1);
    expect(header).toContain('skippedUnreadable={"count":0,"paths":[],"scope":"scanned portion only"}');
  });
});
