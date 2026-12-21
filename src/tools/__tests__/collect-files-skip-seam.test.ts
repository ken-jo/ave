// The skip path through an injected fs error, so it runs on every platform (Windows reports EPERM; chmod cannot lock there).
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanupTmpDir } from "../../__tests__/support/tmp-dir-teardown.js";

const { refuse } = vi.hoisted(() => ({ refuse: new Map<string, { op: "readdir" | "stat"; code: string }>() }));
const calls = vi.hoisted(() => ({ readdir: 0, stat: 0 }));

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
      return (actual.readdir as (...args: unknown[]) => unknown)(path, ...rest);
    }) as typeof actual.readdir,
    stat: (async (path: Parameters<typeof actual.stat>[0], ...rest: unknown[]) => {
      fail(path, "stat");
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
      `${base}\t**/*\ttruncated\tskippedUnreadable=${JSON.stringify(skipped)}`,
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

describe("glob_files on a large tree", () => {
  let root: string;
  let full: string[];

  beforeAll(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), "ave-glob-page-")));
    for (let i = 199; i >= 0; i--) {
      const dir = join(root, `dir-${i}`);
      mkdirSync(dir);
      for (let j = 49; j >= 0; j--) writeFileSync(join(dir, `file-${j}.ts`), "x");
    }
    const listed = await collectFiles(root, 50_000);
    if (!listed.ok) throw new Error(listed.error.output);
    full = listed.value.files.map(file => file.relativePath);
    expect(full).toHaveLength(10_000);
  }, 120_000);

  afterAll(async () => {
    await cleanupTmpDir(root);
  }, 30_000);

  it.each([20, 200])("returns the full walk's first %i matches and stops after one more", async limit => {
    calls.readdir = calls.stat = 0;
    const result = await new GlobFilesTool().execute({ pattern: "**/*.ts", limit }, { cwd: root, extraAllowedDirectories: [], metadata: {} });
    expect(result.isError).toBe(false);
    const [header, ...paths] = result.output.split("\n");
    expect(paths).toEqual(full.slice(0, limit));
    expect(result.metadata?.matchCount).toBe(limit);
    expect(header.split("\t")).toContain("truncated");
    expect(calls.readdir).toBe(1 + Math.ceil((limit + 1) / 50));
    expect(calls.stat).toBe(1 + limit + 1);
    expect(header).toContain('skippedUnreadable={"count":0,"paths":[],"scope":"scanned portion only"}');
  }, 120_000);
});
